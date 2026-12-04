import type { EnvStatus } from "../mygo";

/** Material handed to the global inbox agent by one or more drops / pastes. */
export interface InboxPayload {
  /** Absolute paths from the native file drop (MyGo only). */
  paths: string[];
  /** In-memory files without a path (pasted screenshots, browser-only drops). */
  files: File[];
  urls: string[];
  texts: string[];
}

export type InboxRunner = "agy" | "claude" | "codex" | "gemini";

export const INBOX_RUNNERS: InboxRunner[] = ["agy", "claude", "codex", "gemini"];

/** Largest in-memory file sent over the bridge; bigger ones must be dropped from Finder. */
export const MAX_INBOX_BLOB_BYTES = 25 * 1024 * 1024;

export function emptyPayload(): InboxPayload {
  return { paths: [], files: [], urls: [], texts: [] };
}

export function payloadCount(p: InboxPayload): number {
  return p.paths.length + p.files.length + p.urls.length + p.texts.length;
}

export function isPayloadEmpty(p: InboxPayload): boolean {
  return payloadCount(p) === 0;
}

function uniq<T>(items: T[], key: (item: T) => string = (i) => String(i)): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const it of items) {
    const k = key(it);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(it);
  }
  return out;
}

export function mergePayload(a: InboxPayload, b: Partial<InboxPayload>): InboxPayload {
  return {
    paths: uniq([...a.paths, ...(b.paths ?? [])]),
    files: uniq([...a.files, ...(b.files ?? [])], (f) => `${f.name}:${f.size}:${f.lastModified}`),
    urls: uniq([...a.urls, ...(b.urls ?? [])]),
    texts: uniq([...a.texts, ...(b.texts ?? [])].filter((t) => t.trim() !== "")),
  };
}

const URL_RE = /\bhttps?:\/\/[^\s<>"'`）】」』，。；]+/gi;

/** Extracts http(s) links from free text, without trailing punctuation. */
export function extractUrls(text: string): string[] {
  const found = text.match(URL_RE) ?? [];
  return uniq(found.map((u) => u.replace(/[.,;:!?)\]}>]+$/, "")));
}

/**
 * Splits pasted / dropped text: a text made only of links becomes links (the agent fetches each);
 * anything else is kept verbatim as one text note.
 */
export function splitPastedText(text: string): { urls: string[]; texts: string[] } {
  const trimmed = text.trim();
  if (!trimmed) return { urls: [], texts: [] };
  const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const allLinks = lines.every((l) => /^https?:\/\/\S+$/i.test(l));
  if (allLinks) return { urls: extractUrls(trimmed), texts: [] };
  return { urls: [], texts: [trimmed] };
}

/** Parses a text/uri-list value: one URI per line, `#` lines are comments. */
export function parseUriList(value: string): string[] {
  return extractUrls(
    value
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"))
      .join("\n")
  );
}

/** Whether a drag carries something from outside the page that the inbox can take. */
export function isExternalDragTypes(types: readonly string[] | null | undefined): boolean {
  if (!types) return false;
  return types.includes("Files") || types.includes("text/uri-list") || types.includes("text/plain");
}

/** Typing targets keep native paste; the inbox only takes pastes aimed at the page itself. */
export function isEditableTarget(target: EventTarget | null): boolean {
  const el = target as (Element & { isContentEditable?: boolean }) | null;
  if (!el || typeof (el as Element).closest !== "function") return false;
  if (el.closest("[data-inbox-paste-zone]")) return false;
  if (el.isContentEditable) return true;
  return Boolean(el.closest("input, textarea, select, [contenteditable=''], [contenteditable='true'], .cm-editor"));
}

export function pickDefaultRunner(env: EnvStatus | null): InboxRunner {
  for (const r of INBOX_RUNNERS) {
    if (env?.[r]?.available) return r;
  }
  return "agy";
}

export function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = String(reader.result ?? "");
      const idx = res.indexOf(",");
      resolve(idx >= 0 ? res.slice(idx + 1) : res);
    };
    reader.onerror = () => reject(reader.error ?? new Error("读取文件失败"));
    reader.readAsDataURL(file);
  });
}

/** Display name for a pasted file; screenshots often arrive as a bare "image.png". */
export function blobDisplayName(file: File, index: number): string {
  const name = file.name?.trim();
  if (name && name !== "image.png") return name;
  const ext = (file.type.split("/")[1] || "png").replace("jpeg", "jpg").replace(/[^a-z0-9]/gi, "");
  return `pasted-image-${index + 1}.${ext || "png"}`;
}

export function basename(p: string): string {
  const parts = p.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || p;
}
