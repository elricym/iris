import { useSyncExternalStore } from "react";
import en from "./en.json";

export type Locale = "zh-CN" | "en";
export type Language = "auto" | Locale;
export type Message = keyof typeof en;

export function resolveLocale(language: Language, systemLanguage: string): Locale {
  if (language !== "auto") return language;
  return /^zh(?:[-_]|$)/i.test(systemLanguage) ? "zh-CN" : "en";
}

// The desktop application has one UI language, including callbacks outside React.
let locale: Locale = "zh-CN";
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
export const getLocale = () => locale;
export const useLocale = () => useSyncExternalStore(subscribe, getLocale, getLocale);

export function setLocale(next: Locale) {
  if (typeof document !== "undefined") document.documentElement.lang = next;
  if (locale === next) return;
  locale = next;
  listeners.forEach((notify) => notify());
}

// Substitute once so braces in file paths and user content stay literal.
// English counts can select a noun with {0:file|files}.
export function tr(key: Message, ...values: unknown[]): string {
  const text = locale === "en" ? en[key] : key;
  return text.replace(/\{(\d+)(?::([^|}]+)\|([^}]+))?\}/g, (_, i, one, other) => {
    const value = values[Number(i)];
    if (one !== undefined) return value === 1 ? one : other;
    return String(value);
  });
}

export function formatShortDate(timestamp: number): string {
  return new Date(timestamp).toLocaleDateString(locale, { month: "short", day: "numeric" });
}
