use super::*;
use crate::document::classify;
use regex::Regex;
use reqwest::{
    StatusCode,
    blocking::{RequestBuilder, Response},
};
use std::{sync::LazyLock, thread};

pub(super) struct Remote<'a> {
    pub app_kind: &'a str,
    pub mode: &'a str,
    pub cancel: &'a Cancel,
    http: Client,
    token: &'a str,
    session: String,
    version: String,
    sequence: u64,
    #[cfg(test)]
    replies: std::cell::RefCell<std::collections::VecDeque<(&'static str, u16, String)>>,
}
pub(super) struct Document {
    pub item: Value,
    pub children: Vec<Value>,
    pub bytes: Vec<u8>,
    pub ext: String,
    pub render: String,
    pub truncated: bool,
    pub search_text: String,
}
impl Document {
    pub fn new(item: Value) -> Self {
        Self {
            item,
            children: vec![],
            bytes: vec![],
            ext: String::new(),
            render: "unsupported".into(),
            truncated: false,
            search_text: String::new(),
        }
    }
}
static NOTION_NEXT: Mutex<Option<Instant>> = Mutex::new(None);
static DRIVE_NEXT: Mutex<Option<Instant>> = Mutex::new(None);
impl<'a> Remote<'a> {
    pub fn new(provider: &'a str, grant: &'a Value, cancel: &'a Cancel) -> Result<Self> {
        let token = string(&grant["access_token"]);
        ensure!(!token.is_empty(), "Sign in to this source first");
        Ok(Self {
            app_kind: provider,
            mode: string(&grant["method"]),
            cancel,
            http: client_http()?,
            token,
            session: String::new(),
            version: "2025-06-18".into(),
            sequence: 0,
            #[cfg(test)]
            replies: Default::default(),
        })
    }
    fn wait(&self, duration: Duration) -> Result<()> {
        let end = Instant::now() + duration;
        loop {
            check(self.cancel)?;
            let left = end.saturating_duration_since(Instant::now());
            if left.is_zero() {
                break;
            }
            thread::sleep(left.min(Duration::from_millis(120)))
        }
        Ok(())
    }
    fn send(&self, request: RequestBuilder) -> Result<Response> {
        let google = self.app_kind == "gdrive";
        let (next, spacing) = if google {
            (&DRIVE_NEXT, 40)
        } else {
            (&NOTION_NEXT, 334)
        };
        let req = request.bearer_auth(self.token);
        for attempt in 0..4 {
            check(self.cancel)?;
            let wait = {
                let mut next = next.lock();
                let now = Instant::now();
                let due = next.unwrap_or(now).max(now);
                *next = Some(due + Duration::from_millis(spacing));
                due - now
            };
            self.wait(wait)?;
            #[cfg(test)]
            let response: Response = {
                let request = req.try_clone().unwrap().build()?;
                let (target, status, body) = self
                    .replies
                    .borrow_mut()
                    .pop_front()
                    .expect("Unexpected provider call");
                assert!(
                    request.url().as_str().contains(target),
                    "unexpected endpoint {}",
                    request.url().path()
                );
                assert!(request.headers().contains_key("authorization"));
                axum::http::Response::builder()
                    .status(status)
                    .header("Retry-After", "0")
                    .body(body)?
                    .into()
            };
            #[cfg(not(test))]
            let response = req
                .try_clone()
                .context("Unrepeatable request")?
                .send()
                .map_err(|e| e.without_url())?;
            check(self.cancel)?;
            match response.status() {
                StatusCode::TOO_MANY_REQUESTS | StatusCode::SERVICE_UNAVAILABLE if attempt < 3 => {
                    let retry = response
                        .headers()
                        .get("Retry-After")
                        .and_then(|s| s.to_str().ok())
                        .and_then(|s| {
                            s.parse::<u64>().ok().or_else(|| {
                                chrono::DateTime::parse_from_rfc2822(s).ok().map(|t| {
                                    (t.timestamp() - chrono::Utc::now().timestamp()).max(1) as u64
                                })
                            })
                        })
                        .unwrap_or(1 << attempt);
                    ensure!(retry <= 60, "Source rate limited. Try again later.");
                    let mut clock = next.lock();
                    let due = Instant::now() + Duration::from_secs(retry);
                    *clock = Some(clock.unwrap_or(due).max(due));
                    continue;
                }
                StatusCode::UNAUTHORIZED => bail!("Authorization expired. Sign in again."),
                code if !code.is_success() => bail!("{} HTTP {code}", self.app_kind),
                _ => return Ok(response),
            }
        }
        bail!("Source rate limited")
    }
    pub fn google(&self, path: &str, params: &[(&str, &str)]) -> Json {
        let r = self.send(
            self.http
                .get(format!("https://www.googleapis.com/drive/v3/{path}"))
                .query(params),
        )?;
        Ok(serde_json::from_slice(&body(r, 8 << 20)?)?)
    }
    pub fn notion(&self, path: &str, input: Option<Value>) -> Json {
        let url = format!("https://api.notion.com/v1/{path}");
        let request = if let Some(data) = input {
            self.http.post(url).json(&data)
        } else {
            self.http.get(url)
        };
        let r = self.send(request.header("Notion-Version", "2025-09-03"))?;
        Ok(serde_json::from_slice(&body(r, 8 << 20)?)?)
    }
    fn rpc(&mut self, method: &str, params: Value) -> Json {
        self.sequence += 1;
        let notification = method.starts_with("notifications/");
        let mut data = json!({"jsonrpc":"2.0","method":method,"params":params});
        if !notification {
            data["id"] = json!(self.sequence);
        }
        let mut req = self
            .http
            .post(auth::MCP)
            .header("Accept", "application/json, text/event-stream")
            .json(&data);
        if !self.session.is_empty() {
            req = req.header("Mcp-Session-Id", &self.session);
        }
        if method != "initialize" {
            req = req.header("MCP-Protocol-Version", &self.version);
        }
        let response = self.send(req)?;
        if let Some(s) = response.headers().get("Mcp-Session-Id") {
            self.session = s.to_str()?.to_string()
        }
        if notification {
            return Ok(Value::Null);
        }
        let sse = response
            .headers()
            .get("Content-Type")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|s| s.contains("text/event-stream"));
        let response = if sse {
            read_sse(response, self.sequence)?
        } else {
            serde_json::from_slice(&body(response, 16 << 20)?)?
        };
        ensure!(
            response["id"] == self.sequence && response["error"].is_null(),
            "MCP request failed: {method}"
        );
        Ok(response["result"].clone())
    }
    pub fn mcp(&mut self, method: &str, params: Value) -> Json {
        if self.sequence == 0 {
            let result=self.rpc("initialize",json!({"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"iris","version":"0.1"}}))?;
            let v = string(&result["protocolVersion"]);
            ensure!(
                matches!(v, "2025-03-26" | "2025-06-18" | "2025-11-25"),
                "Unsupported MCP revision"
            );
            self.version = v.into();
            self.rpc("notifications/initialized", json!({}))?;
        }
        self.rpc(method, params)
    }
    pub fn tool(&mut self, tool: &str, args: Value) -> Json {
        let result = self.mcp("tools/call", json!({"name":tool,"arguments":args}))?;
        ensure!(!flag(&result["isError"]), "Notion {tool} failed");
        if result["structuredContent"].is_object() {
            return Ok(result["structuredContent"].clone());
        }
        let text = list(&result["content"])
            .iter()
            .filter_map(|c| c["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n");
        Ok(serde_json::from_str(&text).unwrap_or_else(|_| json!({"text":text})))
    }
    pub fn browse(
        &mut self,
        scope: &str,
        parent: &str,
        query: &str,
        filter: &str,
    ) -> Result<Vec<Value>> {
        if self.app_kind == "notion" {
            return self.notion_browse(query);
        }
        if !parent.is_empty() {
            normalize("gdrive", parent)?;
        }
        let drives = scope == "shared-drives" && parent.is_empty();
        let mut q = String::from("trashed = false");
        if !parent.is_empty() {
            q += &format!(" and '{parent}' in parents")
        } else if scope == "shared-with-me" {
            q += " and sharedWithMe"
        } else if query.is_empty() && self.mode != "google-picker" {
            q += " and 'root' in parents"
        }
        if !query.trim().is_empty() {
            q += &format!(
                " and name contains '{}'",
                query.replace('\\', "\\\\").replace('\'', "\\'")
            )
        }
        let mut results = vec![];
        let mut page = String::new();
        for _ in 0..5 {
            let fields = format!("nextPageToken,files({META})");
            let mut params = if drives {
                vec![
                    ("pageSize", "100"),
                    ("fields", "nextPageToken,drives(id,name)"),
                ]
            } else {
                vec![
                    ("q", q.as_str()),
                    ("fields", &fields),
                    ("pageSize", "100"),
                    ("supportsAllDrives", "true"),
                    ("includeItemsFromAllDrives", "true"),
                ]
            };
            if !page.is_empty() {
                params.push(("pageToken", &page))
            }
            let data = self.google(if drives { "drives" } else { "files" }, &params)?;
            for v in list(&data[if drives { "drives" } else { "files" }]) {
                let mut item = drive_item(v)?;
                if drives {
                    item["kind"] = json!("folder");
                    item["isSharedDrive"] = json!(true);
                }
                if filter.is_empty()
                    || filter == "all"
                    || item["kind"] == filter
                    || item["kind"] == "folder"
                {
                    results.push(item)
                }
            }
            page = string(&data["nextPageToken"]).to_owned();
            if page.is_empty() {
                break;
            }
        }
        Ok(results)
    }
    pub fn fetch(&mut self, id: &str, children: bool, download: bool) -> Result<Document> {
        let id = normalize(self.app_kind, id)?;
        if self.app_kind == "notion" {
            return self.notion_document(&id, children, download);
        }
        let mut meta = self.google(
            &format!("files/{id}"),
            &[("fields", META), ("supportsAllDrives", "true")],
        )?;
        let mut target = id.clone();
        for _ in 0..4 {
            if meta["mimeType"] != "application/vnd.google-apps.shortcut" {
                break;
            }
            target = normalize("gdrive", string(&meta["shortcutDetails"]["targetId"]))?;
            meta = self.google(
                &format!("files/{target}"),
                &[("fields", META), ("supportsAllDrives", "true")],
            )?;
        }
        ensure!(!flag(&meta["trashed"]), "File has been removed");
        let mut item = drive_item(&meta)?;
        item["id"] = json!(id);
        if target != id {
            item["isShortcut"] = json!(true);
            item["targetId"] = json!(target)
        }
        let mut doc = Document::new(item);
        let kind = string(&doc.item["kind"]);
        if kind == "folder" {
            if children {
                doc.children = self.browse("my-drive", &target, "", "")?;
                doc.truncated = doc.children.len() == 500;
            }
            return Ok(doc);
        }
        if !download {
            return Ok(doc);
        }
        let (ext, mode, export) = match kind {
            "doc" => (".md".into(), "markdown", "text/markdown"),
            "sheet" => (".csv".into(), "csv", "text/csv"),
            "slide" => (".pdf".into(), "pdf", "application/pdf"),
            _ => {
                if string(&meta["mimeType"]).starts_with("application/vnd.google-apps.")
                    || doc.item["size"].as_u64().unwrap_or(0) > 50 << 20
                {
                    return Ok(doc);
                }
                let (mode, ext) = classify(string(&meta["name"]));
                let mode = match mode {
                    "table" => "csv",
                    "binary" if string(&meta["mimeType"]).starts_with("text/") => "code",
                    "binary" => "unsupported",
                    _ => mode,
                };
                (ext, mode, "")
            }
        };
        doc.render = mode.to_string();
        doc.ext = ext;
        let request = if export.is_empty() {
            self.http.get(format!("https://www.googleapis.com/drive/v3/files/{target}?alt=media&supportsAllDrives=true"))
        } else {
            self.http
                .get(format!(
                    "https://www.googleapis.com/drive/v3/files/{target}/export"
                ))
                .query(&[("mimeType", export)])
        };
        doc.bytes = body(
            self.send(request)?,
            if export.is_empty() {
                50 << 20
            } else {
                10 << 20
            },
        )?;
        if kind == "slide" {
            let r = self
                .http
                .get(format!(
                    "https://www.googleapis.com/drive/v3/files/{target}/export"
                ))
                .query(&[("mimeType", "text/plain")]);
            if let Ok(bytes) = self.send(r).and_then(|r| body(r, 2 << 20)) {
                doc.search_text = String::from_utf8_lossy(&bytes).into_owned()
            }
        }
        if kind == "doc" {
            doc.bytes = clean_markdown(&String::from_utf8_lossy(&doc.bytes)).into_bytes()
        }
        Ok(doc)
    }
    pub fn changes(&self, token: &str) -> Result<(String, Vec<String>)> {
        if token.is_empty() {
            let data = self.google("changes/startPageToken", &[("supportsAllDrives", "true")])?;
            return Ok((string(&data["startPageToken"]).to_string(), vec![]));
        }
        let mut page = token.to_string();
        let mut ids = vec![];
        for _ in 0..12 {
            let rows = self.google(
                "changes",
                &[
                    ("pageToken", &page),
                    (
                        "fields",
                        "nextPageToken,newStartPageToken,changes(fileId,removed,file(parents))",
                    ),
                    ("supportsAllDrives", "true"),
                    ("includeItemsFromAllDrives", "true"),
                ],
            )?;
            for row in list(&rows["changes"]) {
                ids.push(string(&row["fileId"]).to_owned());
                ids.extend(
                    list(&row["file"]["parents"])
                        .iter()
                        .map(|x| string(x).to_owned()),
                );
            }
            page = string(&rows["nextPageToken"]).into();
            if page.is_empty() {
                page = string(&rows["newStartPageToken"]).into();
                break;
            }
        }
        Ok((page, ids))
    }
}
const META: &str = "id,name,mimeType,webViewLink,parents,size,modifiedTime,md5Checksum,trashed,shortcutDetails(targetId,targetMimeType)";
fn drive_item(v: &Value) -> Json {
    let id = normalize("gdrive", string(&v["id"]))?;
    let mime = string(&v["mimeType"]);
    let kind = match mime
        .strip_prefix("application/vnd.google-apps.")
        .unwrap_or("")
    {
        "document" => "doc",
        "folder" => "folder",
        "spreadsheet" => "sheet",
        "presentation" => "slide",
        "shortcut" => "shortcut",
        _ => "file",
    };
    let link = match kind {
        "doc" => format!("https://docs.google.com/document/d/{id}/edit"),
        "sheet" => format!("https://docs.google.com/spreadsheets/d/{id}/edit"),
        "slide" => format!("https://docs.google.com/presentation/d/{id}/edit"),
        "folder" => format!("https://drive.google.com/drive/folders/{id}"),
        _ => format!("https://drive.google.com/file/d/{id}/view"),
    };
    Ok(
        json!({"id":id,"kind":kind,"title":v["name"],"url":link,"mimeType":mime,"parentId":string(&v["parents"][0]),"hasChildren":kind=="folder",
 "size":string(&v["size"]).parse::<u64>().unwrap_or(0),"lastEditedAt":string(&v["modifiedTime"]),"md5Checksum":string(&v["md5Checksum"])}),
    )
}
pub(super) fn read_sse(reader: impl Read, id: u64) -> Json {
    use std::io::{BufRead, BufReader};
    let mut body = String::new();
    for line in BufReader::new(reader.take(16 << 20)).lines() {
        let line = line?;
        if let Some(raw) = line.strip_prefix("data:") {
            body.push_str(raw.trim_start());
            body.push('\n');
        } else if line.is_empty() {
            if let Ok(data) = serde_json::from_str::<Value>(&body)
                && data["id"] == id
            {
                return Ok(data);
            }
            body.clear();
        }
    }
    bail!("Missing MCP response")
}
pub(super) fn clean_markdown(raw: &str) -> String {
    static DATA: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?m)^\[([^\]]+)\]:\s*<?(data:image/[^;]+;base64,[A-Za-z0-9+/=]+)>?\s*$")
            .unwrap()
    });
    let mut md = DATA.replace_all(raw, "").into_owned();
    for m in DATA.captures_iter(raw) {
        md = md.replace(&format!("][{}]", &m[1]), &format!("]({})", &m[2]));
    }
    md.replace("\r\n", "\n")
        .replace("<empty-block/>", "")
        .trim()
        .to_owned()
        + "\n"
}

