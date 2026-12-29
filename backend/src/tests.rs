// All worktrees, settings, and repositories are owned by each test. The Git
// command constructor also disables external transports and ambient Git config.
use crate::{git::Git, service::*};
use anyhow::Result;
use serde_json::{Value, json};
use std::{
    fs,
    os::unix::fs::{PermissionsExt, symlink},
    path::{Path, PathBuf},
    sync::{Arc, atomic::Ordering},
};
use tempfile::TempDir;

struct Fixture {
    _temp: TempDir,
    root: PathBuf,
    app: Arc<App>,
    cancel: Cancel,
}
impl Fixture {
    fn new() -> Result<Self> {
        let temp = tempfile::tempdir()?;
        let root = temp.path().canonicalize()?;
        let app = Arc::new(App::new(
            root.join(".profile"),
            futures_channel::mpsc::unbounded().0,
        ));
        Ok(Self {
            _temp: temp,
            root,
            app,
            cancel: Default::default(),
        })
    }
    fn call(&self, name: &str, args: Value) -> Json {
        self.app
            .dispatch(name, args.as_array().unwrap(), &self.cancel)
    }
    fn git(&self) -> Git<'_> {
        Git::new(&self.root, &self.cancel)
    }
    fn init(&self) -> Result<()> {
        self.git().git(&["init", "-b", "main"])?;
        self.git().assert_root()?;
        fs::write(self.root.join("Guide.md"), "first\nsecond\nthird\n")?;
        self.git().commit("base", true)?;
        Ok(())
    }
}

