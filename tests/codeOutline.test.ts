import { describe, expect, test } from "bun:test";
import { Text } from "@codemirror/state";
import { javascript } from "@codemirror/lang-javascript";
import { go } from "@codemirror/lang-go";
import { python } from "@codemirror/lang-python";
import { rust } from "@codemirror/lang-rust";
import { java } from "@codemirror/lang-java";
import { cpp } from "@codemirror/lang-cpp";
import { css } from "@codemirror/lang-css";
import { json } from "@codemirror/lang-json";
import { yaml } from "@codemirror/lang-yaml";
import { html } from "@codemirror/lang-html";
import { php } from "@codemirror/lang-php";
import {
  extractCodeOutline,
  extractCodeOutlineFallback,
  extractCodeOutlineFromTree,
  findActiveOutlineId,
} from "../src/lib/codeOutline";

function parseWith(lang: { language: { parser: { parse: (s: string) => any } } }, code: string, filePath: string) {
  const tree = lang.language.parser.parse(code);
  const doc = Text.of(code.split("\n"));
  return extractCodeOutlineFromTree(tree, doc, filePath);
}

describe("codeOutline AST extraction", () => {
  test("extracts TypeScript/TSX declarations, classes, methods, and React components", () => {
    const code = `// function commentedOut() {}
export interface TaskSandbox {
  id: string;
}

export type TaskOwner = "user" | "external";

export enum Status { Draft, Submitted }

export class WorktreeManager {
  constructor() {}
  async createDraft(name: string) {
    const localHelper = () => {};
    return localHelper();
  }
  get count() { return 0; }
  cleanup = () => {};
}

export function helper(x: number) { return x; }
export const Viewer = React.forwardRef(function Viewer() {});
export const Panel = React.memo(function Panel() {});
export const API_BASE = "https://example.com";
const internalArrow = () => 42;
`;
    const items = parseWith(javascript({ typescript: true, jsx: true }), code, "src/worktree.tsx");
    expect(items.map((i) => [i.kind, i.level, i.text])).toEqual([
      ["interface", 1, "TaskSandbox"],
      ["type", 1, "TaskOwner"],
      ["enum", 1, "Status"],
      ["class", 1, "WorktreeManager"],
      ["method", 2, "constructor"],
      ["method", 2, "createDraft"],
      ["method", 2, "get count"],
      ["method", 2, "cleanup"],
      ["function", 1, "helper"],
      ["function", 1, "Viewer"],
      ["function", 1, "Panel"],
      ["const", 1, "API_BASE"],
      ["function", 1, "internalArrow"],
    ]);
    // Verify comment on line 1 was ignored and line numbers match
    expect(items[0]?.lineNumber).toBe(2);
    expect(items[3]?.lineNumber).toBe(10);
  });

  test("extracts Go structs, interfaces, types, functions, and methods with receivers", () => {
    const code = `package workspace

type Manager struct {
	root string
}

type Store interface {
	Read() error
}

type RepoID string

func NewManager(root string) *Manager {
	return &Manager{root: root}
}

func (m *Manager) StatFile(rel string) error {
	return nil
}
`;
    const items = parseWith(go(), code, "internal/workspace/workspace.go");
    expect(items.map((i) => [i.kind, i.text, i.detail, i.lineNumber])).toEqual([
      ["class", "Manager", "struct", 3],
      ["interface", "Store", undefined, 7],
      ["type", "RepoID", undefined, 11],
      ["function", "NewManager", undefined, 13],
      ["method", "StatFile", "*Manager", 17],
    ]);
  });

  test("extracts Python classes, decorators, methods, and top-level functions", () => {
    const code = `@dataclass
class Pipeline:
    def __init__(self):
        pass

    @staticmethod
    async def run(self):
        pass

def bootstrap():
    return Pipeline()
`;
    const items = parseWith(python(), code, "pipeline.py");
    expect(items.map((i) => [i.kind, i.level, i.text])).toEqual([
      ["class", 1, "Pipeline"],
      ["method", 2, "__init__"],
      ["method", 2, "run"],
      ["function", 1, "bootstrap"],
    ]);
  });

  test("extracts Rust structs, enums, traits, impl blocks, and functions", () => {
    const code = `pub struct App { x: i32 }
pub enum Mode { Read, Edit }
pub trait Runner {
    fn run(&self);
}
impl App {
    pub fn new() -> Self { Self { x: 0 } }
}
fn main() {}
`;
    const items = parseWith(rust(), code, "src/main.rs");
    expect(items.map((i) => [i.kind, i.level, i.text])).toEqual([
      ["class", 1, "App"],
      ["enum", 1, "Mode"],
      ["interface", 1, "Runner"],
      ["method", 2, "run"],
      ["section", 1, "impl App"],
      ["method", 2, "new"],
      ["function", 1, "main"],
    ]);
  });

  test("extracts Java and C++ and PHP symbols", () => {
    const javaItems = parseWith(
      java(),
      `public class Demo {
  interface Listener { void onEvent(); }
  public Demo() {}
  public void run() {}
}`,
      "Demo.java"
    );
    expect(javaItems.map((i) => [i.kind, i.level, i.text])).toEqual([
      ["class", 1, "Demo"],
      ["interface", 2, "Listener"],
      ["method", 3, "onEvent"],
      ["method", 2, "Demo"],
      ["method", 2, "run"],
    ]);

    const cppItems = parseWith(
      cpp(),
      `namespace app {
  struct Config { int x; };
  class Engine {
    void start() {}
  };
  int main() { return 0; }
}`,
      "engine.cpp"
    );
    expect(cppItems.map((i) => [i.kind, i.level, i.text])).toEqual([
      ["section", 1, "namespace app"],
      ["class", 2, "Config"],
      ["class", 2, "Engine"],
      ["method", 3, "start"],
      ["method", 2, "main"],
    ]);

    const phpItems = parseWith(
      php(),
      `<?php
class User {
  public function greet() {}
}
function run() {}`,
      "User.php"
    );
    expect(phpItems.map((i) => [i.kind, i.level, i.text])).toEqual([
      ["class", 1, "User"],
      ["method", 2, "greet"],
      ["function", 1, "run"],
    ]);
  });

  test("extracts CSS, JSON, YAML, and HTML structure", () => {
    const cssItems = parseWith(
      css(),
      `:root { --a: 1; }
.btn { color: red; }
@media (max-width: 800px) {
  .btn { color: blue; }
}
@keyframes fade { from { opacity: 0; } }`,
      "style.css"
    );
    expect(cssItems.map((i) => [i.kind, i.level, i.text])).toEqual([
      ["section", 1, ":root"],
      ["section", 1, ".btn"],
      ["section", 1, "@media (max-width: 800px)"],
      ["section", 2, ".btn"],
      ["function", 1, "@keyframes fade"],
    ]);

    const jsonItems = parseWith(
      json(),
      `{
  "name": "iris",
  "scripts": {
    "dev": "vite",
    "build": "tsc"
  }
}`,
      "package.json"
    );
    expect(jsonItems.map((i) => [i.kind, i.level, i.text])).toEqual([
      ["property", 1, "name"],
      ["property", 1, "scripts"],
      ["property", 2, "dev"],
      ["property", 2, "build"],
    ]);

    const yamlItems = parseWith(
      yaml(),
      `name: iris
services:
  web:
    port: 3000
  db:
    port: 5432
`,
      "compose.yaml"
    );
    expect(yamlItems.map((i) => [i.kind, i.level, i.text])).toEqual([
      ["property", 1, "name"],
      ["property", 1, "services"],
      ["property", 2, "web"],
      ["property", 2, "db"],
    ]);

    const htmlItems = parseWith(
      html(),
      `<header id="top"><h1>Iris Overview</h1></header>
<main><section id="intro"><h2>Quick Start</h2></section></main>`,
      "index.html"
    );
    expect(htmlItems.map((i) => [i.kind, i.text])).toEqual([
      ["section", "header#top"],
      ["heading", "Iris Overview"],
      ["section", "<main>"],
      ["section", "section#intro"],
      ["heading", "Quick Start"],
    ]);
  });
});

