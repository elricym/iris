export type DiffSegment = {
  text: string;
  emphasized: boolean;
};

export type DiffSideLine = {
  type: "context" | "removed" | "added";
  lineNo: number;
  text: string;
  segments?: DiffSegment[];
};

export type SplitDiffRow = {
  kind: "context" | "modified" | "removed" | "added";
  left: DiffSideLine | null;
  right: DiffSideLine | null;
};

export type UnifiedDiffLine = {
  type: "context" | "removed" | "added";
  oldLineNo: number | null;
  newLineNo: number | null;
  text: string;
  segments?: DiffSegment[];
};

export type DiffHunk = {
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  contextHeading: string;
  splitRows: SplitDiffRow[];
  unifiedLines: UnifiedDiffLine[];
};

export type ParsedDiffFile = {
  id: string;
  oldPath: string;
  newPath: string;
  displayPath: string;
  status: "added" | "deleted" | "renamed" | "modified";
  isBinary: boolean;
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
};

export type ParsedDiffResult = {
  files: ParsedDiffFile[];
  totalAdditions: number;
  totalDeletions: number;
  isStructured: boolean;
};

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/;
const INLINE_TOKEN_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|[A-Za-z0-9_]+|\s+|[^\sA-Za-z0-9_\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu;

const C_ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };

/**
 * Decode a path as Git prints it: plain, or C-quoted ("a/\346\226\207.md") when it has
 * non-ASCII or special characters and core.quotePath is on. Octal escapes are UTF-8 bytes.
 */
