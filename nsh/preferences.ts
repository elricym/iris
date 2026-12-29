import { Storage, signal, locale, setColorScheme, setTheme } from "nsh";
import { readingStore } from "../src/lib/reading";
import { DEFAULT_SETTINGS, parseSettings, type Settings } from "../src/lib/settings";
import { activeProviders, parsePlugins, type Plugins } from "../src/lib/plugins";
import { loadSidebarSections, saveSidebarSections, type SidebarSectionName } from "../src/lib/sidebarSections";
import { call } from "./service";

// NSH Storage is asynchronous. Keep the synchronous reading and sidebar
// models, and serialize durable writes so a slower old write cannot win.
const memory = new Map<string, string>();
let writes = Promise.resolve();
export const preferenceError = signal("");
function store(key: string, value: string | null) {
  if (value == null) memory.delete(key);
  else memory.set(key, value);
  writes = writes
    .then(async () => {
      if (value == null) await Storage.removeItem(key);
      else await Storage.setItem(key, value);
    })
    .catch((err) => {
      preferenceError.set(String(err));
    });
}
const storage = () => ({
  getItem: (key: string) => memory.get(key) ?? null,
  setItem: store,
  removeItem: (key: string) => store(key, null),
});
export const reading = readingStore(storage);
export const bookmarksChanged = signal(0);
export const settings = signal(DEFAULT_SETTINGS);
export const plugins = signal(parsePlugins(null));
export const sections = signal(loadSidebarSections(storage));
export const panelWidth = signal(336);
export const chinese = () =>
  settings().language === "zh-CN" || (settings().language === "auto" && /^zh/i.test(locale()));
export const t = (zh: string, en: string) => (chinese() ? zh : en);
export function toggleSection(name: SidebarSectionName) {
  sections.update((current) => ({ ...current, [name]: !current[name] }));
  saveSidebarSections(sections(), storage);
}
export function saveWidth(width: number) {
  panelWidth.set(width);
  store("width", String(width));
}
function appearance(value: Settings) {
  setColorScheme(value.theme === "auto" ? "system" : value.theme);
  setTheme(
    value.themeStyle === "minimal"
      ? {
          cssVars: {
            light: {
              background: "#ffffff",
              muted: "#f6f6f6",
              foreground: "#222222",
              "muted-foreground": "#626262",
              secondary: "#f0f0f0",
              "secondary-foreground": "#3e3e3e",
              border: "#e5e5e5",
              accent: "#e6e6e6",
              "accent-foreground": "#242424",
              primary: "#292929",
              "primary-foreground": "#ffffff",
              popover: "#ffffff",
              success: "#247755",
            },
            dark: {
              background: "#151515",
              muted: "#1c1c1c",
              foreground: "#eeeeee",
              "muted-foreground": "#acacac",
              secondary: "#272727",
              "secondary-foreground": "#dddddd",
              border: "#363636",
              accent: "#333333",
              "accent-foreground": "#ffffff",
              primary: "#e4e4e4",
              "primary-foreground": "#222222",
              popover: "#212121",
              success: "#83d8b2",
            },
          },
        }
      : null
  );
}
export function changeSettings(patch: Partial<Settings>) {
  const next = parseSettings(JSON.stringify({ ...settings(), ...patch }));
  settings.set(next);
  store("settings", JSON.stringify(next));
  appearance(next);
  return call("setLocale", chinese() ? "zh-CN" : "en");
}
export async function changePlugins(next: Plugins) {
  await call("configurePlugins", next.notion, next.gdrive, activeProviders(next));
  plugins.set(next);
  store("plugins", JSON.stringify(next));
}
export async function restorePreferences() {
  await Promise.all(
    (await Storage.keys()).map(async (key) => {
      const value = await Storage.getItem(key);
      if (value != null) memory.set(key, value);
    })
  );
  sections.set(loadSidebarSections(storage));
  panelWidth.set(Math.min(600, Math.max(280, Number(memory.get("width")) || 336)));
  const prefs = parseSettings(memory.get("settings") ?? null);
  settings.set(prefs);
  appearance(prefs);
  const installed = parsePlugins(memory.get("plugins") ?? null);
  plugins.set(installed);
  await Promise.all([
    call("configurePlugins", installed.notion, installed.gdrive, activeProviders(installed)),
    call("setLocale", chinese() ? "zh-CN" : "en"),
  ]);
}
export function finishPreferences() {
  return writes;
}

type Session = { task: string; paths: string[]; focus: number };
export function rememberSession(dir: string, value: Session) {
  const key = "session:" + dir;
  const next = JSON.stringify(value);
  if (memory.get(key) !== next) store(key, next);
}
export function previousSession(dir: string): Session | undefined {
  try {
    const saved = JSON.parse(memory.get("session:" + dir) ?? "null");
    if (
      !saved ||
      typeof saved.task !== "string" ||
      !Array.isArray(saved.paths) ||
      !saved.paths.every((value: unknown) => typeof value === "string")
    )
      return;
    return { task: saved.task, paths: saved.paths.slice(0, 2), focus: saved.focus === 1 ? 1 : 0 };
  } catch {
    return;
  }
}
