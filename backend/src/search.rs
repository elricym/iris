use crate::{
    document::{classify, entries},
    service::*,
};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::LazyLock,
};

pub struct Entry {
    pub path: String,
    pub name: String,
    pub source: &'static str,
    pub id: String,
    pub content: Option<PathBuf>,
}
impl Entry {
    fn hit(&self) -> Value {
        let mut hit = json!({"path":self.path,"name":self.name,"line":0,"snippet":""});
        if !self.source.is_empty() {
            hit["source"] = json!(self.source);
            hit["sourceId"] = json!(self.id);
        }
        hit
    }
}
fn lower(s: &str) -> Vec<char> {
    s.chars()
        .map(|c| c.to_lowercase().next().unwrap_or(c))
        .collect()
}
fn ranges(mask: &[bool]) -> Value {
    let mut result = vec![];
    let mut at = 0;
    while at < mask.len() {
        if !mask[at] {
            at += 1;
            continue;
        }
        let start = at;
        while at < mask.len() && mask[at] {
            at += 1;
        }
        result.push(json!({"start":start,"end":at}));
    }
    Value::Array(result)
}
// Best subsequence in linear time per pattern character. Retain predecessor
// positions so highlights use Unicode scalar offsets, not UTF-8 byte offsets.
fn fuzzy(path: &[char], pattern: &[char], bonus: &[i32]) -> Option<(i32, Vec<usize>)> {
    let n = path.len();
    let m = pattern.len();
    if m == 0 || n < m || n.saturating_mul(m) > 1_000_000 {
        return None;
    }
    let mut needle = pattern.iter();
    let mut wanted = needle.next();
    for c in path {
        if Some(c) == wanted {
            wanted = needle.next();
            if wanted.is_none() {
                break;
            }
        }
    }
    if wanted.is_some() {
        return None;
    }
    const LOW: i32 = -100_000_000;
    let mut prev = vec![LOW; n];
    let mut curr = prev.clone();
    let mut parent = vec![0; n * m];
    for (row, letter) in pattern.iter().enumerate() {
        let mut best = (LOW, 0);
        for (j, c) in path.iter().enumerate() {
            curr[j] = LOW;
            if row > 0 && j > 0 {
                best.0 -= 1;
                if prev[j - 1] > best.0 {
                    best = (prev[j - 1], j - 1);
                }
            }
            if c != letter {
                continue;
            }
            let (score, origin) = if row == 0 {
                (-(j as i32).min(24), 0)
            } else if j > 0 && prev[j - 1] + 16 > best.0 {
                (prev[j - 1] + 16, j - 1)
            } else {
                best
            };
            if score > LOW / 2 {
                curr[j] = score + bonus[j] + 12;
                parent[row * n + j] = origin;
            }
        }
        std::mem::swap(&mut curr, &mut prev);
    }
    let (mut at, &score) = prev.iter().enumerate().max_by_key(|(_, s)| *s)?;
    let mut positions = vec![0; m];
    for k in (0..m).rev() {
        positions[k] = at;
        at = parent[k * n + at];
    }
    Some((score, positions))
}
fn filename(entry: &Entry, tokens: &[Vec<char>], line: usize) -> Option<Value> {
    let raw: Vec<_> = entry.path.chars().collect();
    let start = raw.len().saturating_sub(entry.name.chars().count());
    let path = lower(&entry.path);
    let stem = path[start..]
        .iter()
        .rposition(|c| *c == '.')
        .unwrap_or(path.len() - start);
    let mut mask = vec![false; raw.len()];
    let bonus: Vec<i32> = raw
        .iter()
        .enumerate()
        .map(|(i, c)| {
            let bonus = if i == start {
                35
            } else if i == 0 || !raw[i - 1].is_alphanumeric() {
                25
            } else if c.is_uppercase() && raw[i - 1].is_lowercase() {
                24
            } else {
                0
            };
            bonus + if i >= start { 7 } else { 0 }
        })
        .collect();
    let mut score = 0;
    for token in tokens {
        let (value, positions) = fuzzy(&path, token, &bonus)?;
        score += value;
        if path[start..] == **token {
            score += 300
        } else if path[start..start + stem] == **token {
            score += 240
        } else if path[start..].starts_with(token) {
            score += 70
        } else if positions.iter().all(|idx| *idx >= start) {
            score += 30
        }
        for i in positions {
            mask[i] = true
        }
    }
    let mut hit = entry.hit();
    hit["line"] = json!(line);
    hit["matchKind"] = json!("file");
    hit["nameMatches"] = ranges(&mask[start..]);
    hit["pathMatches"] = ranges(&mask);
    hit["score"] = json!(score);
    Some(hit)
}
fn content(entry: &Entry, text: &str, tokens: &[Vec<char>], query: &str) -> Option<Value> {
    let p = entry.path.to_lowercase();
    let (mut in_path, mut needed): (Vec<_>, Vec<_>) = tokens
        .iter()
        .cloned()
        .partition(|t| p.contains(&t.iter().collect::<String>()));
    if needed.is_empty() {
        std::mem::swap(&mut in_path, &mut needed)
    }
    let terms: Vec<String> = needed.iter().map(|t| t.iter().collect()).collect();
    for (i, raw) in text.lines().enumerate() {
        let raw = raw.trim();
        let line = raw.to_lowercase();
        if !terms.iter().all(|t| line.contains(t)) {
            continue;
        }
        let mut hit = if in_path.is_empty() {
            entry.hit()
        } else {
            filename(entry, &in_path, 0).unwrap_or_else(|| entry.hit())
        };
        let chars: Vec<_> = raw.chars().collect();
        let left = terms
            .iter()
            .filter_map(|t| line.find(t))
            .min()
            .unwrap_or_default();
        let left = line[..left]
            .chars()
            .count()
            .saturating_sub(32)
            .min(chars.len().saturating_sub(110));
        let right = (left + 110).min(chars.len());
        let mut snippet = String::new();
        if left > 0 {
            snippet.push('…')
        }
        snippet.extend(chars[left..right].iter());
        if right < chars.len() {
            snippet.push('…')
        }
        let low = lower(&snippet);
        let mut mask = vec![false; low.len()];
        for term in &needed {
            for (j, part) in low.windows(term.len()).enumerate() {
                if part == term {
                    mask[j..j + part.len()].fill(true)
                }
            }
        }
        hit["matchKind"] = json!("content");
        hit["snippet"] = json!(snippet);
        hit["snippetMatches"] = ranges(&mask);
        hit["line"] = json!(i + 1);
        hit["score"] = json!(10 + 20 * in_path.len() + if line.contains(query) { 15 } else { 0 });
        return Some(hit);
    }
    None
}
fn best(hits: &mut Vec<Value>, limit: usize) {
    hits.sort_by_cached_key(|h| {
        (
            std::cmp::Reverse(h["score"].as_i64().unwrap_or(0)),
            string(&h["name"]).chars().count(),
            string(&h["path"]).chars().count(),
            string(&h["path"]).to_lowercase(),
        )
    });
    hits.truncate(limit);
}
impl App {
    pub fn search(&self, root: &str, query: &str, all: bool, cancel: &Cancel) -> Json {
        static LINE: LazyLock<regex::Regex> =
            LazyLock::new(|| regex::Regex::new(r":([0-9]+)(?::[0-9]+)?$").unwrap());
        let query = query.trim().replace('\\', "/");
        let (q, line) = LINE
            .captures(&query)
            .filter(|m| m.get(0).unwrap().start() > 0)
            .map(|m| {
                (
                    &query[..m.get(0).unwrap().start()],
                    m[1].parse().unwrap_or(0),
                )
            })
            .unwrap_or((&query, 0));
        let tokens: Vec<_> = q.split_whitespace().map(lower).collect();
        let mut local = vec![];
        if !root.is_empty() {
            let dir = Path::new(root);
            for f in entries(dir) {
                check(cancel)?;
                let n = name(f.path()).to_string();
                let searchable = matches!(classify(&n).0, "markdown" | "html" | "table" | "code");
                let path = pathstr(f.path().strip_prefix(dir)?).to_string();
                local.push(Entry {
                    path,
                    name: n,
                    source: "",
                    id: String::new(),
                    content: searchable.then(|| f.into_path()),
                });
            }
        }
        let (external, scopes) = if all {
            self.search_sources()
        } else {
            Default::default()
        };
        if tokens.is_empty() {
            // The empty palette is ordered by increasing depth, so root files
            // remain visible even if the first subdirectory contains 50 files.
            local.sort_by_cached_key(|e| (e.path.matches('/').count(), e.path.to_lowercase()));
            local.truncate(50 - external.len().min(15));
            local.extend(
                external
                    .into_iter()
                    .filter(|e| self.valid_scope(e.source, &scopes)),
            );
            return Ok(Value::Array(
                local.iter().take(50).map(Entry::hit).collect(),
            ));
        }
        local.extend(external);
        let mut hits = vec![];
        let mut rest = vec![];
        for f in &local {
            check(cancel)?;
            if let Some(hit) = filename(f, &tokens, line) {
                hits.push(hit)
            } else if f.content.is_some() {
                rest.push(f)
            }
        }
        best(&mut hits, 40);
        if line == 0 || hits.is_empty() {
            let max = if hits.is_empty() {
                50
            } else {
                (50 - hits.len()).min(15)
            };
            let mut counts: HashMap<_, (usize, usize)> = HashMap::new();
            let mut found = vec![];
            let query = q.to_lowercase();
            for entry in rest {
                check(cancel)?;
                let count = counts.entry(entry.source).or_default();
                if count.0 >= 600 || count.1 >= max * 2 {
                    continue;
                }
                let file = entry.content.as_ref().unwrap();
                if file
                    .symlink_metadata()
                    .is_ok_and(|m| m.is_file() && m.len() <= 512 * 1024)
                    && let Ok(text) = std::fs::read_to_string(file)
                {
                    count.0 += 1;
                    if let Some(hit) = content(entry, &text, &tokens, &query) {
                        found.push(hit);
                        count.1 += 1;
                    }
                }
            }
            best(&mut found, max);
            hits.extend(found);
        }
        hits.retain(|h| h["source"].is_null() || self.valid_scope(string(&h["source"]), &scopes));
        Ok(Value::Array(hits))
    }
}
