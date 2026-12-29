// NSH hands stdout to JS in arbitrary UTF-8 chunks. Avoid lines:true's 8 MiB
// limit for directory trees. Writes are serialized so no two JSON frames can
// interleave, even while waiting for NSH's 1 MiB stdin quota to drain.
type Sender = { write(text: string): void; end(): void };
type Request = { resolve: (value: unknown) => void; reject: (error: Error) => void };
type Frame = { id: number; event?: string; result: unknown; error?: string };

export class Transport {
  private id = 0;
  private pending = new Map<number, Request>();
  private tail: string[] = [];
  private queue: string[] = [];
  private offset = 0;
  private error?: Error;
  private closing = false;
  private exit!: () => void;
  private closed = new Promise<void>((done) => {
    this.exit = done;
  });

  constructor(
    private child: Sender,
    private event: (name: string, data: unknown) => void,
    private failed: (err: Error) => void
  ) {}

  call(method: string, args: unknown[], signal?: AbortSignal): Promise<unknown> {
    if (this.error || this.closing) return Promise.reject(this.error ?? new Error("Iris is closing"));
    if (signal?.aborted) return Promise.reject(signal.reason);
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const line = JSON.stringify({ id, method, args }) + "\n";
      if (line.length > 16 * 1024 * 1024 && new TextEncoder().encode(line).length >= 64 * 1024 * 1024) {
        reject(new Error("Request exceeds the 64 MiB transport limit"));
        return;
      }
      const abort = () => {
        if (this.pending.delete(id)) this.enqueue(JSON.stringify({ cancel: id }) + "\n");
        reject(signal?.reason);
      };
      const clear = () => signal?.removeEventListener("abort", abort);
      this.pending.set(id, {
        resolve: (value) => {
          clear();
          resolve(value);
        },
        reject: (err) => {
          clear();
          reject(err);
        },
      });
      signal?.addEventListener("abort", abort, { once: true });
      this.enqueue(line);
    });
  }

  private enqueue(line: string) {
    this.queue.push(line);
    if (this.queue.length === 1) this.drain();
  }

  private drain() {
    while (this.queue.length && !this.error) {
      const next = this.queue[0]!;
      let end = Math.min(next.length, this.offset + 65536);
      // Keep surrogate pairs together across write() calls.
      const last = next.charCodeAt(end - 1);
      if (last >= 0xd800 && last < 0xdc00) end--;
      try {
        this.child.write(next.slice(this.offset, end));
      } catch (err) {
        if ((err as { code?: string }).code === "ERR_NSH_QUOTA_EXCEEDED") {
          setTimeout(() => this.drain(), 1);
          return;
        }
        this.fail(new Error(String(err)));
        return;
      }
      this.offset = end;
      if (this.offset === next.length) {
        this.queue.shift();
        this.offset = 0;
      }
    }
    if (this.closing && !this.error) this.child.end();
  }

  read(text: string) {
    let from = 0;
    while (!this.error) {
      const end = text.indexOf("\n", from);
      if (end === -1) {
        if (text.length > from) this.tail.push(text.slice(from));
        return;
      }
      this.tail.push(text.slice(from, end));
      const line = this.tail.join("");
      this.tail.length = 0;
      from = end + 1;
      let frame: Frame;
      try {
        frame = JSON.parse(line);
      } catch {
        this.fail(new Error("Iris service sent an invalid reply"));
        return;
      }
      if (frame.event) {
        this.event(frame.event, frame.result);
      } else {
        const request = this.pending.get(frame.id);
        if (!request) continue;
        this.pending.delete(frame.id);
        if (frame.error) request.reject(new Error(frame.error));
        else request.resolve(frame.result);
      }
    }
  }

  fail(error: Error) {
    if (this.error) return;
    this.error = error;
    for (const request of this.pending.values()) request.reject(error);
    this.pending.clear();
    this.queue.length = 0;
    if (!this.closing) this.failed(error);
    this.exit();
  }

  close() {
    if (!this.closing && !this.error) {
      this.closing = true;
      if (this.queue.length === 0) this.child.end();
    }
    return this.closed;
  }
}