export function unquoteGitPath(raw: string): string {
  // Git ends ---/+++ names that contain a space with one TAB; the name itself may end in
  // spaces, so only that TAB (and a stray CR) is removed, nothing is trimmed.
  const value = raw.replace(/\r$/, "").replace(/\t$/, "");
  if (!(value.startsWith('"') && value.endsWith('"') && value.length >= 2)) return value;
  const body = Array.from(value.slice(1, -1)); // code points: a raw emoji is one unit, not two
  const bytes: number[] = [];
  const enc = new TextEncoder();
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (ch !== "\\") {
      bytes.push(...enc.encode(ch));
      continue;
    }
    const next = body[i + 1] ?? "";
    if (/[0-7]/.test(next)) {
      let oct = "";
      while (oct.length < 3 && /[0-7]/.test(body[i + 1 + oct.length] ?? "")) oct += body[i + 1 + oct.length];
      bytes.push(parseInt(oct, 8));
      i += oct.length;
    } else if (next in C_ESCAPES) {
      bytes.push(C_ESCAPES[next]!);
      i += 1;
    } else {
      bytes.push(...enc.encode(next));
      i += 1;
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/** One parser for every path in a diff header (---, +++, diff --git, rename from/to). */
export function parseGitPath(raw: string, stripPrefix = true): string {
  const value = unquoteGitPath(raw);
  if (value === "/dev/null") return "/dev/null";
  if (stripPrefix && (value.startsWith("a/") || value.startsWith("b/"))) return value.slice(2);
  return value;
}

/** Split the two paths of a `diff --git <a> <b>` header, quoted or not. */
export function parseDiffGitPaths(rest: string): { oldPath: string; newPath: string } {
  const readQuoted = (from: number): number => {
    let i = from + 1;
    while (i < rest.length) {
      if (rest[i] === "\\") i += 2;
      else if (rest[i] === '"') return i + 1;
      else i += 1;
    }
    return rest.length;
  };
  if (rest.startsWith('"')) {
    const end = readQuoted(0);
    return { oldPath: parseGitPath(rest.slice(0, end)), newPath: parseGitPath(rest.slice(end).trim()) };
  }
  const quotedSecond = rest.indexOf(' "b/');
  if (quotedSecond >= 0) {
    return { oldPath: parseGitPath(rest.slice(0, quotedSecond)), newPath: parseGitPath(rest.slice(quotedSecond + 1)) };
  }
  const match = rest.match(/^a\/(.+?) b\/(.+)$/);
  return match ? { oldPath: match[1]!, newPath: match[2]! } : { oldPath: "", newPath: "" };
}

function stripDiffPathPrefix(raw: string): string {
  return parseGitPath(raw);
}

function mergeSegments(segments: DiffSegment[]): DiffSegment[] {
  const merged: DiffSegment[] = [];
  for (const seg of segments) {
    if (!seg.text) continue;
    const prev = merged[merged.length - 1];
    if (prev && prev.emphasized === seg.emphasized) {
      prev.text += seg.text;
    } else {
      merged.push({ ...seg });
    }
  }
  return merged;
}

/**
 * Computes fine-grained word/CJK-character inline diff segments for a modified line pair.
 * Returns null if the two lines are too dissimilar or too long to highlight cleanly.
 */
export function computeInlineDiff(
  oldText: string,
  newText: string
): { left: DiffSegment[]; right: DiffSegment[] } | null {
  if (oldText === newText) return null;
  if (!oldText.trim() || !newText.trim()) return null;
  if (oldText.length > 1000 || newText.length > 1000) return null;

  const oldTokens = oldText.match(INLINE_TOKEN_RE) ?? [];
  const newTokens = newText.match(INLINE_TOKEN_RE) ?? [];
  if (oldTokens.length === 0 || newTokens.length === 0) return null;

  // Trim shared prefix and suffix first to keep DP tiny and fast.
  let prefix = 0;
  const minLen = Math.min(oldTokens.length, newTokens.length);
  while (prefix < minLen && oldTokens[prefix] === newTokens[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    oldTokens[oldTokens.length - 1 - suffix] === newTokens[newTokens.length - 1 - suffix]
  ) {
    suffix++;
  }

  const midOld = oldTokens.slice(prefix, oldTokens.length - suffix);
  const midNew = newTokens.slice(prefix, newTokens.length - suffix);

  const leftSegs: DiffSegment[] = [];
  const rightSegs: DiffSegment[] = [];

  const prefixText = oldTokens.slice(0, prefix).join("");
  if (prefixText) {
    leftSegs.push({ text: prefixText, emphasized: false });
    rightSegs.push({ text: prefixText, emphasized: false });
  }

  let commonChars = prefixText.length;

  if (midOld.length === 0 || midNew.length === 0) {
    if (midOld.length > 0) {
      leftSegs.push({ text: midOld.join(""), emphasized: true });
    }
    if (midNew.length > 0) {
      rightSegs.push({ text: midNew.join(""), emphasized: true });
    }
  } else if (midOld.length * midNew.length > 40000) {
    // Fallback for very long differing middles: emphasize the entire differing middle range
    leftSegs.push({ text: midOld.join(""), emphasized: true });
    rightSegs.push({ text: midNew.join(""), emphasized: true });
  } else {
    const m = midOld.length;
    const n = midNew.length;
    const dp = new Uint16Array((m + 1) * (n + 1));
    const stride = n + 1;

    for (let i = m - 1; i >= 0; i--) {
      const a = midOld[i];
      const rowOffset = i * stride;
      const nextRowOffset = (i + 1) * stride;
      for (let j = n - 1; j >= 0; j--) {
        if (a === midNew[j]) {
          dp[rowOffset + j] = dp[nextRowOffset + j + 1]! + 1;
        } else {
          const down = dp[nextRowOffset + j]!;
          const right = dp[rowOffset + j + 1]!;
          dp[rowOffset + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midOld[i] === midNew[j]) {
        const tok = midOld[i]!;
        leftSegs.push({ text: tok, emphasized: false });
        rightSegs.push({ text: tok, emphasized: false });
        commonChars += tok.length;
        i++;
        j++;
      } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + j + 1]!) {
        leftSegs.push({ text: midOld[i]!, emphasized: true });
        i++;
      } else {
        rightSegs.push({ text: midNew[j]!, emphasized: true });
        j++;
      }
    }
    while (i < m) {
      leftSegs.push({ text: midOld[i]!, emphasized: true });
      i++;
    }
    while (j < n) {
      rightSegs.push({ text: midNew[j]!, emphasized: true });
      j++;
    }
  }

  const suffixText = suffix > 0 ? oldTokens.slice(oldTokens.length - suffix).join("") : "";
  if (suffixText) {
    leftSegs.push({ text: suffixText, emphasized: false });
    rightSegs.push({ text: suffixText, emphasized: false });
    commonChars += suffixText.length;
  }

  const maxChars = Math.max(oldText.length, newText.length);
  if (maxChars === 0 || commonChars / maxChars < 0.25) {
    return null;
  }

  return {
    left: mergeSegments(leftSegs),
    right: mergeSegments(rightSegs),
  };
}

interface RawHunk {
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  contextHeading: string;
  lines: Array<{ type: "context" | "removed" | "added"; text: string }>;
}

function finalizeHunk(raw: RawHunk): DiffHunk {
  const splitRows: SplitDiffRow[] = [];
  const unifiedLines: UnifiedDiffLine[] = [];

  let oldLine = raw.oldStart;
  let newLine = raw.newStart;
  let idx = 0;

  while (idx < raw.lines.length) {
    const entry = raw.lines[idx]!;
    if (entry.type === "context") {
      const o = oldLine++;
      const n = newLine++;
      splitRows.push({
        kind: "context",
        left: { type: "context", lineNo: o, text: entry.text },
        right: { type: "context", lineNo: n, text: entry.text },
      });
      unifiedLines.push({
        type: "context",
        oldLineNo: o,
        newLineNo: n,
        text: entry.text,
      });
      idx++;
      continue;
    }

    // Collect contiguous removed lines followed by contiguous added lines to pair them side-by-side.
    const removedBlock: Array<{ lineNo: number; text: string }> = [];
    while (idx < raw.lines.length && raw.lines[idx]!.type === "removed") {
      removedBlock.push({ lineNo: oldLine++, text: raw.lines[idx]!.text });
      idx++;
    }

    const addedBlock: Array<{ lineNo: number; text: string }> = [];
    while (idx < raw.lines.length && raw.lines[idx]!.type === "added") {
      addedBlock.push({ lineNo: newLine++, text: raw.lines[idx]!.text });
      idx++;
    }

    const pairCount = Math.min(removedBlock.length, addedBlock.length);
    const leftInlineSegments: Array<DiffSegment[] | undefined> = new Array(removedBlock.length);
    const rightInlineSegments: Array<DiffSegment[] | undefined> = new Array(addedBlock.length);

    for (let k = 0; k < pairCount; k++) {
      const inline = computeInlineDiff(removedBlock[k]!.text, addedBlock[k]!.text);
      if (inline) {
        leftInlineSegments[k] = inline.left;
        rightInlineSegments[k] = inline.right;
      }
    }

    // Canonical unified order: all removed lines in the block, then all added lines
    for (let k = 0; k < removedBlock.length; k++) {
      const item = removedBlock[k]!;
      unifiedLines.push({
        type: "removed",
        oldLineNo: item.lineNo,
        newLineNo: null,
        text: item.text,
        segments: leftInlineSegments[k],
      });
    }
    for (let k = 0; k < addedBlock.length; k++) {
      const item = addedBlock[k]!;
      unifiedLines.push({
        type: "added",
        oldLineNo: null,
        newLineNo: item.lineNo,
        text: item.text,
        segments: rightInlineSegments[k],
      });
    }

    // Side-by-side paired rows
    const maxCount = Math.max(removedBlock.length, addedBlock.length);
    for (let k = 0; k < maxCount; k++) {
      const rem = removedBlock[k];
      const add = addedBlock[k];
      if (rem && add) {
        splitRows.push({
          kind: "modified",
          left: {
            type: "removed",
            lineNo: rem.lineNo,
            text: rem.text,
            segments: leftInlineSegments[k],
          },
          right: {
            type: "added",
            lineNo: add.lineNo,
            text: add.text,
            segments: rightInlineSegments[k],
          },
        });
      } else if (rem) {
        splitRows.push({
          kind: "removed",
          left: { type: "removed", lineNo: rem.lineNo, text: rem.text },
          right: null,
        });
      } else if (add) {
        splitRows.push({
          kind: "added",
          left: null,
          right: { type: "added", lineNo: add.lineNo, text: add.text },
        });
      }
    }
  }

  return {
    header: raw.header,
    oldStart: raw.oldStart,
    oldCount: raw.oldCount,
    newStart: raw.newStart,
    newCount: raw.newCount,
    contextHeading: raw.contextHeading,
    splitRows,
    unifiedLines,
  };
}

/**
 * Parses a unified git diff (including multi-file diffs, binary diffs, and
 * headerless untracked-file diffs emitted by gitcli.WorktreeDiff) into structured
 * file and hunk records ready for both side-by-side and unified rendering.
 */
export function parseUnifiedDiff(diffText: string, fallbackPath = ""): ParsedDiffResult {
  const normalized = diffText.replace(/\r\n/g, "\n");
  if (!normalized.trim()) {
    return { files: [], totalAdditions: 0, totalDeletions: 0, isStructured: false };
  }

  const lines = normalized.replace(/\n$/, "").split("\n");
  const files: ParsedDiffFile[] = [];

  interface MutableFile {
    oldPath: string;
    newPath: string;
    status: "added" | "deleted" | "renamed" | "modified";
    isBinary: boolean;
    additions: number;
    deletions: number;
    rawHunks: RawHunk[];
    sawHeader: boolean;
  }

  let currentFile: MutableFile | null = null;
  let currentHunk: RawHunk | null = null;

  const flushFile = () => {
    if (!currentFile) return;
    if (currentHunk) {
      currentFile.rawHunks.push(currentHunk);
      currentHunk = null;
    }

    const oldPath = currentFile.oldPath;
    const newPath = currentFile.newPath;
    let status = currentFile.status;
    if (oldPath === "/dev/null") status = "added";
    else if (newPath === "/dev/null") status = "deleted";
    else if (oldPath && newPath && oldPath !== newPath) status = "renamed";

    const displayPath =
      newPath && newPath !== "/dev/null"
        ? newPath
        : oldPath && oldPath !== "/dev/null"
          ? oldPath
          : fallbackPath || "变更文件";

    files.push({
      id: `${files.length}:${displayPath}`,
      oldPath,
      newPath,
      displayPath,
      status,
      isBinary: currentFile.isBinary,
      additions: currentFile.additions,
      deletions: currentFile.deletions,
      hunks: currentFile.rawHunks.map(finalizeHunk),
    });

    currentFile = null;
  };

  const ensureFile = (): MutableFile => {
    if (!currentFile) {
      currentFile = {
        oldPath: fallbackPath,
        newPath: fallbackPath,
        status: "modified",
        isBinary: false,
        additions: 0,
        deletions: 0,
        rawHunks: [],
        sawHeader: false,
      };
    }
    return currentFile;
  };

  let sawAnyDiffMarker = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;

    if (line.startsWith("diff --git ")) {
      sawAnyDiffMarker = true;
      flushFile();
      const { oldPath, newPath } = parseDiffGitPaths(line.slice("diff --git ".length));
      currentFile = {
        oldPath,
        newPath,
        status: "modified",
        isBinary: false,
        additions: 0,
        deletions: 0,
        rawHunks: [],
        sawHeader: true,
      };
      continue;
    }

    if (line.startsWith("--- ") && !currentHunk) {
      sawAnyDiffMarker = true;
      if (currentFile && currentFile.rawHunks.length > 0) {
        flushFile();
      }
      const file = ensureFile();
      file.sawHeader = true;
      file.oldPath = stripDiffPathPrefix(line.slice(4));
      if (file.oldPath === "/dev/null") {
        file.status = "added";
      }
      continue;
    }

    if (line.startsWith("+++ ") && !currentHunk) {
      sawAnyDiffMarker = true;
      const file = ensureFile();
      file.sawHeader = true;
      file.newPath = stripDiffPathPrefix(line.slice(4));
      if (file.newPath === "/dev/null") {
        file.status = "deleted";
      }
      continue;
    }

    if (line.startsWith("new file mode ")) {
      sawAnyDiffMarker = true;
      ensureFile().status = "added";
      continue;
    }

    if (line.startsWith("deleted file mode ")) {
      sawAnyDiffMarker = true;
      ensureFile().status = "deleted";
      continue;
    }

    if (line.startsWith("rename from ")) {
      sawAnyDiffMarker = true;
      const file = ensureFile();
      file.status = "renamed";
      file.oldPath = parseGitPath(line.slice("rename from ".length), false);
      continue;
    }

    if (line.startsWith("rename to ")) {
      sawAnyDiffMarker = true;
      const file = ensureFile();
      file.status = "renamed";
      file.newPath = parseGitPath(line.slice("rename to ".length), false);
      continue;
    }

    if (
      line.startsWith("index ") ||
      line.startsWith("old mode ") ||
      line.startsWith("new mode ") ||
      line.startsWith("similarity index ") ||
      line.startsWith("dissimilarity index ") ||
      line.startsWith("copy from ") ||
      line.startsWith("copy to ")
    ) {
      sawAnyDiffMarker = true;
      ensureFile().sawHeader = true;
      continue;
    }

    if (line.startsWith("Binary files ") || line === "GIT binary patch") {
      sawAnyDiffMarker = true;
      const file = ensureFile();
      file.isBinary = true;
      continue;
    }

    const hunkMatch = line.match(HUNK_HEADER_RE);
    if (hunkMatch) {
      sawAnyDiffMarker = true;
      const file = ensureFile();
      if (currentHunk) {
        file.rawHunks.push(currentHunk);
      }
      const oldStart = Number.parseInt(hunkMatch[1]!, 10);
      const oldCount = hunkMatch[2] !== undefined ? Number.parseInt(hunkMatch[2], 10) : 1;
      const newStart = Number.parseInt(hunkMatch[3]!, 10);
      const newCount = hunkMatch[4] !== undefined ? Number.parseInt(hunkMatch[4], 10) : 1;
      const contextHeading = (hunkMatch[5] ?? "").trim();

      currentHunk = {
        header: line,
        oldStart,
        oldCount,
        newStart,
        newCount,
        contextHeading,
        lines: [],
      };
      continue;
    }

    if (line === "\\ No newline at end of file") {
      continue;
    }

    // Handle body lines inside an explicit hunk, OR headerless untracked diffs emitted after +++ b/...
    if (currentHunk || (currentFile?.sawHeader && (line.startsWith("+") || line.startsWith("-") || line.startsWith(" ")))) {
      const file = ensureFile();
      if (!currentHunk) {
        currentHunk = {
          header: file.status === "added" ? "@@ -0,0 +1 @@" : "@@ -1 +1 @@",
          oldStart: file.status === "added" ? 0 : 1,
          oldCount: 0,
          newStart: 1,
          newCount: 0,
          contextHeading: "",
          lines: [],
        };
      }

      if (line.startsWith("+")) {
        currentHunk.lines.push({ type: "added", text: line.slice(1) });
        file.additions++;
      } else if (line.startsWith("-")) {
        currentHunk.lines.push({ type: "removed", text: line.slice(1) });
        file.deletions++;
      } else if (line.startsWith(" ")) {
        currentHunk.lines.push({ type: "context", text: line.slice(1) });
      } else {
        // Rare blank context line in some diff outputs
        currentHunk.lines.push({ type: "context", text: line });
      }
    }
  }

  flushFile();

  if (!sawAnyDiffMarker || files.length === 0) {
    return { files: [], totalAdditions: 0, totalDeletions: 0, isStructured: false };
  }

  let totalAdditions = 0;
  let totalDeletions = 0;
  for (const f of files) {
    totalAdditions += f.additions;
    totalDeletions += f.deletions;
  }

  return {
    files,
    totalAdditions,
    totalDeletions,
    isStructured: true,
  };
}

/**
 * The parsed files that belong to the selected path. A diff for other files must never be
 * shown under the selected one (L1): when nothing matches, the caller shows "no changes".
 * Header-less diffs (no file paths at all) are kept, since they can only be the selection.
 */
export function filesForSelection(files: ParsedDiffFile[], selectedPath: string): ParsedDiffFile[] {
  if (!selectedPath) return files;
  const own = files.filter(
    (f) => f.displayPath === selectedPath || f.newPath === selectedPath || f.oldPath === selectedPath
  );
  if (own.length > 0) return own;
  return files.every((f) => !f.oldPath && !f.newPath) ? files : [];
}
