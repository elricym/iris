use super::{App, Job, command};
use crate::{
    document::{hidden, inside, relative},
    git::Git,
    service::*,
};
use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
    sync::Arc,
};

#[derive(Default)]
pub(super) struct Batch {
    id: String,
    items: Vec<String>,
    pub urls: Vec<String>,
    skipped: Vec<String>,
    bytes: u64,
}
pub fn unique(p: &Path) -> PathBuf {
    if !p.exists() {
        return p.into();
    }
    let stem = p.file_stem().unwrap_or_default().to_string_lossy();
    let ext = p
        .extension()
        .map(|s| format!(".{}", s.to_string_lossy()))
        .unwrap_or_default();
    for i in 2.. {
        let q = p.with_file_name(format!("{stem} ({i}){ext}"));
        if q.symlink_metadata().is_err() {
            return q;
        }
    }
    unreachable!()
}
impl Batch {
    fn stage(&mut self, dir: &Path, file: &Path, data: Option<&[u8]>, target: &Path) -> Result<()> {
        let size = if let Some(bytes) = data {
            bytes.len() as u64
        } else {
            file.metadata()?.len()
        };
        ensure!(
            size <= 200 << 20 && self.bytes + size <= 1 << 30 && self.items.len() < 2000,
            "Inbox size limit"
        );
        let base = format!(".iris-inbox/{}/files/{}", self.id, pathstr(target));
        let dst = unique(&inside(dir, &base, true)?);
        fs::create_dir_all(dst.parent().unwrap())?;
        if let Some(bytes) = data {
            atomic(&dst, bytes)?;
        } else {
            fs::copy(file, &dst)?;
        }
        self.bytes += size;
        self.items.push(pathstr(dst.strip_prefix(dir)?).into());
        Ok(())
    }
    fn prepare(dir: &Path, input: &Value) -> Result<Self> {
        let mut batch = Batch {
            id: hex::encode(rand::random::<[u8; 10]>()),
            ..Default::default()
        };
        let stage = inside(dir, &format!(".iris-inbox/{}/files", batch.id), true)?;
        fs::create_dir_all(&stage)?;
        for item in list(&input["paths"]) {
            let src = Path::new(string(item));
            if !src.is_absolute()
                || src.is_symlink()
                || src.starts_with(dir)
                || dir.starts_with(src)
            {
                batch.skipped.push(string(item).into());
                continue;
            }
            for f in walkdir::WalkDir::new(src)
                .into_iter()
                .filter_entry(|e| !hidden(name(e.path())))
                .flatten()
            {
                if !f.file_type().is_file() {
                    continue;
                }
                let target = f.path().strip_prefix(src.parent().unwrap_or(src))?;
                if batch.stage(dir, f.path(), None, target).is_err() {
                    batch.skipped.push(pathstr(target).into())
                }
                if batch.items.len() >= 2000 {
                    break;
                }
            }
        }
        for b in list(&input["blobs"]) {
            let bytes = STANDARD.decode(string(&b["base64"]))?;
            let target = Path::new(name(Path::new(string(&b["name"]))));
            batch.stage(dir, target, Some(&bytes), target)?;
        }
        for (i, text) in list(&input["texts"])
            .iter()
            .map(string)
            .filter(|s| !s.trim().is_empty())
            .enumerate()
        {
            let p = PathBuf::from(format!("pasted-{}.md", i + 1));
            batch.stage(dir, &p, Some(text.as_bytes()), &p)?;
        }
        let mut seen = HashSet::new();
        for raw in list(&input["urls"]).iter().map(string).map(str::trim) {
            if url::Url::parse(raw).is_ok_and(|u| matches!(u.scheme(), "http" | "https"))
                && seen.insert(raw)
            {
                batch.urls.push(raw.into())
            }
        }
        ensure!(
            !batch.items.is_empty() || !batch.urls.is_empty(),
            "No usable materials"
        );
        Ok(batch)
    }
    pub fn finish(&self, root: &Path) -> Result<String> {
        let base = format!(".iris-inbox/{}", self.id);
        let prefix = format!("{base}/files/");
        let plan = inside(root, &format!("{base}/plan.json"), false)
            .ok()
            .and_then(|p| read_json(&p).ok())
            .unwrap_or_default();
        let mut summary = vec![string(&plan["summary"]).to_string()];
        for rel in &self.items {
            let Ok(src) = inside(root, rel, false) else {
                continue;
            };
            ensure!(src.is_file(), "Invalid staging item");
            if list(&plan["consumed"]).iter().any(|v| v == rel)
                && name(&src).starts_with("pasted-")
                && name(&src).ends_with(".md")
            {
                fs::remove_file(src)?;
                continue;
            }
            let fallback = format!(
                "inbox/{}",
                rel.strip_prefix(&prefix).context("Invalid batch")?
            );
            let to = list(&plan["moves"])
                .iter()
                .find(|mv| mv["from"] == *rel)
                .map(|mv| string(&mv["to"]))
                .unwrap_or("");
            let target = if to.ends_with('/') {
                format!("{to}{}", name(&src))
            } else {
                to.into()
            };
            let valid = relative(&target).is_ok_and(|p| !p.starts_with(".iris-inbox"));
            let dst = if valid {
                inside(root, &target, true).ok().filter(|p| !p.is_dir())
            } else {
                None
            };
            let dst = unique(&dst.unwrap_or(inside(root, &fallback, true)?));
            fs::create_dir_all(dst.parent().unwrap())?;
            fs::rename(src, &dst)?;
            summary.push(pathstr(dst.strip_prefix(root)?).to_string());
        }
        // Delete only our own plan and empty directories. Unexpected agent output
        // remains recoverable even if an agent didn't follow the plan format.
        if let Ok(dir) = inside(root, &base, false) {
            let _ = fs::remove_file(dir.join("plan.json"));
            for e in walkdir::WalkDir::new(dir)
                .contents_first(true)
                .into_iter()
                .flatten()
                .filter(|e| e.file_type().is_dir())
            {
                let _ = fs::remove_dir(e.path());
            }
            let _ = fs::remove_dir(root.join(".iris-inbox"));
        }
        Ok(summary.join("\n"))
    }
}
impl App {
    pub(super) fn ingest(
        self: &Arc<Self>,
        repo: &Path,
        runner: &str,
        input: &Value,
        cancel: &Cancel,
    ) -> Json {
        self.allowed(runner)?;
        command(runner)?;
        let _lock = self.mutations.lock();
        let g = Git::new(repo, cancel);
        let title = format!(
            "{} {}",
            self.tr("导入", "Import"),
            string(&input["note"]).chars().take(45).collect::<String>()
        );
        let task = self.create_task(&g, &title)?;
        let dir = PathBuf::from(string(&task["worktreePath"]));
        let batch = match Batch::prepare(&dir, input) {
            Ok(batch) => batch,
            Err(e) => {
                self.cleanup_task(
                    &g,
                    pathstr(&dir),
                    string(&task["branch"]),
                    false,
                    true,
                    true,
                )?;
                return Err(e);
            }
        };
        let result = json!({"task":task,"batchId":batch.id,"items":batch.items,"urls":batch.urls,"skipped":batch.skipped});
        let message=self.tr("整理工作区中的资料。只读暂存区，禁止移动或删除原件。链接读取失败时保留为书签。请在指定位置生成 JSON 移动方案。不要提交或推送。","Organize these materials in this draft. Keep staged originals untouched. Save inaccessible links as bookmarks. Write a JSON move plan at the given path. Never commit or push.");
        let prompt = format!(
            "{message}\n.iris-inbox/{}/plan.json\n{{\"moves\":[{{\"from\":\"staged path\",\"to\":\"relative destination\"}}],\"consumed\":[],\"summary\":\"\"}}\n{result}\n{}",
            batch.id,
            string(&input["note"])
        );
        let job = Job {
            id: string(&task["id"]).into(),
            runner: runner.into(),
            dir: dir.clone(),
            mode: "edit",
            prompt,
            session: None,
            batch: Some(batch),
        };
        self.launch(job)?;
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn inbox_rejects_outside_moves_and_preserves_existing_files() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let dir = tmp.path().canonicalize()?;
        let batch = Batch::prepare(
            &dir,
            &json!({"texts":["one","two","three"],"urls":["https://example.org","file:///etc/hosts"]}),
        )?;
        assert_eq!(batch.urls, ["https://example.org"]);
        let plan = json!({"moves":[{"from":batch.items[0],"to":"notes/first.md"},{"from":batch.items[1],"to":"../bad"}],"consumed":[batch.items[2]]});
        write_json(
            &dir.join(".iris-inbox").join(&batch.id).join("plan.json"),
            &plan,
        )?;
        atomic(&dir.join("notes/first.md"), b"existing")?;
        batch.finish(&dir)?;
        assert_eq!(fs::read_to_string(dir.join("notes/first.md"))?, "existing");
        assert_eq!(fs::read_to_string(dir.join("notes/first (2).md"))?, "one");
        assert_eq!(fs::read_to_string(dir.join("inbox/pasted-2.md"))?, "two");
        assert!(!dir.join(".iris-inbox").exists());
        Ok(())
    }
}
