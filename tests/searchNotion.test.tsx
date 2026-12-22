import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import type { NotionSidebarState, SearchHit } from "../src/mygo";
import { setLocale } from "../src/i18n";
import {
  SearchResultsList,
  isNotionHit,
  searchHitKey,
  selectSearchHit,
  splitDirFromPath,
} from "../src/components/SearchModal";
import { ImageLightbox } from "../src/components/ImageLightbox";
import { NotionPageView } from "../src/components/NotionPageView";
import { constrainReaderImage, readerImageFromTarget } from "../src/lib/readerImages";

afterEach(() => setLocale("zh-CN"));

const pageId = "0".repeat(31) + "1";

const mixed: SearchHit[] = [
  { path: "docs/roadmap.md", name: "roadmap.md", line: 0, snippet: "", matchKind: "file", score: 120, nameMatches: [{ start: 0, end: 7 }] },
  {
    path: "Product/计划/Roadmap 2027",
    name: "Roadmap 2027",
    line: 0,
    snippet: "",
    matchKind: "file",
    score: 110,
    nameMatches: [{ start: 0, end: 7 }],
    pathMatches: [{ start: 11, end: 18 }],
    source: "notion",
    sourceId: pageId,
  },
  {
    path: "Product/季度规划",
    name: "季度规划",
    line: 3,
    snippet: "**富文本**协作评审放在 [第二季度](https://www.notion.so/x)",
    matchKind: "content",
    score: 25,
    snippetMatches: [{ start: 2, end: 5 }],
    source: "notion",
    sourceId: "0".repeat(31) + "2",
  },
];

describe("SearchModal with Notion pages", () => {
  test("local files and Notion pages render in one list, Notion clearly marked", () => {
    const html = renderToStaticMarkup(
      <SearchResultsList id="r" hits={mixed} activeIndex={1} onHover={() => {}} onSelect={() => {}} />
    );
    // Section header names both kinds once Notion is in the results.
    expect(html).toContain("文件与页面标题");
    expect(html).toContain("正文");
    // Three options; the active one is the Notion title hit.
    expect(html.match(/role="option"/g)?.length).toBe(3);
    expect(html).toMatch(/id="r-opt-1"[^>]*aria-selected="true"[^>]*class="search-hit-row selected is-notion"/);
    // The local row keeps its file icon; Notion rows show the N mark and a source badge.
    expect(html.match(/search-hit-notion-mark/g)?.length).toBe(2);
    expect(html.match(/class="search-hit-source">Notion</g)?.length).toBe(2);
    expect(html).toContain("search-hit-icon");
    // Breadcrumb as the dir, title highlighted, path highlight clipped to the breadcrumb.
    expect(html).toContain('title="Product/计划/Roadmap 2027"');
    expect(html).toContain('<mark class="search-hl">Roadmap</mark> 2027');
    // Notion snippets are Markdown: cleaned before display, highlight still aligned.
    expect(html).toContain('<mark class="search-hl">富文本</mark>协作评审放在 第二季度');
    expect(html).toContain("第 3 行");
  });

  test("local-only results keep the original header", () => {
    const html = renderToStaticMarkup(
      <SearchResultsList id="r" hits={[mixed[0]!]} activeIndex={0} onHover={() => {}} onSelect={() => {}} />
    );
    expect(html).toContain("文件名称");
    expect(html).not.toContain("search-hit-notion-mark");
    expect(html).not.toContain(">Notion<");
  });

  test("choosing a hit opens a Notion page or a local file", () => {
    const calls: string[] = [];
    const handlers = {
      onSelectFile: (p: string, line?: number) => calls.push(`file:${p}:${line ?? ""}`),
      onSelectNotionPage: (id: string, line?: number) => calls.push(`notion:${id}:${line ?? ""}`),
    };
    selectSearchHit(mixed[0]!, handlers);
    selectSearchHit(mixed[1]!, handlers);
    selectSearchHit(mixed[2]!, handlers);
    // A hit claiming another source without an id is treated as a file.
    selectSearchHit({ ...mixed[0]!, source: "notion" }, handlers);
    expect(calls).toEqual([
      "file:docs/roadmap.md:",
      `notion:${pageId}:`,
      `notion:${"0".repeat(31)}2:3`,
      "file:docs/roadmap.md:",
    ]);
    expect(isNotionHit(mixed[1]!)).toBe(true);
    expect(isNotionHit(mixed[0]!)).toBe(false);
    // Keys never collide between a file and a page with the same path.
    expect(searchHitKey({ ...mixed[1]!, source: undefined, sourceId: undefined })).not.toBe(searchHitKey(mixed[1]!));
  });

  test("breadcrumb split keeps titles containing a slash whole", () => {
    expect(splitDirFromPath("Product/Q1/Q2 plan", "Q1/Q2 plan")).toEqual({ dir: "Product", dirRuneLen: 7 });
    expect(splitDirFromPath("Q1/Q2 plan", "Q1/Q2 plan")).toEqual({ dir: "", dirRuneLen: 0 });
    expect(splitDirFromPath("docs/api/auth.md", "auth.md")).toEqual({ dir: "docs/api", dirRuneLen: 8 });
    expect(splitDirFromPath("计划/季度规划")).toEqual({ dir: "计划", dirRuneLen: 2 });
    expect(splitDirFromPath("README.md", "README.md")).toEqual({ dir: "", dirRuneLen: 0 });
  });

  test("English strings", () => {
    setLocale("en");
    const html = renderToStaticMarkup(
      <SearchResultsList id="r" hits={mixed} activeIndex={0} onHover={() => {}} onSelect={() => {}} />
    );
    expect(html).toContain("Files and page titles");
  });

  test("a Notion page opened without a knowledge base has a back button", () => {
    const sidebar: NotionSidebarState = {
      connected: true,
      syncing: false,
      rootsLoaded: true,
      rootIds: [pageId],
      mounts: [{ id: pageId, kind: "page", title: "Roadmap" }],
      nodes: { [pageId]: { id: pageId, title: "Roadmap", kind: "page", hasChildren: false, childrenLoaded: false, cached: true } },
      intervalMinutes: 15,
    };
    const props = { pageId, sidebar, onOpenPage: () => {}, onOpenExternalURL: () => {}, onNotify: () => {} };
    expect(renderToStaticMarkup(<NotionPageView {...props} onClose={() => {}} />)).toContain("notion-view-back");
    expect(renderToStaticMarkup(<NotionPageView {...props} jump={{ line: 4, seq: 1 }} />)).not.toContain("notion-view-back");
  });
});

