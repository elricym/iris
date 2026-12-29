// One LRU per WebView. Only complete, sanitized reader segments belong here.
const MAX_DOCUMENTS = 20;
const MAX_BYTES = 32 * 1024 * 1024;

interface Entry {
  content: string;
  value: unknown;
  bytes: number;
}

const entries = new Map<string, Entry>();
let retainedBytes = 0;

function cacheKey(idPrefix: string, mediaFrom?: string, rootDir?: string) {
  // Notion, Drive and standalone previews lack an account-scoped local path.
  if (!rootDir || !mediaFrom) return undefined;
  // The parser and sanitizer settings are fixed for this module's lifetime.
  // Encode only the small tuple, never serialize the document on lookup.
  return JSON.stringify([rootDir, mediaFrom, idPrefix]);
}

// Estimate UTF-16 storage plus container/slot overhead, including nested lists,
// code and HTML expansion. Walk plain segment data only, without copying it.
function segmentBytes(value: unknown, depth = 0): number {
  if (typeof value === "string") return 32 + value.length * 2;
  if (value == null || typeof value === "number" || typeof value === "boolean") return 8;
  if (typeof value !== "object" || depth > 128) return Infinity;
  const array = Array.isArray(value);
  if (!array && Object.getPrototypeOf(value) !== Object.prototype) return Infinity;
  let bytes = 64;
  for (const item of array ? value : Object.values(value)) {
    bytes += (array ? 8 : 16) + segmentBytes(item, depth + 1);
    if (bytes > MAX_BYTES) break;
  }
  return bytes;
}

export function getCachedMarkdown<T>(
  content: string, idPrefix: string, mediaFrom: string | undefined, rootDir: string | undefined,
): T | undefined {
  const key = cacheKey(idPrefix, mediaFrom, rootDir);
  if (!key) return undefined;
  const entry = entries.get(key);
  if (!entry || entry.content !== content) return undefined;
  entries.delete(key);
  entries.set(key, entry);
  return entry.value as T;
}

function remove(key: string) {
  const entry = entries.get(key);
  if (!entry) return;
  retainedBytes -= entry.bytes;
  entries.delete(key);
}

export function cacheMarkdown<T>(
  content: string, idPrefix: string, mediaFrom: string | undefined, rootDir: string | undefined, value: T,
): void {
  const key = cacheKey(idPrefix, mediaFrom, rootDir);
  if (!key) return;
  remove(key);
  const sourceBytes = 256 + 2 * (content.length + key.length);
  if (sourceBytes > MAX_BYTES) return;
  const bytes = sourceBytes + segmentBytes(value);
  if (bytes > MAX_BYTES) return;
  while (entries.size >= MAX_DOCUMENTS || retainedBytes + bytes > MAX_BYTES) {
    remove(entries.keys().next().value!);
  }
  entries.set(key, { content, value, bytes });
  retainedBytes += bytes;
}
