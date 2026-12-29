use crate::{document::hidden, service::*};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    env, fs,
    os::unix::{fs::PermissionsExt, process::CommandExt},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

pub fn home() -> PathBuf {
    PathBuf::from(env::var_os("HOME").expect("HOME missing"))
}
fn paths() -> Vec<PathBuf> {
    let home = home();
    let mut dirs: Vec<_> = env::split_paths(&env::var_os("PATH").unwrap_or_default())
        .filter(|p| p.is_absolute())
        .collect();
    dirs.extend([
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
        home.join(".bun/bin"),
        home.join(".local/bin"),
        home.join("go/bin"),
        PathBuf::from("/usr/bin"),
        PathBuf::from("/bin"),
    ]);
    if let Ok(nodes) = fs::read_dir(home.join(".nvm/versions/node"))
        && let Some(node) = nodes.flatten().map(|e| e.path()).max()
    {
        dirs.push(node.join("bin"))
    }
    dirs
}
pub fn binary(tool: &str) -> Option<PathBuf> {
    if tool.contains('/') {
        return None;
    }
    paths().into_iter().map(|d| d.join(tool)).find(|p| {
        p.is_file()
            && p.metadata()
                .is_ok_and(|m| m.permissions().mode() & 0o111 != 0)
    })
}
pub fn command(tool: &str) -> Result<Command> {
    let mut c = Command::new(binary(tool).with_context(|| format!("{tool} not installed"))?);
    // A terminal launch from a Git hook may inherit another repository.
    for key in [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_COMMON_DIR",
        "GIT_INDEX_FILE",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    ] {
        c.env_remove(key);
    }
    #[cfg(test)]
    c.env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_ALLOW_PROTOCOL", "file");
    c.env("PATH", env::join_paths(paths())?)
        .stdin(Stdio::null())
        .process_group(0);
    Ok(c)
}
pub fn kill_group(pid: u32) {
    // Each command has its own process group. Never signal our own group.
    if pid > 1 {
        unsafe {
            libc::kill(-(pid as i32), libc::SIGKILL);
        }
    }
}
pub fn run(mut c: Command, cancel: &Cancel, timeout: u64, allow_diff: bool) -> Result<Vec<u8>> {
    check(cancel)?;
    let mut child = c.stdout(Stdio::piped()).stderr(Stdio::piped()).spawn()?;
    let mut out = child.stdout.take().unwrap();
    let mut err = child.stderr.take().unwrap();
    let start = Instant::now();
    thread::scope(|scope| {
        let read = |mut stream: &mut dyn std::io::Read| -> Result<Vec<u8>> {
            let mut bytes = Vec::new();
            std::io::copy(&mut stream, &mut bytes)?;
            Ok(bytes)
        };
        let stdout = scope.spawn(move || read(&mut out));
        let stderr = scope.spawn(move || read(&mut err));
        let mut tick = 1;
        let status = loop {
            if let Some(s) = child.try_wait()? {
                break s;
            }
            if check(cancel).is_err() || start.elapsed() > Duration::from_secs(timeout) {
                kill_group(child.id());
                let _ = child.wait();
                check(cancel)?;
                bail!("Command timed out");
            }
            thread::sleep(Duration::from_millis(tick));
            tick = (tick * 2).min(12);
        };
        let data = stdout.join().unwrap()?;
        let error = stderr.join().unwrap()?;
        if !status.success() && !(allow_diff && status.code() == Some(1) && !data.is_empty()) {
            let reason = String::from_utf8_lossy(&error);
            if reason.trim().is_empty() {
                bail!("Command failed ({status})")
            }
            bail!("{}", reason.trim())
        }
        Ok(data)
    })
}
pub fn tool(
    name: &str,
    args: &[&str],
    dir: &Path,
    cancel: &Cancel,
    timeout: u64,
) -> Result<String> {
    let mut cmd = command(name)?;
    cmd.current_dir(dir)
        .args(args)
        .env("GH_PROMPT_DISABLED", "1")
        .env("GIT_TERMINAL_PROMPT", "0");
    Ok(String::from_utf8_lossy(&run(cmd, cancel, timeout, false)?)
        .trim()
        .to_owned())
}
pub struct Git<'a> {
    pub dir: &'a Path,
    pub cancel: &'a Cancel,
}
impl<'a> Git<'a> {
    pub fn new(dir: &'a Path, cancel: &'a Cancel) -> Self {
        Self { dir, cancel }
    }
    pub fn bytes(&self, args: &[&str], allow_diff: bool) -> Result<Vec<u8>> {
        let mut cmd = command("git")?;
        cmd.current_dir(self.dir)
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_OPTIONAL_LOCKS", "0")
            .args([
                "--literal-pathspecs",
                "-c",
                "core.quotepath=false",
                "-c",
                "log.showSignature=false",
                "-c",
                "color.ui=false",
            ])
            .args(args);
        run(
            cmd,
            self.cancel,
            if args.first() == Some(&"fetch") {
                12
            } else {
                45
            },
            allow_diff,
        )
    }
    pub fn raw(&self, args: &[&str]) -> Result<String> {
        Ok(String::from_utf8_lossy(&self.bytes(args, false)?).into_owned())
    }
    pub fn git(&self, args: &[&str]) -> Result<String> {
        Ok(self.raw(args)?.trim_end_matches(['\n', '\r']).to_owned())
    }
    pub fn opt(&self, args: &[&str]) -> String {
        self.git(args).unwrap_or_default()
    }
    pub fn gh(&self, args: &[&str]) -> Result<String> {
        tool("gh", args, self.dir, self.cancel, 45)
    }
    pub fn root(&self) -> Result<PathBuf> {
        Ok(PathBuf::from(self.git(&["rev-parse", "--show-toplevel"])?).canonicalize()?)
    }
    pub fn primary(&self) -> Result<PathBuf> {
        let dir = PathBuf::from(self.git(&[
            "rev-parse",
            "--path-format=absolute",
            "--git-common-dir",
        ])?);
        if name(&dir) == ".git" {
            Ok(dir.parent().context("Missing checkout")?.canonicalize()?)
        } else {
            self.root()
        }
    }
    pub fn assert_root(&self) -> Result<()> {
        ensure!(
            self.root()? == self.dir.canonicalize()?,
            "Not a Git worktree root"
        );
        Ok(())
    }
    pub fn branch(&self) -> String {
        self.opt(&["branch", "--show-current"])
    }
    pub fn head(&self, reference: &str) -> String {
        if reference.is_empty() || reference.starts_with('-') {
            return String::new();
        }
        self.opt(&[
            "rev-parse",
            "--verify",
            "--quiet",
            "--end-of-options",
            &format!("{reference}^{{commit}}"),
        ])
    }
    pub fn main(&self) -> String {
        if let Some(b) = self
            .opt(&["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])
            .strip_prefix("origin/")
        {
            return b.to_owned();
        }
        for b in ["main", "master"] {
            if !self.head(b).is_empty() || !self.head(&format!("origin/{b}")).is_empty() {
                return b.into();
            }
        }
        let b = self.branch();
        if b.is_empty() { "main".into() } else { b }
    }
    pub fn start(&self, b: &str) -> String {
        for r in [
            format!("refs/remotes/origin/{b}"),
            format!("refs/heads/{b}"),
        ] {
            if !self.head(&r).is_empty() {
                return r;
            }
        }
        "HEAD".into()
    }
    pub fn remote(&self) -> String {
        self.opt(&["remote", "get-url", "origin"])
    }
    pub fn dirty(&self) -> Result<bool> {
        Ok(!self.git(&["status", "--porcelain"])?.is_empty())
    }
    pub fn identity(&self) -> Result<()> {
        for (k, v) in [
            ("user.name", "Iris User"),
            ("user.email", "user@iris.local"),
        ] {
            if self.opt(&["config", "--get", k]).is_empty() {
                self.git(&["config", "--local", k, v])?;
            }
        }
        Ok(())
    }
    pub fn commit(&self, message: &str, initial: bool) -> Result<bool> {
        if !initial && !self.dirty()? {
            return Ok(false);
        }
        ensure!(!message.trim().is_empty(), "A commit message is required");
        self.identity()?;
        self.git(&["add", "-A"])?;
        self.git(&["commit", "--allow-empty", "-m", message])?;
        Ok(true)
    }
    pub fn initial(&self) -> Result<()> {
        if self.head("HEAD").is_empty() {
            self.commit("chore: initialize workspace", true)?;
        }
        Ok(())
    }
    pub fn push(&self, branch: &str) -> Result<()> {
        ensure!(
            !branch.is_empty() && !branch.starts_with('-'),
            "Invalid branch"
        );
        self.git(&["push", "-u", "origin", branch])?;
        Ok(())
    }
    pub fn diff(&self, base: &str, file: &str) -> Result<String> {
        if !file.is_empty() {
            crate::document::relative(file)?;
        }
        let mut args = vec![
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--src-prefix=a/",
            "--dst-prefix=b/",
        ];
        let commit = self.head(base);
        if !commit.is_empty() {
            args.push(&commit)
        }
        args.push("--");
        if !file.is_empty() {
            args.push(file)
        }
        let diff = self.raw(&args)?;
        if diff.is_empty()
            && !file.is_empty()
            && !self
                .git(&["ls-files", "--others", "--exclude-standard", "--", file])?
                .is_empty()
        {
            let data = self.bytes(
                &[
                    "diff",
                    "--no-index",
                    "--no-ext-diff",
                    "--no-textconv",
                    "--",
                    "/dev/null",
                    file,
                ],
                true,
            )?;
            return Ok(String::from_utf8_lossy(&data).into_owned());
        }
        Ok(diff)
    }
    pub fn count(&self, range: &str) -> usize {
        self.opt(&["rev-list", "--count", range])
            .parse()
            .unwrap_or_default()
    }
}
impl App {
    pub fn environment(&self, op: Method, cancel: &Cancel) -> Json {
        let tool_status = |name: &str, enabled: bool, args: &[&str]| {
            let path = enabled.then(|| binary(name)).flatten();
            let ver = if path.is_some() && !args.is_empty() {
                tool(name, args, &home(), cancel, 4).unwrap_or_default()
            } else {
                String::new()
            };
            json!({"available":path.is_some(),"path":path.unwrap_or_default(),"version":ver.lines().next().unwrap_or_default()})
        };
        if op == Method::CheckProviders {
            let enabled = self.plugins.lock().providers.clone();
            let mut data = json!({});
            for name in ["agy", "claude", "codex", "gemini"] {
                data[name] = tool_status(name, enabled.iter().any(|id| id == name), &[])
            }
            return Ok(data);
        }
        let gh = tool_status("gh", true, &["--version"]);
        let user = if flag(&gh["available"]) {
            tool("gh", &["api", "user", "--jq", ".login"], &home(), cancel, 4).unwrap_or_default()
        } else {
            String::new()
        };
        let auth = !user.is_empty()
            || flag(&gh["available"])
                && tool("gh", &["auth", "status"], &home(), cancel, 3).is_ok();
        Ok(
            json!({"git":tool_status("git",true,&["--version"]),"gh":gh,"ghAuth":auth,"ghUser":user}),
        )
    }
    pub fn workspace(&self, op: Method, a: &[Value], cancel: &Cancel) -> Json {
        use Method::*;
        let mut dir = if op == CreateDemoRepo {
            self.config.join("demo-vault")
        } else {
            PathBuf::from(string(&a[0]))
        };
        if op == ResolveExternalOpenTarget {
            return self.external_target(&dir, string(&a[1]), string(&a[2]), cancel);
        }
        let _lock = self.mutations.lock();
        if op == CreateDemoRepo {
            ensure!(
                !self.config.is_symlink() && !dir.is_symlink() && !dir.join(".git").is_symlink(),
                "Unsafe demo location"
            );
            fs::create_dir_all(&dir)?;
            let g = Git::new(&dir, cancel);
            if !dir.join(".git").exists() {
                ensure!(
                    fs::read_dir(&dir)?.next().is_none(),
                    "Demo folder is already in use"
                );
                g.git(&["init", "-b", "main"])?;
            }
            // Never adopt a parent checkout, worktree, or pre-existing remote.
            ensure!(
                dir.join(".git").is_dir()
                    && g.root()? == dir.canonicalize()?
                    && g.git(&["remote"])?.is_empty(),
                "The demo must be a standalone local repository"
            );
            if g.head("HEAD").is_empty() {
                g.git(&["config", "user.name", "Iris User"])?;
                g.git(&["config", "user.email", "user@iris.local"])?;
                let samples: Value = serde_json::from_str(include_str!("demo.json"))?;
                for (rel, text) in samples[self.tr("zh-CN", "en")].as_object().unwrap() {
                    let file = crate::document::inside(&dir, rel, true)?;
                    if !file.exists() {
                        atomic(&file, string(text).as_bytes())?;
                    }
                }
                g.initial()?;
            }
        }
        dir = dir.canonicalize()?;
        ensure!(dir.is_dir(), "Invalid folder");
        let g = Git::new(&dir, cancel);
        if op == InitRepo {
            if g.root().is_err() {
                g.git(&["init", "-b", "main"])?;
            }
            g.assert_root()?;
            g.initial()?;
        }
        let root = g.root().ok();
        check(cancel)?;
        if op == CreateDemoRepo {
            ensure!(
                root.as_ref() == Some(&dir) && g.remote().is_empty(),
                "Expected isolated demo repository"
            );
        }
        let is_git = root.is_some();
        let dir = root.unwrap_or(dir);
        let g = Git::new(&dir, cancel);
        let branch = if is_git { g.main() } else { String::new() };
        let remote = if is_git { g.remote() } else { String::new() };
        let dirty = is_git && g.dirty()?;
        let message = if !is_git {
            self.tr("本地文件夹", "Local folder")
        } else if remote.is_empty() {
            self.tr("本地知识库已打开", "Local workspace opened")
        } else {
            self.tr("正在后台同步远程仓库…", "Syncing remote in the background…")
        };
        let mut sync = json!({"syncedAt":now(),"message":message,"updated":false,"fetched":false,"failed":false,"mainDirty":dirty});
        if op == SyncRepo && !remote.is_empty() {
            let result = (|| -> Result<&str> {
                g.git(&["fetch", "--prune", "origin"])?;
                sync["fetched"] = json!(true);
                let _files = self.files.lock();
                if dirty || g.dirty()? || g.branch() != branch {
                    return Ok(self.tr(
                        "已获取远端更新，保留本地更改",
                        "Fetched updates, kept local changes",
                    ));
                }
                let before = g.head("HEAD");
                g.git(&[
                    "merge",
                    "--ff-only",
                    &format!("refs/remotes/origin/{branch}"),
                ])?;
                sync["updated"] = json!(before != g.head("HEAD"));
                Ok(self.tr("同步完成", "Up to date"))
            })();
            match result {
                Ok(message) => sync["message"] = json!(message),
                Err(e) => {
                    sync["failed"] = json!(true);
                    sync["message"] = json!(e.to_string());
                }
            }
        }
        let info = json!({"path":dir,"name":name(&dir),"repoHash":hash(pathstr(&dir)),"isGitRepo":is_git,"defaultBranch":branch,
        "remoteUrl":remote,"hasRemote":!remote.is_empty(),"mainDirty":dirty,"lastSync":sync});
        self.update_state(|state| {
            let mut recent = vec![json!({"path":dir,"name":name(&dir),"openedAt":now()})];
            recent.extend(
                list(&state["recentRepos"])
                    .iter()
                    .filter(|p| p["path"] != info["path"])
                    .take(7)
                    .cloned(),
            );
            state["recentRepos"] = Value::Array(recent)
        })?;
        Ok(info)
    }
    fn external_target(&self, path: &Path, repo: &str, root: &str, cancel: &Cancel) -> Json {
        let p = path.canonicalize()?;
        let parent = p.parent().unwrap_or(&p);
        let mut target =
            json!({"kind":"preview","path":p,"name":name(&p),"dir":parent,"isDir":p.is_dir()});
        if p.is_dir() {
            target["kind"] = json!("repo");
            target["repoPath"] = json!(p);
            return Ok(target);
        }
        let mut dirs = vec![("active", root.to_string()), ("main", repo.to_string())];
        let mut recent: Vec<_> = list(&self.state.lock()["recentRepos"])
            .iter()
            .map(|r| ("repo", string(&r["path"]).to_string()))
            .collect();
        recent.sort_by_key(|(_, d)| std::cmp::Reverse(d.len()));
        dirs.extend(recent);
        let mut route = |kind: &str, dir: &Path| -> bool {
            if let Ok(rel) = p.strip_prefix(dir)
                && !rel
                    .components()
                    .any(|c| hidden(c.as_os_str().to_str().unwrap_or("")))
            {
                target["kind"] = json!(kind);
                target["repoPath"] = if kind == "active" {
                    json!(repo)
                } else {
                    json!(dir)
                };
                target["relPath"] = json!(rel);
                return true;
            }
            false
        };
        for (kind, d) in dirs {
            if !d.is_empty()
                && let Ok(dir) = fs::canonicalize(d)
                && route(kind, &dir)
            {
                return Ok(target);
            }
        }
        if let Ok(dir) = Git::new(parent, cancel).root()
            && dir != home().canonicalize().unwrap_or_else(|_| home())
        {
            route("repo", &dir);
        }
        Ok(target)
    }
}
