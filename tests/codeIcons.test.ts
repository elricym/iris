import { describe, expect, test } from "bun:test";
import {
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
  Asterisk,
} from "lucide-react";
import {
  formatLanguageLabel,
  getCodeLanguageIcon,
  getFileKindIcon,
  getRunnerIcon,
  isTerminalLanguage,
  parseFenceInfo,
  stripAnsi,
} from "../src/lib/codeIcons";
import { loadHighlighter, resolveHighlightLanguage } from "../src/lib/highlighter";
import { prStateLabel } from "../src/lib/labels";

describe("codeIcons helpers", () => {
  test("parseFenceInfo extracts language, title, line numbers, startLine, and highlight ranges", () => {
    expect(parseFenceInfo("")).toEqual({
      lang: "",
      startLine: 1,
      highlightLines: new Set(),
    });

    const full = parseFenceInfo('tsx title="app/api/chat/route.ts" showLineNumbers startLine=10 {2, 5-7, 12-10}');
    expect(full.lang).toBe("tsx");
    expect(full.title).toBe("app/api/chat/route.ts");
    expect(full.showLineNumbers).toBe(true);
    expect(full.startLine).toBe(10);
    expect([...full.highlightLines].sort((a, b) => a - b)).toEqual([2, 5, 6, 7, 10, 11, 12]);

    const singleQuoted = parseFenceInfo("bash filename='deploy.sh' linenos");
    expect(singleQuoted.lang).toBe("bash");
    expect(singleQuoted.title).toBe("deploy.sh");
    expect(singleQuoted.showLineNumbers).toBe(true);

    const bareFile = parseFenceInfo("go file=main.go startLine=0");
    expect(bareFile.title).toBe("main.go");
    expect(bareFile.startLine).toBe(1);
  });

  test("stripAnsi removes SGR escape sequences while keeping text intact", () => {
    expect(stripAnsi("\x1b[32mPASS\x1b[0m \x1b[1;34msrc/app.ts\x1b[0m")).toBe("PASS src/app.ts");
    expect(stripAnsi("plain text")).toBe("plain text");
  });

  test("maps languages, filenames, runners, and file kinds to semantic icons and labels", () => {
    expect(getCodeLanguageIcon("bash")).toBe(Terminal);
    expect(getCodeLanguageIcon("package.json")).toBe(FileJson);
    expect(getCodeLanguageIcon("changes.patch")).toBe(FileDiff);
    expect(getCodeLanguageIcon("schema.sql")).toBe(Database);
    expect(getCodeLanguageIcon("index.html")).toBe(Globe);
    expect(getCodeLanguageIcon("theme.scss")).toBe(Palette);
    expect(getCodeLanguageIcon("Dockerfile")).toBe(Settings2);
    expect(getCodeLanguageIcon(".env.local")).toBe(Settings2);
    expect(getCodeLanguageIcon("README.md")).toBe(FileText);
    expect(getCodeLanguageIcon("src/App.tsx")).toBe(FileCode);
    expect(getCodeLanguageIcon("")).toBe(FileCode);

    expect(isTerminalLanguage("ZSH")).toBe(true);
    expect(isTerminalLanguage("typescript")).toBe(false);

    expect(formatLanguageLabel("")).toBe("Plain Text");
    expect(formatLanguageLabel("ts")).toBe("TypeScript");
    expect(formatLanguageLabel("dockerfile")).toBe("Dockerfile");
    expect(formatLanguageLabel("zig")).toBe("ZIG");

    expect(getRunnerIcon("agy")).toBe(Orbit);
    expect(getRunnerIcon("claude")).toBe(Asterisk);
    expect(getRunnerIcon("codex")).toBe(SquareTerminal);
    expect(getRunnerIcon("gemini")).toBe(Sparkle);
    expect(getRunnerIcon("other")).toBe(SquareTerminal);

    expect(getFileKindIcon("markdown")).toBe(FileText);
    expect(getFileKindIcon("code", "config.yaml")).toBe(Settings2);
    expect(getFileKindIcon("code")).toBe(FileCode);
    expect(getFileKindIcon("html")).toBe(Globe);
    expect(getFileKindIcon("pdf")).toBe(FileText);
    expect(getFileKindIcon("image")).toBe(ImageIcon);
    expect(getFileKindIcon("media")).toBe(Film);
    expect(getFileKindIcon("table")).toBe(TableIcon);
    expect(getFileKindIcon("unknown")).toBe(File);
  });
});

describe("labels and highlighter", () => {
  test("prStateLabel formats GitHub PR states", () => {
    expect(prStateLabel("OPEN")).toBe("审核中");
    expect(prStateLabel("merged")).toBe("已合并");
    expect(prStateLabel("CLOSED")).toBe("已关闭");
    expect(prStateLabel("DRAFT")).toBe("DRAFT");
  });

  test("resolveHighlightLanguage resolves canonical names, aliases, and ansi", () => {
    expect(resolveHighlightLanguage("typescript")).toBe("typescript");
    expect(resolveHighlightLanguage("  TS  ")).toBe("typescript");
    expect(resolveHighlightLanguage("yml")).toBe("yaml");
    expect(resolveHighlightLanguage("Dockerfile")).toBe("docker");
    expect(resolveHighlightLanguage("sh")).toBe("bash");
    expect(resolveHighlightLanguage("ansi")).toBe("ansi");
    expect(resolveHighlightLanguage("")).toBeNull();
    expect(resolveHighlightLanguage("unknown-lang")).toBeNull();
  });

  test("loadHighlighter tokenizes supported languages and returns null for unknown", async () => {
    expect(await loadHighlighter("definitely-not-a-lang")).toBeNull();

    const ts = await loadHighlighter("ts");
    expect(ts).not.toBeNull();
    const tsResult = ts!.highlight("const x: number = 42;\nexport default x;");
    expect(tsResult.lines).toHaveLength(2);
    expect(tsResult.state).toBeDefined();

    const ansi = await loadHighlighter("ansi");
    expect(ansi).not.toBeNull();
    const ansiResult = ansi!.highlight("\x1b[32mok\x1b[0m\nnext");
    expect(ansiResult.lines).toHaveLength(2);
    expect(ansiResult.state).toBeUndefined();
  });
});
