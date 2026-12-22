import { afterEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { RemoteTree, TreeNode } from "../src/mygo";
import { setLocale } from "../src/i18n";
import { SourceSubtree, truncatedLabel } from "../src/components/SourceSubtree";
import { featureNotes } from "../src/components/ExternalSourcesDialog";
import {
  LatestRequest,
  checkState,
  countSelected,
  initialExpanded,
  initialSelection,
  isAbortError,
  isNotionLink,
  selectableIds,
  setAll,
  summarizeTree,
  toggleSubtree,
} from "../src/lib/sourceTree";

afterEach(() => setLocale("zh-CN"));

const node = (id: string, children: TreeNode[] = [], extra: Partial<TreeNode> = {}, kind = "page"): TreeNode => ({
  item: { id, kind, title: `T-${id}` },
  children,
  ...extra,
});

// root ─┬─ a ─┬─ a1
//       │     └─ a2 ─── a2x
//       ├─ db (database, read-only)
//       ├─ locked (inaccessible)
//       └─ b
function sample(): RemoteTree {
  const a = node("a", [node("a1"), node("a2", [node("a2x")], { truncatedBy: "max-depth" })]);
  const root = node("root", [a, node("db", [], { readOnly: true }, "database"), node("locked", [], { inaccessible: true }), node("b")]);
  return { root, nodeCount: 8, truncated: true, inaccessibleCount: 1, maxDepth: 6, maxNodes: 150, method: "mcp-oauth" };
}
const find = (tree: RemoteTree, id: string): TreeNode => {
  let hit: TreeNode | undefined;
  const visit = (n: TreeNode) => {
    if (n.item.id === id) hit = n;
    n.children?.forEach((c) => c && visit(c));
  };
  visit(tree.root!);
  if (!hit) throw new Error(id);
  return hit;
};

describe("tri-state subtree selection", () => {
  test("everything readable is selected by default; inaccessible nodes never are", () => {
    const tree = sample();
    const sel = initialSelection(tree);
    expect([...sel].sort()).toEqual(["a", "a1", "a2", "a2x", "b", "db", "root"]);
    expect(checkState(tree.root!, sel)).toBe("checked");
    expect(checkState(find(tree, "locked"), sel)).toBe("unchecked");
    expect(countSelected(tree, sel)).toBe(7);
  });

  test("unchecking a leaf makes every ancestor mixed", () => {
    const tree = sample();
    const sel = toggleSubtree(find(tree, "a2x"), initialSelection(tree));
    expect(sel.has("a2x")).toBe(false);
    expect(checkState(find(tree, "a2x"), sel)).toBe("unchecked");
    expect(checkState(find(tree, "a2"), sel)).toBe("mixed");
    expect(checkState(find(tree, "a"), sel)).toBe("mixed");
    expect(checkState(tree.root!, sel)).toBe("mixed");
    expect(checkState(find(tree, "b"), sel)).toBe("checked");
  });

  test("toggling a parent clears or fills its whole subtree and leaves siblings alone", () => {
    const tree = sample();
    const a = find(tree, "a");
    const off = toggleSubtree(a, initialSelection(tree));
    expect(["a", "a1", "a2", "a2x"].some((id) => off.has(id))).toBe(false);
    expect(checkState(a, off)).toBe("unchecked");
    expect(off.has("b") && off.has("db") && off.has("root")).toBe(true);

    // Mixed → fully checked (not unchecked).
    const mixed = toggleSubtree(find(tree, "a1"), initialSelection(tree));
    expect(checkState(a, mixed)).toBe("mixed");
    const filled = toggleSubtree(a, mixed);
    expect(checkState(a, filled)).toBe("checked");

    // Unchecked → checked.
    expect(checkState(a, toggleSubtree(a, off))).toBe("checked");
  });

  test("a parent counts itself: deselecting only the parent leaves it mixed", () => {
    const tree = sample();
    const sel = initialSelection(tree);
    sel.delete("a");
    expect(checkState(find(tree, "a"), sel)).toBe("mixed");
    expect(checkState(find(tree, "a1"), sel)).toBe("checked");
  });

  test("toggling an inaccessible node is a no-op for selectable ids", () => {
    const tree = sample();
    const locked = find(tree, "locked");
    expect(selectableIds(locked)).toEqual([]);
    const sel = toggleSubtree(locked, initialSelection(tree));
    expect(sel.has("locked")).toBe(false);
    expect(countSelected(tree, sel)).toBe(7);
  });

  test("select all / clear, and toggles never mutate the previous set", () => {
    const tree = sample();
    const before = initialSelection(tree);
    const snapshot = [...before];
    toggleSubtree(tree.root!, before);
    expect([...before]).toEqual(snapshot);
    expect(countSelected(tree, setAll(tree, false))).toBe(0);
    expect(countSelected(tree, setAll(tree, true))).toBe(7);
    expect(checkState(tree.root!, toggleSubtree(tree.root!, before))).toBe("unchecked");
  });

  test("ids from another tree are not counted", () => {
    const tree = sample();
    expect(countSelected(tree, new Set(["a", "stale-1", "stale-2"]))).toBe(1);
    expect(countSelected(null, new Set(["a"]))).toBe(0);
    expect(initialSelection(null).size).toBe(0);
  });

  test("summary and default expansion", () => {
    const tree = sample();
    expect(summarizeTree(tree)).toEqual({ pages: 7, databases: 1, inaccessible: 1, selectable: 7, truncated: { "max-depth": 1 } });
    expect([...initialExpanded(tree)].sort()).toEqual(["a", "root"]);
    expect([...initialExpanded(tree, 3)].sort()).toEqual(["a", "a2", "root"]);
  });
});

describe("request guard", () => {
  test("only the latest ticket is current and older ones are aborted", () => {
    const req = new LatestRequest();
    const first = req.next();
    const second = req.next();
    expect(first.signal.aborted).toBe(true);
    expect(req.isCurrent(first.id)).toBe(false);
    expect(req.isCurrent(second.id)).toBe(true);
    expect(second.signal.aborted).toBe(false);
  });

  test("invalidate voids every outstanding ticket (dialog closed, repo switched)", () => {
    const req = new LatestRequest();
    const t = req.next();
    req.invalidate();
    expect(req.isCurrent(t.id)).toBe(false);
    expect(t.signal.aborted).toBe(true);
    expect(req.isCurrent(req.next().id)).toBe(true);
  });

  test("abort errors are recognized", () => {
    expect(isAbortError(new DOMException("x", "AbortError"))).toBe(true);
    expect(isAbortError(Object.assign(new Error("x"), { name: "AbortError" }))).toBe(true);
    expect(isAbortError(new Error("Notion request failed"))).toBe(false);
    expect(isAbortError(null)).toBe(false);
  });

  test("Notion links are recognized in both URL formats", () => {
    expect(isNotionLink("https://app.notion.com/p/1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d?pvs=204")).toBe(true);
    expect(isNotionLink(" https://www.notion.so/acme/Roadmap-1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d ")).toBe(true);
    expect(isNotionLink("https://acme.notion.site/Public-1a2b")).toBe(true);
    expect(isNotionLink("http://www.notion.so/x")).toBe(false);
    expect(isNotionLink("https://notion.so.evil.example/x")).toBe(false);
    expect(isNotionLink("roadmap")).toBe(false);
  });
});

describe("subtree rendering", () => {
  const render = (sel: Set<string>) => {
    const tree = sample();
    return renderToStaticMarkup(
      <SourceSubtree root={tree.root!} selected={sel} expanded={new Set(["root", "a"])} onToggleSelect={() => {}} onToggleExpand={() => {}} />
    );
  };

  test("checkboxes expose tri-state and inaccessible nodes are disabled", () => {
    const tree = sample();
    const html = render(toggleSubtree(find(tree, "a1"), initialSelection(tree)));
    expect(html).toContain('aria-checked="mixed"');
    expect(html).toContain('aria-checked="true"');
    expect(html).toContain('aria-checked="false"');
    expect(html).toMatch(/<button[^>]*role="checkbox"[^>]*aria-label="T-locked（无法访问）"[^>]*disabled=""/);
    expect(html).toContain('aria-expanded="true"');
    expect(html).not.toContain("T-a2x"); // a2 is collapsed
  });

  test("labels follow the live language", () => {
    const sel = initialSelection(sample());
    expect(render(sel)).toContain("数据库");
    expect(render(sel)).toContain('aria-label="子树预览"');
    expect(render(sel)).toContain('aria-label="选择 T-root"');
    setLocale("en");
    const html = render(sel);
    expect(html).toContain("Database");
    expect(html).toContain('aria-label="Subtree preview"');
    expect(html).toContain('aria-label="Select T-root"');
    expect(html).toContain("Inaccessible");
    expect(html).toContain("Partial");
    expect(truncatedLabel("max-nodes")).toBe("Node limit reached; some subpages are not listed");
    expect(truncatedLabel("unknown")).toBe("");
  });

  test("driver capability notes stay honest per driver", () => {
    setLocale("en");
    const mcp = featureNotes({ provider: "notion", state: "connected", method: "mcp-oauth", features: { semanticSearch: true, workspaceWide: true, remoteRevocation: true } });
    const rest = featureNotes({ provider: "notion", state: "connected", method: "rest-token", features: { semanticSearch: false, workspaceWide: false, remoteRevocation: false } });
    expect(mcp).toEqual(["Semantic search", "Every page you can access", "Disconnecting revokes access"]);
    expect(rest).toEqual(["Title-only search", "Only pages shared with the integration", "Disconnecting does not revoke the token"]);
  });
});
