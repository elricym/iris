import { expect, test } from "bun:test";
import { readingStore, trackPosition } from "../src/lib/reading";

function fixture() {
  const data = new Map<string, string>();
  const storage = () => ({
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => { data.set(k, v); },
    removeItem: (k: string) => { data.delete(k); },
  });
  return { store: readingStore(storage), reload: () => readingStore(storage) };
}

test("bookmarks persist newest first and distinguish worktrees and identical basenames", () => {
  const { store, reload } = fixture();
  store.toggle("main", "a/readme.md");
  store.toggle("main", "b/readme.md");
  expect(reload().bookmarks("main")).toEqual(["b/readme.md", "a/readme.md"]);
  expect(store.bookmarks("draft")).toEqual([]);
  store.toggle("main", "a/readme.md");
  expect(reload().bookmarks("main")).toEqual(["b/readme.md"]);
});

test("switching before debounce saves the final scroll and leaves untouched panes alone", () => {
  const { store, reload } = fixture();
  const a = trackPosition(ratio => store.remember("a", ratio));
  a.update(0.25);
  a.update(0.75);
  expect(store.position("a")).toBe(0);
  a.flush();
  store.remember("b", 0.5);
  a.flush();
  expect(reload().position("a")).toBe(0.75);
  a.update(0);
  a.flush();
  expect(reload().position("a")).toBe(0);
  expect(reload().position("b")).toBe(0.5);
});

test("unavailable storage retains session state and bounds overscroll", () => {
  const store = readingStore(() => { throw new Error("unavailable"); });
  store.toggle("root", "notes.md");
  expect(store.bookmarks("root")).toEqual(["notes.md"]);
  store.remember("notes", 1.1);
  expect(store.position("notes")).toBe(1);
  store.remember("notes", -0.1);
  expect(store.position("notes")).toBe(0);
});
