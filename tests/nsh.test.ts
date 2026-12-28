import { describe, expect, test } from "bun:test";
import { DocumentBuffer, documentChange } from "../nsh/buffer";
import { Transport } from "../nsh/transport";
import { markdownParts, outline, partForLine, textMatches } from "../nsh/markdown";

describe("native document writer", () => {
  test("only the last successful snapshot is clean, including an undo while saving", async () => {
    const writes: [string, string][] = [];
    let release!: () => void;
    const blocked = new Promise<void>((done) => {
      release = done;
    });
    const doc = new DocumentBuffer(
      "first\r\n",
      "initial",
      async (version, content) => {
        writes.push([version, content]);
        if (version === "initial") await blocked;
        return "v" + writes.length;
      },
      () => {}
    );
    doc.edit("中文\n");
    const pending = [doc.flush(), doc.flush()];
    doc.edit("first\n");
    release();
    await Promise.all(pending);
    expect(writes).toEqual([
      ["initial", "中文\r\n"],
      ["v1", "first\r\n"],
    ]);
    expect(doc.dirty).toBe(false);
  });
  test("a conflict survives rejection and preserves the original token for retry", async () => {
    let fail = true;
    const doc = new DocumentBuffer(
      "first",
      "initial",
      async (v, next) => {
        expect(v).toBe("initial");
        expect(next).toBe("new");
        if (fail) throw Error("changed");
        return "saved";
      },
      () => {}
    );
    doc.edit("new");
    await expect(doc.flush()).rejects.toThrow("changed");
    expect(doc.dirty).toBe(true);
    fail = false;
    await doc.flush();
    expect(doc.dirty).toBe(false);
  });
});

describe("native pipe", () => {
  test("split and coalesced responses, interleaved events, cancellation and late replies", async () => {
    const lines: string[] = [];
    const events: unknown[] = [];
    const errors: Error[] = [];
    const rpc = new Transport(
      { write: (s) => lines.push(s), end() {} },
      (name, data) => events.push([name, data]),
      (err) => errors.push(err)
    );
    const controller = new AbortController();
    const one = rpc.call("searchAll", ["hello"], controller.signal);
    const two = rpc.call("statFile", ["x"]);
    const three = rpc.call("checkEnv", []);
    const canceled = one.catch((err) => err.message);
    controller.abort(new Error("stale"));
    expect(await canceled).toBe("stale");
    expect(JSON.parse(lines.at(-1)!)).toEqual({ cancel: 1 });
    rpc.read('{"event":"agent:log","result":"two');
    rpc.read(' words"}\n{"id":1,"result":"late"}\n{"id":3,"result":true}\n{"id"');
    rpc.read(':2,"result":"file"}\n');
    expect(await three).toBe(true);
    expect(await two).toBe("file");
    expect(events).toEqual([["agent:log", "two words"]]);
    expect(errors).toEqual([]);
  });
  test("back pressure cannot mix large UTF-8 writes or split an emoji", async () => {
    const written: string[] = [];
    let paused = false;
    let ends = 0;
    const rpc = new Transport(
      {
        write: (s) => {
          if (written.length === 1 && !paused) {
            paused = true;
            throw Object.assign(new Error("full"), { code: "ERR_NSH_QUOTA_EXCEEDED" });
          }
          written.push(new TextDecoder().decode(new TextEncoder().encode(s)));
        },
        end() {
          ends++;
        },
      },
      () => {},
      () => {}
    );
    const body = "文".repeat(65536 - 39) + "💾".repeat(650000);
    const a = rpc.call("saveDocument", [body]);
    const b = rpc.call("next", []);
    const done = rpc.close();
    for (let i = 0; i < 100 && !ends; i++) await Bun.sleep(2);
    expect(ends).toBe(1);
    const frames = written
      .join("")
      .trim()
      .split("\n")
      .map((x) => JSON.parse(x));
    expect(frames.map((f) => f.id)).toEqual([1, 2]);
    expect(frames[0]!.args[0] === body).toBe(true);
    rpc.read('{"id":2,"result":null}\n{"id":1,"result":true}\n');
    rpc.fail(new Error("exit"));
    await Promise.all([a, b, done]);
  });
  test("an invalid frame rejects outstanding work and stays failed", async () => {
    const errors: unknown[] = [];
    const rpc = new Transport(
      { write() {}, end() {} },
      () => {},
      (err) => errors.push(err)
    );
    const res = rpc.call("x", []);
    rpc.read("oops\n");
    await expect(res).rejects.toThrow("invalid reply");
    await expect(rpc.call("y", [])).rejects.toThrow("invalid reply");
    expect(errors).toHaveLength(1);
  });
});

describe("native reader", () => {
  test("a large fence is never broken across list rows and metadata has its source offset", () => {
    const code = "\n\n# not a heading\n".repeat(800);
    const body = "# Hello\n\n~~~~js\n" + code + "\n~~~\n\n~~~~\n\n## Second\n\ntext\n";
    const frontmatter = "---\ntitle: E\n---\n";
    const text = frontmatter + body;
    const parts = markdownParts(text);
    expect(parts.length).toBe(2);
    expect(parts[0]!.offset).toBe(frontmatter.length);
    expect(parts.map((p) => p.text).join("")).toBe(body);
    const sections = outline(text, "a.md", true);
    expect(sections.map((s) => s.text)).toEqual(["Hello", "Second"]);
    expect(partForLine(parts, sections[1]!.lineNumber)).toBe(1);
  });
  test("reference links keep their shared definitions and search positions use UTF-16", () => {
    expect(
      markdownParts("[link][here]\n\n" + "paragraph\n\n".repeat(2000) + "[here]: https://example.org").length
    ).toBe(1);
    expect(textMatches("😀取 A a", "a")).toEqual([
      { start: 4, end: 5 },
      { start: 6, end: 7 },
    ]);
  });
});

test("large edit round trips UTF-8 bytes at both ends, across a surrogate pair and CRLF", () => {
  const a = "中💾\r\n".repeat(15000);
  const b = "文🤝\n".repeat(21000);
  for (const [before, after] of [
    [a + b, "X" + a + b],
    [a + b, a + b + "X"],
    [a + "🤝" + b, a + "🤞" + b],
    [a + "longer instructions" + b, a + b],
    [a + b, "replacement"],
    [a + b, a + "\r\n" + b],
    [a + "💾" + b, a + "🖉" + b],
  ] as const) {
    const edit = documentChange(before, after);
    const bytes = Buffer.from(before);
    const rebuilt = edit.range
      ? Buffer.concat([bytes.subarray(0, edit.range.start), Buffer.from(edit.text), bytes.subarray(edit.range.end)])
      : Buffer.from(edit.text);
    expect(rebuilt.toString() === after).toBe(true);
    if (after !== "replacement") expect(JSON.stringify(edit).length).toBeLessThan(160);
  }
});
