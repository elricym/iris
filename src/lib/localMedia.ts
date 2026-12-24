/**
 * Local audio / video referenced from Markdown (`![](assets/demo.mp4)`) and
 * media files in the continuous reader. Pure helpers: which extensions count
 * as media, and how a Markdown reference resolves to a path inside the
 * repository. Anything that is not a plain local path (web links such as
 * YouTube or Bilibili, `data:`, `file:`, protocol-relative URLs) is left alone.
 */

export const VIDEO_EXTS = [".mp4", ".mov", ".webm", ".m4v"] as const;
export const AUDIO_EXTS = [".mp3", ".wav", ".m4a", ".ogg", ".flac"] as const;

export type MediaKind = "video" | "audio";

function extOf(path: string): string {
  const base = path.split("/").pop() ?? path;
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot).toLowerCase() : "";
}

/** "video", "audio", or null for any other file. Queries and fragments are ignored. */
export function mediaKindOf(path: string): MediaKind | null {
  const ext = extOf(path.split(/[?#]/)[0] ?? "");
  if ((VIDEO_EXTS as readonly string[]).includes(ext)) return "video";
  if ((AUDIO_EXTS as readonly string[]).includes(ext)) return "audio";
  return null;
}

/**
 * Resolves a Markdown media reference against the document that contains it.
 * Relative paths start from the document's folder, `/x` from the repository
 * root. Returns null for URLs with a scheme, protocol-relative URLs, paths
 * that climb above the repository, `.git`, and anything that is not media.
 */
export function resolveLocalMediaPath(fromFile: string, rawHref: string): { path: string; kind: MediaKind } | null {
  const href = rawHref.trim();
  if (!href || href.startsWith("//") || /^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith("#")) return null;
  const bare = href.split(/[?#]/)[0] ?? "";
  let decoded = bare;
  try {
    decoded = decodeURIComponent(bare);
  } catch {
    // keep the raw path
  }
  if (decoded.includes("\0") || decoded.includes("\\")) return null;
  const kind = mediaKindOf(decoded);
  if (!kind) return null;

  const fromDir = decoded.startsWith("/") ? [] : fromFile.split("/").slice(0, -1).filter(Boolean);
  const stack = [...fromDir];
  for (const seg of decoded.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length === 0) return null;
      stack.pop();
      continue;
    }
    if (seg === ".git") return null;
    stack.push(seg);
  }
  if (stack.length === 0) return null;
  return { path: stack.join("/"), kind };
}
