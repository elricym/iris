use super::{App, Cancel, Git, Json, Value, json, safe_id};
use crate::{
    git::{home, tool},
    service::*,
};
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::{BufRead, BufReader, Seek, SeekFrom},
    path::{Path, PathBuf},
};

fn sql(db: &Path, query: &str, cancel: &Cancel) -> Vec<Value> {
    if !db.is_file() {
        return vec![];
    }
    tool(
        "sqlite3",
        &["-readonly", "-json", pathstr(db), query],
        &home(),
        cancel,
        6,
    )
    .ok()
    .and_then(|s| serde_json::from_str(&s).ok())
    .unwrap_or_default()
}
fn text(v: &Value) -> String {
    if let Some(s) = v.as_str() {
        return s.into();
    }
    list(v)
        .iter()
        .filter(|p| matches!(string(&p["type"]), "text" | "input_text" | "output_text"))
        .map(|p| string(&p["text"]))
        .collect::<Vec<_>>()
        .join("\n")
}
fn messages_in(path: &Path, tail: bool) -> anyhow::Result<impl Iterator<Item = Value>> {
    let mut f = fs::File::open(path)?;
    let len = f.metadata()?.len();
    if tail && len > 8 << 20 {
        f.seek(SeekFrom::End(-(8 << 20)))?;
    }
    Ok(BufReader::new(f)
        .lines()
        .map_while(Result::ok)
        .filter_map(|s| serde_json::from_str::<Value>(&s).ok()))
}
pub fn messages(path: &Path, agent: &str, limit: usize) -> Json {
    let mut rows = vec![];
    for row in messages_in(path, true)? {
        let (role, mut body) = match agent {
            "codex" if row["type"] == "response_item" && row["payload"]["type"] == "message" => (
                string(&row["payload"]["role"]),
                text(&row["payload"]["content"]),
            ),
            "claude" if !flag(&row["isSidechain"]) && !flag(&row["isMeta"]) => {
                (string(&row["type"]), text(&row["message"]["content"]))
            }
            "agy" if row["type"] == "USER_INPUT" => ("user", text(&row["content"])),
            "agy" if row["type"] == "PLANNER_RESPONSE" => (
                "assistant",
                if row["content"].is_string() {
                    text(&row["content"])
                } else {
                    text(&row["response"])
                },
            ),
            _ => continue,
        };
        if !matches!(role, "user" | "assistant") || body.trim().is_empty() {
            continue;
        }
        if role == "user" {
            if let Some((_, request)) = body.split_once("<USER_REQUEST>") {
                body = request
                    .split("</USER_REQUEST>")
                    .next()
                    .unwrap_or_default()
                    .into();
            }
            if body.starts_with("<environment_context>")
                || body.starts_with("# AGENTS.md")
                || body.starts_with("<local-command-")
            {
                continue;
            }
        }
        let time = row["timestamp"]
            .as_str()
            .or_else(|| row["created_at"].as_str())
            .unwrap_or("");
        rows.push(json!({"id":format!("{agent}-{}",rows.len()),"role":role,"content":body.chars().take(6000).collect::<String>(),"timestamp":time}));
    }
    let n = rows.len().saturating_sub(limit);
    Ok(Value::Array(rows.split_off(n)))
}
fn latest(root: &Path, ext: &str) -> Vec<PathBuf> {
    let mut files: Vec<_> = walkdir::WalkDir::new(root)
        .max_depth(5)
        .into_iter()
        .flatten()
        .filter(|e| e.file_type().is_file() && e.path().extension().is_some_and(|v| v == ext))
        .map(|e| e.into_path())
        .collect();
    files.sort_by_cached_key(|p| std::cmp::Reverse(p.metadata().and_then(|m| m.modified()).ok()));
    files.truncate(400);
    files
}
impl App {
    pub(super) fn discover(&self, dir: &Path, cancel: &Cancel) -> Json {
        let enabled = self.plugins.lock().providers.clone();
        if enabled.is_empty() {
            return Ok(json!([]));
        }
        let root = dir.canonicalize()?;
        let tasks = self
            .tasks(&Git::new(&root, cancel), false)
            .unwrap_or_default();
        let mut rows = vec![];
        let mut found = HashMap::new();
        let mut add = |agent: &str,
                       id: &str,
                       cwd: &str,
                       title: &str,
                       preview: &str,
                       updated: String,
                       path: PathBuf,
                       running: bool| {
            if !safe_id(id) || cwd.is_empty() {
                return;
            }
            let cwd = fs::canonicalize(cwd).unwrap_or_else(|_| cwd.into());
            let draft = tasks
                .iter()
                .filter(|t| cwd.starts_with(string(&t["worktreePath"])))
                .max_by_key(|t| string(&t["worktreePath"]).len());
            if draft.is_none() && !cwd.starts_with(&root) {
                return;
            }
            let key = format!("{agent}:{id}");
            if found.contains_key(&key) {
                return;
            }
            let field = |key: &str| draft.map(|t| string(&t[key])).unwrap_or_default();
            found.insert(key.clone(), (cwd.clone(), path));
            rows.push(json!({"agent":agent,"key":key,"sessionId":id,"title":if title.is_empty(){id.to_string()}else{title.chars().take(100).collect()},
          "preview":preview.chars().take(200).collect::<String>(),"cwd":cwd,"taskId":field("id"),"branch":field("branch"),"worktreePath":field("worktreePath"),
          "hasWorktree":draft.is_some(),"updatedAt":updated,"status":if running{"running"}else{"idle"}}));
        };
        for agent in enabled {
            check(cancel)?;
            match agent.as_str() {
                "codex" => {
                    for r in sql(
                        &home().join(".codex/state_5.sqlite"),
                        "SELECT * FROM threads WHERE archived=0 AND archived_at IS NULL ORDER BY updated_at DESC LIMIT 200",
                        cancel,
                    ) {
                        let title = ["name", "title", "first_user_message"]
                            .iter()
                            .map(|&k| string(&r[k]))
                            .find(|s| !s.is_empty())
                            .unwrap_or_default();
                        let updated = r["updated_at"]
                            .as_i64()
                            .and_then(|x| chrono::DateTime::from_timestamp(x, 0))
                            .map(|d| d.to_rfc3339())
                            .unwrap_or_default();
                        add(
                            "codex",
                            string(&r["id"]),
                            string(&r["cwd"]),
                            title,
                            string(&r["preview"]),
                            updated,
                            PathBuf::from(string(&r["rollout_path"])),
                            false,
                        );
                    }
                }
                "agy" => {
                    let base = home().join(".gemini/antigravity");
                    let db = base.join("conversation_summaries.db");
                    let archived: HashSet<_> = sql(
                        &db,
                        "SELECT DISTINCT conversation_id FROM conversations_fts WHERE archived=1",
                        cancel,
                    )
                    .iter()
                    .map(|v| string(&v["conversation_id"]).to_owned())
                    .collect();
                    for row in sql(
                        &db,
                        "SELECT * FROM conversation_summaries WHERE parent_conversation_id='' AND killed=0 ORDER BY last_modified_time DESC LIMIT 200",
                        cancel,
                    ) {
                        let id = string(&row["conversation_id"]);
                        if !safe_id(id)
                            || archived.contains(id)
                            || fs::read_to_string(base.join(format!("annotations/{id}.pbtxt")))
                                .is_ok_and(|s| s.replace(' ', "").contains("archived:true"))
                        {
                            continue;
                        }
                        let dirs: Vec<String> =
                            serde_json::from_str(string(&row["workspace_uris"]))
                                .unwrap_or_default();
                        for d in dirs {
                            let dir = url::Url::parse(&d)
                                .ok()
                                .and_then(|u| u.to_file_path().ok())
                                .unwrap_or_else(|| d.into());
                            add(
                                "agy",
                                id,
                                pathstr(&dir),
                                string(&row["title"]),
                                string(&row["preview"]),
                                string(&row["last_modified_time"]).into(),
                                base.join(format!(
                                    "brain/{id}/.system_generated/logs/transcript.jsonl"
                                )),
                                string(&row["status"]).contains("RUNNING"),
                            );
                        }
                    }
                }
                "claude" => {
                    let base = home().join(".claude");
                    let mut archived = HashSet::new();
                    for root in ["Library/Application Support/Claude", ".config/Claude"] {
                        for sub in ["local-agent-mode-sessions", "claude-code-sessions"] {
                            for p in latest(&home().join(root).join(sub), "json") {
                                if let Ok(m) = read_json(&p)
                                    && (flag(&m["archived"]) || flag(&m["isArchived"]))
                                {
                                    for k in ["cliSessionId", "sessionId"] {
                                        archived.insert(string(&m[k]).to_owned());
                                    }
                                }
                            }
                        }
                    }
                    let mut live = HashMap::new();
                    for p in latest(&base.join("sessions"), "json") {
                        if let Ok(v) = read_json(&p) {
                            live.insert(string(&v["sessionId"]).to_owned(), v);
                        }
                    }
                    for path in latest(&base.join("projects"), "jsonl") {
                        check(cancel)?;
                        let id = path
                            .file_stem()
                            .and_then(|s| s.to_str())
                            .unwrap_or_default();
                        if archived.contains(id)
                            || path.components().any(|p| p.as_os_str() == "subagents")
                        {
                            continue;
                        }
                        let meta = live.get(id).cloned().unwrap_or_default();
                        let mut dir = string(&meta["cwd"]).to_owned();
                        let mut title = string(&meta["name"]).to_owned();
                        let mut preview = String::new();
                        if let Ok(records) = messages_in(&path, false) {
                            for row in records.take(48) {
                                if dir.is_empty() {
                                    dir = string(&row["cwd"]).into()
                                }
                                if row["type"] == "custom-title" {
                                    title = string(&row["customTitle"]).into()
                                }
                                if row["type"] == "user" && preview.is_empty() {
                                    preview = text(&row["message"]["content"]);
                                }
                                if !dir.is_empty() && !preview.is_empty() {
                                    break;
                                }
                            }
                        }
                        if title.is_empty() {
                            title = preview.clone()
                        }
                        let updated = path
                            .metadata()
                            .and_then(|m| m.modified())
                            .map(chrono::DateTime::<chrono::Utc>::from)
                            .map(|t| t.to_rfc3339())
                            .unwrap_or_default();
                        add(
                            "claude",
                            id,
                            &dir,
                            &title,
                            &preview,
                            updated,
                            path.clone(),
                            meta["status"] == "running",
                        );
                    }
                }
                _ => {}
            }
        }
        rows.sort_by(|a, b| {
            flag(&b["hasWorktree"])
                .cmp(&flag(&a["hasWorktree"]))
                .then_with(|| string(&b["updatedAt"]).cmp(string(&a["updatedAt"])))
        });
        self.agents.sessions.lock().extend(found);
        Ok(Value::Array(rows))
    }
}
