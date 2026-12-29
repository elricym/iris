use crate::service::*;
use anyhow::{Context, Result, bail, ensure};
use percent_encoding::percent_decode_str;
use serde_json::{Value, json};
use std::{
    fs,
    io::{Read, Write},
    path::{Component, Path, PathBuf},
    process::Command,
};

pub fn relative(raw: &str) -> Result<PathBuf> {
    ensure!(
        !raw.is_empty() && !raw.contains('\0') && !raw.contains('\\'),
        "Invalid relative path"
    );
    let mut out = PathBuf::new();
    for c in Path::new(raw).components() {
        match c {
            Component::CurDir => (),
            Component::Normal(v) if !v.eq_ignore_ascii_case(".git") => out.push(v),
            _ => bail!("Path outside the workspace"),
        }
    }
    ensure!(!out.as_os_str().is_empty(), "A file path is required");
    Ok(out)
}
/// Check each existing component, including dangling links, before creating
/// anything. Writes and served resources never follow workspace symlinks.
pub fn inside(root: &Path, raw: &str, create: bool) -> Result<PathBuf> {
    let mut path = root.canonicalize()?;
    ensure!(path.is_dir(), "Invalid workspace");
    for part in relative(raw)?.components() {
        path.push(part);
        match path.symlink_metadata() {
            Ok(m) => ensure!(!m.is_symlink(), "Symbolic links are not permitted here"),
            Err(e) if create && e.kind() == std::io::ErrorKind::NotFound => (),
            Err(e) => return Err(e.into()),
        }
    }
    Ok(path)
}
pub fn hidden(n: &str) -> bool {
    matches!(
        n,
        ".git"
            | ".DS_Store"
            | ".iris-inbox"
            | "node_modules"
            | "dist"
            | "build"
            | ".next"
            | ".nuxt"
            | ".svelte-kit"
            | ".mygo"
            | ".venv"
            | ".cache"
            | ".parcel-cache"
            | ".turbo"
            | ".gradle"
            | ".terraform"
            | ".pnpm-store"
            | ".yarn"
            | ".tox"
            | ".mypy_cache"
            | ".pytest_cache"
            | ".ruff_cache"
    )
}
pub fn linked(dir: &Path) -> bool {
    let p = dir.join(".git");
    p.is_file()
        && fs::read_to_string(p)
            .is_ok_and(|s| s.starts_with("gitdir:") && s.contains("/worktrees/"))
}
pub fn classify(file: &str) -> (&'static str, String) {
    let lower = file.to_lowercase();
    let ext = lower.rfind('.').map(|p| &lower[p..]).unwrap_or("");
    let kind = match ext {
        ".md" | ".markdown" | ".mdx" | ".mdown" | ".mkd" | ".mkdn" | ".mdwn" | ".mdtext"
        | ".mdtxt" | ".mdoc" => "markdown",
        ".html" | ".htm" => "html",
        ".pdf" => "pdf",
        ".csv" | ".tsv" => "table",
        ".png" | ".jpg" | ".jpeg" | ".gif" | ".webp" | ".avif" | ".svg" | ".ico" | ".bmp" => {
            "image"
        }
        ".mp4" | ".mov" | ".webm" | ".m4v" | ".mp3" | ".wav" | ".m4a" | ".ogg" | ".flac" => "media",
        ".go" | ".ts" | ".tsx" | ".js" | ".jsx" | ".mjs" | ".cjs" | ".py" | ".pyi" | ".rs"
        | ".java" | ".kt" | ".kts" | ".swift" | ".m" | ".mm" | ".c" | ".h" | ".cpp" | ".hpp"
        | ".cc" | ".cxx" | ".cs" | ".rb" | ".php" | ".lua" | ".pl" | ".r" | ".dart" | ".zig"
        | ".ex" | ".exs" | ".erl" | ".hs" | ".scala" | ".sh" | ".bash" | ".zsh" | ".fish"
        | ".ps1" | ".sql" | ".graphql" | ".gql" | ".proto" | ".json" | ".jsonc" | ".yaml"
        | ".yml" | ".toml" | ".xml" | ".plist" | ".css" | ".scss" | ".sass" | ".less" | ".vue"
        | ".svelte" | ".astro" | ".tf" | ".hcl" | ".ini" | ".cfg" | ".conf" | ".env"
        | ".properties" | ".txt" | ".log" | ".diff" | ".patch" | ".rst" | ".dockerfile"
        | ".makefile" | ".cmake" | ".nix" => "code",
        _ if matches!(
            lower.as_str(),
            "makefile"
                | "gnumakefile"
                | "dockerfile"
                | "jenkinsfile"
                | "vagrantfile"
                | "gemfile"
                | "rakefile"
                | "procfile"
                | "license"
                | "readme"
                | "changelog"
                | ".gitignore"
                | ".gitattributes"
                | ".editorconfig"
                | ".npmrc"
                | ".prettierrc"
        ) =>
        {
            "code"
        }
        _ => "binary",
    };
    (kind, ext.to_string())
}
pub fn stat(root: &Path, rel: &str) -> Json {
    let file = inside(root, rel, false)?;
    let m = file.metadata()?;
    ensure!(m.is_file() || m.is_dir(), "Not a regular file");
    let (mut kind, ext) = classify(name(&file));
    if m.is_dir() {
        kind = "folder";
    }
    if kind == "binary" && m.len() > 0 && m.len() <= 2 << 20 {
        let mut buf = [0u8; 4096];
        let n = fs::File::open(&file)?.read(&mut buf)?;
        if !buf[..n].contains(&0) {
            kind = "code";
        }
    }
    Ok(
        json!({"path":rel,"name":name(&file),"ext":ext,"kind":kind,"size":if m.is_file(){m.len()}else{0},
           "isDir":m.is_dir(),"isBinary":matches!(kind,"binary"|"image"|"pdf"|"media")}),
    )
}
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileNode {
    name: String,
    path: String,
    is_dir: bool,
    is_md: bool,
    #[serde(skip_serializing_if = "String::is_empty")]
    ext: String,
    #[serde(skip_serializing_if = "str::is_empty")]
    kind: &'static str,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    children: Vec<FileNode>,
}
pub fn tree(root: &Path, dir: &Path, cancel: &Cancel) -> Result<Vec<FileNode>> {
    let mut nodes = vec![];
    for file in fs::read_dir(dir)?.flatten() {
        check(cancel)?;
        let path = file.path();
        let Ok(n) = file.file_name().into_string() else {
            continue;
        };
        if hidden(&n) {
            continue;
        }
        let Ok(ty) = file.file_type() else { continue };
        let rel = pathstr(path.strip_prefix(root)?).to_owned();
        let (kind, ext, children) = if ty.is_dir() {
            if linked(&path) {
                continue;
            }
            let Ok(children) = tree(root, &path, cancel) else {
                continue;
            };
            ("", String::new(), children)
        } else if ty.is_file() {
            let (kind, ext) = classify(&n);
            (kind, ext, vec![])
        } else {
            continue;
        };
        nodes.push(FileNode {
            name: n,
            path: rel,
            is_dir: ty.is_dir(),
            is_md: kind == "markdown",
            kind,
            ext,
            children,
        });
    }
    nodes.sort_by_cached_key(|node| (!node.is_dir, node.name.to_lowercase()));
    check(cancel)?;
    Ok(nodes)
}
pub fn entries(root: &Path) -> impl Iterator<Item = walkdir::DirEntry> {
    walkdir::WalkDir::new(root)
        .sort_by_file_name()
        .into_iter()
        .filter_entry(|entry| {
            if entry.depth() == 0 {
                return true;
            }
            let n = name(entry.path());
            !n.starts_with('.')
                && !hidden(n)
                && (!entry.file_type().is_dir() || !linked(entry.path()))
        })
        .filter_map(Result::ok)
        .filter(|e| e.file_type().is_file())
}
fn wiki(root: &Path, raw: &str) -> Result<String> {
    let key = raw
        .split(['#', '|'])
        .next()
        .unwrap_or("")
        .trim()
        .to_lowercase();
    ensure!(!key.is_empty(), "Missing wiki target");
    let md = if key.ends_with(".md") {
        key.clone()
    } else {
        format!("{key}.md")
    };
    for e in entries(root) {
        let rel = pathstr(e.path().strip_prefix(root)?);
        let n = name(e.path()).to_lowercase();
        if rel.eq_ignore_ascii_case(&key)
            || rel.to_lowercase() == md
            || n == md
            || e.path()
                .file_stem()
                .is_some_and(|s| s.to_string_lossy().to_lowercase() == key)
        {
            return Ok(rel.into());
        }
    }
    bail!("Document [[{raw}]] not found")
}
fn normalize(path: &Path) -> Option<PathBuf> {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            Component::CurDir => (),
            Component::Normal(v) => out.push(v),
            Component::ParentDir if out.pop() => (),
            _ => return None,
        }
    }
    Some(out)
}
fn resolve(root: &Path, repo: &str, file: &str, href: &str) -> Json {
    let decode = |s: &str| percent_decode_str(s).decode_utf8_lossy().into_owned();
    let (url, fragment) = href.trim().split_once('#').unwrap_or((href.trim(), ""));
    let frag = decode(fragment);
    let line = frag
        .trim_start_matches(['L', 'l'])
        .split('-')
        .next()
        .and_then(|v| v.parse::<u32>().ok())
        .filter(|_| frag.starts_with(['L', 'l']))
        .unwrap_or(0);
    let raw = url.split('?').next().unwrap_or("");
    let scheme = raw.starts_with("file://");
    let path = if scheme {
        url::Url::parse(raw)?
            .to_file_path()
            .map_err(|_| anyhow::anyhow!("Invalid file URI"))?
    } else {
        PathBuf::from(decode(raw))
    };
    let mut choices = vec![];
    if path.is_absolute() {
        for from in [root, Path::new(repo)] {
            if !from.as_os_str().is_empty()
                && let Ok(rel) = path.strip_prefix(from)
            {
                choices.push(rel.to_owned())
            }
        }
        if !scheme {
            choices.push(path.strip_prefix("/")?.to_owned())
        }
    } else {
        if let Some(prefix) = Path::new(file).parent() {
            choices.push(prefix.join(&path))
        }
        choices.push(path.clone())
    }
    let linked =
        |rel: &Path, dir: bool| json!({"path":rel,"isDir":dir,"line":line,"fragment":frag});
    let mut folder = None;
    for rel in choices.iter().filter_map(|p| normalize(p)) {
        let raw = pathstr(&rel);
        if let Ok(full) = inside(root, raw, false) {
            if full.is_file() {
                return Ok(linked(&rel, false));
            }
            for index in ["README.md", "readme.md", "index.md", "INDEX.md"] {
                let cand = rel.join(index);
                if inside(root, pathstr(&cand), false).is_ok_and(|p| p.is_file()) {
                    return Ok(linked(&cand, false));
                }
            }
            folder = Some(rel.clone());
        }
        if rel.extension().is_none() {
            for ext in ["md", "markdown", "mdx"] {
                let p = rel.with_extension(ext);
                if inside(root, pathstr(&p), false).is_ok_and(|p| p.is_file()) {
                    return Ok(linked(&p, false));
                }
            }
        }
    }
    if let Some(dir) = folder {
        return Ok(linked(&dir, true));
    }
    ensure!(!scheme && !raw.contains(".."), "Link outside the workspace");
    Ok(linked(
        Path::new(&wiki(root, pathstr(&path).trim_start_matches('/'))?),
        false,
    ))
}
pub fn external(raw: &str) -> Result<()> {
    let url = url::Url::parse(raw)?;
    ensure!(
        matches!(url.scheme(), "http" | "https" | "mailto"),
        "Unsupported URL"
    );
    let open = |args: &[&str]| {
        Command::new("/usr/bin/open")
            .args(args)
            .arg("-u")
            .arg(url.as_str())
            .status()
            .is_ok_and(|s| s.success())
    };
    if url.scheme() == "mailto" || !open(&["-b", "com.google.Chrome"]) {
        ensure!(open(&[]), "Cannot open URL");
    }
    Ok(())
}
impl App {
    pub fn document(&self, op: Method, a: &[Value], cancel: &Cancel) -> Json {
        use Method::*;
        let s = |i: usize| string(&a[i]);
        let dir = Path::new(s(0));
        match op {
            ListFiles => Ok(serde_json::to_value(tree(dir, dir, cancel)?)?),
            StatFile => stat(dir, s(1)),
            GetFileURL => Ok(json!(self.assets.url(dir, s(1))?)),
            ResolveWikiLink => Ok(json!(wiki(dir, s(1))?)),
            ResolveLocalLink => resolve(dir, s(1), s(2), s(3)),
            ReadFile => {
                let p = inside(dir, s(1), false)?;
                ensure!(
                    p.is_file() && p.metadata()?.len() <= 16 << 20,
                    "Cannot read this file"
                );
                Ok(Value::String(fs::read_to_string(p)?))
            }
            CreateFile | CreateDir | WriteFile => {
                let _lock = self.files.lock();
                let raw = if op == WriteFile { s(1) } else { s(1).trim() };
                ensure!(op == CreateDir || !raw.ends_with('/'), "Missing file name");
                let mut path = relative(raw)?;
                if op == CreateFile && !name(&path).contains('.') {
                    path.set_extension("md");
                }
                let p = inside(dir, pathstr(&path), true)?;
                fs::create_dir_all(p.parent().context("Invalid file")?)?;
                if op == CreateDir {
                    fs::create_dir(&p)?;
                } else if op == CreateFile {
                    let mut f = fs::OpenOptions::new()
                        .write(true)
                        .create_new(true)
                        .open(&p)?;
                    if s(2).is_empty() && classify(name(&p)).0 == "markdown" {
                        write!(f, "# {}\n\n", p.file_stem().unwrap().to_string_lossy())?;
                    } else {
                        f.write_all(s(2).as_bytes())?;
                    }
                } else {
                    atomic(&p, s(2).as_bytes())?;
                    return Ok(Value::Null);
                }
                Ok(json!(path))
            }
            SaveAnnotations | ReadAnnotations => {
                let _lock = self.files.lock();
                let key = hash(pathstr(&relative(s(1))?));
                let target = self
                    .config
                    .join("annotations")
                    .join(hash(s(0)))
                    .join(format!("{key}.json"));
                if op == ReadAnnotations {
                    return if target.exists() {
                        read_json(&target)
                    } else {
                        Ok(json!([]))
                    };
                }
                if list(&a[2]).is_empty() {
                    if target.exists() {
                        fs::remove_file(target)?;
                    }
                } else {
                    write_json(&target, &a[2])?;
                }
                Ok(Value::Null)
            }
            OpenExternalURL => {
                ensure!(
                    !self.assets.owns(&url::Url::parse(s(0))?),
                    "Private preview URL"
                );
                external(s(0))?;
                Ok(Value::Null)
            }
            OpenFileExternal | RevealInFinder => {
                let mut c = Command::new("/usr/bin/open");
                let p = if op == RevealInFinder {
                    c.arg("-R");
                    dir.canonicalize()?
                } else {
                    inside(dir, s(1), false)?
                };
                ensure!(
                    c.arg("--").arg(p).status()?.success(),
                    "Unable to open file"
                );
                Ok(Value::Null)
            }
            _ => unreachable!(),
        }
    }
}
