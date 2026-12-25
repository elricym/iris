export const providerNames = { agy: "agy", claude: "Claude", codex: "Codex", gemini: "Gemini" };
export type ProviderId = keyof typeof providerNames;
export const providerIds = Object.keys(providerNames) as ProviderId[];
export const pluginKey = "iris:plugins";
export interface Plugins {
  notion: boolean;
  gdrive: boolean;
  ai: boolean;
  providers: ProviderId[];
}

export function parsePlugins(raw: string | null): Plugins {
  const defaults = { notion: false, gdrive: false, ai: false, providers: providerIds };
  try {
    const saved = JSON.parse(raw ?? "null");
    if (!saved) return defaults;
    const providers = providerIds.filter((id) => Array.isArray(saved.providers) && saved.providers.includes(id));
    return {
      notion: saved.notion === true,
      gdrive: saved.gdrive === true,
      ai: saved.ai === true && providers.length > 0,
      providers: providers.length ? providers : providerIds,
    };
  } catch {
    return defaults;
  }
}

export function loadPlugins() {
  try {
    return parsePlugins(localStorage.getItem(pluginKey));
  } catch {
    return parsePlugins(null);
  }
}

export function activeProviders(plugins: Plugins) {
  return plugins.ai ? plugins.providers : [];
}

// Enabling a single provider from the off state never opts into the others.
// Turning off the last one preserves that selection for the master switch.
export function toggleProvider(plugins: Plugins, id: ProviderId): Plugins {
  if (!plugins.ai) return { ...plugins, ai: true, providers: [id] };
  const providers = plugins.providers.includes(id)
    ? plugins.providers.filter((item) => item !== id)
    : [...plugins.providers, id];
  return providers.length ? { ...plugins, providers } : { ...plugins, ai: false };
}
