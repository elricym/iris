use crate::{agents::Agents, assets::Assets, sources::Sources};
use anyhow::{Context, Result, bail, ensure};
use futures_channel::mpsc::UnboundedSender;
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};

pub type Cancel = Arc<AtomicBool>;
pub type Json = Result<Value>;
pub fn check(cancel: &Cancel) -> Result<()> {
    ensure!(!cancel.load(Ordering::Relaxed), "Canceled");
    Ok(())
}
pub fn now() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
pub fn hash(path: &str) -> String {
    use sha2::{Digest, Sha256};
    hex::encode(&Sha256::digest(path.as_bytes())[..6])
}
pub fn pathstr(p: &Path) -> &str {
    p.to_str().unwrap_or_default()
}
pub fn name(p: &Path) -> &str {
    p.file_name().and_then(|n| n.to_str()).unwrap_or_default()
}
pub fn string(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
pub fn flag(v: &Value) -> bool {
    v.as_bool().unwrap_or(false)
}
pub fn list(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
pub fn atomic(path: &Path, data: &[u8]) -> Result<()> {
    let parent = path.parent().context("Missing directory")?;
    fs::create_dir_all(parent)?;
    let mut tmp = tempfile::NamedTempFile::new_in(parent)?;
    tmp.write_all(data)?;
    if let Ok(info) = path.symlink_metadata() {
        ensure!(
            info.is_file() && !info.permissions().readonly(),
            "File is read-only"
        );
        tmp.as_file().set_permissions(info.permissions())?;
    }
    tmp.persist(path)?;
    Ok(())
}
pub fn read_json(path: &Path) -> Json {
    Ok(serde_json::from_slice(&fs::read(path)?)?)
}
pub fn write_json(path: &Path, data: &Value) -> Result<()> {
    atomic(path, &serde_json::to_vec(data)?)
}
fn valid(kind: char, value: &Value) -> bool {
    match kind {
        's' => value.is_string(),
        'b' => value.is_boolean(),
        'n' => value.is_i64(),
        'S' => value.is_array() && list(value).iter().all(Value::is_string),
        'A' => value.is_array() && list(value).iter().all(Value::is_object),
        'o' => value.is_object(),
        _ => false,
    }
}
include!(concat!(env!("OUT_DIR"), "/methods.rs"));

#[derive(Default, Clone)]
pub struct Plugins {
    pub notion: bool,
    pub drive: bool,
    pub providers: Vec<String>,
}
pub struct App {
    pub config: PathBuf,
    pub events: UnboundedSender<Value>,
    opened: Mutex<Option<Vec<String>>>,
    pub state: Mutex<Value>,
    pub plugins: Mutex<Plugins>,
    pub english: AtomicBool,
    pub assets: Assets,
    pub agents: Agents,
    pub sources: Sources,
    pub mutations: Mutex<()>,
    pub files: Mutex<()>,
    pub updates: crate::system::Updates,
}
impl App {
    pub fn new(config: PathBuf, events: UnboundedSender<Value>) -> Self {
        let file = config.join("state.json");
        // Keep a damaged profile available for recovery. Never overwrite an
        // unreadable or malformed draft registry with an empty object.
        let empty = || json!({"recentRepos":[],"tasks":{},"cachedPrs":{}});
        let state = match fs::read(&file) {
            Ok(data) => serde_json::from_slice::<Value>(&data)
                .ok()
                .filter(|s| {
                    s["recentRepos"].is_array()
                        && s["tasks"].is_object()
                        && s["cachedPrs"].is_object()
                })
                .unwrap_or(Value::Null),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => empty(),
            Err(_) => Value::Null,
        };
        Self {
            config,
            events,
            state: Mutex::new(state),
            plugins: Default::default(),
            english: AtomicBool::new(false),
            assets: Default::default(),
            agents: Default::default(),
            sources: Default::default(),
            mutations: Mutex::new(()),
            files: Mutex::new(()),
            updates: Default::default(),
            opened: Mutex::new(Some(vec![])),
        }
    }
    pub fn tr<'a>(&self, zh: &'a str, en: &'a str) -> &'a str {
        if self.english.load(Ordering::Relaxed) {
            en
        } else {
            zh
        }
    }
    pub fn event(&self, event: &str, payload: Value) {
        let _ = self
            .events
            .unbounded_send(json!({"event":event,"payload":payload}));
    }
    pub fn open(&self, path: String) {
        if let Some(list) = self.opened.lock().as_mut() {
            if !list.contains(&path) {
                list.push(path);
            }
        } else {
            self.event("file:opened", json!(path));
        }
    }
    pub fn update_state(&self, edit: impl FnOnce(&mut Value)) -> Result<()> {
        let mut state = self.state.lock();
        ensure!(
            state.is_object(),
            "Cannot update the workspace registry. Check {}",
            self.config.join("state.json").display()
        );
        let mut changed = state.clone();
        edit(&mut changed);
        write_json(&self.config.join("state.json"), &changed)?;
        *state = changed;
        Ok(())
    }
    pub fn dispatch(self: &Arc<Self>, method: &str, a: &[Value], cancel: &Cancel) -> Json {
        use Method::*;
        check(cancel)?;
        let op = Method::parse(method, a)?;
        if matches!(
            op,
            InitRepo
                | CreateDemoRepo
                | SyncRepo
                | CreateTask
                | MoveMainChangesToDraft
                | IngestToProject
                | CommitMain
                | SubmitTask
                | DiscardMainChanges
                | DiscardTask
                | CleanupWorktree
                | CleanupWorktreesBatch
        ) {
            ensure!(
                !self.state.lock().is_null(),
                "Cannot modify workspaces with an unreadable registry"
            );
        }
        let s = |i: usize| string(&a[i]);
        let b = |i: usize| flag(&a[i]);
        match op {
            TakePendingOpenFiles => Ok(json!(self.opened.lock().take().unwrap_or_default())),
            SetLocale => {
                self.english
                    .store(s(0).starts_with("en"), Ordering::Relaxed);
                Ok(Value::Null)
            }
            ConfigurePlugins => {
                let providers = list(&a[2])
                    .iter()
                    .map(string)
                    .filter(|id| matches!(*id, "claude" | "codex" | "gemini" | "agy"))
                    .map(String::from)
                    .collect();
                *self.plugins.lock() = Plugins {
                    notion: b(0),
                    drive: b(1),
                    providers,
                };
                self.configure_sources();
                Ok(Value::Null)
            }
            GetRecentRepos => Ok(json!(
                list(&self.state.lock()["recentRepos"])
                    .iter()
                    .filter(|r| Path::new(string(&r["path"])).is_dir())
                    .collect::<Vec<_>>()
            )),
            CheckEnv | CheckProviders => self.environment(op, cancel),
            CreateDemoRepo | OpenRepo | InitRepo | SyncRepo | ResolveExternalOpenTarget => {
                self.workspace(op, a, cancel)
            }
            CreateFile | CreateDir | WriteFile | StatFile | ReadFile | GetFileURL
            | OpenFileExternal | OpenExternalURL | RevealInFinder | ReadAnnotations
            | SaveAnnotations | ResolveWikiLink | ResolveLocalLink | ListFiles => {
                self.document(op, a, cancel)
            }
            SearchAll | SearchFiles => self.search(s(0), s(1), op == SearchAll, cancel),
            GetCommitDetail | GetCommitDiff | GetFileHistory | GetRepoHistory | GetLineHistory
            | GetTaskDiff => self.history(op, a, cancel),
            GetMainBranchStatus
            | MoveMainChangesToDraft
            | CommitMain
            | DiscardMainChanges
            | CreateTask
            | ListTasks
            | SubmitTask
            | DiscardTask
            | GenerateMergePrompt
            | ReconcileTasks
            | GetWorktreeStatuses
            | CleanupWorktree
            | CleanupWorktreesBatch => self.revisions(op, a, cancel),
            RunEditAgent
            | RunEditAgentWithFocus
            | RunMergeAgent
            | GetActiveAgentCount
            | ResumeAgentSession
            | ResumeAgentSessionWithFocus
            | StopAgentSession
            | StopMergeAgent
            | ListAgentSessions
            | GetSessionMessages
            | IngestToProject => self.agent_call(op, a, cancel),
            GetSourceAuthStatus
            | ConnectSource
            | CancelSourceAuth
            | DisconnectSource
            | SearchRemoteSource
            | InspectRemoteTree
            | SetNotionMounts
            | SyncNotionNow
            | BrowseNotion
            | ReadNotionPage
            | ListNotionDatabaseEntries
            | ExpandNotionNode
            | GetNotionSidebarState
            | ConfigureGDriveOAuthClient
            | ClearGDriveOAuthClient
            | GetGDriveOAuthClientStatus
            | PickGDriveFiles
            | BrowseGDrive
            | ExpandGDriveFolder
            | GetGDriveSidebarState
            | ReadGDriveFile
            | SetGDriveMounts
            | SyncGDriveNow
            | ImportNotionToRepo
            | ImportGDriveToRepo => self.source_call(op, a, cancel),
            GetUpdateState
            | CheckForUpdates
            | StartUpdateDownload
            | RelaunchToUpdate
            | GetDefaultMarkdownAppStatus
            | SetDefaultMarkdownApp
            | RestoreDefaultMarkdownApp => self.platform_call(op, a),
            CopyText | PickRepoFolder => bail!("Requires the NSH window"),
        }
    }
}