#[test]
fn frozen_api_parses_all_bindings_and_rejects_wrong_types() -> Result<()> {
    let mut count = 0;
    for line in include_str!("../../src/mygo.ts")
        .lines()
        .filter(|s| s.contains(": bind<["))
    {
        let method = line
            .split("AppService.")
            .nth(1)
            .unwrap()
            .split('"')
            .next()
            .unwrap();
        let parameters = line
            .split(", (")
            .nth(1)
            .unwrap()
            .split(") =>")
            .next()
            .unwrap();
        let mut args = vec![];
        for arg in parameters.split(", ").filter(|v| !v.is_empty()) {
            args.push(match arg.split(": ").nth(1).unwrap() {
                "string" => json!(""),
                "number" => json!(1),
                "boolean" => json!(false),
                "string[]" => json!(["file"]),
                a if a.ends_with("[]") => json!([{}]),
                _ => json!({}),
            });
        }
        Method::parse(method, &args)?;
        if let Some(first) = args.first_mut() {
            *first = Value::Null;
        } else {
            args.push(json!("extra"));
        }
        assert!(Method::parse(method, &args).is_err());
        count += 1;
    }
    assert_eq!(count, 91);
    assert!(Method::parse("Unregistered", &[]).is_err());
    Ok(())
}
#[test]
fn open_files_queued_then_delivered_once() -> Result<()> {
    let f = Fixture::new()?;
    let (tx, mut rx) = futures_channel::mpsc::unbounded();
    let app = Arc::new(App::new(f.root.clone(), tx));
    app.open("a".into());
    app.open("a".into());
    app.open("b".into());
    assert_eq!(
        app.dispatch("TakePendingOpenFiles", &[], &f.cancel)?,
        json!(["a", "b"])
    );
    app.open("c".into());
    assert_eq!(rx.try_recv()?, json!({"event":"file:opened","payload":"c"}));
    assert_eq!(
        app.dispatch("TakePendingOpenFiles", &[], &f.cancel)?,
        json!([])
    );
    Ok(())
}
#[test]
fn local_folder_creation_and_safe_replacement() -> Result<()> {
    let f = Fixture::new()?;
    assert_eq!(f.call("OpenRepo", json!([f.root]))?["isGitRepo"], false);
    assert_eq!(f.call("ListTasks", json!([f.root]))?, json!([]));
    assert_eq!(
        f.call("CreateFile", json!([f.root, "目录/📚", ""]))?,
        "目录/📚.md"
    );
    let file = f.root.join("目录/📚.md");
    assert_eq!(fs::read_to_string(&file)?, "# 📚\n\n");
    assert!(
        f.call("CreateFile", json!([f.root, "目录/📚.md", "other"]))
            .is_err()
    );
    fs::set_permissions(&file, fs::Permissions::from_mode(0o640))?;
    f.call("WriteFile", json!([f.root, "目录/📚.md", "中文😀\r\n"]))?;
    assert_eq!(fs::metadata(&file)?.permissions().mode() & 0o777, 0o640);
    assert_eq!(
        f.call("ReadFile", json!([f.root, "目录/📚.md"]))?,
        "中文😀\r\n"
    );
    let info = f.call("StatFile", json!([f.root, "目录/📚.md"]))?;
    assert_eq!(info["kind"], "markdown");
    assert_eq!(info["size"], 12);
    Ok(())
}
#[test]
fn no_writes_or_previews_through_links_and_no_git_metadata() -> Result<()> {
    let f = Fixture::new()?;
    let outside = tempfile::tempdir()?;
    fs::write(outside.path().join("untouched"), "safe")?;
    symlink(outside.path(), f.root.join("escape"))?;
    symlink(outside.path().join("missing"), f.root.join("broken"))?;
    for file in [
        "escape/untouched",
        "../bad",
        "broken",
        "/outside",
        ".GiT/config",
        "docs/../../oops",
        "a\\b",
    ] {
        assert!(
            f.call("WriteFile", json!([f.root, file, "bad"])).is_err(),
            "{file}"
        );
        assert!(f.call("GetFileURL", json!([f.root, file])).is_err());
    }
    assert_eq!(
        fs::read_to_string(outside.path().join("untouched"))?,
        "safe"
    );
    assert_eq!(fs::read_dir(outside.path())?.count(), 1);
    Ok(())
}
#[test]
fn links_resolve_in_the_active_checkout() -> Result<()> {
    let f = Fixture::new()?;
    f.call("CreateFile", json!([f.root, "space dir/README.md", "body"]))?;
    let result = f.call(
        "ResolveLocalLink",
        json!([f.root, f.root, "notes/sub.md", "../space%20dir#L12-L14"]),
    )?;
    assert_eq!(result["line"], 12);
    assert_eq!(result["path"], "space dir/README.md");
    assert_eq!(
        f.call("ResolveWikiLink", json!([f.root, "Readme|label"]))?,
        "space dir/README.md"
    );
    assert!(
        f.call(
            "ResolveLocalLink",
            json!([f.root, f.root, "a", "file:///not-in-this-repo"])
        )
        .is_err()
    );
    Ok(())
}
#[test]
fn notes_are_private_to_each_root() -> Result<()> {
    let f = Fixture::new()?;
    let notes = json!([{"id":"test","quote":"中文","from":0,"to":2}]);
    f.call("SaveAnnotations", json!([f.root, "x.md", notes]))?;
    assert_eq!(f.call("ReadAnnotations", json!([f.root, "x.md"]))?, notes);
    assert_eq!(
        f.call("ReadAnnotations", json!([f.root.join("other"), "x.md"]))?,
        json!([])
    );
    f.call("SaveAnnotations", json!([f.root, "x.md", []]))?;
    assert_eq!(
        f.call("ReadAnnotations", json!([f.root, "x.md"]))?,
        json!([])
    );
    Ok(())
}
#[test]
fn unicode_matches_use_character_ranges_and_filename_line_numbers() -> Result<()> {
    let f = Fixture::new()?;
    fs::write(f.root.join("😊检索.md"), "Heading\n👏示例文本\n")?;
    fs::write(f.root.join(".hidden.md"), "示例")?;
    let found = f.call("SearchAll", json!([f.root, "检索:27:4"]))?;
    assert_eq!(found[0]["line"], 27);
    assert_eq!(found[0]["nameMatches"], json!([{"start":1,"end":3}]));
    let found = f.call("SearchFiles", json!([f.root, "示例"]))?;
    assert_eq!(list(&found).len(), 1);
    assert_eq!(found[0]["line"], 2);
    assert_eq!(found[0]["snippetMatches"], json!([{"start":1,"end":3}]));
    f.cancel.store(true, Ordering::Relaxed);
    assert!(f.call("SearchAll", json!([f.root, ""])).is_err());
    Ok(())
}
#[test]
fn demo_never_inherits_a_parent_repository_or_remote() -> Result<()> {
    let f = Fixture::new()?;
    f.init()?;
    let outer = f.git().head("HEAD");
    f.git()
        .git(&["remote", "add", "origin", "file:///dev/null"])?;
    let info = f.call("CreateDemoRepo", json!([]))?;
    let demo = f.app.config.join("demo-vault");
    assert_eq!(info["path"], json!(demo));
    assert_eq!(info["hasRemote"], false);
    let git = Git::new(&demo, &f.cancel);
    assert_eq!(git.primary()?, demo);
    assert!(git.git(&["remote"])?.is_empty());
    assert_ne!(git.head("HEAD"), outer);
    assert_eq!(f.git().head("HEAD"), outer);
    assert_eq!(f.git().worktrees()?.len(), 1);
    git.git(&["remote", "add", "origin", "file:///dev/null"])?;
    assert!(f.call("CreateDemoRepo", json!([])).is_err());
    Ok(())
}
#[test]
fn demo_refuses_symlinked_directory() -> Result<()> {
    let f = Fixture::new()?;
    fs::create_dir_all(&f.app.config)?;
    symlink(&f.root, f.app.config.join("demo-vault"))?;
    assert!(f.call("CreateDemoRepo", json!([])).is_err());
    assert!(!f.root.join(".git").exists());
    Ok(())
}
#[test]
fn local_draft_round_trip_and_cleanup_guards() -> Result<()> {
    let f = Fixture::new()?;
    let info = f.call("CreateDemoRepo", json!([]))?;
    let root = &info["path"];
    let task = f.call("CreateTask", json!([root, "标题"]))?;
    let dir = &task["worktreePath"];
    f.call("CreateFile", json!([dir, "draft.md", "private draft"]))?;
    assert!(!Path::new(string(root)).join("draft.md").exists());
    for (p, b) in [
        (dir, &task["branch"]),
        (root, &json!("main")),
        (dir, &json!("different")),
    ] {
        assert!(
            f.call("CleanupWorktree", json!([root, p, b, false, true, false]))
                .is_err()
        );
    }
    let result = f.call(
        "SubmitTask",
        json!([root, task["id"], "Draft", "Only local"]),
    )?;
    assert_eq!(result["committed"], true);
    assert_eq!(result["pushed"], false);
    assert_eq!(result["task"]["status"], "submitted");
    assert_eq!(
        f.call("GetFileHistory", json!([dir, "draft.md", "main", 2]))?["commits"][0]["unshared"],
        true
    );
    f.call("DiscardTask", json!([root, task["id"]]))?;
    assert!(!Path::new(string(dir)).exists());
    assert_eq!(f.call("ListTasks", json!([root]))?, json!([]));
    Ok(())
}
#[test]
fn move_to_draft_preserves_dirty_and_untracked_files() -> Result<()> {
    let f = Fixture::new()?;
    let root = f.call("CreateDemoRepo", json!([]))?["path"].clone();
    f.call("WriteFile", json!([root, "README.md", "new text"]))?;
    f.call("CreateFile", json!([root, "new.md", "untracked"]))?;
    let task = f.call("MoveMainChangesToDraft", json!([root, "changes"]))?;
    let dir = &task["worktreePath"];
    assert_eq!(f.call("ReadFile", json!([dir, "README.md"]))?, "new text");
    assert_eq!(f.call("ReadFile", json!([dir, "new.md"]))?, "untracked");
    assert_eq!(
        f.call("GetMainBranchStatus", json!([root]))?["dirty"],
        false
    );
    Ok(())
}
#[test]
fn history_follows_renames_handles_uncommitted_lines_and_rejects_options() -> Result<()> {
    let f = Fixture::new()?;
    f.init()?;
    let git = f.git();
    git.git(&["mv", "Guide.md", "换 名字.md"])?;
    git.commit("rename", false)?;
    let history = f.call("GetFileHistory", json!([f.root, "换 名字.md", "", 20]))?;
    assert_eq!(history["commits"][0]["oldPath"], "Guide.md");
    assert_eq!(history["commits"][1]["path"], "Guide.md");
    let detail = f.call("GetCommitDetail", json!([f.root, git.head("HEAD")]))?;
    assert_eq!(detail["files"][0]["status"], "renamed");
    fs::write(f.root.join("换 名字.md"), "new\nfirst\nsecond\nthird\n")?;
    let lines = f.call("GetLineHistory", json!([f.root, "换 名字.md", 1, 1, 10]))?;
    assert_eq!(lines["uncommitted"], true);
    assert_eq!(lines["commits"], json!([]));
    assert!(
        f.call("GetCommitDetail", json!([f.root, "--help"]))
            .is_err()
    );
    assert!(
        f.call("GetCommitDiff", json!([f.root, "", "../outside", ""]))
            .is_err()
    );
    Ok(())
}
#[test]
fn previews_require_token_and_host_and_serve_bounded_ranges() -> Result<()> {
    let f = Fixture::new()?;
    fs::write(f.root.join("语 音.mp3"), b"0123456789")?;
    let url = f.app.assets.url(&f.root, "语 音.mp3")?;
    let client = reqwest::blocking::Client::builder().no_proxy().build()?;
    let read = |range: &str| client.get(&url).header("Range", range).send();
    let reply = read("bytes=1-3")?;
    assert_eq!(reply.status(), 206);
    assert_eq!(reply.headers()["content-range"], "bytes 1-3/10");
    assert_eq!(reply.bytes()?.as_ref(), b"123");
    assert_eq!(read("bytes=-2")?.bytes()?.as_ref(), b"89");
    assert_eq!(read("bytes=10-")?.status(), 416);
    assert_eq!(client.get(url.replace("/v/", "/v/x")).send()?.status(), 403);
    assert_eq!(
        client
            .get(&url)
            .header("Host", "elsewhere")
            .send()?
            .status(),
        403
    );
    f.app.assets.revoke(&f.root);
    assert_eq!(client.get(&url).send()?.status(), 404);
    Ok(())
}
#[test]
fn plugin_gates_and_inactive_updater() -> Result<()> {
    let f = Fixture::new()?;
    assert!(f.call("GetSourceAuthStatus", json!(["gdrive"])).is_err());
    assert!(
        f.call(
            "RunEditAgent",
            json!(["t", "codex", f.root, "name", "file", "edit"])
        )
        .is_err()
    );
    assert_eq!(f.call("GetActiveAgentCount", json!([]))?, 0);
    assert_eq!(f.call("GetUpdateState", json!([]))?["status"], "disabled");
    assert!(f.call("StartUpdateDownload", json!([])).is_err());
    Ok(())
}

