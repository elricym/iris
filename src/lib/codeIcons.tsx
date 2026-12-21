import { tr } from "../i18n";
import React from "react";
import {
  Asterisk,
  Braces,
  Database,
  File,
  FileCode,
  FileDiff,
  FileJson,
  FileText,
  Film,
  Globe,
  Image as ImageIcon,
  Orbit,
  Palette,
  Settings2,
  Sparkle,
  SquareTerminal,
  Table as TableIcon,
  Terminal,
  type LucideProps,
} from "lucide-react";

export type LucideIconComponent = React.ForwardRefExoticComponent<
  Omit<LucideProps, "ref"> & React.RefAttributes<SVGSVGElement>
>;

const LANGUAGE_LABELS: Record<string, string> = {
  ansi: "Terminal",
  bash: "Bash",
  c: "C",
  cc: "C++",
  cjs: "JavaScript",
  console: "Terminal",
  cpp: "C++",
  "c++": "C++",
  css: "CSS",
  cts: "TypeScript",
  cxx: "C++",
  diff: "Diff",
  docker: "Dockerfile",
  dockerfile: "Dockerfile",
  dotenv: "Env",
  env: "Env",
  fish: "Shell",
  go: "Go",
  golang: "Go",
  gql: "GraphQL",
  graphql: "GraphQL",
  h: "C",
  hpp: "C++",
  htm: "HTML",
  html: "HTML",
  ini: "INI",
  java: "Java",
  javascript: "JavaScript",
  js: "JavaScript",
  json: "JSON",
  jsonc: "JSONC",
  jsx: "JSX",
  kotlin: "Kotlin",
  kt: "Kotlin",
  less: "Less",
  markdown: "Markdown",
  md: "Markdown",
  mdx: "MDX",
  mjs: "JavaScript",
  mts: "TypeScript",
  patch: "Diff",
  php: "PHP",
  plaintext: "Plain Text",
  powershell: "PowerShell",
  ps1: "PowerShell",
  py: "Python",
  python: "Python",
  rb: "Ruby",
  rs: "Rust",
  ruby: "Ruby",
  rust: "Rust",
  scss: "SCSS",
  sh: "Shell",
  shell: "Shell",
  shellscript: "Shell",
  sql: "SQL",
  svelte: "Svelte",
  svg: "SVG",
  swift: "Swift",
  terminal: "Terminal",
  text: "Plain Text",
  toml: "TOML",
  ts: "TypeScript",
  tsx: "TSX",
  txt: "Plain Text",
  typescript: "TypeScript",
  vue: "Vue",
  xml: "XML",
  yaml: "YAML",
  yml: "YAML",
  zsh: "Zsh",
};

const TERMINAL_LANGS = new Set([
  "ansi",
  "bash",
  "console",
  "fish",
  "powershell",
  "ps1",
  "sh",
  "shell",
  "shellscript",
  "terminal",
  "zsh",
]);

const JSON_LANGS = new Set(["json", "jsonc"]);
const DIFF_LANGS = new Set(["diff", "patch"]);
const DATA_LANGS = new Set(["sql", "graphql", "gql"]);
const WEB_LANGS = new Set(["html", "htm", "xml", "svg"]);
const STYLE_LANGS = new Set(["css", "scss", "less"]);
const CONFIG_LANGS = new Set(["yaml", "yml", "toml", "ini", "env", "dotenv", "docker", "dockerfile"]);
const TEXT_LANGS = new Set(["md", "markdown", "mdx", "text", "txt", "plaintext"]);

/**
 * Returns a semantic Lucide icon component for a language identifier or filename.
 */
export function getCodeLanguageIcon(langOrFilename: string): LucideIconComponent {
  const raw = langOrFilename.trim().toLowerCase();
  if (!raw) return FileCode;

  // Support passing a full filename (e.g. "app/api/chat/route.ts" or "Dockerfile")
  let key = raw;
  const base = raw.split("/").pop() ?? raw;
  if (base === "dockerfile") {
    key = "dockerfile";
  } else if (base.startsWith(".env")) {
    key = "env";
  } else if (base.includes(".")) {
    key = base.split(".").pop() ?? raw;
  }

  if (TERMINAL_LANGS.has(key)) return Terminal;
  if (JSON_LANGS.has(key)) return FileJson;
  if (DIFF_LANGS.has(key)) return FileDiff;
  if (DATA_LANGS.has(key)) return Database;
  if (WEB_LANGS.has(key)) return Globe;
  if (STYLE_LANGS.has(key)) return Palette;
  if (CONFIG_LANGS.has(key)) return Settings2;
  if (TEXT_LANGS.has(key)) return FileText;
  if (key === "json5") return Braces;
  return FileCode;
}