#[cfg(test)]
mod tests {
    use super::*;
    const DOC: &str = "AbCD_123456789";
    const PAGE: &str = "aa11bb22cc33dd44ee55ff6600112233";
    const CHILD: &str = "aa11bb22cc33dd44ee55ff6600112244";

    #[test]
    fn drive_export_import_and_collision_are_local() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let root = tmp.path().canonicalize()?;
        fs::write(root.join("hello.md"), "Keep me")?;
        let app = App::new(root.join(".profile"), futures_channel::mpsc::unbounded().0);
        app.plugins.lock().drive = true;
        let grant = json!({"method":"google-picker","access_token":"mock_secret"});
        let cancel = Cancel::default();
        let mut remote = Remote::new("gdrive", &grant, &cancel)?;
        remote.replies.borrow_mut().extend([
            ("files/", 429, String::new()),
            (
                "files/",
                200,
                json!({"id":DOC,"name":"hello","mimeType":"application/vnd.google-apps.document"})
                    .to_string(),
            ),
            ("/export?", 200, "# Hello\r\n".into()),
        ]);
        let req = json!({"id":DOC,"targetDir":"","conflict":"rename","frontmatter":true});
        let result = import::write(&app, &mut remote, &root, &req)?;
        assert_eq!(result["mainPath"], "hello (2).md");
        assert_eq!(result["kind"], "doc");
        assert_eq!(result["renamed"], 1);
        assert_eq!(fs::read_to_string(root.join("hello.md"))?, "Keep me");
        let text = fs::read_to_string(root.join("hello (2).md"))?;
        assert!(text.contains(DOC) && !text.contains("mock_secret") && text.ends_with("# Hello\n"));
        assert!(remote.replies.borrow().is_empty());
        Ok(())
    }
    #[test]
    fn drive_changes_collects_folder_and_file_ids() -> Result<()> {
        let grant = json!({"method":"google-oauth","access_token":"dummy"});
        let cancel = Cancel::default();
        let remote = Remote::new("gdrive", &grant, &cancel)?;
        remote.replies.borrow_mut().extend([
           ("changes?",200,json!({"nextPageToken":"next","changes":[{"fileId":DOC,"file":{"parents":["Folder_12345"]}}]}).to_string()),
           ("pageToken=next",200,json!({"newStartPageToken":"end","changes":[]}).to_string()),
        ]);
        let (token, ids) = remote.changes("start")?;
        assert_eq!(token, "end");
        assert!(ids.contains(&DOC.to_owned()) && ids.contains(&"Folder_12345".into()));
        Ok(())
    }
    #[test]
    fn notion_rest_database_nodes_are_containers() -> Result<()> {
        let grant = json!({"method":"rest-token","access_token":"dummy"});
        let cancel = Cancel::default();
        let mut remote = Remote::new("notion", &grant, &cancel)?;
        remote.replies.borrow_mut().extend([
            ("/pages/", 404, String::new()),
            (
                "/databases/",
                200,
                json!({"id":PAGE,"object":"database","title":"Base","data_sources":[{"id":PAGE}]})
                    .to_string(),
            ),
            (
                "/query",
                200,
                json!({"results":[{"object":"page","id":CHILD,"title":"Article"}]}).to_string(),
            ),
        ]);
        let doc = remote.fetch(PAGE, true, true)?;
        assert_eq!(doc.item["kind"], "database");
        assert!(doc.bytes.is_empty());
        assert_eq!(doc.children[0]["parentId"], PAGE);
        assert_eq!(doc.children[0]["title"], "Article");
        Ok(())
    }
    #[test]
    fn failed_child_import_does_not_write_parent() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let app = App::new(
            temp.path().join("state"),
            futures_channel::mpsc::unbounded().0,
        );
        app.plugins.lock().notion = true;
        let grant = json!({"method":"rest-token","access_token":"dummy"});
        let cancel = Cancel::default();
        let mut remote = Remote::new("notion", &grant, &cancel)?;
        remote.replies.borrow_mut().extend([
            (
                "/pages/",
                200,
                json!({"id":PAGE,"object":"page","title":"Parent"}).to_string(),
            ),
            (
                "/children?",
                200,
                json!({"results":[{"id":CHILD,"type":"child_page","child_page":{"title":"Next"}}]})
                    .to_string(),
            ),
            (
                "/pages/",
                200,
                json!({"id":CHILD,"object":"page","title":"Next"}).to_string(),
            ),
            ("/children?", 500, String::new()),
        ]);
        let result = import::write(
            &app,
            &mut remote,
            temp.path(),
            &json!({"id":PAGE,"includeChildren":true}),
        );
        assert!(result.unwrap_err().to_string().contains("500"));
        assert_eq!(fs::read_dir(temp.path())?.count(), 0);
        Ok(())
    }
    #[test]
    fn notion_mcp_negotiation_and_page_cleanup() -> Result<()> {
        let grant = json!({"method":"mcp-oauth","access_token":"dummy"});
        let cancel = Cancel::default();
        let mut remote = Remote::new("notion", &grant, &cancel)?;
        remote.replies.borrow_mut().extend([
          ("/mcp",200,json!({"id":1,"result":{"protocolVersion":"2025-06-18"}}).to_string()),
          ("/mcp",202,String::new()),
          ("/mcp",200,json!({"id":3,"result":{"structuredContent":{"title":"Parent","text":format!("<content># Intro\n<page url=\"https://www.notion.so/{CHILD}\">Child</page></content>")}}}).to_string())
        ]);
        let doc = remote.fetch(PAGE, true, true)?;
        assert_eq!(doc.children[0]["id"], CHILD);
        assert!(String::from_utf8(doc.bytes)?.starts_with("# Intro\n[Child]("));
        Ok(())
    }
    #[test]
    fn sse_skips_notifications_and_unrelated_responses() -> Result<()> {
        let stream = b":ping\n\ndata: {\"id\":1}\n\ndata: {\"id\":2,\ndata: \"result\":42}\n\n";
        assert_eq!(read_sse(stream.as_slice(), 2)?["result"], 42);
        assert!(read_sse(stream.as_slice(), 3).is_err());
        Ok(())
    }
}
