import { tr, useLocale } from "../i18n";
import { Check, ChevronRight, Database, FileText, Lock, Minus, Scissors } from "lucide-react";
import type { TreeNode } from "../mygo";
import { checkState, childrenOf, type CheckState } from "../lib/sourceTree";

/** Why a node's children are incomplete, in words. */
export function truncatedLabel(reason: string | undefined): string {
  switch (reason) {
    case "max-depth":
      return tr("已达到最大深度，未继续展开");
    case "max-nodes":
      return tr("已达到节点上限，部分子页面未列出");
    case "remote":
      return tr("Notion 截断了此页面，子页面可能不完整");
    case "scan-limit":
      return tr("嵌套内容过多，子页面可能不完整");
    default:
      return "";
  }
}

interface TriCheckboxProps {
  state: CheckState;
  disabled?: boolean;
  label: string;
  onToggle: () => void;
}

/** A tri-state checkbox drawn with border and background only (no outline). */
export function TriCheckbox({ state, disabled, label, onToggle }: TriCheckboxProps) {
  return (
    <button
      type="button"
      role="checkbox"
      className={`src-check is-${state}`}
      aria-checked={state === "mixed" ? "mixed" : state === "checked"}
      aria-label={label}
      disabled={disabled}
      onClick={onToggle}
    >
      {state === "checked" ? <Check size={11} strokeWidth={3} aria-hidden="true" /> : null}
      {state === "mixed" ? <Minus size={11} strokeWidth={3} aria-hidden="true" /> : null}
    </button>
  );
}

interface SourceSubtreeProps {
  root: TreeNode;
  selected: ReadonlySet<string>;
  expanded: ReadonlySet<string>;
  onToggleSelect: (node: TreeNode) => void;
  onToggleExpand: (id: string) => void;
}

/** The recursive, checkable preview of a remote subtree. */
export function SourceSubtree({ root, selected, expanded, onToggleSelect, onToggleExpand }: SourceSubtreeProps) {
  useLocale();
  return (
    <ul className="src-tree" aria-label={tr("子树预览")}>
      <SubtreeRow node={root} depth={0} selected={selected} expanded={expanded} onToggleSelect={onToggleSelect} onToggleExpand={onToggleExpand} />
    </ul>
  );
}

interface RowProps extends Omit<SourceSubtreeProps, "root"> {
  node: TreeNode;
  depth: number;
}

function SubtreeRow({ node, depth, selected, expanded, onToggleSelect, onToggleExpand }: RowProps) {
  const kids = childrenOf(node);
  const open = expanded.has(node.item.id);
  const title = node.item.title || tr("无标题");
  const isDatabase = node.item.kind === "database";
  const state = node.inaccessible ? "unchecked" : checkState(node, selected);
  const truncated = truncatedLabel(node.truncatedBy);
  return (
    <li className={`src-tree-item${node.inaccessible ? " is-inaccessible" : ""}`}>
      <div className="src-tree-row" style={{ paddingLeft: depth * 18 }}>
        {kids.length > 0 ? (
          <button
            type="button"
            className={`src-tree-twisty${open ? " is-open" : ""}`}
            aria-expanded={open}
            aria-label={open ? tr("折叠 {0}", title) : tr("展开 {0}", title)}
            onClick={() => onToggleExpand(node.item.id)}
          >
            <ChevronRight size={13} aria-hidden="true" />
          </button>
        ) : (
          <span className="src-tree-twisty-spacer" aria-hidden="true" />
        )}
        <TriCheckbox
          state={state}
          disabled={node.inaccessible}
          label={node.inaccessible ? tr("{0}（无法访问）", title) : tr("选择 {0}", title)}
          onToggle={() => onToggleSelect(node)}
        />
        <span className="src-tree-icon" aria-hidden="true">
          {node.inaccessible ? <Lock size={13} /> : isDatabase ? <Database size={13} /> : <FileText size={13} />}
        </span>
        <span className="src-tree-title" title={title}>
          {title}
        </span>
        <span className={`src-badge${isDatabase ? " is-database" : ""}`}>{isDatabase ? tr("数据库") : tr("页面")}</span>
        {isDatabase && !node.inaccessible ? <span className="src-badge is-muted">{tr("只读")}</span> : null}
        {node.inaccessible ? <span className="src-badge is-warn">{tr("无法访问")}</span> : null}
        {truncated ? (
          <span className="src-badge is-warn" title={truncated}>
            <Scissors size={10} aria-hidden="true" />
            {tr("未完全展开")}
            <span className="sr-only">{`: ${truncated}`}</span>
          </span>
        ) : null}
      </div>
      {kids.length > 0 && open ? (
        <ul className="src-tree-group">
          {kids.map((child) => (
            <SubtreeRow
              key={child.item.id}
              node={child}
              depth={depth + 1}
              selected={selected}
              expanded={expanded}
              onToggleSelect={onToggleSelect}
              onToggleExpand={onToggleExpand}
            />
          ))}
        </ul>
      ) : null}
    </li>
  );
}
