// Repository mutations are serialized. Read-only status requests can run in
// parallel with an agent and never hold the state lock across a Git command.
use crate::{
    document::inside,
    git::{Git, binary},
    history::status,
    service::*,
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap},
    fs,
    path::{Path, PathBuf},
};

const PR: &str = "number,url,title,state,mergeable,isDraft,reviewDecision,headRefName,baseRefName,updatedAt,mergedAt,closedAt";
#[derive(Default, Debug)]
pub struct Checkout {
    pub path: PathBuf,
    pub branch: String,
    pub head: String,
    locked: bool,
    prunable: bool,
    detached: bool,
}
impl Git<'_> {
    pub fn worktrees(&self) -> Result<Vec<Checkout>> {
        let mut trees = vec![];
        for block in self
            .raw(&["worktree", "list", "--porcelain", "-z"])?
            .split("\0\0")
        {
            let mut wt = Checkout::default();
            for field in block.split('\0') {
                let (key, value) = field.split_once(' ').unwrap_or((field, ""));
                match key {
                    "worktree" => {
                        wt.path = fs::canonicalize(value).unwrap_or_else(|_| value.into())
                    }
                    "branch" => wt.branch = value.trim_start_matches("refs/heads/").into(),
                    "HEAD" => wt.head = value.into(),
                    "locked" => wt.locked = true,
                    "detached" => wt.detached = true,
                    "prunable" => wt.prunable = true,
                    _ => {}
                }
            }
            if !wt.path.as_os_str().is_empty() {
                trees.push(wt);
            }
        }
        Ok(trees)
    }
    fn changes(&self, base: &str) -> Result<Vec<Value>> {
        let mut files = BTreeMap::new();
        if !base.is_empty() && !self.head("HEAD").is_empty() {
            let start = self.start(base);
            let data = self.opt(&[
                "diff",
                "--name-status",
                "--no-renames",
                "-z",
                &format!("{start}...HEAD"),
                "--",
            ]);
            for pair in data
                .split_terminator('\0')
                .collect::<Vec<_>>()
                .as_chunks::<2>()
                .0
            {
                files.insert(
                    pair[1].to_string(),
                    json!({"path":pair[1],"status":status(pair[0]),"committed":true}),
                );
            }
        }
        let data = self.raw(&["status", "--porcelain=v1", "--no-renames", "-z", "-uall"])?;
        for line in data.split_terminator('\0') {
            let Some(path) = line.get(3..) else { continue };
            let op = line[..2].trim();
            files.insert(
                path.to_string(),
                json!({"path":path,"status":status(op),"committed":false}),
            );
        }
        Ok(files.into_values().collect())
    }
    fn main_status(&self) -> Json {
        let branch = self.branch();
        let changes = self.changes("")?;
        let remote = !self.remote().is_empty();
        let ahead = if remote {
            self.count(&format!("refs/remotes/origin/{branch}..HEAD"))
        } else {
            0
        };
        Ok(
            json!({"branch":branch,"changedFiles":changes,"dirty":!changes.is_empty(),"unpushedCount":ahead,"hasRemote":remote}),
        )
    }
    fn pr(&self, branch: &str) -> Json {
        ensure!(
            !branch.starts_with('-') && !branch.is_empty(),
            "Invalid branch"
        );
        Ok(serde_json::from_str(
            &self.gh(&["pr", "view", branch, "--json", PR])?,
        )?)
    }
    fn submit_pr(&self, task: &Value) -> Json {
        let branch = string(&task["branch"]);
        if let Ok(pr) = self.pr(branch)
            && pr["state"] == "OPEN"
        {
            return Ok(pr);
        }
        let files = list(&task["changedFiles"])
            .iter()
            .map(|f| format!("- `{}`", string(&f["path"])))
            .collect::<Vec<_>>()
            .join("\n");
        let body = format!("{}\n\n{}", string(&task["note"]), files);
        self.gh(&[
            "pr",
            "create",
            "--base",
            string(&task["baseBranch"]),
            "--head",
            branch,
            "--title",
            string(&task["title"]),
            "--body",
            &body,
        ])?;
        self.pr(branch)
    }
    pub fn merged(&self, tip: &str, base: &str) -> bool {
        if tip.is_empty() || base.is_empty() {
            return false;
        }
        if self
            .git(&["merge-base", "--is-ancestor", tip, base])
            .is_ok()
        {
            return true;
        }
        let Ok(common) = self.git(&["merge-base", tip, base]) else {
            return false;
        };
        let Ok(paths) = self.raw(&[
            "diff",
            "--no-renames",
            "-z",
            "--name-only",
            &common,
            tip,
            "--",
        ]) else {
            return false;
        };
        if paths.is_empty() {
            return false;
        }
        let mut args = vec!["diff", "--quiet", base, tip, "--"];
        args.extend(paths.split_terminator('\0'));
        self.git(&args).is_ok()
    }
    fn discard(&self) -> Result<()> {
        self.assert_root()?;
        self.git(&["reset", "--hard", "HEAD"])?;
        self.git(&["clean", "-fd"])?;
        Ok(())
    }
}
fn key(g: &Git) -> String {
    hash(pathstr(g.dir))
}
fn slug(title: &str) -> String {
    let value = title
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("-")
        .to_lowercase();
    let part = value[..value.len().min(24)].trim_end_matches('-');
    if part.is_empty() {
        "note".into()
    } else {
        part.into()
    }
}
impl App {
    pub fn create_task(&self, g: &Git, title: &str) -> Json {
        g.assert_root()?;
        g.initial()?;
        let base = g.main();
        if !g.remote().is_empty() {
            let _ = g.git(&["fetch", "--prune", "origin"]);
        }
        let start = g.start(&base);
        let base_head = g.head(&start);
        let stamp = chrono::Local::now().format("%m%d-%H%M%S").to_string();
        let name = if title.trim().is_empty() {
            format!("{} {stamp}", self.tr("草稿", "Draft"))
        } else {
            title.trim().to_string()
        };
        let slug = slug(&name);
        let prefix = self.config.join("worktrees").join(key(g));
        fs::create_dir_all(&prefix)?;
        for i in 1..=99 {
            let suffix = if i == 1 {
                String::new()
            } else {
                format!("-{i}")
            };
            let suffix = format!("{stamp}-{slug}{suffix}");
            let id = format!("task-{suffix}");
            let branch = format!("task/{suffix}");
            let path = prefix.join(&id);
            if path.exists()
                || !self.state.lock()["tasks"][&id].is_null()
                || !g.head(&branch).is_empty()
            {
                continue;
            }
            g.git(&["worktree", "add", "-b", &branch, pathstr(&path), &start])?;
            let time = now();
            let task = json!({"id":id,"repoHash":key(g),"title":name,"note":"","branch":branch,"baseBranch":base,"baseHead":base_head,"owner":"user",
        "worktreePath":path.canonicalize()?,"createdAt":time,"updatedAt":time,"status":"draft","changedFiles":[]});
            self.update_state(|state| state["tasks"][&id] = task.clone())?;
            return Ok(task);
        }
        bail!("Could not allocate a draft")
    }
    pub fn tasks(&self, g: &Git, inspect: bool) -> Result<Vec<Value>> {
        let main = g.main();
        let mut rows = vec![];
        let state = self.state.lock().clone();
        for wt in g.worktrees()?.into_iter().skip(1) {
            if wt.prunable || wt.path == g.dir || !wt.path.is_dir() {
                continue;
            }
            let meta = state["tasks"].as_object().and_then(|m| {
                m.values().find(|t| {
                    t["repoHash"] == key(g) && Path::new(string(&t["worktreePath"])) == wt.path
                })
            });
            let mut task = if let Some(meta) = meta {
                meta.clone()
            } else {
                let title = if wt.branch.is_empty() {
                    name(&wt.path)
                } else {
                    &wt.branch
                };
                let managed = wt
                    .path
                    .starts_with(self.config.join("worktrees").join(key(g)));
                json!({"id":format!("wt-{}",hash(pathstr(&wt.path))),"title":title,"note":"","baseBranch":main,"createdAt":"","updatedAt":"",
             "owner":if managed{"user"}else{"external"},"status":if managed{"draft"}else{"external"}})
            };
            task["branch"] = json!(wt.branch);
            task["worktreePath"] = json!(wt.path);
            if task["owner"].is_null() {
                task["owner"] = json!("user")
            }
            if inspect {
                let local = Git::new(&wt.path, g.cancel);
                task["changedFiles"] = json!(local.changes(string(&task["baseBranch"]))?);
                if string(&task["updatedAt"]).is_empty() {
                    task["updatedAt"] = json!(local.opt(&["log", "-1", "--format=%aI"]));
                }
            } else {
                task["changedFiles"] = json!([])
            }
            let pr = &state["cachedPrs"][format!("{}:{}", key(g), wt.branch)];
            if pr.is_object() {
                task["pr"] = pr.clone()
            }
            rows.push(task);
        }
        rows.sort_by(|a, b| {
            string(&b["owner"])
                .cmp(string(&a["owner"]))
                .then_with(|| string(&b["updatedAt"]).cmp(string(&a["updatedAt"])))
        });
        Ok(rows)
    }
    fn task(&self, g: &Git, id: &str) -> Json {
        self.tasks(g, true)?
            .into_iter()
            .find(|t| t["id"] == id)
            .context("Draft no longer exists")
    }
    fn submit(&self, g: &Git, id: &str, title: &str, note: &str) -> Json {
        let mut task = self.task(g, id)?;
        ensure!(task["owner"] == "user", "External worktrees are read-only");
        let path = PathBuf::from(string(&task["worktreePath"]));
        ensure!(!self.agents.active(&path), "Agent still running");
        let local = Git::new(&path, g.cancel);
        local.assert_root()?;
        ensure!(
            local.primary()? == g.primary()? && local.branch() == task["branch"],
            "Draft checkout changed"
        );
        if self
            .config
            .join("demo-vault")
            .canonicalize()
            .is_ok_and(|d| d == g.dir)
        {
            ensure!(
                local.git(&["remote"])?.is_empty(),
                "Demo submissions must stay local"
            );
        }
        if !title.trim().is_empty() {
            task["title"] = json!(title.trim())
        }
        task["note"] = json!(note.trim());
        let message = format!("docs: {}\n\n{}", string(&task["title"]), note.trim());
        let committed = local.commit(&message, false)?;
        task["changedFiles"] = json!(local.changes(string(&task["baseBranch"]))?);
        let mut pushed = false;
        let mut warning = String::new();
        if !g.remote().is_empty() {
            let result = local.push(string(&task["branch"])).and_then(|_| {
                pushed = true;
                local.submit_pr(&task)
            });
            match result {
                Ok(pr) => task["pr"] = pr,
                Err(e) => warning = e.to_string(),
            }
        } else {
            warning = self
                .tr(
                    "本地仓库，已生成合并指令。",
                    "Local repository. Merge instructions are ready.",
                )
                .into();
        }
        task["status"] = json!("submitted");
        task["updatedAt"] = json!(now());
        self.update_state(|state| state["tasks"][id] = task.clone())?;
        let mut result = json!({"task":task,"committed":committed,"pushed":pushed,"warning":warning,"hasRemotePr":task["pr"].is_object(),"prompt":self.merge_prompt(&task,g.dir)});
        if task["pr"].is_object() {
            result["pr"] = task["pr"].clone();
        }
        Ok(result)
    }
    fn reconcile(&self, g: &Git) -> Json {
        let mut tasks = self.tasks(g, true)?;
        for task in &mut tasks {
            if task["status"] != "submitted" {
                continue;
            }
            let id = string(&task["id"]).to_owned();
            if task["pr"].is_object()
                && let Ok(pr) = g.pr(string(&task["branch"]))
            {
                task["status"] = json!(match string(&pr["state"]) {
                    "MERGED" => "merged",
                    "CLOSED" => "closed",
                    _ => "submitted",
                });
                task["pr"] = pr;
            }
            let tip = g.head(string(&task["branch"]));
            let base = g.head(string(&task["baseBranch"]));
            if task["baseHead"] != tip && g.merged(&tip, &base) {
                task["status"] = json!("merged")
            }
            self.update_state(|s| s["tasks"][&id] = task.clone())?;
        }
        Ok(Value::Array(tasks))
    }
    fn overview(&self, g: &Git, refresh: bool) -> Json {
        let main = g.main();
        let remote = !g.remote().is_empty();
        let gh = binary("gh").is_some();
        let mut synced = false;
        let mut error = String::new();
        if remote && gh && refresh {
            let rows = g
                .gh(&[
                    "pr", "list", "--state", "all", "--limit", "200", "--json", PR,
                ])
                .and_then(|text| Ok(serde_json::from_str::<Vec<Value>>(&text)?));
            match rows {
                Ok(rows) => {
                    self.update_state(|state| {
                        let mut seen = std::collections::HashSet::new();
                        for row in rows {
                            let branch = string(&row["headRefName"]);
                            let k = format!("{}:{branch}", key(g));
                            if seen.insert(k.clone()) || row["state"] == "OPEN" {
                                state["cachedPrs"][k] = row;
                            }
                        }
                    })?;
                    synced = true;
                }
                Err(e) => error = e.to_string(),
            }
        }
        let mut tasks: HashMap<_, _> = self
            .tasks(g, true)?
            .into_iter()
            .map(|task| (string(&task["worktreePath"]).to_owned(), task))
            .collect();
        let mut items = vec![];
        for wt in g.worktrees()?.into_iter().skip(1) {
            check(g.cancel)?;
            let mut item=tasks.remove(pathstr(&wt.path)).unwrap_or_else(||json!({"id":format!("wt-{}",hash(pathstr(&wt.path))),"title":name(&wt.path),"note":"","worktreePath":wt.path,"branch":wt.branch,
            "baseBranch":main,"owner":"external","changedFiles":[]}));
            let base = g.head(&g.start(string(&item["baseBranch"])));
            let ahead = g.count(&format!("{base}..{}", wt.head));
            let behind = g.count(&format!("{}..{base}", wt.head));
            let upstream = g.head(&format!("refs/remotes/origin/{}", wt.branch));
            let unpushed = if upstream.is_empty() {
                ahead
            } else {
                g.count(&format!("{upstream}..{}", wt.head))
            };
            let edited = list(&item["changedFiles"]);
            let changes = edited.iter().filter(|f| !flag(&f["committed"])).count();
            let committed = edited.len() - changes;
            let merged = !base.is_empty()
                && item["baseHead"] != wt.head
                && (wt.head != base || item["baseHead"].is_string())
                && g.merged(&wt.head, &base);
            let dirty = changes > 0;
            let mut flags = json!({"isManaged":item["owner"]=="user","isDirty":dirty,"isDetached":wt.detached,"isLocked":wt.locked,"isPrunable":wt.prunable,
          "commitsAhead":ahead,"commitsBehind":behind,"uncommittedCount":changes,"committedFileCount":committed,"hasRemoteBranch":!upstream.is_empty(),
          "unpushedCommits":unpushed,"isMergedLocally":merged,"lastCommitSha":wt.head,"lastActivityAt":item["updatedAt"],
          "lastCommitMessage":g.opt(&["log","-1","--format=%s",&wt.head])});
            item.as_object_mut()
                .unwrap()
                .append(flags.as_object_mut().unwrap());
            self.lifecycle(&mut item, remote);
            items.push(item)
        }
        items.sort_by(|a, b| string(&b["lastActivityAt"]).cmp(string(&a["lastActivityAt"])));
        Ok(
            json!({"repoPath":g.dir,"defaultBranch":main,"hasRemote":remote,"ghAvailable":gh,"remoteSynced":synced,"remoteError":error,"syncedAt":now(),"items":items}),
        )
    }
    fn lifecycle(&self, item: &mut Value, remote: bool) {
        let pr = &item["pr"];
        let state = string(&pr["state"]);
        let dirty = flag(&item["isDirty"]);
        let locked = flag(&item["isLocked"]);
        let ahead = item["commitsAhead"].as_u64().unwrap_or(0) > 0;
        let merged =
            flag(&item["isMergedLocally"]) || state == "MERGED" || item["status"] == "merged";
        let unpublished = remote
            && !flag(&item["isMergedLocally"])
            && item["unpushedCommits"].as_u64().unwrap_or(0) > 0;
        let clean = (flag(&item["isPrunable"]) || merged || state == "CLOSED")
            && !locked
            && !dirty
            && !unpublished;
        let (stage, percent, label, index) = if clean {
            (
                "cleanable",
                100,
                self.tr("可清理", "Ready for cleanup"),
                if remote { 4 } else { 3 },
            )
        } else if merged || flag(&item["isPrunable"]) {
            (
                "merged",
                85,
                self.tr("已合并，保留本地工作树", "Merged, local changes retained"),
                3,
            )
        } else if state == "CLOSED" {
            ("edited", 55, self.tr("已关闭", "Closed"), 1)
        } else if state == "OPEN" {
            let score = if flag(&pr["isDraft"]) {
                60
            } else if pr["reviewDecision"] == "APPROVED" {
                74
            } else {
                65
            };
            ("pr_open", score, self.tr("审核中", "In review"), 2)
        } else if dirty || ahead {
            let committed = ahead && !dirty;
            let value = if !remote && committed {
                60
            } else if remote && flag(&item["hasRemoteBranch"]) {
                if item["unpushedCommits"] == 0 && !dirty {
                    52
                } else {
                    46
                }
            } else {
                40
            };
            (
                "edited",
                value,
                if committed {
                    self.tr("已提交", "Committed")
                } else {
                    self.tr("已编辑", "Edited")
                },
                if committed && !remote { 2 } else { 1 },
            )
        } else {
            ("created", 20, self.tr("已创建", "Created"), 0)
        };
        let mut steps = vec![
            ("created", "已创建", "Created"),
            ("edited", "已编辑", "Edited"),
        ];
        if remote {
            steps.extend([
                ("pr", "已创建 PR", "PR opened"),
                ("merged", "已合并", "Merged"),
                ("cleanable", "可清理", "Removable"),
            ]);
        } else {
            steps.extend([
                ("committed", "已提交", "Committed"),
                ("cleanable", "已合并 / 可清理", "Merged / removable"),
            ]);
        }
        let conflict =
            pr["mergeable"] == "CONFLICTING" || pr["reviewDecision"] == "CHANGES_REQUESTED";
        let rows:Vec<_>=steps.iter().enumerate().map(|(i,(key,zh,en))|{
       let state=if i==index && (conflict || (merged&&!clean)){"warning"}else if i<index{"done"}else if i==index{"active"}else{"pending"};
       json!({"key":key,"state":state,"label":self.tr(zh,en),"detail":if i==index{label}else{""}})
    }).collect();
        let mut warnings = vec![];
        if dirty {
            warnings.push(self.tr("未提交的更改", "Uncommitted changes"))
        }
        if unpublished {
            warnings.push(self.tr("有尚未推送的提交", "There are unpushed commits"))
        }
        if locked {
            warnings.push(self.tr("已锁定", "Locked"))
        }
        if conflict {
            warnings.push(self.tr(
                "请检查 PR 冲突或审核意见",
                "Check conflicts or review feedback",
            ))
        }
        item["stage"] = json!(stage);
        item["progressPercent"] = json!(percent);
        item["statusSummary"] = json!(label);
        item["steps"] = json!(rows);
        item["warnings"] = json!(warnings);
        item["canCleanSafely"] = json!(clean);
        item["cleanBlockReason"] = json!(if clean {
            ""
        } else {
            warnings.first().copied().unwrap_or(label)
        });
        if clean {
            item["cleanReason"] = json!(label)
        }
    }
    pub(crate) fn cleanup_task(
        &self,
        g: &Git,
        path: &str,
        branch: &str,
        allow: bool,
        delete: bool,
        force: bool,
    ) -> Result<()> {
        let full = PathBuf::from(path);
        let canonical = full.canonicalize().unwrap_or(full);
        let primary = g.primary()?;
        ensure!(
            canonical != primary && canonical != g.dir && !self.agents.active(&canonical),
            "Active worktree cannot be removed"
        );
        let wt = g
            .worktrees()?
            .into_iter()
            .skip(1)
            .find(|w| w.path == canonical)
            .context("Unregistered worktree")?;
        ensure!(
            !wt.locked && wt.branch == branch,
            "Worktree is locked or branch changed"
        );
        let managed = canonical.starts_with(self.config.join("worktrees").join(key(g)));
        ensure!(managed || allow, "External worktree needs confirmation");
        let expected = g.head(&format!("refs/heads/{branch}"));
        if !wt.prunable && !force {
            ensure!(
                !Git::new(&canonical, g.cancel).dirty()?,
                "Uncommitted files would be lost"
            );
        }
        // Target this registration only. A global prune also removes other
        // missing worktrees which the caller never selected.
        {
            let mut args = vec!["worktree", "remove"];
            if force || wt.prunable {
                args.push("--force")
            }
            args.extend(["--", pathstr(&canonical)]);
            g.git(&args)?;
        }
        if delete && !wt.detached && !branch.is_empty() && !expected.is_empty() {
            ensure!(
                g.head(&format!("refs/heads/{branch}")) == expected,
                "Branch changed during cleanup"
            );
            g.git(&["branch", "-D", "--", branch])?;
        }
        self.update_state(|s| {
            if let Some(tasks) = s["tasks"].as_object_mut() {
                tasks.retain(|_, t| Path::new(string(&t["worktreePath"])) != canonical)
            }
            if let Some(pr) = s["cachedPrs"].as_object_mut() {
                pr.remove(&format!("{}:{branch}", key(g)));
            }
        })
    }
    fn move_changes(&self, g: &Git, title: &str) -> Json {
        // Snapshot the exact paths before creating the draft. Do not reset unrelated
        // edits that arrive meanwhile or silently overwrite a different base.
        let _guard = self.files.lock();
        let changes = g.changes("")?;
        ensure!(!changes.is_empty(), "No changes");
        let snapshot = || -> Result<Vec<_>> {
            changes
                .iter()
                .map(|item| {
                    let path = string(&item["path"]);
                    let p = inside(g.dir, path, true)?;
                    let data = if item["status"] == "deleted" {
                        None
                    } else {
                        ensure!(p.is_file(), "Not a normal file");
                        Some((fs::read(&p)?, p.metadata()?.permissions()))
                    };
                    Ok((path.to_owned(), data))
                })
                .collect()
        };
        let before = snapshot()?;
        let task = self.create_task(g, title)?;
        let dest = Path::new(string(&task["worktreePath"]));
        for (rel, content) in &before {
            let p = inside(dest, rel, true)?;
            if let Some((data, perms)) = content {
                atomic(&p, data)?;
                fs::set_permissions(&p, perms.clone())?;
            } else if p.is_file() {
                fs::remove_file(p)?;
            }
        }
        ensure!(
            before == snapshot()?,
            "Files changed while moving edits, originals preserved"
        );
        for (rel, _) in &before {
            if g.git(&["cat-file", "-e", &format!("HEAD:{rel}")]).is_ok() {
                g.git(&[
                    "restore",
                    "--source=HEAD",
                    "--staged",
                    "--worktree",
                    "--",
                    rel,
                ])?;
            } else {
                g.git(&["rm", "--cached", "--ignore-unmatch", "--", rel])?;
                fs::remove_file(inside(g.dir, rel, false)?)?;
            }
        }
        self.task(g, string(&task["id"]))
    }
    pub fn revisions(&self, op: Method, a: &[Value], cancel: &Cancel) -> Json {
        use Method::*;
        let s = |i: usize| string(&a[i]);
        let dir = Path::new(s(0)).canonicalize()?;
        let g = Git::new(&dir, cancel);
        if matches!(op, ListTasks | ReconcileTasks) && !dir.join(".git").exists() {
            return Ok(json!([]));
        }
        g.assert_root()?;
        let _lock = (!matches!(
            op,
            ListTasks | GetWorktreeStatuses | GetMainBranchStatus | GenerateMergePrompt
        ))
        .then(|| self.mutations.lock());
        match op {
            GetMainBranchStatus => g.main_status(),
            CommitMain => {
                let committed = g.commit(s(1), false)?;
                ensure!(committed || flag(&a[2]), "No changes");
                let push = flag(&a[2]) && !g.remote().is_empty();
                let error = if push {
                    g.push(&g.branch()).err().map(|e| e.to_string())
                } else {
                    None
                };
                Ok(
                    json!({"committed":committed,"pushed":push&&error.is_none(),"pushError":error.unwrap_or_default(),"status":g.main_status()?}),
                )
            }
            DiscardMainChanges => {
                ensure!(!self.agents.active(&dir), "An agent is running");
                g.discard()?;
                g.main_status()
            }
            MoveMainChangesToDraft => self.move_changes(&g, s(1)),
            ListTasks => Ok(json!(self.tasks(&g, true)?)),
            CreateTask => self.create_task(&g, s(1)),
            SubmitTask => self.submit(&g, s(1), s(2), s(3)),
            GenerateMergePrompt => Ok(json!(self.merge_prompt(&self.task(&g, s(1))?, &dir))),
            ReconcileTasks => self.reconcile(&g),
            GetWorktreeStatuses => self.overview(&g, flag(&a[1])),
            DiscardTask => {
                let t = self.task(&g, s(1))?;
                ensure!(t["owner"] == "user", "Cannot discard an outside worktree");
                self.cleanup_task(
                    &g,
                    string(&t["worktreePath"]),
                    string(&t["branch"]),
                    false,
                    true,
                    true,
                )?;
                Ok(Value::Null)
            }
            CleanupWorktree => {
                self.cleanup_task(&g, s(1), s(2), flag(&a[3]), flag(&a[4]), flag(&a[5]))?;
                Ok(Value::Null)
            }
            CleanupWorktreesBatch => {
                let mut results = vec![];
                let mut ok = 0;
                for t in list(&a[1]) {
                    let result = self.cleanup_task(
                        &g,
                        string(&t["worktreePath"]),
                        string(&t["branch"]),
                        flag(&t["allowExternal"]),
                        flag(&t["deleteBranch"]),
                        flag(&t["force"]),
                    );
                    if result.is_ok() {
                        ok += 1;
                    }
                    results.push(json!({"worktreePath":t["worktreePath"],"branch":t["branch"],"success":result.is_ok(),"error":result.err().map(|e|e.to_string()).unwrap_or_default()}))
                }
                Ok(json!({"cleanedCount":ok,"failedCount":results.len()-ok,"results":results}))
            }
            _ => unreachable!(),
        }
    }
}
