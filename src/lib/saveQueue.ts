// Each edit captures its destination. Concurrent flushes share a single writer,
// and a failed write stays pending until the user retries.
export class SaveQueue {
  private pending?: () => Promise<void>;
  private writing?: Promise<void>;

  enqueue(write: () => Promise<void>) {
    this.pending = write;
  }

  get dirty() {
    return Boolean(this.pending);
  }

  async flush(): Promise<void> {
    while (this.pending) {
      if (this.writing) {
        await this.writing;
        continue;
      }
      const write = this.pending;
      this.writing = write();
      try {
        await this.writing;
        if (this.pending === write) this.pending = undefined;
      } finally {
        this.writing = undefined;
      }
    }
  }
}
