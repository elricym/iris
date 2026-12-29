use crate::{
    document::{inside, relative},
    git::Git,
    service::*,
};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    path::Path,
    sync::LazyLock,
};

const FORMAT: &str = "--format=%x1e%H%x1f%h%x1f%P%x1f%aN%x1f%aI%x1f%D%x1f%s%x1f%b%x1d";
const PATCH: [&str; 4] = [
    "--no-ext-diff",
    "--no-textconv",
    "--src-prefix=a/",
    "--dst-prefix=b/",
];
fn sha(v: &str) -> Result<()> {
    ensure!(
        (7..=64).contains(&v.len()) && v.bytes().all(|x| x.is_ascii_hexdigit()),
        "Invalid commit ID"
    );
    Ok(())
}
fn cap(text: &str) -> (&str, bool) {
    if text.len() <= 200 * 1024 {
        return (text, false);
    }
    let end = text.floor_char_boundary(200 * 1024);
    let n = text[..end].rfind('\n').unwrap_or(end);
    (&text[..n], true)
}
pub fn status(code: &str) -> &'static str {
    match code.as_bytes().first() {
        Some(b'A' | b'?') => "added",
        Some(b'D') => "deleted",
        Some(b'R') => "renamed",
        _ => "modified",
    }
}
fn records(data: &str) -> impl Iterator<Item = (Value, &str)> {
    data.split('\x1e').filter_map(|record|{
    let (fields,tail)=record.split_once('\x1d')?;
    let f:Vec<_>=fields.splitn(8,'\x1f').collect();
    if f.len()!=8 || sha(f[0]).is_err(){return None}
    let tags:Vec<_>=f[5].split(", ").filter_map(|s|s.strip_prefix("tag: refs/tags/")).collect();
    Some((json!({"sha":f[0],"shortSha":f[1],"author":f[3],"date":f[4],"subject":f[6],"body":f[7].trim(),
      "tags":tags,"unshared":false,"isMerge":f[2].split_whitespace().count()>1}),tail.trim_matches(['\n','\0'])))
 })
}
fn commit_files(data: &str) -> Value {
    let mut tokens = data.split_terminator('\0');
    let mut files = Vec::new();
    let mut index = HashMap::new();
    while let Some(token) = tokens.next() {
        if token.starts_with(':') {
            let st = token.split_whitespace().next_back().unwrap_or("");
            let mut path = tokens.next().unwrap_or("");
            let mut file = json!({"status":status(st),"additions":0,"deletions":0,"binary":false});
            if st.starts_with(['R', 'C']) {
                file["oldPath"] = json!(path);
                path = tokens.next().unwrap_or("");
            }
            file["path"] = json!(path);
            index.insert(path, files.len());
            files.push(file);
        } else {
            let counts: Vec<_> = token.splitn(3, '\t').collect();
            if counts.len() != 3 {
                continue;
            }
            let mut path = counts[2];
            if path.is_empty() {
                tokens.next();
                path = tokens.next().unwrap_or("");
            }
            if let Some(&i) = index.get(path) {
                files[i]["binary"] = json!(counts[0] == "-");
                files[i]["additions"] = json!(counts[0].parse::<usize>().unwrap_or(0));
                files[i]["deletions"] = json!(counts[1].parse::<usize>().unwrap_or(0));
            }
        }
    }
    Value::Array(files)
}
fn unshared(g: &Git, base: &str) -> HashSet<String> {
    let mut refs = vec![];
    if base.is_empty() {
        let u = g.opt(&["rev-parse", "--verify", "--quiet", "@{upstream}"]);
        if u.is_empty() {
            refs.push(g.head(&format!("refs/remotes/origin/{}", g.branch())))
        } else {
            refs.push(u)
        }
    } else {
        for prefix in ["refs/heads/", "refs/remotes/origin/"] {
            refs.push(g.head(&format!("{prefix}{base}")))
        }
    }
    refs.retain(|s| !s.is_empty());
    if refs.is_empty() {
        return HashSet::new();
    }
    let mut args = vec!["rev-list", "-n", "2000", "HEAD", "--not"];
    args.extend(refs.iter().map(String::as_str));
    g.opt(&args).lines().map(String::from).collect()
}
fn page(g: &Git, file: &str, base: &str, limit: usize) -> Json {
    let count = (limit + 1).to_string();
    let mut args = vec!["log", "-n", &count, "--decorate=full", FORMAT];
    let mut dirty = false;
    if file.is_empty() {
        args.push("--no-patch");
    } else {
        relative(file)?;
        dirty = !g.git(&["status", "--porcelain", "--", file])?.is_empty();
        args.extend(["--follow", "-z", "--name-status"]);
    }
    args.push("HEAD");
    args.push("--");
    if !file.is_empty() {
        args.push(file)
    }
    let mut commits = vec![];
    let mut more = false;
    if !g.head("HEAD").is_empty() {
        let output = g.raw(&args)?;
        let pending = unshared(g, base);
        let mut path = file;
        for (mut c, tail) in records(&output) {
            if commits.len() == limit {
                more = true;
                break;
            }
            c["unshared"] = json!(pending.contains(string(&c["sha"])));
            if !file.is_empty() {
                let names: Vec<_> = tail.split('\0').collect();
                c["status"] = json!(status(names[0]));
                c["path"] = json!(if names.len() > 1 {
                    names[names.len() - 1]
                } else {
                    path
                });
                if names.len() == 3 {
                    c["oldPath"] = json!(names[1]);
                    path = names[1];
                }
            }
            commits.push(c)
        }
    }
    Ok(json!({"commits":commits,"hasMore":more,"uncommitted":dirty}))
}
// Map an inclusive working-tree range through git diff -U0. For a selection
// wholly inside an insertion the mapped range is empty (first > last).
fn map_lines(diff: &str, from: i64, to: i64) -> (i64, i64, bool) {
    static HUNK: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(r"(?m)^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@").unwrap()
    });
    let hunks: Vec<_> = HUNK
        .captures_iter(diff)
        .map(|m| {
            let num = |i: usize| {
                m.get(i)
                    .and_then(|s| s.as_str().parse::<i64>().ok())
                    .unwrap_or(1)
            };
            (num(1), num(2), num(3), num(4))
        })
        .collect();
    let lookup = |n: i64, start: bool| {
        let mut delta = 0;
        for &(a, old, b, new) in &hunks {
            if n >= b + new.max(1) {
                delta += old - new;
                continue;
            }
            if n < b || new == 0 {
                break;
            }
            if old == new {
                return a + n - b;
            }
            if old == 0 {
                return a + i64::from(start);
            }
            return if start { a } else { a + old - 1 };
        }
        n + delta
    };
    let edited = hunks.iter().any(|&(_, _, n, k)| {
        if k == 0 {
            n >= from && n < to
        } else {
            n <= to && n + k > from
        }
    });
    (lookup(from, true), lookup(to, false), edited)
}
fn lines(g: &Git, file: &str, from: i64, to: i64, limit: usize) -> Json {
    relative(file)?;
    let mut result = json!({"tracked":false,"commits":[],"hasMore":false,"uncommitted":false});
    if g.git(&["cat-file", "-e", &format!("HEAD:{file}")]).is_err() {
        return Ok(result);
    }
    result["tracked"] = json!(true);
    let data = std::fs::read_to_string(inside(g.dir, file, false)?)?;
    let len = data.lines().count() as i64;
    if len == 0 {
        return Ok(result);
    }
    let from = from.clamp(1, len);
    let mut args = vec!["diff", "-U0", "--no-renames"];
    args.extend(PATCH);
    args.extend(["HEAD", "--", file]);
    let (start, end, dirty) = map_lines(&g.raw(&args)?, from, to.clamp(from, len));
    result["uncommitted"] = json!(dirty);
    if start > end {
        return Ok(result);
    }
    let count = (limit + 1).to_string();
    let range = format!("-L{start},{end}:{file}");
    let mut args = vec!["log", "-n", &count, "--decorate=full", FORMAT];
    args.extend(PATCH);
    args.extend([&range, "HEAD"]);
    let output = g.raw(&args)?;
    let items: Vec<_> = records(&output)
        .map(|(commit, patch)| json!({"commit":commit,"diff":cap(patch).0}))
        .collect();
    result["hasMore"] = json!(items.len() > limit);
    result["commits"] = Value::Array(items.into_iter().take(limit).collect());
    Ok(result)
}
impl App {
    pub fn history(&self, op: Method, a: &[Value], cancel: &Cancel) -> Json {
        use Method::*;
        let s = |i: usize| string(&a[i]);
        let num = |i: usize| a[i].as_i64().unwrap_or(0);
        let limit = a.last().and_then(Value::as_u64).unwrap_or(1).clamp(1, 2000) as usize;
        let git = Git::new(Path::new(s(0)), cancel);
        match op {
            GetRepoHistory => page(&git, "", s(1), limit),
            GetFileHistory => page(&git, s(1), s(2), limit),
            GetLineHistory => lines(&git, s(1), num(2), num(3), limit),
            GetTaskDiff => Ok(json!(git.diff(s(1), s(2))?)),
            GetCommitDetail | GetCommitDiff => {
                let id = s(1);
                let patch = if op == GetCommitDiff && id.is_empty() {
                    relative(s(2))?;
                    git.diff("HEAD", s(2))?
                } else {
                    sha(id)?;
                    let mut args = vec![
                        "diff-tree",
                        "--no-commit-id",
                        "--root",
                        "-r",
                        "-M",
                        "--first-parent",
                        "--diff-merges=first-parent",
                    ];
                    args.extend(PATCH);
                    if op == GetCommitDetail {
                        let data = git.raw(&[
                            "log",
                            "-1",
                            "--no-patch",
                            "--decorate=full",
                            FORMAT,
                            id,
                            "--",
                        ])?;
                        let commit = records(&data).next().context("Commit not found")?.0;
                        args.extend(["--raw", "--numstat", "-z", id]);
                        return Ok(json!({"commit":commit,"files":commit_files(&git.raw(&args)?)}));
                    }
                    relative(s(2))?;
                    args.extend(["-p", id, "--", s(2)]);
                    if !s(3).is_empty() {
                        relative(s(3))?;
                        args.push(s(3));
                    }
                    git.raw(&args)?
                };
                let (diff, truncated) = cap(&patch);
                Ok(json!({"diff":diff,"truncated":truncated}))
            }
            _ => unreachable!(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn maps_insertions_and_deletions() {
        let patch = "@@ -2,0 +3,2 @@\n@@ -8,2 +9,0 @@";
        assert_eq!(map_lines(patch, 3, 4), (3, 2, true));
        assert_eq!(map_lines(patch, 5, 6), (3, 4, false));
        assert_eq!(map_lines(patch, 10, 12), (10, 12, false));
    }
}
