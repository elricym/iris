import { expect, test } from "bun:test";
import { SaveQueue } from "../src/lib/saveQueue";

test("navigation waits for the newest edit without overlapping or repeating writes", async () => {
  const queue = new SaveQueue();
  const log: string[] = [];
  const gate = Promise.withResolvers<void>();
  queue.enqueue(async () => { await gate.promise; log.push("first"); });
  const autosave = queue.flush();
  queue.enqueue(async () => { log.push("obsolete"); });
  queue.enqueue(async () => { log.push("latest"); });
  const navigation = queue.flush().then(() => log.push("switch"));
  expect(log).toEqual([]);
  gate.resolve();
  await Promise.all([autosave, navigation]);
  await queue.flush();
  expect(log).toEqual(["first", "latest", "switch"]);
  expect(queue.dirty).toBe(false);
});

test("failed saves stay pending for retry", async () => {
  const queue = new SaveQueue();
  let attempts = 0;
  queue.enqueue(async () => { if (++attempts === 1) throw new Error("disk full"); });
  await expect(queue.flush()).rejects.toThrow("disk full");
  expect(queue.dirty).toBe(true);
  await queue.flush();
  expect(attempts).toBe(2);
  expect(queue.dirty).toBe(false);
});
