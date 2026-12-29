// A connection has one private credential, a random cache scope, and a
// per-provider operation lock. No request from an older scope can commit
// after a disconnect/reconnect. Cancellation is independent of this lock.
mod auth;
mod import;
mod notion;
mod remote;
use crate::{document::inside, search::Entry, service::*};
use anyhow::{Context, Result, bail, ensure};
use parking_lot::Mutex;
use remote::{Document, Remote};
use reqwest::blocking::Client;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::Read,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

#[derive(Default)]
struct Library {
    lock: Mutex<()>,
    auth: Mutex<Option<Cancel>>,
    search: Mutex<Option<Cancel>>,
    scope: Mutex<String>,
}
#[derive(Default)]
pub struct Sources {
    notion: Library,
    drive: Library,
    started: AtomicBool,
}

fn client_http() -> Result<Client> {
    Ok(Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(45))
        .user_agent("Iris/0.1")
        .redirect(reqwest::redirect::Policy::none())
        .build()?)
}
fn body(r: impl Read, max: u64) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    r.take(max + 1).read_to_end(&mut bytes)?;
    ensure!(bytes.len() as u64 <= max, "Response exceeds size limit");
    Ok(bytes)
}
fn normalize(provider: &str, raw: &str) -> Result<String> {
    let raw = raw.trim();
    if provider == "gdrive" {
        let safe = |s: &str| {
            (10..=128).contains(&s.len())
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        };
        if safe(raw) {
            return Ok(raw.into());
        }
        if let Ok(u) = url::Url::parse(raw)
            && u.scheme() == "https"
            && matches!(u.host_str(), Some("drive.google.com" | "docs.google.com"))
        {
            if let Some((_, id)) = u.query_pairs().find(|(k, v)| k == "id" && safe(v)) {
                return Ok(id.into_owned());
            }
            let parts = u.path().split('/').collect::<Vec<_>>();
            if let Some(pair) = parts
                .windows(2)
                .find(|p| matches!(p[0], "d" | "folders") && safe(p[1]))
            {
                return Ok(pair[1].into());
            }
        }
        bail!("Invalid Drive ID")
    }
    let u = url::Url::parse(raw).ok();
    let key = if let Some(u) = u.as_ref() {
        let host = u.host_str().unwrap_or("");
        if u.scheme() == "collection" {
            host
        } else {
            ensure!(
                u.scheme() == "https"
                    && (host == "notion.so"
                        || host.ends_with(".notion.so")
                        || host.ends_with(".notion.site")
                        || host == "notion.com"
                        || host.ends_with(".notion.com")),
                "Invalid Notion host"
            );
            u.path()
                .trim_end_matches('/')
                .rsplit('/')
                .next()
                .unwrap_or("")
        }
    } else {
        raw
    };
    let stripped = key.replace('-', "");
    let id = if u.is_some() {
        stripped
            .get(stripped.len().saturating_sub(32)..)
            .unwrap_or("")
    } else {
        &stripped
    };
    ensure!(
        id.len() == 32 && id.bytes().all(|c| c.is_ascii_hexdigit()),
        "Invalid Notion ID"
    );
    Ok(id.to_ascii_lowercase())
}
fn sidebar(provider: &str, g: &Value) -> Value {
    let method = string(&g["method"]);
    json!({"connected":g.is_object(),"scopeKey":string(&g["scopeKey"]),"needsReauth":false,"method":method,
    "pickerOnly":provider=="gdrive"&&method=="google-picker","workspaceName":string(&g["workspaceName"]),
    "accountLabel":string(&g["accountLabel"]),"syncing":false,"mounts":[],"rootsLoaded":false,"rootIds":[],"nodes":{},"intervalMinutes":15})
}
fn auth_info(provider: &str, g: &Value) -> Json {
    let method = string(&g["method"]);
    let full = matches!(method, "google-oauth" | "mcp-oauth");
    let mcp = method == "mcp-oauth";
    let expired = g["expires"]
        .as_i64()
        .is_some_and(|t| t <= chrono::Utc::now().timestamp())
        && string(&g["refresh_token"]).is_empty();
    let state = if !g.is_object() {
        "disconnected"
    } else if expired {
        "reauth-required"
    } else {
        "connected"
    };
    Ok(json!({"provider":provider,"state":state,"method":method,
    "workspaceName":string(&g["workspaceName"]),"accountLabel":string(&g["accountLabel"]),"backend":auth::backend()?,
    "features":{"semanticSearch":mcp,"searchSnippets":mcp,"breadcrumbs":mcp,"fetchMarkdown":true,"workspaceWide":full,
       "remoteRevocation":g["revoke_uri"].is_string(),"workspaceIdentity":g["account"].is_string(),
       "incrementalSync":provider=="gdrive","pickerAuth":method=="google-picker"}}))
}
fn trim_cache(dir: &Path) -> Result<()> {
    let mut files = vec![];
    let mut total = 0;
    for f in fs::read_dir(dir)?.flatten() {
        let m = f.metadata()?;
        if !m.is_file() || f.path().extension().is_some_and(|v| v == "json") {
            continue;
        }
        total += m.len();
        files.push((m.modified()?, m.len(), f.path()));
    }
    files.sort();
    for (_, size, path) in files {
        if total <= 200 << 20 {
            break;
        }
        if fs::remove_file(path).is_ok() {
            total -= size;
        }
    }
    Ok(())
}
fn cached_node(item: &Value, old: &Value) -> Value {
    let mut v = item.clone();
    v["childrenLoaded"] = json!(flag(&old["childrenLoaded"]));
    v["cached"] = json!(flag(&old["cached"]));
    v["inaccessible"] = json!(false);
    if old["childIds"].is_array() {
        v["childIds"] = old["childIds"].clone()
    }
    if !v["hasChildren"].is_boolean() {
        v["hasChildren"] = json!(matches!(
            string(&item["kind"]),
            "folder" | "page" | "database"
        ));
    }
    if !v["title"].is_string() {
        v["title"] = json!("Untitled")
    }
    v
}
impl App {
    fn library(&self, p: &str) -> &Library {
        if p == "gdrive" {
            &self.sources.drive
        } else {
            &self.sources.notion
        }
    }
    fn enabled(&self, p: &str) -> bool {
        let v = self.plugins.lock();
        match p {
            "gdrive" => v.drive,
            "notion" => v.notion,
            _ => false,
        }
    }
    pub fn configure_sources(self: &Arc<Self>) {
        for p in ["notion", "gdrive"] {
            if !self.enabled(p) {
                let lib = self.library(p);
                for key in [&lib.auth, &lib.search] {
                    if let Some(c) = key.lock().take() {
                        c.store(true, Ordering::Release)
                    }
                }
                let scope = lib.scope.lock().clone();
                if !scope.is_empty() {
                    self.assets.revoke(&self.cache(p, &scope));
                }
            }
        }
        if !self.enabled("gdrive") && !self.enabled("notion") {
            return;
        }
        if self.sources.started.swap(true, Ordering::Relaxed) {
            return;
        }
        let weak = Arc::downgrade(self);
        thread::spawn(move || {
            thread::sleep(Duration::from_secs(20));
            while let Some(app) = weak.upgrade() {
                for p in ["notion", "gdrive"] {
                    if app.enabled(p) {
                        let op = if p == "notion" {
                            Method::SyncNotionNow
                        } else {
                            Method::SyncGDriveNow
                        };
                        let app = app.clone();
                        thread::spawn(move || {
                            let _ = app.source_call(op, &[], &Cancel::default());
                        });
                    }
                }
                drop(app);
                thread::sleep(Duration::from_secs(900));
            }
        });
    }
    fn cache(&self, p: &str, scope: &str) -> PathBuf {
        self.config.join("sources").join(p).join(hash(scope))
    }
    fn clear_scope(&self, p: &str, scope: &str) -> Result<()> {
        if !scope.is_empty() {
            let dir = self.cache(p, scope);
            self.assets.revoke(&dir);
            if dir.exists() {
                fs::remove_dir_all(dir)?;
            }
        }
        Ok(())
    }
    fn source_event(&self, p: &str, kind: &str, state: &Value) {
        self.event(
            &format!("{p}:sync"),
            json!({"kind":kind,"scopeKey":state["scopeKey"],"state":state}),
        );
    }
    fn index(&self, p: &str, g: &Value) -> Value {
        let scope = string(&g["scopeKey"]);
        let mut state = sidebar(p, g);
        if !scope.is_empty()
            && let Ok(saved) = read_json(&self.cache(p, scope).join("index.json"))
            && saved["scopeKey"] == scope
        {
            for key in [
                "mounts",
                "nodes",
                "rootIds",
                "rootsLoaded",
                "lastSyncedAt",
                "lastError",
                "changesToken",
                "needsReauth",
            ] {
                if !saved[key].is_null() {
                    state[key] = saved[key].clone();
                }
            }
        }
        state
    }
    fn persist(&self, p: &str, state: &Value, kind: &str) -> Result<()> {
        let scope = string(&state["scopeKey"]);
        ensure!(
            self.enabled(p) && !scope.is_empty() && *self.library(p).scope.lock() == scope,
            "Connection changed"
        );
        write_json(&self.cache(p, scope).join("index.json"), state)?;
        self.source_event(p, kind, state);
        Ok(())
    }
    pub fn search_sources(&self) -> (Vec<Entry>, Vec<String>) {
        let mut entries = vec![];
        let mut scopes = vec![];
        for p in ["notion", "gdrive"] {
            if !self.enabled(p) {
                continue;
            }
            let scope = self.library(p).scope.lock().clone();
            if scope.is_empty() {
                continue;
            }
            let dir = self.cache(p, &scope);
            let Ok(index) = read_json(&dir.join("index.json")) else {
                continue;
            };
            scopes.push(format!("{p}:{scope}"));
            let mut stack: Vec<_> = list(&index["rootIds"])
                .iter()
                .map(|id| (string(id).to_string(), String::new()))
                .collect();
            let mut visited = HashSet::new();
            while let Some((id, prefix)) = stack.pop() {
                if !visited.insert(id.clone()) || normalize(p, &id).is_err() {
                    continue;
                }
                let item = &index["nodes"][&id];
                if !item.is_object() || flag(&item["inaccessible"]) {
                    continue;
                }
                let name = string(&item["title"]).replace(['\n', '\r'], " ");
                let path = format!("{prefix}{name}");
                for child in list(&item["childIds"]) {
                    stack.push((string(child).to_owned(), format!("{path}/")));
                }
                if !matches!(string(&item["kind"]), "folder" | "database") {
                    entries.push(Entry {
                        path,
                        name,
                        source: p,
                        id: id.clone(),
                        content: flag(&item["cached"]).then(|| dir.join("text").join(&id)),
                    });
                }
            }
        }
        (entries, scopes)
    }
    pub fn valid_scope(&self, p: &str, scopes: &[String]) -> bool {
        self.enabled(p) && scopes.contains(&format!("{p}:{}", self.library(p).scope.lock()))
    }
    fn cache_document(&self, p: &str, dir: &Path, doc: &Document) -> Json {
        let id = normalize(p, string(&doc.item["id"]))?;
        let mut view = doc.item.clone();
        view["syncedAt"] = json!(now());
        view["fromCache"] = json!(false);
        view["renderMode"] = json!(doc.render);
        view["extension"] = json!(doc.ext);
        view["truncated"] = json!(doc.truncated);
        let blobs = dir.join("blobs");
        fs::create_dir_all(&blobs)?;
        match doc.render.as_str() {
            "code" | "markdown" | "csv" => {
                let text = String::from_utf8_lossy(&doc.bytes);
                let text = if p == "gdrive" && doc.render == "markdown" {
                    import::cache_images(&blobs, &text)?
                } else {
                    text.into_owned()
                };
                atomic(&dir.join("text").join(&id), text.as_bytes())?;
                view["cachePath"] = json!(dir.join("text").join(&id));
            }
            "pdf" | "media" | "html" | "image" => {
                let ext = doc.ext.trim_start_matches('.');
                ensure!(
                    ext.bytes().all(|c| c.is_ascii_alphanumeric()),
                    "Invalid file extension"
                );
                let file = format!("{id}.{ext}");
                atomic(&blobs.join(&file), &doc.bytes)?;
                view["blob"] = json!(file);
                if !doc.search_text.is_empty() {
                    atomic(&dir.join("text").join(&id), doc.search_text.as_bytes())?;
                }
            }
            _ => {}
        }
        trim_cache(&blobs)?;
        write_json(&dir.join("pages").join(format!("{id}.json")), &view)?;
        self.present(p, dir, view)
    }
    fn present(&self, p: &str, dir: &Path, mut view: Value) -> Json {
        let id = normalize(p, string(&view["id"]))?;
        let blobs = dir.join("blobs");
        if let Some(file) = view["blob"].as_str() {
            let path = inside(&blobs, file, false)?;
            let _ =
                fs::File::open(&path).and_then(|f| f.set_modified(std::time::SystemTime::now()));
            view["assetUrl"] = json!(self.assets.url(&blobs, file)?);
        } else if view["renderMode"] != "unsupported" {
            let text = fs::read_to_string(dir.join("text").join(id))?;
            let text = if p == "gdrive" {
                import::resolve_images(self, &blobs, &text)
            } else {
                text
            };
            view[if p == "notion" { "markdown" } else { "content" }] = json!(text)
        }
        Ok(view)
    }
    fn remember(
        &self,
        remote: &mut Remote,
        dir: &Path,
        state: &mut Value,
        id: &str,
        expand: bool,
        read: bool,
    ) -> Json {
        let p = remote.app_kind;
        let doc = remote.fetch(id, expand, read)?;
        let mut item = cached_node(&doc.item, &state["nodes"][id]);
        if expand {
            let mut ids = vec![];
            for child in &doc.children {
                let cid = normalize(p, string(&child["id"]))?;
                if cid == id {
                    continue;
                }
                let mut node = cached_node(child, &state["nodes"][&cid]);
                node["parentId"] = json!(id);
                state["nodes"][&cid] = node;
                ids.push(cid);
            }
            item["childrenLoaded"] = json!(true);
            item["hasChildren"] = json!(!ids.is_empty());
            item["childIds"] = json!(ids);
        }
        let result = if read {
            ensure!(
                !matches!(string(&item["kind"]), "database" | "folder"),
                "Open this container in the sidebar"
            );
            let result = self.cache_document(p, dir, &doc)?;
            item["cached"] = json!(true);
            item["syncedAt"] = json!(now());
            result
        } else {
            Value::Null
        };
        state["nodes"][id] = item;
        Ok(result)
    }
    fn sync(&self, remote: &mut Remote, dir: &Path, state: &mut Value) -> Result<()> {
        let mut changed = None;
        if remote.app_kind == "gdrive" {
            let prior = string(&state["changesToken"]).to_owned();
            if let Ok((page, ids)) = remote.changes(&prior) {
                if !prior.is_empty() {
                    changed = Some(ids.into_iter().collect::<HashSet<_>>())
                }
                state["changesToken"] = json!(page);
            }
        }
        let mut ids = list(&state["rootIds"]).to_vec();
        if let Some(nodes) = state["nodes"].as_object() {
            for (id, row) in nodes {
                if (flag(&row["childrenLoaded"]) || flag(&row["cached"]))
                    && !ids.contains(&json!(id))
                {
                    ids.push(json!(id))
                }
            }
        }
        for id in ids.iter().map(string).take(200) {
            check(remote.cancel)?;
            if !self.enabled(remote.app_kind) {
                bail!("plugin disabled")
            }
            let node = &state["nodes"][id];
            if let Some(ids) = &changed
                && !ids.contains(id)
                && !ids.contains(string(&node["targetId"]))
                && !flag(&node["inaccessible"])
            {
                continue;
            }
            let expand = flag(&node["childrenLoaded"]);
            let cached = flag(&node["cached"]);
            if let Err(err) = self.remember(remote, dir, state, id, expand, cached) {
                let msg = err.to_string();
                if msg.contains("404") || msg.contains("403") {
                    state["nodes"][id]["inaccessible"] = json!(true);
                } else {
                    return Err(err);
                }
            }
        }
        state["lastSyncedAt"] = json!(now());
        state["rootsLoaded"] = json!(true);
        state["lastError"] = json!("");
        Ok(())
    }
    fn apply_mounts(&self, remote: &mut Remote, state: &mut Value, mounts: &[Value]) -> Result<()> {
        ensure!(mounts.len() <= 200, "Too many mounts");
        let mut seen = HashSet::new();
        let mut roots = vec![];
        let mut selected = vec![];
        for m in mounts {
            let id = normalize(remote.app_kind, string(&m["id"]))?;
            if !seen.insert(id.clone()) {
                continue;
            }
            let prior = &state["nodes"][&id];
            let item = if prior.is_object() {
                prior.clone()
            } else {
                remote.fetch(&id, false, false)?.item
            };
            state["nodes"][&id] = cached_node(&item, prior);
            selected.push(json!({"id":id,"title":item["title"],"kind":item["kind"],"url":item["url"],"mimeType":item["mimeType"],"parentTitle":m["parentTitle"]}));
            roots.push(id)
        }
        let mut todo = roots.clone();
        let mut keep = HashSet::new();
        while let Some(id) = todo.pop() {
            if keep.insert(id.clone()) {
                todo.extend(
                    list(&state["nodes"][id]["childIds"])
                        .iter()
                        .map(|x| string(x).to_string()),
                );
            }
        }
        if let Some(nodes) = state["nodes"].as_object_mut() {
            nodes.retain(|k, _| keep.contains(k));
        }
        state["mounts"] = json!(selected);
        state["rootIds"] = json!(roots);
        state["rootsLoaded"] = json!(true);
        Ok(())
    }
    pub fn source_call(&self, op: Method, a: &[Value], cancel: &Cancel) -> Json {
        use Method::*;
        let s = |i: usize| string(&a[i]);
        let provider = match op {
            GetSourceAuthStatus | ConnectSource | DisconnectSource | CancelSourceAuth
            | SearchRemoteSource | InspectRemoteTree => s(0),
            BrowseNotion
            | GetNotionSidebarState
            | SyncNotionNow
            | ReadNotionPage
            | ExpandNotionNode
            | SetNotionMounts
            | ListNotionDatabaseEntries
            | ImportNotionToRepo => "notion",
            _ => "gdrive",
        };
        ensure!(self.enabled(provider), "plugin disabled");
        let lib = self.library(provider);
        if op == CancelSourceAuth {
            let active = lib.auth.lock().take();
            if let Some(c) = &active {
                c.store(true, Ordering::Release)
            }
            return Ok(json!(active.is_some()));
        }
        let pending = if matches!(op, SearchRemoteSource | BrowseNotion | BrowseGDrive) {
            Some(&lib.search)
        } else if matches!(op, ConnectSource | PickGDriveFiles) {
            Some(&lib.auth)
        } else {
            None
        };
        if let Some(slot) = pending
            && let Some(old) = slot.lock().replace(cancel.clone())
        {
            old.store(true, Ordering::Release)
        }
        let result = (|| -> Json {
            let _lock = lib.lock.lock();
            check(cancel)?;
            ensure!(self.enabled(provider), "plugin disabled");
            if matches!(
                op,
                GetGDriveOAuthClientStatus | ConfigureGDriveOAuthClient | ClearGDriveOAuthClient
            ) {
                return auth::client_settings(self, op, a);
            }
            let mut grant = auth::read(self, provider)?;
            let mut picked = vec![];
            if matches!(op, ConnectSource | PickGDriveFiles) {
                let (mode, secret) = if op == PickGDriveFiles {
                    ("google-picker", "")
                } else {
                    (s(1), s(2))
                };
                let (mut next, ids) = auth::authorize(self, provider, mode, secret, cancel)?;
                let old = string(&grant["scopeKey"]);
                let same = provider == "gdrive"
                    && !string(&grant["account"]).is_empty()
                    && grant["account"] == next["account"]
                    && grant["method"] == mode;
                if same {
                    next["scopeKey"] = grant["scopeKey"].clone();
                    if next["refresh_token"].is_null() {
                        next["refresh_token"] = grant["refresh_token"].clone();
                    }
                }
                check(cancel)?;
                auth::save(self, provider, &next)?;
                if !same {
                    self.clear_scope(provider, old)?;
                }
                grant = next;
                picked = ids;
            }
            let key = string(&grant["scopeKey"]).to_owned();
            *lib.scope.lock() = key.clone();
            if op == DisconnectSource {
                auth::save(self, provider, &Value::Null)?;
                lib.scope.lock().clear();
                self.clear_scope(provider, &key)?;
                self.source_event(provider, "disconnected", &sidebar(provider, &Value::Null));
                let revoked = auth::revoke(provider, &grant).unwrap_or(false);
                return Ok(
                    json!({"localCleared":true,"remoteRevoked":revoked,"remoteDetail":if revoked{""}else{"Remote revocation not confirmed"}}),
                );
            }
            if op == GetSourceAuthStatus {
                return auth_info(provider, &grant);
            }
            let mut state = self.index(provider, &grant);
            if matches!(op, GetNotionSidebarState | GetGDriveSidebarState) {
                return Ok(state);
            }
            if matches!(op, SyncNotionNow | SyncGDriveNow) && key.is_empty() {
                return Ok(state);
            }
            ensure!(!key.is_empty(), "Not connected");
            let dir = self.cache(provider, &key);
            if matches!(op, ReadNotionPage | ReadGDriveFile) && !flag(&a[1]) {
                let id = normalize(provider, s(0))?;
                if !flag(&state["nodes"][&id]["inaccessible"])
                    && let Ok(mut page) = read_json(&dir.join("pages").join(format!("{id}.json")))
                {
                    page["fromCache"] = json!(true);
                    if let Ok(view) = self.present(provider, &dir, page) {
                        return Ok(view);
                    }
                }
            }
            if grant["expires"]
                .as_i64()
                .is_some_and(|t| t < chrono::Utc::now().timestamp() + 90)
            {
                auth::refresh(provider, &mut grant)?;
                auth::save(self, provider, &grant)?;
            }
            let mut remote = Remote::new(provider, &grant, cancel)?;
            match op {
                ConnectSource | PickGDriveFiles => {
                    if !picked.is_empty() {
                        let mut mounts = list(&state["mounts"]).to_vec();
                        mounts.extend(picked.into_iter().map(|id| json!({"id":id})));
                        self.apply_mounts(&mut remote, &mut state, &mounts)?;
                    }
                    self.persist(provider, &state, "connected")?;
                    if op == ConnectSource {
                        auth_info(provider, &grant)
                    } else {
                        Ok(state)
                    }
                }
                SearchRemoteSource | BrowseNotion | BrowseGDrive => {
                    let items = match op {
                        BrowseGDrive => remote.browse(s(0), s(1), s(2), s(3))?,
                        BrowseNotion => remote.browse("", "", s(0), "")?,
                        _ => remote.browse("", "", s(1), "")?,
                    };
                    check(cancel)?;
                    Ok(Value::Array(items))
                }
                ListNotionDatabaseEntries => {
                    Ok(Value::Array(remote.fetch(s(0), true, false)?.children))
                }
                SetNotionMounts | SetGDriveMounts => {
                    self.apply_mounts(&mut remote, &mut state, list(&a[0]))?;
                    self.persist(provider, &state, "mounts")?;
                    Ok(state)
                }
                ExpandGDriveFolder | ExpandNotionNode | ReadGDriveFile | ReadNotionPage => {
                    let id = normalize(provider, s(0))?;
                    let read = matches!(op, ReadGDriveFile | ReadNotionPage);
                    let result = self.remember(&mut remote, &dir, &mut state, &id, !read, read)?;
                    self.persist(provider, &state, "updated")?;
                    if read { Ok(result) } else { Ok(state) }
                }
                SyncGDriveNow | SyncNotionNow => {
                    state["syncing"] = json!(true);
                    self.source_event(provider, "started", &state);
                    let done = self.sync(&mut remote, &dir, &mut state);
                    state["syncing"] = json!(false);
                    if let Err(e) = done {
                        state["lastError"] = json!(e.to_string());
                        state["needsReauth"] = json!(e.to_string().contains("expired"));
                    }
                    self.persist(provider, &state, "finished")?;
                    Ok(state)
                }
                InspectRemoteTree => {
                    import::inspect(&mut remote, s(1), a[2].as_u64().unwrap_or(0) as usize)
                }
                ImportGDriveToRepo | ImportNotionToRepo => {
                    import::write(self, &mut remote, Path::new(s(0)), &a[1])
                }
                _ => unreachable!(),
            }
        })();
        if let Some(slot) = pending {
            let mut lock = slot.lock();
            if lock.as_ref().is_some_and(|id| Arc::ptr_eq(id, cancel)) {
                lock.take();
            }
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    #[test]
    fn source_ids_preserve_case_and_validate_urls() -> Result<()> {
        assert_eq!(
            normalize(
                "gdrive",
                "https://docs.google.com/document/d/HelloWorld_X/edit"
            )?,
            "HelloWorld_X"
        );
        assert_eq!(
            normalize(
                "notion",
                "https://www.notion.so/w/Title-ABcd0123456789012345678901234567?p=1"
            )?,
            "abcd0123456789012345678901234567"
        );
        for url in [
            "https://notion.so.example.org/123456789012345678901234567890ab",
            "../bad",
            "",
            "https://drive.google.com.example.org/?id=HelloWorld_X",
        ] {
            assert!(normalize("notion", url).is_err() && normalize("gdrive", url).is_err());
        }
        Ok(())
    }
    #[test]
    fn credentials_are_private_and_refuse_loose_permissions() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let dir = temp.path().canonicalize()?;
        let app = App::new(dir.clone(), futures_channel::mpsc::unbounded().0);
        let payload = json!({"id":"test","secret":"sample"});
        auth::save(&app, "client", &payload)?;
        let folder = dir.join("credentials");
        let file = folder.join("client.json");
        assert_eq!(folder.metadata()?.permissions().mode() & 0o777, 0o700);
        assert_eq!(file.metadata()?.permissions().mode() & 0o777, 0o600);
        assert_eq!(auth::read(&app, "client")?, payload);
        fs::set_permissions(&file, fs::Permissions::from_mode(0o644))?;
        assert!(auth::read(&app, "client").is_err());
        Ok(())
    }
    #[test]
    fn only_mounted_cached_docs_in_active_account_are_searchable() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path().canonicalize()?;
        let app = Arc::new(App::new(root, futures_channel::mpsc::unbounded().0));
        app.plugins.lock().drive = true;
        let grant = json!({"scopeKey":"one","method":"google-picker","access_token":"mock"});
        auth::save(&app, "gdrive", &grant)?;
        *app.sources.drive.scope.lock() = "one".into();
        let cancel = Cancel::default();
        let id = "AbC_Doc1234";
        let mut doc = Document::new(json!({"id":id,"kind":"doc","title":"Source"}));
        doc.bytes = b"Cached needle".to_vec();
        doc.render = "markdown".into();
        doc.ext = ".md".into();
        let dir = app.cache("gdrive", "one");
        app.cache_document("gdrive", &dir, &doc)?;
        let mut index = sidebar("gdrive", &grant);
        let mut node = cached_node(&doc.item, &Value::Null);
        node["cached"] = json!(true);
        index["nodes"][id] = node;
        app.persist("gdrive", &index, "test")?;
        assert!(app.search_sources().0.is_empty());
        index["rootIds"] = json!([id]);
        app.persist("gdrive", &index, "test")?;
        let auth = app.dispatch("GetSourceAuthStatus", &[json!("gdrive")], &cancel)?;
        assert!(!auth.to_string().contains("mock"));
        let page = app.dispatch("ReadGDriveFile", &[json!(id), json!(false)], &cancel)?;
        assert_eq!(page["fromCache"], true);
        assert_eq!(app.search("", "needle", true, &cancel)?[0]["sourceId"], id);
        let scopes = app.search_sources().1;
        app.dispatch("DisconnectSource", &[json!("gdrive")], &cancel)?;
        assert!(!app.valid_scope("gdrive", &scopes));
        assert!(app.search_sources().0.is_empty() && !dir.exists());
        Ok(())
    }
}
