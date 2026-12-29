import {
  cleanup,
  computed,
  effect,
  List,
  signal,
  Scroll,
  Text,
  View,
  type ViewRef,
  type ListRef,
  type Bounds,
} from "nsh";
import { TextView, type TextViewRef, type TextViewRange, type MarkdownExtension } from "nsh/base";
import type { Span } from "../src/lib/annotationAnchor";
import { listSpan, renderedSpan, sourcePositions, visibleNote } from "./readerSelection";
import { parseFrontmatter, frontmatterPreview } from "../src/lib/frontmatter";
import { markdownParts, partForLine, outline, textMatches, type Part } from "./markdown";
import { settings, reading, t } from "./preferences";
import { call } from "./service";
import { Hint } from "./ui";
import { InlineAsset } from "./viewer";
import { changeMode, choosePage, openFile, pages, repo, run, stream, type Page } from "./workbench";

const extensions: MarkdownExtension[] = [{ name: "wiki", pattern: String.raw`\[\[([^\[\]\n]+)\]\]` }];
export const measure = () => ({ narrow: 600, standard: 760, wide: 970 })[settings().proseWidth];
function goTo(path: string, line = 0) {
  if (stream()) {
    const index = pages().findIndex((item) => item.path === path);
    if (index >= 0) {
      choosePage(index);
      pages()[index]?.goTo?.(line || 1);
      return;
    }
  }
  return openFile(path, false, line);
}
export async function openWiki(page: Page, target: string) {
  if (!page.dir || page.source) return;
  const path = await call("resolveWikiLink", page.dir, target);
  if (!path) throw new Error(t("未找到文档", "Document not found"));
  if (pages().includes(page)) await goTo(path);
}
export async function link(page: Page, url: string) {
  if (/^(https?:|mailto:)/i.test(url)) return call("openExternalURL", url);
  if (url.startsWith("#")) {
    const slug = (text: string) =>
      text
        .trim()
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s-]/gu, "")
        .replace(/\s+/g, "-");
    let fragment = url.slice(1);
    try {
      fragment = decodeURIComponent(fragment);
    } catch {
      /* literal percent in the title */
    }
    const heading = outline(page.buffer.text, page.path, true).find(
      (h) =>
        h.id === fragment ||
        h.text.toLowerCase() === fragment.toLowerCase() ||
        (!!slug(fragment) && slug(h.text) === slug(fragment))
    );
    if (heading) page.goTo?.(heading.lineNumber, heading.text);
    return;
  }
  if (!page.dir || page.source) return;
  const resolved = await call("resolveLocalLink", page.dir, repo()?.path ?? page.dir, page.path, url);
  if (!pages().includes(page) || resolved.isDir) return;
  if (resolved.path === page.path && resolved.line) {
    page.goTo?.(resolved.line);
    return;
  }
  await goTo(resolved.path, resolved.line);
  if (resolved.fragment && !resolved.line) {
    const target = pages().find((p) => p.dir === page.dir && p.path === resolved.path);
    if (target) requestAnimationFrame(() => run(() => link(target, "#" + resolved.fragment)));
  }
}
function Wiki(p: { page: Page; text: string }) {
  const parts = () => p.text.slice(2, -2).split("|");
  return (
    <Text class="font-medium text-accent-foreground" onPress={() => run(() => openWiki(p.page, parts()[0]!.trim()))}>
      {(parts()[1] ?? parts()[0]!).trim()}
    </Text>
  );
}

function selectSource(page: Page, span: Span | null, visible: string, box?: Bounds | null) {
  // On AppKit, pressing an overlay button clears TextView's selection
  // before its onPress fires. Keep the source snapshot until dismissal.
  if (!visible && page.selectionBox()) return;
  page.selectionBox.set(null);
  if (!span || !visible.trim()) {
    page.selection.set(null);
    return;
  }
  const source = page.buffer.text,
    fromLine = source.slice(0, span.from).split("\n").length;
  const text = source.slice(span.from, span.to);
  page.selection.set({
    start: span.from,
    text,
    visible,
    fromLine,
    toLine: fromLine + text.replace(/\n$/, "").split("\n").length - 1,
  });
  choosePage(pages().indexOf(page));
  page.selectionBox.set(box ?? null);
}

