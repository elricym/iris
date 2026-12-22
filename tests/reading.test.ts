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

test("folders group bookmarks, keep each in one place and persist per worktree", () => {
  const { store, reload } = fixture();
  store.toggle("main", "a.md");
  store.toggle("main", "b.md");
  expect(store.createFolder("main", " 设计 ")).toBe(true);
  expect(store.createFolder("main", "Specs")).toBe(true);
  expect(store.createFolder("main", "设计")).toBe(false);
  expect(store.createFolder("main", "  ")).toBe(false);
  store.moveToFolder("main", "a.md", "设计");
  store.moveToFolder("main", "b.md", "设计");
  store.moveToFolder("main", "a.md", "Specs");
  expect(reload().folders("main")).toEqual([
    { name: "设计", paths: ["b.md"] },
    { name: "Specs", paths: ["a.md"] },
  ]);
  expect(reload().bookmarks("main")).toEqual(["b.md", "a.md"]);
  expect(store.folders("draft")).toEqual([]);
  store.moveToFolder("main", "a.md", null);
  expect(store.folders("main")[1].paths).toEqual([]);
});

test("renaming, deleting and collapsing folders never loses bookmarks", () => {
  const { store, reload } = fixture();
  store.toggle("main", "a.md");
  store.toggle("main", "b.md");
  store.createFolder("main", "One");
  store.createFolder("main", "Two");
  store.moveToFolder("main", "a.md", "One");
  expect(store.renameFolder("main", "One", "Two")).toBe(false);
  expect(store.renameFolder("main", "One", "One")).toBe(true);
  expect(store.renameFolder("main", "One", "Three")).toBe(true);
  store.collapseFolder("main", "Three", true);
  expect(reload().folders("main")[0]).toEqual({ name: "Three", paths: ["a.md"], collapsed: true });
  // Filing into a collapsed folder opens it so the bookmark stays visible.
  store.moveToFolder("main", "b.md", "Three");
  expect(store.folders("main")[0]).toEqual({ name: "Three", paths: ["b.md", "a.md"] });
  store.deleteFolder("main", "Three");
  expect(reload().folders("main").map(f => f.name)).toEqual(["Two"]);
  expect(reload().bookmarks("main")).toEqual(["b.md", "a.md"]);
});

test("a removed bookmark leaves its folder and returns unfiled", () => {
  const { store, reload } = fixture();
  store.toggle("main", "a.md");
  store.createFolder("main", "One");
  store.moveToFolder("main", "a.md", "One");
  store.toggle("main", "a.md");
  store.toggle("main", "a.md");
  expect(reload().bookmarks("main")).toEqual(["a.md"]);
  expect(reload().folders("main")).toEqual([{ name: "One", paths: [] }]);
});

test("damaged folder data is ignored without affecting bookmarks", () => {
  const saved: Record<string, string> = {
    "iris.bookmarks.v1:main": '["a.md"]',
    "iris.bookmarkFolders.v1:main": JSON.stringify([
      null, { name: 3 }, { name: "One", paths: ["a.md", "gone.md", 4] }, { name: "One", paths: [] }, { name: "Two", paths: ["a.md"] }, { name: "Three" },
    ]),
  };
  const store = readingStore(() => ({ getItem: k => saved[k] ?? null, setItem() {}, removeItem() {} }));
  expect(store.folders("main")).toEqual([
    { name: "One", paths: ["a.md"] }, { name: "Two", paths: [] }, { name: "Three", paths: [] },
  ]);
  saved["iris.bookmarkFolders.v1:main"] = "{oops";
  expect(store.folders("main")).toEqual([]);
  expect(store.bookmarks("main")).toEqual(["a.md"]);
});

test("dropping a file is only useful when it adds a bookmark or changes its folder", () => {
  const { store } = fixture();
  store.createFolder("main", "One");
  expect(store.canFile("main", "a.md", null)).toBe(true);
  expect(store.canFile("main", "a.md", "One")).toBe(true);
  store.toggle("main", "a.md");
  expect(store.canFile("main", "a.md", null)).toBe(false);
  store.moveToFolder("main", "a.md", "One");
  expect(store.canFile("main", "a.md", "One")).toBe(false);
  expect(store.canFile("main", "a.md", null)).toBe(true);
});
