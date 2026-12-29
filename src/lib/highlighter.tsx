import React from "react";
import type { GrammarState, HighlighterCore } from "shiki/core";

// Lazy-loaded language grammars matching shadcn/ui's JS-engine (no WASM) approach.
const languages = {
  bash: () => import("shiki/langs/shellscript.mjs"),
  c: () => import("shiki/langs/c.mjs"),
  cpp: () => import("shiki/langs/cpp.mjs"),
  css: () => import("shiki/langs/css.mjs"),
  diff: () => import("shiki/langs/diff.mjs"),
  docker: () => import("shiki/langs/docker.mjs"),
  go: () => import("shiki/langs/go.mjs"),
  graphql: () => import("shiki/langs/graphql.mjs"),
  html: () => import("shiki/langs/html.mjs"),
  ini: () => import("shiki/langs/ini.mjs"),
  java: () => import("shiki/langs/java.mjs"),
  javascript: () => import("shiki/langs/javascript.mjs"),
  json: () => import("shiki/langs/json.mjs"),
  jsonc: () => import("shiki/langs/jsonc.mjs"),
  jsx: () => import("shiki/langs/jsx.mjs"),
  kotlin: () => import("shiki/langs/kotlin.mjs"),
  markdown: () => import("shiki/langs/markdown.mjs"),
  php: () => import("shiki/langs/php.mjs"),
  python: () => import("shiki/langs/python.mjs"),
  ruby: () => import("shiki/langs/ruby.mjs"),
  rust: () => import("shiki/langs/rust.mjs"),
  scss: () => import("shiki/langs/scss.mjs"),
  sql: () => import("shiki/langs/sql.mjs"),
  svelte: () => import("shiki/langs/svelte.mjs"),
  swift: () => import("shiki/langs/swift.mjs"),
  toml: () => import("shiki/langs/toml.mjs"),
  tsx: () => import("shiki/langs/tsx.mjs"),
  typescript: () => import("shiki/langs/typescript.mjs"),
  vue: () => import("shiki/langs/vue.mjs"),
  xml: () => import("shiki/langs/xml.mjs"),
  yaml: () => import("shiki/langs/yaml.mjs"),
} as const;

type SupportedLanguage = keyof typeof languages;

const aliases: Record<string, SupportedLanguage> = {
  "c++": "cpp",
  cc: "cpp",
  cxx: "cpp",
  dockerfile: "docker",
  dotenv: "ini",
  env: "ini",
  golang: "go",
  gql: "graphql",
  h: "c",
  hpp: "cpp",
  htm: "html",
  js: "javascript",
  kt: "kotlin",
  md: "markdown",
  mdx: "markdown",
  mjs: "javascript",
  cjs: "javascript",
  mts: "typescript",
  cts: "typescript",
  patch: "diff",
  py: "python",
  rb: "ruby",
  rs: "rust",
  sh: "bash",
  shell: "bash",
  shellscript: "bash",
  svg: "xml",
  ts: "typescript",
  yml: "yaml",
  zsh: "bash",
};

export interface LoadedCodeHighlighter {
  highlight: (
    code: string,
    state?: GrammarState
  ) => {
    lines: React.ReactNode[];
    state: GrammarState | undefined;
  };
}

let highlighterPromise: Promise<HighlighterCore> | undefined;
const loadedLangs = new Set<string>();
const pendingLangLoads = new Map<string, Promise<void>>();

function getHighlighter(): Promise<HighlighterCore> {
  highlighterPromise ??= Promise.all([
    import("shiki/core"),
    import("shiki/engine/javascript"),
    import("shiki/themes/github-light.mjs"),
    import("shiki/themes/github-dark.mjs"),
  ]).then(([{ createHighlighterCore }, { createJavaScriptRegexEngine }, light, dark]) =>
    createHighlighterCore({
      themes: [light.default, dark.default],
      langs: [],
      engine: createJavaScriptRegexEngine({ forgiving: true }),
    })
  );
  return highlighterPromise;
}

export function resolveHighlightLanguage(language: string): SupportedLanguage | "ansi" | null {
  const name = language.trim().toLowerCase();
  if (!name) return null;
  if (name === "ansi") return "ansi";
  if (name in languages) return name as SupportedLanguage;
  return aliases[name] ?? null;
}

/**
 * Loads a language grammar on demand and returns a stateful line tokenizer.
 * Returns null for unsupported / plain-text languages so they render without overhead.
 */
export async function loadHighlighter(language: string): Promise<LoadedCodeHighlighter | null> {
  const lang = resolveHighlightLanguage(language);
  if (!lang) return null;

  const shiki = await getHighlighter();

  if (lang !== "ansi" && !loadedLangs.has(lang)) {
    let inflight = pendingLangLoads.get(lang);
    if (!inflight) {
      inflight = shiki
        .loadLanguage(languages[lang])
        .then(() => {
          loadedLangs.add(lang);
        })
        .finally(() => {
          pendingLangLoads.delete(lang);
        });
      pendingLangLoads.set(lang, inflight);
    }
    await inflight;
  }

  return {
    highlight(code: string, state?: GrammarState) {
      const tokenize = (text: string) =>
        shiki.codeToTokens(text, {
          lang,
          themes: { light: "github-light", dark: "github-dark" },
          defaultColor: false,
          grammarState: state,
        }).tokens;

      // ANSI has no cross-line grammar state; tokenize each line independently.
      const tokens =
        lang === "ansi"
          ? code.split("\n").flatMap((line) => tokenize(line))
          : tokenize(code);

      return {
        lines: tokens.map((line) =>
          line.map((token, index) => (
            <span
              key={index}
              className="cb-token"
              style={token.htmlStyle as React.CSSProperties}
            >
              {token.content}
            </span>
          ))
        ),
        state: lang === "ansi" ? undefined : shiki.getLastGrammarState(tokens),
      };
    },
  };
}