class FakeImg {
  attrs = new Map<string, string>();
  constructor(init: Record<string, string>, public inLink = false) {
    for (const [k, v] of Object.entries(init)) this.attrs.set(k, v);
  }
  getAttribute(n: string) {
    return this.attrs.get(n) ?? null;
  }
  setAttribute(n: string, v: string) {
    this.attrs.set(n, v);
  }
  removeAttribute(n: string) {
    this.attrs.delete(n);
  }
  closest(sel: string) {
    if (sel === "a[href]") return this.inLink ? {} : null;
    if (sel === "img[role='button']") return this.attrs.get("role") === "button" ? this : null;
    return null;
  }
  get src() {
    return this.attrs.get("src") ?? "";
  }
  get alt() {
    return this.attrs.get("alt") ?? "";
  }
}

describe("reader images", () => {
  test("inline sizes are dropped, loading is lazy, standalone images open full size", () => {
    const img = new FakeImg({ src: "https://img/x.png", alt: "Architecture", style: "width:100%;height:900px", width: "2400" });
    constrainReaderImage(img);
    expect(img.getAttribute("style")).toBeNull();
    expect(img.getAttribute("loading")).toBe("lazy");
    expect(img.getAttribute("decoding")).toBe("async");
    expect(img.getAttribute("role")).toBe("button");
    expect(img.getAttribute("tabindex")).toBe("0");
    expect(img.getAttribute("aria-label")).toBe("Architecture · 查看原图");
    expect(readerImageFromTarget(img as unknown as EventTarget)).toEqual({ src: "https://img/x.png", alt: "Architecture" });
  });

  test("an image inside a link stays a link", () => {
    const img = new FakeImg({ src: "https://img/badge.svg", style: "width:300px" }, true);
    constrainReaderImage(img);
    expect(img.getAttribute("style")).toBeNull();
    expect(img.getAttribute("role")).toBeNull();
    expect(readerImageFromTarget(img as unknown as EventTarget)).toBeNull();
    expect(readerImageFromTarget(null)).toBeNull();
  });

  test("the lightbox shows the image with a labelled close button", () => {
    const html = renderToStaticMarkup(<ImageLightbox image={{ src: "https://img/x.png", alt: "Arch" }} onClose={() => {}} />);
    expect(html).toContain('class="image-lightbox"');
    expect(html).toContain('src="https://img/x.png"');
    expect(html).toContain('aria-label="关闭图片"');
  });

  test("stylesheet bounds images without upscaling or distortion", () => {
    const css = readFileSync(new URL("../src/style.css", import.meta.url), "utf8");
    const rule = /\.markdown-prose img \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).toContain("max-width: 100%;");
    expect(rule).toContain("width: auto;");
    expect(rule).toContain("height: auto;");
    expect(rule).toContain("max-height: min(65vh, 560px);");
    expect(rule).toContain("object-fit: contain;");
    expect(rule).not.toMatch(/(^|[^-])width: 100%/);
    expect(rule).not.toContain("outline");
    // No other rule stretches reader images.
    expect(css).not.toMatch(/\.markdown-prose[^{]*img[^{]*\{[^}]*[^-]width: 100%/);
  });
});