#[test]
fn profile_parse_errors_never_destroy_user_metadata() -> Result<()> {
    let f = Fixture::new()?;
    let file = f.app.config.join("state.json");
    atomic(&file, b"{bad json")?;
    let app = Arc::new(App::new(
        f.app.config.clone(),
        futures_channel::mpsc::unbounded().0,
    ));
    assert!(
        app.dispatch("InitRepo", &[json!(f.root)], &f.cancel)
            .is_err()
    );
    assert!(
        app.dispatch("OpenRepo", &[json!(f.root)], &f.cancel)
            .is_err()
    );
    assert!(!f.root.join(".git").exists());
    assert_eq!(fs::read(file)?, b"{bad json");
    Ok(())
}
#[test]
fn initialization_of_an_unborn_branch_and_file_names() -> Result<()> {
    let f = Fixture::new()?;
    let dir = f.root.join("notes");
    fs::create_dir(&dir)?;
    let git = Git::new(&dir, &f.cancel);
    git.git(&["init", "-b", "main"])?;
    assert!(f.call("CreateFile", json!([dir, "folder/", ""])).is_err());
    f.call("CreateFile", json!([dir, "text", "hello"]))?;
    f.call("InitRepo", json!([dir]))?;
    assert!(!git.head("HEAD").is_empty());
    assert!(!git.dirty()?);
    Ok(())
}
#[test]
fn empty_search_does_not_bury_root_files() -> Result<()> {
    let f = Fixture::new()?;
    fs::create_dir(f.root.join("a"))?;
    for i in 0..75 {
        fs::write(f.root.join(format!("a/{i}.txt")), "test")?;
    }
    fs::write(f.root.join("z.txt"), "root")?;
    let results = f.call("SearchFiles", json!([f.root, ""]))?;
    assert_eq!(list(&results).len(), 50);
    assert_eq!(results[0]["path"], "z.txt");
    Ok(())
}
#[test]
fn removing_a_missing_draft_does_not_prune_other_worktrees() -> Result<()> {
    let f = Fixture::new()?;
    let root = f.call("CreateDemoRepo", json!([]))?["path"].clone();
    let a = f.call("CreateTask", json!([root, "a"]))?;
    let b = f.call("CreateTask", json!([root, "b"]))?;
    for task in [&a, &b] {
        let dir = Path::new(string(&task["worktreePath"]));
        assert!(dir.starts_with(&f.root));
        fs::remove_dir_all(dir)?;
    }
    f.call(
        "CleanupWorktree",
        json!([root, a["worktreePath"], a["branch"], false, false, false]),
    )?;
    let trees = Git::new(Path::new(string(&root)), &f.cancel).worktrees()?;
    assert_eq!(trees.len(), 2);
    assert_eq!(trees[1].branch, b["branch"]);
    Ok(())
}
