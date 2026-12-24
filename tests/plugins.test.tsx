import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { SettingsPage } from "../src/components/SettingsPage";
import { DEFAULT_SETTINGS } from "../src/lib/settings";
import { activeProviders, parsePlugins, toggleProvider } from "../src/lib/plugins";
import { pickDefaultRunner } from "../src/lib/inbox";

test("plugins require explicit opt-in and accept only registered providers", () => {
  for (const raw of [null, "oops", "{}", '{"ai":"yes","notion":1}', '{"ai":true,"providers":["shell"]}']) {
    const plugins = parsePlugins(raw);
    expect(activeProviders(plugins)).toEqual([]);
    expect(plugins.notion).toBe(false);
  }
  const saved = parsePlugins('{"ai":true,"notion":true,"providers":["codex","codex","other"]}');
  expect(activeProviders(saved)).toEqual(["codex"]);
  expect(pickDefaultRunner(null, saved.providers)).toBe("codex");
  const paused = parsePlugins(JSON.stringify({ ...saved, ai: false }));
  expect(paused.notion).toBe(true);
  expect(activeProviders(paused)).toEqual([]);
  expect(activeProviders({ ...paused, ai: true })).toEqual(["codex"]);
});

test("the settings page shows only the current section and mounts source controls on opt-in", () => {
  const noop = () => {};
  const render = (section: "appearance" | "sources" | "ai", notion = false) =>
    renderToStaticMarkup(
      <SettingsPage
        open
        section={section}
        plugins={{ ...parsePlugins(null), notion }}
        onNavigate={noop}
        onClose={noop}
        settings={DEFAULT_SETTINGS}
        onChange={noop}
        onPlugins={noop}
        busy={false}
        running={false}
        env={null}
      >
        <div>source-controls</div>
      </SettingsPage>,
    );
  expect(render("appearance")).toContain("<dialog");
  expect(render("appearance")).toContain('closedby="any"');
  expect(render("appearance")).toContain('role="radiogroup"');
  expect(render("sources")).not.toContain("source-controls");
  expect(render("sources", true)).toContain("source-controls");
  expect(render("ai", true)).not.toContain("source-controls");
  expect(render("ai")).toContain('aria-label="Codex"');
});

test("selecting one tool from off activates only that tool", () => {
  const only = toggleProvider(parsePlugins(null), "codex");
  expect(activeProviders(only)).toEqual(["codex"]);
  const both = toggleProvider(only, "claude");
  expect(activeProviders(toggleProvider(both, "codex"))).toEqual(["claude"]);
  expect(toggleProvider(only, "codex")).toEqual({ ...only, ai: false });
});
