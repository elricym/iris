// Imports read and validate the whole plan before writing to the checkout.
// The HTTP transport for user-supplied images is separate from provider HTTP:
// no environment proxy, pinned public IPs, redirects revalidated, no credentials.
use super::*;
use crate::document::relative;
use base64::{Engine, engine::general_purpose::STANDARD};
use regex::Regex;
use sha2::{Digest, Sha256};
use std::{
    net::{IpAddr, ToSocketAddrs},
    sync::LazyLock,
};

fn public(ip: IpAddr) -> bool {
    match ip.to_canonical() {
        IpAddr::V4(ip) => {
            let [a, b, c, _] = ip.octets();
            !(ip.is_loopback()
                || ip.is_unspecified()
                || ip.is_private()
                || ip.is_link_local()
                || ip.is_documentation()
                || ip.is_multicast()
                || a == 0
                || a >= 240
                || a == 100 && (64..128).contains(&b)
                || a == 192 && b == 0 && c == 0
                || a == 198 && (18..=19).contains(&b))
        }
        IpAddr::V6(ip) => {
            let [a, b, ..] = ip.segments();
            (0x2000..=0x3fff).contains(&a)
                && a != 0x2002
                && !(a == 0x2001 && (b <= 0x1ff || b == 0xdb8))
        }
    }
}
fn fetch_image(raw: &str) -> Result<Vec<u8>> {
    let mut url = url::Url::parse(raw)?;
    for _ in 0..6 {
        ensure!(
            matches!(url.scheme(), "http" | "https")
                && url.username().is_empty()
                && url.password().is_none(),
            "Invalid image URL"
        );
        let host = url
            .host_str()
            .context("Missing host")?
            .trim_matches(['[', ']']);
        let port = url.port_or_known_default().context("Invalid image port")?;
        let addrs: Vec<_> = (host, port).to_socket_addrs()?.collect();
        ensure!(
            !addrs.is_empty() && addrs.iter().all(|a| public(a.ip())),
            "Blocked non-public image"
        );
        let client = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(30))
            .resolve_to_addrs(host, &addrs)
            .build()?;
        let response = client
            .get(url.clone())
            .send()
            .map_err(|e| e.without_url())?;
        ensure!(
            response.remote_addr().is_some_and(|a| public(a.ip())),
            "Blocked address"
        );
        if response.status().is_redirection() {
            url = url.join(
                response
                    .headers()
                    .get("location")
                    .context("Missing redirect")?
                    .to_str()?,
            )?;
            continue;
        }
        ensure!(response.status().is_success(), "Image download failed");
        return body(response, 15 << 20);
    }
    bail!("Redirect limit")
}
fn image(raw: &str, network: bool) -> Result<(String, Vec<u8>)> {
    let bytes = if raw.starts_with("data:image/") {
        let (_, data) = raw
            .split_once(";base64,")
            .context("Invalid embedded image")?;
        ensure!(data.len() <= 20 << 20, "Image exceeds limit");
        STANDARD.decode(data)?
    } else {
        ensure!(network, "External images disabled");
        fetch_image(raw)?
    };
    let ext = match bytes.as_slice() {
        [137, 80, 78, 71, 13, 10, 26, 10, ..] => "png",
        [255, 216, 255, ..] => "jpg",
        b if b.starts_with(b"GIF87a") || b.starts_with(b"GIF89a") => "gif",
        b if b.starts_with(b"RIFF") && b.get(8..12) == Some(b"WEBP") => "webp",
        b if b.get(4..12) == Some(b"ftypavif") => "avif",
        _ => bail!("Unsupported image type"),
    };
    let digest = hex::encode(Sha256::digest(&bytes));
    Ok((format!("{}.{}", &digest[..24], ext), bytes))
}
fn rewrite(md: &str, mut map: impl FnMut(&str) -> Option<String>) -> String {
    static RE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?i)(!\[[^\]\n]*\]\(<?|<img\b[^>]*?\bsrc=["'])(https?://[^\s"'<>\)]+|data:image/[^;]+;base64,[0-9A-Za-z+/=]+|iris-blob:[a-z0-9.]+)"#).unwrap()
    });
    let mut out = String::new();
    let mut fenced = None;
    for line in md.split_inclusive('\n') {
        let trim = line.trim_start();
        if let Some(fence) = ["```", "~~~"].into_iter().find(|f| trim.starts_with(f)) {
            if fenced == Some(fence) {
                fenced = None
            } else if fenced.is_none() {
                fenced = Some(fence)
            }
            out.push_str(line);
            continue;
        }
        if fenced.is_some() {
            out.push_str(line);
            continue;
        }
        for (i, part) in line.split('`').enumerate() {
            if i != 0 {
                out.push('`')
            }
            if i % 2 == 1 {
                out.push_str(part);
                continue;
            }
            out.push_str(&RE.replace_all(part, |m: &regex::Captures| {
                map(&m[2])
                    .map(|dest| format!("{}{dest}", &m[1]))
                    .unwrap_or_else(|| m[0].to_owned())
            }));
        }
    }
    out
}
pub fn cache_images(blobs: &Path, md: &str) -> Result<String> {
    let mut n = 0;
    Ok(rewrite(md, |src| {
        if !src.starts_with("data:") || n >= 100 {
            return None;
        }
        n += 1;
        let (file, bytes) = image(src, false).ok()?;
        atomic(&blobs.join(&file), &bytes).ok()?;
        Some(format!("iris-blob:{file}"))
    }))
}
pub fn resolve_images(app: &App, blobs: &Path, md: &str) -> String {
    rewrite(md, |s| {
        app.assets.url(blobs, s.strip_prefix("iris-blob:")?).ok()
    })
}
fn safe_title(raw: &str) -> String {
    let s = raw
        .chars()
        .map(|c| match c {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '-',
            c if c.is_control() => ' ',
            _ => c,
        })
        .collect::<String>();
    let s = s.split_whitespace().collect::<Vec<_>>().join(" ");
    let s = s
        .trim_matches([' ', '.'])
        .chars()
        .take(80)
        .collect::<String>();
    let mut s = s.trim_matches([' ', '.']).to_string();
    while s.len() > 210 {
        s.pop();
    }
    if s.is_empty() {
        s = "Untitled".into()
    }
    let base = s.split('.').next().unwrap().to_ascii_uppercase();
    if matches!(base.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || ["COM", "LPT"].iter().any(|p| {
            base.strip_prefix(p)
                .is_some_and(|v| v.len() == 1 && v.parse::<u8>().is_ok())
        })
    {
        s.insert(0, '_')
    }
    s
}
fn allocate(
    root: &Path,
    rel: &Path,
    taken: &mut HashSet<String>,
    overwrite: bool,
) -> Result<PathBuf> {
    let stem = rel
        .file_stem()
        .context("Missing file name")?
        .to_string_lossy();
    let ext = rel
        .extension()
        .map(|v| format!(".{}", v.to_string_lossy()))
        .unwrap_or_default();
    for i in 1..=10000 {
        let dest = if i == 1 {
            rel.to_owned()
        } else {
            rel.with_file_name(format!("{stem} ({i}){ext}"))
        };
        let full = inside(root, pathstr(&dest), true)?;
        if (!full.exists() || overwrite && full.is_file())
            && taken.insert(pathstr(&dest).to_lowercase())
        {
            return Ok(dest);
        }
    }
    bail!("Too many duplicate names")
}
pub(super) fn write(app: &App, remote: &mut Remote, root: &Path, req: &Value) -> Json {
    let provider = remote.app_kind;
    ensure!(root.is_absolute() && root.is_dir(), "Invalid destination");
    let folder = string(&req["targetDir"]).trim();
    let target = if folder.is_empty() || folder == "." {
        PathBuf::new()
    } else {
        relative(folder)?
    };
    let overwrite = string(&req["conflict"]) == "overwrite";
    let mut todo = std::collections::VecDeque::from([(
        normalize(provider, string(&req["id"]))?,
        target.clone(),
        0,
    )]);
    let mut seen = HashSet::new();
    let mut plan = vec![];
    let mut assets = vec![];
    let mut skipped = vec![];
    let mut taken = HashSet::new();
    let mut total = 0;
    let mut renamed = 0;
    let mut overwritten = 0;
    let mut failed = 0;
    let mut title = String::new();
    let mut kind = String::new();
    let mut truncated = false;
    while let Some((id, folder, depth)) = todo.pop_front() {
        check(remote.cancel)?;
        if !seen.insert(id.clone()) {
            continue;
        }
        if plan.len() >= 50 || seen.len() > 150 {
            truncated = true;
            break;
        }
        let mut doc = match remote.fetch(&id, true, true) {
            Ok(doc) => doc,
            Err(e)
                if depth > 0
                    && (e.to_string().contains("404") || e.to_string().contains("403")) =>
            {
                skipped.push(id);
                continue;
            }
            Err(e) => return Err(e),
        };
        let item = &doc.item;
        if depth == 0 {
            title = string(&item["title"]).to_owned();
            kind = string(&item["kind"]).to_owned()
        }
        truncated |= doc.truncated;
        let name = safe_title(string(&item["title"]));
        let container = matches!(string(&item["kind"]), "database" | "folder");
        if !doc.children.is_empty() && (flag(&req["includeChildren"]) || container) {
            if depth < 5 {
                for child in &doc.children {
                    if child["kind"] == "database" {
                        skipped.push(string(&child["title"]).into());
                        continue;
                    }
                    if !flag(&req["includeChildren"]) && child["kind"] == "folder" {
                        continue;
                    }
                    let dir = if container && depth == 0 {
                        folder.clone()
                    } else {
                        folder.join(&name)
                    };
                    todo.push_back((normalize(provider, string(&child["id"]))?, dir, depth + 1))
                }
            } else {
                truncated = true;
            }
        }
        if container {
            continue;
        }
        if doc.render == "unsupported" && doc.bytes.is_empty() {
            skipped.push(name);
            continue;
        }
        let ext = &doc.ext;
        ensure!(
            ext.len() < 32
                && ext
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_')),
            "Invalid extension"
        );
        let file = if name.to_lowercase().ends_with(ext) {
            name.clone()
        } else {
            format!("{name}{ext}")
        };
        let base = folder.join(file);
        let path = allocate(root, &base, &mut taken, overwrite)?;
        if path != base {
            renamed += 1
        }
        if root.join(&path).exists() {
            overwritten += 1
        }
        if doc.render == "markdown" {
            let mut text = String::from_utf8(doc.bytes)?;
            if flag(&req["frontmatter"]) {
                let meta = format!(
                    "---\ntitle: {}\nsource: {provider}\n{provider}_id: {}\n{provider}_url: {}\nimported_at: {}\n---\n\n",
                    json!(name),
                    json!(id),
                    json!(item["url"]),
                    json!(now())
                );
                text.insert_str(0, &meta);
            }
            let download = flag(&req["downloadImages"]);
            text = rewrite(&text, |src| {
                if !download && !src.starts_with("data:") {
                    return None;
                }
                if assets.len() + failed >= 100 {
                    truncated = true;
                    return None;
                }
                let Ok((name, data)) = image(src, download) else {
                    failed += 1;
                    return None;
                };
                if total + data.len() > 100 << 20 {
                    failed += 1;
                    return None;
                }
                let Ok(asset) =
                    allocate(root, &target.join("assets").join(name), &mut taken, false)
                else {
                    failed += 1;
                    return None;
                };
                let back = "../".repeat(folder.components().count() - target.components().count());
                let link = format!("{back}{}", pathstr(asset.strip_prefix(&target).ok()?));
                total += data.len();
                assets.push((asset, data));
                Some(link)
            });
            doc.bytes = text.into_bytes();
        }
        total += doc.bytes.len();
        ensure!(total <= 100 << 20, "Import exceeds 100 MiB");
        plan.push((path, doc.bytes));
    }
    ensure!(!plan.is_empty(), "No importable files");
    check(remote.cancel)?;
    ensure!(app.enabled(provider), "plugin disabled");
    let _lock = app.files.lock();
    for (path, bytes) in assets.iter().chain(plan.iter()) {
        let full = inside(root, pathstr(path), true)?;
        ensure!(overwrite || !full.exists(), "Destination changed");
        atomic(&full, bytes)?;
    }
    let mut warnings = vec![];
    if failed > 0 {
        warnings.push(format!("{failed} images could not be saved"))
    }
    if truncated {
        warnings.push("Some children were omitted at the import limit".into())
    }
    let paths =
        |rows: &Vec<(PathBuf, Vec<u8>)>| rows.iter().map(|(p, _)| json!(p)).collect::<Vec<_>>();
    Ok(
        json!({"title":title,"kind":kind,"mainPath":plan[0].0,"files":paths(&plan),"assets":paths(&assets),
       "items":plan.len(),"pages":plan.len(),"imagesLocalized":assets.len(),"imagesFailed":failed,"renamed":renamed,
       "overwritten":overwritten,"skipped":skipped,"warnings":warnings,"truncated":truncated}),
    )
}
pub(super) fn inspect(remote: &mut Remote, raw: &str, depth: usize) -> Json {
    struct Tree {
        max: usize,
        seen: HashSet<String>,
        truncated: bool,
        missing: usize,
    }
    fn walk(remote: &mut Remote, id: &str, level: usize, tree: &mut Tree) -> Json {
        if tree.seen.len() >= 150 {
            tree.truncated = true;
            return Ok(Value::Null);
        }
        if !tree.seen.insert(id.into()) {
            return Ok(Value::Null);
        }
        let doc = match remote.fetch(id, level < tree.max, false) {
            Ok(doc) => doc,
            Err(e)
                if level > 0
                    && (e.to_string().contains("404") || e.to_string().contains("403")) =>
            {
                tree.missing += 1;
                return Ok(Value::Null);
            }
            Err(e) => return Err(e),
        };
        let mut node = json!({"item":doc.item,"readOnly":true});
        let mut children = vec![];
        if level >= tree.max && flag(&doc.item["hasChildren"]) {
            tree.truncated = true;
            node["truncatedBy"] = json!("depth")
        } else {
            for child in doc.children {
                let value = walk(remote, string(&child["id"]), level + 1, tree)?;
                if !value.is_null() {
                    children.push(value)
                }
            }
        }
        node["children"] = Value::Array(children);
        Ok(node)
    }
    let mut tree = Tree {
        max: if depth == 0 { 6 } else { depth.min(12) },
        seen: HashSet::new(),
        truncated: false,
        missing: 0,
    };
    let root = walk(remote, &normalize(remote.app_kind, raw)?, 0, &mut tree)?;
    Ok(
        json!({"root":root,"nodeCount":tree.seen.len(),"truncated":tree.truncated,"inaccessibleCount":tree.missing,
    "maxDepth":tree.max,"maxNodes":150,"method":remote.mode}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_internal_images_before_dialing() {
        for address in [
            "127.0.0.1",
            "0.0.0.0",
            "10.0.0.1",
            "100.64.4.2",
            "192.168.0.1",
            "169.254.169.254",
            "::1",
            "fc00::2",
            "fe80::1234",
            "::ffff:127.0.0.1",
        ] {
            assert!(!public(address.parse().unwrap()));
        }
        assert!(public("1.1.1.1".parse().unwrap()));
        assert!(image("http://127.0.0.1:1/private", true).is_err());
        assert!(image("data:image/png;base64,SGVsbG8=", false).is_err());
    }
    #[test]
    fn markdown_image_rewrite_skips_code() {
        let md = "![a](https://example.org/a)\n`![b](https://example.org/b)`\n```\n![c](https://example.org/c)\n```";
        let local = rewrite(md, |_| Some("assets/a.png".into()));
        assert_eq!(
            local,
            md.replacen("https://example.org/a", "assets/a.png", 1)
        );
    }
    #[test]
    fn titles_and_destination_guards() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        assert_eq!(safe_title(" /hello?* "), "-hello--");
        assert!(safe_title(&"😀".repeat(90)).len() <= 210);
        assert_eq!(safe_title(".."), "Untitled");
        assert!(
            allocate(
                tmp.path(),
                Path::new(".git/hooks/post-commit"),
                &mut HashSet::new(),
                true
            )
            .is_err()
        );
        Ok(())
    }
}
