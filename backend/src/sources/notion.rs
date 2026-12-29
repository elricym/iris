use super::*;
use regex::Regex;
use remote::{Document, Remote, clean_markdown};
use std::sync::LazyLock;

fn rich(input: &Value) -> String {
    list(input)
        .iter()
        .map(|part| {
            let mut s = part["plain_text"]
                .as_str()
                .or_else(|| part["text"]["content"].as_str())
                .unwrap_or_default()
                .to_string();
            let styles = &part["annotations"];
            for (key, before, after) in [
                ("code", "`", "`"),
                ("bold", "**", "**"),
                ("italic", "*", "*"),
                ("strikethrough", "~~", "~~"),
                ("underline", "<u>", "</u>"),
            ] {
                if flag(&styles[key]) {
                    s = format!("{before}{s}{after}")
                }
            }
            if let Some(url) = part["href"]
                .as_str()
                .or_else(|| part["text"]["link"]["url"].as_str())
            {
                s = format!("[{s}]({url})")
            }
            s
        })
        .collect()
}
fn title(v: &Value) -> String {
    if let Some(s) = v["title"].as_str() {
        return s.to_string();
    }
    let t = rich(&v["title"]);
    if !t.is_empty() {
        return t;
    }
    if let Some(props) = v["properties"].as_object() {
        for field in props.values() {
            if field["type"] == "title" || field["title"].is_array() {
                return rich(&field["title"]);
            }
        }
    }
    String::new()
}
fn node(id: &str, label: &str, kind: &str) -> Value {
    let database = matches!(
        kind,
        "database" | "data_source" | "data-source" | "child_database"
    );
    json!({"id":id,"url":format!("https://www.notion.so/{id}"),"title":if label.trim().is_empty(){"Untitled"}else{label.trim()},
       "kind":if database{"database"}else{"page"},"hasChildren":true})
}
fn item(v: &Value) -> Json {
    let id = normalize("notion", v["id"].as_str().unwrap_or(string(&v["url"])))?;
    let kind = v["object"].as_str().unwrap_or(string(&v["type"]));
    let mut item = node(&id, &title(v), kind);
    if let Some(value) = v["last_edited_time"]
        .as_str()
        .or_else(|| v["last_edited_at"].as_str())
    {
        item["lastEditedAt"] = json!(value);
    }
    for p in [
        &v["parent"]["data_source_id"],
        &v["parent"]["database_id"],
        &v["parent"]["page_id"],
        &v["parent_data_source_url"],
    ] {
        if let Ok(parent) = normalize("notion", string(p)) {
            item["parentId"] = json!(parent);
            break;
        }
    }
    if let Some(t) = v["highlight"].as_str().or_else(|| v["snippet"].as_str()) {
        item["snippet"] = json!(t);
    }
    Ok(item)
}
fn markdown_block(block: &Value) -> String {
    let kind = string(&block["type"]);
    let data = &block[kind];
    let s = rich(&data["rich_text"]);
    match kind {
        "heading_1" => format!("# {s}"),
        "heading_2" => format!("## {s}"),
        "heading_3" => format!("### {s}"),
        "bulleted_list_item" => format!("- {s}"),
        "numbered_list_item" => format!("1. {s}"),
        "to_do" => format!("- [{}] {s}", if flag(&data["checked"]) { "x" } else { " " }),
        "quote" | "callout" => format!("> {}", s.replace('\n', "\n> ")),
        "divider" => "---".into(),
        "code" => {
            let fence = if s.contains("```") { "````" } else { "```" };
            format!("{fence}{}\n{s}\n{fence}", string(&data["language"]))
        }
        "equation" => format!("$$\n{}\n$$", string(&data["expression"])),
        "image" | "video" | "audio" | "pdf" | "file" | "bookmark" | "link_preview" | "embed" => {
            let url = data["url"]
                .as_str()
                .or_else(|| data["file"]["url"].as_str())
                .or_else(|| data["external"]["url"].as_str())
                .unwrap_or_default();
            let caption = rich(&data["caption"]);
            format!(
                "{}[{}]({url})",
                if kind == "image" { "!" } else { "" },
                if caption.is_empty() { kind } else { &caption }
            )
        }
        "child_page" | "child_database" => format!(
            "[{}](https://www.notion.so/{})",
            string(&data["title"]),
            string(&block["id"]).replace('-', "")
        ),
        "table_row" => format!(
            "| {} |",
            list(&data["cells"])
                .iter()
                .map(|c| rich(c).replace('|', "\\|"))
                .collect::<Vec<_>>()
                .join(" | ")
        ),
        _ => s,
    }
}
fn mcp_markdown(id: &str, v: &Value) -> Document {
    static CHILD: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?is)<(page|database)\b[^>]*?\burl=["']([^"']+)["'][^>]*>([^<]*)</(?:page|database)>"#).unwrap()
    });
    static CONTENT: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?is)<content>(.*?)</content>").unwrap());
    static TITLE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?is)<(?:page|database)\b[^>]*\btitle=["']([^"']+)["']"#).unwrap()
    });
    static TAG: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?is)</?(?:page|database|content|columns?|callout|synced_block|toggle|summary)(?:\s[^>]*)?>").unwrap()
    });
    let text = string(&v["text"]);
    let database = matches!(string(&v["metadata"]["type"]), "database" | "data_source")
        || v["type"] == "database"
        || text.trim_start().starts_with("<database");
    let name = v["title"]
        .as_str()
        .filter(|s| !s.is_empty())
        .or_else(|| TITLE.captures(text)?.get(1).map(|m| m.as_str()))
        .unwrap_or("Untitled");
    let mut doc = Document::new(node(id, name, if database { "database" } else { "page" }));
    doc.truncated = flag(&v["truncated"]);
    let content = CONTENT
        .captures(text)
        .and_then(|m| m.get(1))
        .map(|m| m.as_str())
        .unwrap_or(text);
    let md = CHILD.replace_all(content, |m: &regex::Captures| {
        if let Ok(child) = normalize("notion", &m[2])
            && child != id
        {
            doc.children.push(node(&child, &m[3], &m[1]));
            return format!("[{}](https://www.notion.so/{child})", &m[3]);
        }
        m[3].to_string()
    });
    if !database {
        doc.render = "markdown".into();
        doc.ext = ".md".into();
        doc.bytes = clean_markdown(&TAG.replace_all(&md, "")).into_bytes();
    }
    doc
}
impl Remote<'_> {
    pub fn notion_browse(&mut self, q: &str) -> Result<Vec<Value>> {
        if let Ok(id) = normalize("notion", q) {
            return Ok(vec![self.notion_document(&id, false, false)?.item]);
        }
        let data = if self.mode == "rest-token" {
            let mut params = json!({"page_size":100});
            if !q.is_empty() {
                params["query"] = json!(q);
            }
            self.notion("search", Some(params))?
        } else {
            let result = self.tool("notion-search", json!({"query":q,"query_type":"internal"}));
            if q.is_empty()
                && result
                    .as_ref()
                    .map_or(true, |r| list(&r["results"]).is_empty())
            {
                self.tool("notion-search", json!({"query":"a"}))?
            } else {
                result?
            }
        };
        let mut items = vec![];
        for row in list(&data["results"]) {
            if matches!(string(&row["type"]), "user" | "team")
                || flag(&row["archived"])
                || flag(&row["in_trash"])
            {
                continue;
            }
            if let Ok(item) = item(row) {
                items.push(item)
            }
        }
        Ok(items)
    }
    fn blocks(
        &self,
        id: &str,
        depth: usize,
        budget: &mut usize,
        doc: &mut Document,
        md: &mut String,
    ) -> Result<()> {
        if depth > 5 || *budget == 0 {
            doc.truncated = true;
            return Ok(());
        }
        let mut cursor = String::new();
        for _ in 0..10 {
            if *budget == 0 {
                doc.truncated = true;
                break;
            }
            *budget -= 1;
            let mut path = format!("blocks/{id}/children?page_size=100");
            if !cursor.is_empty() {
                path += &format!(
                    "&start_cursor={}",
                    percent_encoding::utf8_percent_encode(
                        &cursor,
                        percent_encoding::NON_ALPHANUMERIC
                    )
                )
            }
            let page = self.notion(&path, None)?;
            let mut table = false;
            for b in list(&page["results"]) {
                if flag(&b["archived"]) || flag(&b["in_trash"]) {
                    continue;
                }
                let kind = string(&b["type"]);
                let id = normalize("notion", string(&b["id"]))?;
                let text = markdown_block(b);
                if !text.is_empty() {
                    md.push_str(&text);
                    if kind == "table_row" {
                        md.push('\n');
                        if !table {
                            md.push('|');
                            md.push_str(&" --- |".repeat(list(&b[kind]["cells"]).len()));
                            md.push('\n');
                            table = true;
                        }
                    } else if matches!(kind, "bulleted_list_item" | "numbered_list_item" | "to_do")
                    {
                        md.push('\n')
                    } else {
                        md.push_str("\n\n")
                    }
                }
                if matches!(kind, "child_page" | "child_database") {
                    doc.children
                        .push(node(&id, string(&b[kind]["title"]), kind))
                } else if flag(&b["has_children"]) {
                    self.blocks(&id, depth + 1, budget, doc, md)?;
                }
            }
            cursor = string(&page["next_cursor"]).to_owned();
            if cursor.is_empty() {
                break;
            }
        }
        if !cursor.is_empty() {
            doc.truncated = true;
        }
        Ok(())
    }
    fn database_entries(&mut self, id: &str, sources: &[String], doc: &mut Document) -> Result<()> {
        let mut seen = HashSet::new();
        for source in sources {
            let mut cursor = String::new();
            for _ in 0..5 {
                let rest = self.mode == "rest-token";
                let mut params = if rest {
                    json!({"page_size":100})
                } else {
                    json!({"mode":"rows","limit":100,"data_source_url":source})
                };
                if !cursor.is_empty() {
                    params["start_cursor"] = json!(cursor)
                }
                let result = if rest {
                    self.notion(&format!("data_sources/{source}/query"), Some(params))?
                } else {
                    self.tool("notion-query-data-sources", json!({"data":params}))?
                };
                let rows = if result["rows"].is_array() {
                    &result["rows"]
                } else if result["data"]["rows"].is_array() {
                    &result["data"]["rows"]
                } else {
                    &result["results"]
                };
                for row in list(rows) {
                    let Ok(mut entry) = item(row) else { continue };
                    if !seen.insert(string(&entry["id"]).to_owned()) {
                        continue;
                    }
                    if entry["title"] == "Untitled"
                        && let Some(title) = row
                            .as_object()
                            .and_then(|r| {
                                r.iter().find(|(k, v)| {
                                    !matches!(k.as_str(), "url" | "id" | "type" | "object")
                                        && v.is_string()
                                })
                            })
                            .map(|(_, v)| v)
                    {
                        entry["title"] = title.clone();
                    }
                    entry["parentId"] = json!(id);
                    doc.children.push(entry)
                }
                cursor = string(&result["next_cursor"]).to_owned();
                if cursor.is_empty() {
                    break;
                }
            }
            if !cursor.is_empty() {
                doc.truncated = true
            }
        }
        Ok(())
    }
    pub fn notion_document(
        &mut self,
        id: &str,
        children: bool,
        download: bool,
    ) -> Result<Document> {
        if self.mode == "mcp-oauth" {
            let v = self.tool("notion-fetch", json!({"id":id}))?;
            let mut doc = mcp_markdown(id, &v);
            if doc.item["kind"] == "database" && children {
                static RE: LazyLock<Regex> =
                    LazyLock::new(|| Regex::new("collection://[a-fA-F0-9-]{32,36}").unwrap());
                let urls = RE
                    .find_iter(string(&v["text"]))
                    .map(|m| m.as_str().into())
                    .collect::<Vec<_>>();
                ensure!(
                    !urls.is_empty(),
                    "Notion did not return the database data sources"
                );
                self.database_entries(id, &urls, &mut doc)?;
            }
            return Ok(doc);
        }
        let v = self
            .notion(&format!("pages/{id}"), None)
            .or_else(|_| self.notion(&format!("databases/{id}"), None))
            .or_else(|_| self.notion(&format!("data_sources/{id}"), None))?;
        let mut doc = Document::new(item(&v)?);
        if doc.item["kind"] == "database" {
            if children {
                let mut sources = list(&v["data_sources"])
                    .iter()
                    .filter_map(|s| normalize("notion", string(&s["id"])).ok())
                    .collect::<Vec<_>>();
                if sources.is_empty() {
                    sources.push(id.to_string())
                }
                self.database_entries(id, &sources, &mut doc)?;
            }
        } else if children || download {
            let mut md = String::new();
            self.blocks(id, 0, &mut 35, &mut doc, &mut md)?;
            doc.render = "markdown".into();
            doc.ext = ".md".into();
            doc.bytes = clean_markdown(&md).into_bytes();
        }
        Ok(doc)
    }
}
