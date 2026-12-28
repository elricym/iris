import { cleanup, computed, effect, List, signal, Scroll, Text, View, type ViewRef, type ListRef } from "nsh";
import { TextView, type TextViewRef, type TextViewRange, type MarkdownExtension } from "nsh/base";
import { locate } from "../src/lib/annotationAnchor";
import { parseFrontmatter, frontmatterPreview } from "../src/lib/frontmatter";
import { markdownParts, partForLine, outline, textMatches, type Part } from "./markdown";
import { settings, reading, t } from "./preferences";
import { call } from "./service";
import { Hint } from "./ui";
import { InlineAsset } from "./viewer";
import { choosePage, openFile, pages, repo, run, stream, type Page } from "./workbench";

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
async function link(page: Page, url: string) {
  if (/^(https?:|mailto:)/i.test(url)) return call("openExternalURL", url);
  if (url.startsWith("#")) {
    const slug = (text: string) => text.toLowerCase().trim().replace(/\s+/g, "-");
    const heading = outline(page.buffer.text, page.path, true).find(
      (h) => slug(h.text) === slug(decodeURIComponent(url.slice(1)))
    );
    if (heading) page.goTo?.(heading.lineNumber, heading.text);
    return;
  }
  if (!page.dir || page.source) return;
  const resolved = await call("resolveLocalLink", page.dir, repo()?.path ?? page.dir, page.path, url);
  if (!resolved.isDir) return goTo(resolved.path, resolved.line);
}
function Wiki(p: { page: Page; text: string }) {
  const parts = () => p.text.slice(2, -2).split("|");
  return (
    <Text
      class="font-medium text-accent-foreground"
      onPress={() =>
        run(async () => {
          if (!p.page.dir) return;
          const path = await call("resolveWikiLink", p.page.dir, parts()[0]!.trim());
          if (!path) throw new Error(t("未找到文档", "Document not found"));
          await goTo(path);
        })
      }
    >
      {(parts()[1] ?? parts()[0]!).trim()}
    </Text>
  );
}

export function Article(p: {
  page: Page;
  part: Part;
  ranges?: TextViewRange[];
  match?: number;
  register?: (ref: TextViewRef) => void;
}) {
  const highlights = computed(() => {
    if (p.page.find()) return p.ranges ?? [];
    if (!p.page.notes().length) return [];
    const plain = TextView.plainText(TextView.parse(p.part.text, {}, extensions));
    const ranges: TextViewRange[] = [];
    for (const note of p.page.notes()) {
      const at = locate(p.page.buffer.text, note);
      if (at.from < p.part.offset || at.to > p.part.offset + p.part.text.length) continue;
      const start = plain.indexOf(at.quote);
      if (start >= 0 && start === plain.lastIndexOf(at.quote)) ranges.push({ start, end: start + at.quote.length });
    }
    return ranges;
  });
  return (
    <TextView
      selectable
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
        if (event.dragging || !event.text) return;
        const offset = p.part.text.indexOf(event.text, Math.max(0, (event.start ?? 0) - 1));
        const local = offset >= 0 ? offset : p.part.text.indexOf(event.text);
        if (local < 0) return;
        const fromLine = p.part.line + p.part.text.slice(0, local).split("\n").length - 1;
        p.page.selection.set({
          text: event.text,
          start: p.part.offset + local,
          fromLine,
          toLine: fromLine + event.text.split("\n").length - 1,
        });
        choosePage(pages().indexOf(p.page));
      }}
    />
  );
}

export function Reader(p: { page: Page }) {
  const page = p.page;
  const text = page.buffer.text;
  const parts = markdownParts(text);
  const meta = parseFrontmatter(text);
  const key = page.dir + "\n" + page.path;
  let content: ViewRef | undefined;
  let viewport = 0;
  let last: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function remember(position: number) {
    last = position;
    clearTimeout(timer);
    timer = setTimeout(() => reading.remember(key, position), 240);
  }
  cleanup(() => {
    clearTimeout(timer);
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
    return parts.map((_, i) => textMatches(plainText(i), query));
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
  function block(part: Part, i: number) {
    return (
      <View
        class="w-full self-center px-8"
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
    const position = reading.position(key);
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
          const h = e.contentSize.height - e.size.height;
          if (h > 0) remember(e.offset.y / h);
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
    <List
      class="flex-1"
      each={parts}
      ref={(node) => {
        list = node;
      }}
      keyExtractor={(part) => String(part.offset)}
      estimatedItemSize={400}
      initialScrollIndex={Math.floor(reading.position(key) * (parts.length - 1))}
      onViewableItemsChange={(e) => {
        const first = e.viewableItems[0];
        if (first) remember(first.index / (parts.length - 1));
      }}
    >
      {(part, i) => <View>{block(part(), i())}</View>}
    </List>
  );
}