export function isTerminalLanguage(lang: string): boolean {
  return TERMINAL_LANGS.has(lang.trim().toLowerCase());
}

export function formatLanguageLabel(lang: string): string {
  const key = lang.trim().toLowerCase();
  if (!key || LANGUAGE_LABELS[key] === "Plain Text") return tr("纯文本");
  return LANGUAGE_LABELS[key] ?? key.toUpperCase();
}

/**
 * Returns a clean, distinct Lucide icon for each AI CLI runner (no cartoon robots or noisy sparkles).
 */
export function getRunnerIcon(runner: string): LucideIconComponent {
  switch (runner.trim().toLowerCase()) {
    case "agy":
      return Orbit;
    case "claude":
      return Asterisk;
    case "codex":
      return SquareTerminal;
    case "gemini":
      return Sparkle;
    default:
      return SquareTerminal;
  }
}

/**
 * Returns a semantic Lucide icon for Iris file kinds (used in SearchModal & viewers).
 */
export function getFileKindIcon(kind?: string, filePath?: string): LucideIconComponent {
  switch (kind) {
    case "markdown":
      return FileText;
    case "code":
      return filePath ? getCodeLanguageIcon(filePath) : FileCode;
    case "html":
      return Globe;
    case "pdf":
      return FileText;
    case "image":
      return ImageIcon;
    case "media":
      return Film;
    case "table":
      return TableIcon;
    default:
      return File;
  }
}

export interface ParsedFenceMeta {
  lang: string;
  title?: string;
  showLineNumbers?: boolean;
  startLine: number;
  highlightLines: Set<number>;
}

/**
 * Parses fenced code block info strings like:
 *   ts
 *   tsx title="app/api/chat/route.ts" showLineNumbers {2,5-7}
 *   bash title="Terminal"
 */
export function parseFenceInfo(info?: string): ParsedFenceMeta {
  const raw = (info ?? "").trim();
  if (!raw) {
    return { lang: "", startLine: 1, highlightLines: new Set() };
  }

  const langMatch = /^([^\s{]+)/.exec(raw);
  const lang = langMatch?.[1] ?? "";
  const rest = raw.slice(lang.length).trim();

  let title: string | undefined;
  const titleMatch = /(?:title|filename|file)=(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(rest);
  if (titleMatch) {
    title = titleMatch[1] ?? titleMatch[2] ?? titleMatch[3];
  }

  const showLineNumbers = /\b(?:showLineNumbers|lineNumbers|linenos)\b/i.test(rest)
    ? true
    : undefined;

  let startLine = 1;
  const startMatch = /\bstartLine=(\d+)\b/i.exec(rest);
  if (startMatch?.[1]) {
    const parsed = Number.parseInt(startMatch[1], 10);
    if (Number.isFinite(parsed) && parsed >= 1) startLine = parsed;
  }

  const highlightLines = new Set<number>();
  const hlMatch = /\{([\d,\s-]+)\}/.exec(rest);
  if (hlMatch?.[1]) {
    for (const seg of hlMatch[1].split(",")) {
      const part = seg.trim();
      if (!part) continue;
      const range = /^(\d+)\s*-\s*(\d+)$/.exec(part);
      if (range?.[1] && range[2]) {
        const a = Number.parseInt(range[1], 10);
        const b = Number.parseInt(range[2], 10);
        for (let n = Math.min(a, b); n <= Math.max(a, b); n++) {
          highlightLines.add(n);
        }
      } else if (/^\d+$/.test(part)) {
        highlightLines.add(Number.parseInt(part, 10));
      }
    }
  }

  return { lang, title, showLineNumbers, startLine, highlightLines };
}

/**
 * Strips ANSI escape codes when copying terminal output to clipboard.
 */
export function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[\d;]*m/g, "");
}
