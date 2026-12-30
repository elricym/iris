import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { Window } from "happy-dom";
import { GDriveFileView } from "../src/components/GDriveFileView";
import { NotionPageView } from "../src/components/NotionPageView";
import type { GDriveNode, GDriveSidebarState } from "../src/mygo";
import { BookmarkSection, openBookmark } from "../src/components/BookmarkSection";
import { SettingsPage } from "../src/components/SettingsPage";
import { isGDriveHit, GDRIVE_SEARCH_SOURCE } from "../src/components/SearchModal";
import {
  canonicalGDriveId,
  describeGDriveBookmark,
  gdriveBookmarkKey,
  gdriveBookmarkProblem,
  gdriveTopbarBookmark,
  parseGDriveBookmark,
} from "../src/lib/gdriveBookmarks";
import {
  defaultGDriveImportForm,
  gdriveImportPreviewPath,
  gdriveImportRequest,
  gdriveImportSummary,
} from "../src/lib/gdriveImport";
import {
  gdriveAncestorsOf,
  gdriveFileIdFromURL,
  gdriveFilterRows,
  gdriveMountFromItem,
  gdriveRowAction,
  gdriveVisibleRows,
  isGDriveExpandable,
  removeGDriveMount,
  toggleGDriveMount,
} from "../src/lib/gdriveTree";
import { parsePlugins } from "../src/lib/plugins";
import { readingStore } from "../src/lib/reading";
import { DEFAULT_SETTINGS } from "../src/lib/settings";
import { isSafeGDriveURL } from "../src/lib/sourceSearch";

const DOC_ID = "1AbCdEfGhIjKlMnOpQrStUvWxYz";
const SHEET_ID = "1XyZ_9876543210-AbCdEf";
const FOLDER_ID = "1FolderIdCaseSensitive01";
const CHILD_ID = "1ChildDocCaseSensitive02";

function makeSidebar(overrides?: Partial<GDriveSidebarState>): GDriveSidebarState {
  const nodes: Record<string, GDriveNode> = {
    [FOLDER_ID]: {
      id: FOLDER_ID,
      kind: "folder",
      mimeType: "application/vnd.google-apps.folder",
      title: "Product Specs",
      url: `https://drive.google.com/drive/folders/${FOLDER_ID}`,
      childrenLoaded: true,
      childIds: [CHILD_ID],
    },
    [CHILD_ID]: {
      id: CHILD_ID,
      kind: "doc",
      mimeType: "application/vnd.google-apps.document",
      title: "Roadmap 2026",
      url: `https://docs.google.com/document/d/${CHILD_ID}/edit`,
      parentId: FOLDER_ID,
    },
    [DOC_ID]: {
      id: DOC_ID,
      kind: "doc",
      mimeType: "application/vnd.google-apps.document",
      title: "Architecture RFC",
      url: `https://docs.google.com/document/d/${DOC_ID}/edit`,
    },
    [SHEET_ID]: {
      id: SHEET_ID,
      kind: "sheet",
      mimeType: "application/vnd.google-apps.spreadsheet",
      title: "Budget Q3",
      url: `https://docs.google.com/spreadsheets/d/${SHEET_ID}/edit`,
      inaccessible: true,
    },
  };
  return {
    connected: true,
    accountLabel: "alice@example.com",
    scopeKey: "scope-alice",
    authMethod: "google-picker",
    rootIds: [FOLDER_ID, DOC_ID, SHEET_ID],
    nodes,
    mounts: [],
    syncing: false,
    intervalMinutes: 15,
    ...overrides,
  };
}