export function Article(p: {
  page: Page;
  part: Part;
  ranges?: TextViewRange[];
  match?: number;
  register?: (ref: TextViewRef) => void;
}) {
  const plainText = computed(() => TextView.plainText(TextView.parse(p.part.text, {}, extensions)));
  const highlights = computed(() => {
    if (p.page.find()) return p.ranges ?? [];
    if (!p.page.notes().length) return [];
    const relevant = p.page.notes().filter((n) => n.to > p.part.offset && n.from < p.part.offset + p.part.text.length);
    if (!relevant.length) return [];
    const plain = plainText();
    const ranges: TextViewRange[] = [];
    const positions = sourcePositions(p.part.text, plain);
    for (const note of relevant) {
      const range = visibleNote(p.part, positions, note);
      if (range) ranges.push(range);
    }
    return ranges;
  });
  return (
    <TextView
      selectable
      codeBlockActions={[{ id: "copy" }]}
      ref={(ref) => p.register?.(ref)}
      markdown={p.part.text}
      extensions={extensions}
      class="text-foreground"
      classes={{
        heading1: "font-bold",
        heading2: "font-semibold",
        link: "text-accent-foreground",
        code: "rounded bg-secondary text-accent-foreground",
        codeBlock: "rounded-lg bg-muted p-3",
      }}
      styles={{
        root: { fontSize: settings().proseSize, lineHeight: settings().proseSize * 1.7 },
        code: { fontSize: settings().codeSize },
        heading1: { fontSize: settings().proseSize * 1.85, lineHeight: settings().proseSize * 2.25 },
        heading2: { fontSize: settings().proseSize * 1.42, lineHeight: settings().proseSize * 1.9 },
      }}
      searchMatches={highlights()}
      currentSearchMatch={p.match ?? null}
      links="report"
      onLinkPress={(event) => run(() => link(p.page, event.url))}
      renderCustom={(node) => <Wiki page={p.page} text={node.text ?? ""} />}
      renderImage={(image) => <InlineAsset page={p.page} url={image.src} alt={image.alt ?? ""} />}
      onSelectionChange={(event) => {
        if (p.page.mode() !== "read") return;
        const part = p.part;
        if (event.dragging) {
          p.page.selectionBox.set(null);
          if (event.text && event.text.length < 120 && p.page.editable && !stream()) {
            const pos = renderedSpan(part.text, plainText(), event.text, event.start);
            if (pos) p.page.readerHit = part.offset + pos.from;
          }
          return;
        }
        const span = event.text ? renderedSpan(part.text, plainText(), event.text, event.start) : null;
        selectSource(
          p.page,
          span ? { from: span.from + part.offset, to: span.to + part.offset } : null,
          event.text,
          event.pageBounds
        );
      }}
    />
  );
}