describe("codeOutline fallback and helpers", () => {
  test("extracts Swift, Shell, TOML, SQL, and Makefile via fallback", () => {
    const swift = extractCodeOutlineFallback(
      `// class Ignored {}
public struct Workspace {
  func open() {}
}`,
      "Workspace.swift"
    );
    expect(swift.map((i) => [i.kind, i.text])).toEqual([
      ["class", "Workspace"],
      ["method", "open"],
    ]);

    const sh = extractCodeOutlineFallback(
      `# comment_fn() {}
build_app() {
  echo "hi"
}
function deploy {
  echo "ok"
}`,
      "scripts/release.sh"
    );
    expect(sh.map((i) => [i.kind, i.text])).toEqual([
      ["function", "build_app"],
      ["function", "deploy"],
    ]);

    const toml = extractCodeOutlineFallback(
      `[package]
name = "iris"
[[bin]]
name = "iris"`,
      "Cargo.toml"
    );
    expect(toml.map((i) => [i.kind, i.level, i.text])).toEqual([
      ["section", 1, "package"],
      ["section", 2, "bin"],
    ]);

    const sql = extractCodeOutlineFallback(
      `CREATE TABLE users (id INT);
CREATE OR REPLACE FUNCTION get_user() RETURNS INT AS $$ SELECT 1; $$;`,
      "schema.sql"
    );
    expect(sql.map((i) => [i.kind, i.text])).toEqual([
      ["class", "users"],
      ["function", "get_user"],
    ]);

    const mk = extractCodeOutlineFallback(
      `build:
\tgo build .
test:
\tgo test ./...`,
      "Makefile"
    );
    expect(mk.map((i) => [i.kind, i.text])).toEqual([
      ["section", "build"],
      ["section", "test"],
    ]);
  });

  test("skips minified single-line files", () => {
    const huge = `function a(){}` + "x".repeat(60_000);
    expect(extractCodeOutline(null, null, huge, "bundle.min.js")).toEqual([]);
  });

  test("findActiveOutlineId tracks active symbol by line number", () => {
    const items = [
      { id: "sym-0", text: "A", level: 1, lineNumber: 5 },
      { id: "sym-1", text: "B", level: 1, lineNumber: 20 },
      { id: "sym-2", text: "C", level: 2, lineNumber: 35 },
    ];
    expect(findActiveOutlineId(items, 1)).toBe("sym-0");
    expect(findActiveOutlineId(items, 5)).toBe("sym-0");
    expect(findActiveOutlineId(items, 19)).toBe("sym-0");
    expect(findActiveOutlineId(items, 20)).toBe("sym-1");
    expect(findActiveOutlineId(items, 50)).toBe("sym-2");
    expect(findActiveOutlineId([], 10)).toBeNull();
  });
});