test("Notion and Docs distinguish section H1s across reader chunks, uploaded Markdown keeps its styling", async () => {
  const win = new Window();
  try {
    const { document } = win;
    const style = document.createElement("style");
    style.textContent = readFileSync(new URL("../src/style.css", import.meta.url), "utf8");
    document.head.append(style);
    document.documentElement.style.setProperty("--border-subtle", "#ccc");
    document.documentElement.style.setProperty("--prose-rem", "14px");
    const noop = () => {};
    const props = { onNotify: noop, onOpenExternalURL: noop };
    const drive = (kind: "doc" | "file") => {
      const sidebar = makeSidebar();
      sidebar.nodes[DOC_ID]!.kind = kind;
      return <GDriveFileView {...props} fileId={DOC_ID} sidebar={sidebar} onOpenFile={noop} />;
    };
    const notion = <NotionPageView {...props} pageId="page" sidebar={null} onOpenPage={noop} />;
    const uploaded = drive("file");
    for (const view of [notion, drive("doc"), uploaded]) {
      document.body.innerHTML = renderToStaticMarkup(view);
      const pane = document.querySelector(".notion-view-body")!;
      pane.innerHTML = '<article class="markdown-prose"><div><h1 id="h-0">Title</h1></div><div><h1 id="h-1">Section</h1></div></article>';
      const title = win.getComputedStyle(document.getElementById("h-0")!);
      const section = win.getComputedStyle(document.getElementById("h-1")!);
      expect(title.borderBottomWidth).toBe("1px");
      if (view === uploaded) {
        expect(section.fontSize).toBe(title.fontSize);
        expect(section.borderBottomWidth).toBe("1px");
      } else {
        expect(section.fontSize).not.toBe(title.fontSize);
        expect(section.borderBottomWidth).toBe("0px");
      }
    }
  } finally {
    await win.happyDOM.close();
  }
});

describe("gdriveTree", () => {
  test("expandability and click actions distinguish folders from files", () => {
    const state = makeSidebar();
    expect(isGDriveExpandable(state.nodes[FOLDER_ID]!)).toBe(true);
    expect(isGDriveExpandable(state.nodes[DOC_ID]!)).toBe(false);
    expect(isGDriveExpandable({ ...state.nodes[FOLDER_ID]!, childIds: [], childrenLoaded: true })).toBe(false);
    expect(isGDriveExpandable({ ...state.nodes[FOLDER_ID]!, childrenLoaded: false, childIds: [] })).toBe(true);
    expect(isGDriveExpandable({ ...state.nodes[FOLDER_ID]!, inaccessible: true })).toBe(false);
    expect(gdriveRowAction(state.nodes[FOLDER_ID]!)).toBe("toggle");
    expect(gdriveRowAction(state.nodes[DOC_ID]!)).toBe("open");
  });

  test("visible rows and filter rows respect expansion, ancestors, and cycles", () => {
    const state = makeSidebar();
    const collapsed = gdriveVisibleRows(state, new Set());
    expect(collapsed.map((r) => r.node.id)).toEqual([FOLDER_ID, DOC_ID, SHEET_ID]);

    const expanded = gdriveVisibleRows(state, new Set([FOLDER_ID]));
    expect(expanded.map((r) => [r.node.id, r.depth])).toEqual([
      [FOLDER_ID, 0],
      [CHILD_ID, 1],
      [DOC_ID, 0],
      [SHEET_ID, 0],
    ]);

    const filtered = gdriveFilterRows(state, "roadmap");
    expect(filtered.map((r) => [r.node.id, r.depth, r.expanded])).toEqual([
      [FOLDER_ID, 0, true],
      [CHILD_ID, 1, false],
    ]);

    expect(gdriveAncestorsOf(state, CHILD_ID)).toEqual([FOLDER_ID]);
    expect(gdriveAncestorsOf(state, DOC_ID)).toEqual([]);
  });

  test("extracts case-sensitive IDs only from safe Google Drive/Docs URLs", () => {
    expect(gdriveFileIdFromURL(`https://docs.google.com/document/d/${DOC_ID}/edit#heading=h.1`)).toBe(DOC_ID);
    expect(gdriveFileIdFromURL(`https://docs.google.com/spreadsheets/d/${SHEET_ID}/edit`)).toBe(SHEET_ID);
    expect(gdriveFileIdFromURL(`https://drive.google.com/drive/folders/${FOLDER_ID}?usp=sharing`)).toBe(FOLDER_ID);
    expect(gdriveFileIdFromURL(`https://drive.google.com/open?id=${CHILD_ID}`)).toBe(CHILD_ID);
    expect(gdriveFileIdFromURL(`http://drive.google.com/file/d/${DOC_ID}/view`)).toBeNull();
    expect(gdriveFileIdFromURL(`https://drive.google.com.evil.com/file/d/${DOC_ID}/view`)).toBeNull();
    expect(gdriveFileIdFromURL("javascript:alert(1)")).toBeNull();
  });

  test("mount toggling and removal preserve order and IDs", () => {
    const item = gdriveMountFromItem(
      {
        id: DOC_ID,
        kind: "doc",
        mimeType: "application/vnd.google-apps.document",
        title: "Architecture RFC",
        url: `https://docs.google.com/document/d/${DOC_ID}/edit`,
      },
      "My Drive",
    );
    expect(item.parentTitle).toBe("My Drive");
    const added = toggleGDriveMount([], item);
    expect(added).toHaveLength(1);
    expect(toggleGDriveMount(added, item)).toEqual([]);
    expect(removeGDriveMount(added, DOC_ID)).toEqual([]);
  });
});

