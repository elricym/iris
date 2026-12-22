import { tr } from "../i18n";

/**
 * Images in the read-only reader (Notion pages, Markdown documents): both
 * Markdown `![](…)` and raw HTML `<img>` go through the reader's sanitizer,
 * which calls `constrainReaderImage` on every image. Sizing itself lives in
 * `.markdown-prose img` (src/style.css): never wider than the column, never
 * upscaled past the image's natural size, tall images held to one reading
 * viewport, aspect ratio preserved.
 */

/** The subset of a DOM element the sanitizer hook touches (testable without a DOM). */
export interface ImageElementLike {
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  closest?(selector: string): unknown;
}

/**
 * Normalizes an `<img>` for the reader:
 * - drops inline `style` (an inline `width: 100%` or fixed pixel size would
 *   stretch a small image or overflow the column past the stylesheet);
 * - loads lazily and decodes off the main thread;
 * - unless it is inside a link, makes it a keyboard-reachable button that
 *   opens the full image (`readerImageFromEvent`).
 */
export function constrainReaderImage(img: ImageElementLike): void {
  img.removeAttribute("style");
  img.setAttribute("loading", "lazy");
  img.setAttribute("decoding", "async");
  if (img.closest?.("a[href]")) return;
  const alt = (img.getAttribute("alt") ?? "").trim();
  img.setAttribute("role", "button");
  img.setAttribute("tabindex", "0");
  img.setAttribute("aria-label", alt ? `${alt} · ${tr("查看原图")}` : tr("查看原图"));
  img.setAttribute("title", tr("查看原图"));
}

export interface ReaderImage {
  src: string;
  alt: string;
}

/** The image an activation (click, or Enter/Space on a focused image) should open, if any. */
export function readerImageFromTarget(target: EventTarget | null): ReaderImage | null {
  const el = target as (Element & { currentSrc?: string; src?: string; alt?: string }) | null;
  if (!el || typeof el.closest !== "function") return null;
  const img = el.closest("img[role='button']") as (Element & { currentSrc?: string; src?: string; alt?: string }) | null;
  if (!img || img.closest("a[href]")) return null;
  const src = img.currentSrc || img.src || img.getAttribute("src") || "";
  if (!src) return null;
  return { src, alt: img.alt ?? img.getAttribute("alt") ?? "" };
}
