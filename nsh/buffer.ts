/** One serial writer per document. Its destination and initial version are
 * fixed when the document opens. A failed save keeps its buffer dirty. */
export class DocumentBuffer {
  private saved: string;
  private disk: string;
  private current: string;
  private inFlight?: Promise<void>;
  private newline: string;

  constructor(
    initial: string,
    private version: string,
    private write: (version: string, content: string, before: string) => Promise<string>,
    private change: (dirty: boolean) => void
  ) {
    this.disk = initial;
    const hasCR = initial.includes("\r");
    this.newline = hasCR ? (initial.match(/\r\n?|\n/)?.[0] ?? "\n") : "\n";
    this.current = this.saved = hasCR ? initial.replace(/\r\n?/g, "\n") : initial;
  }
  get revision() {
    return this.version;
  }
  get text() {
    return this.current;
  }
  get dirty() {
    return this.current !== this.saved;
  }
  get content() {
    return this.newline === "\n" ? this.current : this.current.replace(/\n/g, this.newline);
  }

  discard() {
    this.edit(this.saved);
  }

  edit(text: string) {
    this.current = text;
    this.change(this.dirty);
  }

  async flush(): Promise<void> {
    if (this.inFlight) await this.inFlight;
    if (!this.dirty) return;
    if (!this.inFlight) {
      this.inFlight = this.commit().finally(() => {
        this.inFlight = undefined;
      });
    }
    await this.inFlight;
    if (this.dirty) return this.flush();
  }

  private async commit() {
    while (this.dirty) {
      const snapshot = this.current;
      const content = this.content;
      this.version = await this.write(this.version, content, this.disk);
      this.disk = content;
      this.saved = snapshot;
      this.change(this.dirty);
    }
  }
}

// Byte offsets in the previous, versioned disk image. Send a full replacement
// for small documents. For large ones retain the common prefix and suffix on
// the Go side. Use native string comparisons instead of a JS loop per character.
export type DocumentChange = { text: string; range?: { start: number; end: number } };
export function documentChange(before: string, after: string): DocumentChange {
  if (before.length < 65536) return { text: after };
  const limit = Math.min(before.length, after.length);
  let left = 0,
    right = 0;
  for (let step = 16384; step >= 1; step >>= 1) {
    while (left + step <= limit && after.startsWith(before.slice(left, left + step), left)) left += step;
  }
  for (let step = 16384; step >= 1; step >>= 1) {
    while (
      left + right + step <= limit &&
      after.endsWith(before.slice(before.length - right - step, before.length - right), after.length - right)
    )
      right += step;
  }
  // A UTF-16 match can end halfway through a pair of emoji.
  if (left && /[\ud800-\udbff]/.test(before[left - 1]!)) left--;
  if (right && /[\udc00-\udfff]/.test(before[before.length - right]!)) right--;
  if (left + right < 65536) return { text: after };
  const encoder = new TextEncoder();
  const start = encoder.encode(before.slice(0, left)).length;
  const end = start + encoder.encode(before.slice(left, before.length - right)).length;
  return { range: { start, end }, text: after.slice(left, after.length - right) };
}