describe("gdriveBookmarks & BookmarkSection", () => {
  test("preserves case sensitivity in Google Drive bookmark IDs", () => {
    expect(canonicalGDriveId(`  ${DOC_ID}  `)).toBe(DOC_ID);
    expect(canonicalGDriveId("short")).toBeNull();
    expect(canonicalGDriveId("bad/id/with/slashes")).toBeNull();

    const key = gdriveBookmarkKey(DOC_ID);
    expect(key).toBe(`gdrive:${DOC_ID}`);
    expect(parseGDriveBookmark(key)).toBe(DOC_ID);
    expect(parseGDriveBookmark("notion:0123456789abcdef0123456789abcdef")).toBeNull();
    expect(parseGDriveBookmark("docs/readme.md")).toBeNull();
  });

  test("describes bookmark statuses and top-bar availability", () => {
    const state = makeSidebar();
    const ok = describeGDriveBookmark(DOC_ID, state, { title: "Old Title", scope: "scope-alice" });
    expect(ok.status).toBe("ok");
    expect(ok.title).toBe("Architecture RFC");
    expect(ok.hint).toBe("Google Drive · alice@example.com");
    expect(gdriveBookmarkProblem(ok)).toBe("");

    const inaccessible = describeGDriveBookmark(SHEET_ID, state, { title: "Budget Q3", scope: "scope-alice" });
    expect(inaccessible.status).toBe("inaccessible");
    expect(gdriveBookmarkProblem(inaccessible)).toContain("Budget Q3");

    const disconnected = describeGDriveBookmark(DOC_ID, makeSidebar({ connected: false }), { title: "Cached" });
    expect(disconnected.status).toBe("disconnected");
    expect(gdriveBookmarkProblem(disconnected)).toContain("Architecture RFC");

    const otherAccount = describeGDriveBookmark("1UnknownOtherAccountId12345", state, {
      title: "Other Doc",
      scope: "scope-bob",
    });
    expect(otherAccount.status).toBe("other-account");

    // Folders can never be bookmarked from the top bar; files use the freshest title.
    expect(gdriveTopbarBookmark(FOLDER_ID, "/repo", state, null, null)).toBeNull();
    expect(gdriveTopbarBookmark(DOC_ID, "", state, null, null)).toBeNull();
    expect(
      gdriveTopbarBookmark(DOC_ID, "/repo", state, { id: DOC_ID, title: "Fresh RFC", kind: "doc" }, { title: "Cached" }),
    ).toEqual({ title: "Fresh RFC" });
  });

  test("BookmarkSection renders Google Drive bookmarks and routes clicks", () => {
    const state = makeSidebar();
    const key = gdriveBookmarkKey(DOC_ID);
    const html = renderToStaticMarkup(
      <BookmarkSection
        root="/repo"
        bookmarks={[key, "docs/guide.md"]}
        folders={[]}
        activePath=""
        dropTarget={null}
        open
        onOpenChange={() => {}}
        onSelect={() => {}}
        onBookmarkPointerDown={() => {}}
        onRemove={() => {}}
        onChanged={() => {}}
        activeGDriveId={DOC_ID}
        describeGDrive={(id) => describeGDriveBookmark(id, state, null)}
        onSelectGDrive={() => {}}
      />,
    );
    expect(html).toContain("Architecture RFC");
    expect(html).toContain("gdrive-mark");
    expect(html).toContain(">G<");
    expect(html).toContain("active");

    const calls: string[] = [];
    openBookmark(key, {
      onSelect: (p) => calls.push(`file:${p}`),
      onSelectNotion: (id) => calls.push(`notion:${id}`),
      onSelectGDrive: (id) => calls.push(`gdrive:${id}`),
    });
    expect(calls).toEqual([`gdrive:${DOC_ID}`]);
  });

  test("reading store remembers case-sensitive Google Drive titles", () => {
    const store = readingStore(() => {
      throw new Error("no storage");
    });
    store.rememberGDriveTitle(DOC_ID, "Architecture RFC", "scope-alice");
    expect(store.gdriveTitle(DOC_ID)).toEqual({ title: "Architecture RFC", scope: "scope-alice" });
    expect(store.gdriveTitle(DOC_ID.toLowerCase())).toBeNull();
  });
});