export function Reader(p: { page: Page }) {
  const page = p.page;
  const restoreLine = page.topLine;
  const restoreRatio = page.scrollRatio;
  const text = page.buffer.text;
  const parts = markdownParts(text);
  const meta = parseFrontmatter(text);
  const lineCount = parts.length === 1 ? text.split("\n").length : 0;
  const key = page.dir + "\n" + page.path;
  let content: ViewRef | undefined;
  let viewport = 0;
  let scrollY = 0;
  function scrolled(y: number) {
    if (y !== scrollY) page.selectionBox.set(null);
    scrollY = y;
  }
  let last: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function remember(position: number) {
    last = position;
    clearTimeout(timer);
    timer = setTimeout(() => reading.remember(key, position), 240);
  }
  cleanup(() => {
    clearTimeout(timer);
    page.selectionBox.set(null);
    if (last !== undefined) reading.remember(key, last);
  });
  let shortDocument: TextViewRef | undefined;
  const plain = new Map<number, string>();
  function plainText(index: number) {
    if (!plain.has(index)) plain.set(index, TextView.plainText(TextView.parse(parts[index]!.text, {}, extensions)));
    return plain.get(index)!;
  }
  const debounced = signal("");
  effect(() => {
    const q = page.find() ? page.query() : "";
    if (!q) {
      debounced.set("");
      return;
    }
    const timer = setTimeout(() => debounced.set(q), 120);
    return () => clearTimeout(timer);
  });
  let list: ListRef | undefined;
  const matches = computed(() => {
    const query = debounced();
    if (!query) return [];
    return parts.map((_, i) => textMatches(plainText(i), query, page.caseSensitive()));
  });
  const active = computed(() => {
    let n = page.index();
    const all = matches();
    for (let i = 0; i < all.length; i++) {
      if (n < all[i]!.length) return { part: i, index: n, range: all[i]![n]! };
      n -= all[i]!.length;
    }
    return null;
  });
  function reveal(index: number, range?: TextViewRange) {
    if (parts.length > 1) {
      list?.scrollToIndex({ index, viewPosition: 0, animated: false });
    } else if (range) shortDocument?.revealRange(range);
  }
  effect(() => {
    const all = matches();
    page.count.set(all.reduce((sum, items) => sum + items.length, 0));
    page.index.set(0);
  });
  effect(() => {
    const item = active();
    if (item) reveal(item.part, item.range);
  });
  page.findNext = (reverse) => {
    const total = page.count();
    if (total) page.index.set((page.index() + (reverse ? -1 : 1) + total) % total);
  };
  page.goTo = (line, quote) => {
    const index = partForLine(parts, line);
    const part = parts[index]!;
    const word =
      quote ||
      part.text
        .split("\n")
        [line - part.line]?.replace(/^#+\s*/, "")
        .trim();
    const plain = plainText(index);
    const start = word ? plain.indexOf(word) : -1;
    reveal(index, start < 0 ? { start: 0, end: Math.min(1, plain.length) } : { start, end: start + word!.length });
  };
  cleanup(() => {
    page.goTo = undefined;
    page.findNext = undefined;
  });
  let lastPress: { time: number; x: number; y: number } | undefined;
  function block(part: Part, i: number) {
    return (
      <View
        class="w-full self-center px-8"
        testID={"reader-block-" + i}
        onPress={(e) => {
          if (e.clickCount === 2 && page.editable) run(() => changeMode(page, "edit"));
        }}
        onMouseUp={(e) => {
          if (
            !page.editable ||
            page.mode() !== "read" ||
            stream() ||
            e.button !== "left" ||
            e.modifiers.platform ||
            e.modifiers.control
          )
            return;
          const { x, y } = e.pagePosition,
            time = Date.now();
          // Some AppKit selection events start a fresh click sequence.
          const twice =
            lastPress && time - lastPress.time < 400 && Math.abs(x - lastPress.x) < 5 && Math.abs(y - lastPress.y) < 5;
          lastPress = { x, y, time };
          if (!twice) {
            page.readerHit = undefined;
            return;
          }
          lastPress = undefined;
          // Text selection can be reported after the second mouse-up.
          const yInPart = e.position.y;
          setTimeout(() => {
            if (!pages().includes(page) || page.mode() !== "read") return;
            const selected = page.selection();
            const row = Math.floor(Math.max(0, yInPart - 24) / (settings().proseSize * 1.7));
            const fallback =
              part.offset +
              Math.min(part.text.length, part.text.split("\n").slice(0, row).join("\n").length + (row ? 1 : 0));
            const pos = page.readerHit ?? selected?.start ?? fallback;
            run(() => changeMode(page, "edit", { from: pos, to: pos }));
          }, 0);
        }}
        style={{
          maxWidth: measure() + 64,
          paddingTop: i === 0 ? 32 : 10,
          paddingBottom: i === parts.length - 1 ? 90 : 8,
        }}
      >
        <If when={i === 0 && meta}>
          <View class="mb-4 rounded-lg bg-muted px-3 py-2">
            <Hint text={frontmatterPreview(meta!.fields)} />
          </View>
        </If>
        <Article
          page={page}
          part={part}
          register={(ref) => {
            if (parts.length === 1) shortDocument = ref;
          }}
          ranges={matches()[i]}
          match={active()?.part === i ? active()!.index : undefined}
        />
      </View>
    );
  }
  if (parts.length === 1) {
    const position = restoreRatio ?? reading.position(key);
    let resumed = false;
    return (
      <Scroll
        class="flex-1"
        ref={(ref) => {
          if (position > 0 && !resumed) {
            resumed = true;
            requestAnimationFrame(() =>
              run(async () => {
                const size = await content?.measure();
                if (size && viewport)
                  ref.scrollTo({ y: Math.max(0, size.bounds.size.height - viewport) * position, animated: false });
              })
            );
          }
        }}
        onLayout={(e) => {
          viewport = e.bounds.size.height;
        }}
        onScroll={(e) => {
          scrolled(e.offset.y);
          const h = e.contentSize.height - e.size.height;
          if (h > 0) {
            const ratio = Math.max(0, Math.min(1, e.offset.y / h));
            remember(ratio);
            page.scrollRatio = ratio;
            page.topLine = Math.floor((lineCount - 1) * ratio);
          }
        }}
      >
        <View
          ref={(node) => {
            content = node;
          }}
        >
          {block(parts[0]!, 0)}
        </View>
      </Scroll>
    );
  }
  return (
    <View
      class="flex-1"
      selectable
      onSelectionChange={(event) => {
        if (page.mode() !== "read") return;
        if (event.dragging) {
          page.selectionBox.set(null);
          return;
        }
        const span = event.anchor && event.focus ? listSpan(parts, plainText, event.anchor, event.focus) : null;
        selectSource(page, span, event.text, event.pageBounds);
      }}
    >
      <List
        class="flex-1"
        each={parts}
        onScroll={(e) => scrolled(e.offset.y)}
        ref={(node) => {
          list = node;
        }}
        keyExtractor={(part) => String(part.offset)}
        estimatedItemSize={400}
        initialScrollIndex={
          restoreLine > 0 ? partForLine(parts, restoreLine + 1) : Math.floor(reading.position(key) * (parts.length - 1))
        }
        onViewableItemsChange={(e) => {
          const first = e.viewableItems[0];
          if (first) {
            page.topLine = first.item.line - 1;
            remember(first.index / (parts.length - 1));
          }
        }}
      >
        {(part, i) => <View>{block(part(), i())}</View>}
      </List>
    </View>
  );
}