describe("gdriveImport", () => {
  test("computes preview paths and requests for all Drive kinds", () => {
    expect(gdriveImportPreviewPath({ id: FOLDER_ID, kind: "folder", title: "Specs" }, "gdrive")).toBe("gdrive/Specs/…");
    expect(gdriveImportPreviewPath({ id: DOC_ID, kind: "doc", title: "RFC" }, "gdrive")).toBe("gdrive/RFC.md");
    expect(gdriveImportPreviewPath({ id: SHEET_ID, kind: "sheet", title: "Budget" }, "")).toBe("Budget.csv");
    expect(gdriveImportPreviewPath({ id: "1SlideId123456", kind: "slide", title: "Deck" }, "slides")).toBe("slides/Deck.pdf");
    expect(
      gdriveImportPreviewPath({ id: "1PdfId12345678", kind: "file", title: "manual.pdf", extension: ".pdf" }, "docs"),
    ).toBe("docs/manual.pdf");

    const form = { ...defaultGDriveImportForm(), includeChildren: true };
    expect(gdriveImportRequest({ id: DOC_ID, kind: "doc", title: "RFC" }, form, "gdrive").includeChildren).toBe(false);
    expect(gdriveImportRequest({ id: FOLDER_ID, kind: "folder", title: "Specs" }, form, "gdrive").includeChildren).toBe(true);
  });

  test("formats import summaries with success vs warning levels", () => {
    const ok = gdriveImportSummary({
      mainFile: "gdrive/RFC.md",
      files: ["gdrive/RFC.md"],
      items: 1,
      imagesLocalized: 2,
      imagesFailed: 0,
      renamed: 0,
      overwritten: 0,
      skipped: [],
      warnings: [],
      truncated: false,
    });
    expect(ok.level).toBe("success");
    expect(ok.message).toContain("1");
    expect(ok.message).toContain("2");

    const warn = gdriveImportSummary(
      {
        mainFile: "gdrive/RFC.md",
        files: ["gdrive/RFC.md"],
        items: 3,
        imagesLocalized: 0,
        imagesFailed: 1,
        renamed: 1,
        overwritten: 0,
        skipped: ["big.zip"],
        warnings: [],
        truncated: true,
      },
      "导入 Google Drive：Specs",
    );
    expect(warn.level).toBe("warning");
    expect(warn.message).toContain("big.zip");
  });
});

describe("URL allow-list, plugins, and search hits", () => {
  test("isSafeGDriveURL allows only https Google Drive/Docs hosts", () => {
    expect(isSafeGDriveURL("https://drive.google.com/file/d/abc/view")).toBe(true);
    expect(isSafeGDriveURL("https://docs.google.com/document/d/abc/edit")).toBe(true);
    expect(isSafeGDriveURL("http://drive.google.com/file/d/abc/view")).toBe(false);
    expect(isSafeGDriveURL("https://evil-drive.google.com.attacker.test/d/abc")).toBe(false);
    expect(isSafeGDriveURL("https://notion.so/page")).toBe(false);
  });

  test("parsePlugins and SettingsPage gate Google Drive controls on opt-in", () => {
    expect(parsePlugins(null).gdrive).toBe(false);
    expect(parsePlugins('{"gdrive":true}').gdrive).toBe(true);
    expect(parsePlugins('{"gdrive":"yes"}').gdrive).toBe(false);

    const noop = () => {};
    const render = (gdrive: boolean) =>
      renderToStaticMarkup(
        <SettingsPage
          open
          section="sources"
          plugins={{ ...parsePlugins(null), gdrive }}
          onNavigate={noop}
          onClose={noop}
          settings={DEFAULT_SETTINGS}
          onChange={noop}
          onPlugins={noop}
          busy={false}
          running={false}
          env={null}
          gdriveChildren={<div>gdrive-controls</div>}
        />,
      );
    expect(render(false)).not.toContain("gdrive-controls");
    expect(render(true)).toContain("gdrive-controls");
  });

  test("isGDriveHit recognizes Google Drive search hits only", () => {
    expect(isGDriveHit({ source: GDRIVE_SEARCH_SOURCE, sourceId: DOC_ID })).toBe(true);
    expect(isGDriveHit({ source: GDRIVE_SEARCH_SOURCE, sourceId: "" })).toBe(false);
    expect(isGDriveHit({ source: "notion", sourceId: DOC_ID })).toBe(false);
    expect(isGDriveHit({ source: undefined, sourceId: undefined })).toBe(false);
  });
});
