import { applyChange, diffChange, type TextChange } from "./markdownBlocks";

/**
 * Document-level undo for block editing in the reader: each finished block
 * edit (and each format applied from the selection toolbar) is one step. While
 * a block is open, CodeMirror's own history handles ⌘Z; once it is closed,
 * ⌘Z / ⌘⇧Z walk these steps.
 *
 * A step stores only the changed slice, not the whole file. It is applied only
 * to the document it was recorded against: when the file has changed some
 * other way since (the full-page editor, an agent, a reload), the history is
 * dropped instead of corrupting the text.
 */
interface Step {
  from: number;
  removed: string;
  inserted: string;
  /** Document length before and after the step. */
  beforeLength: number;
  afterLength: number;
}

export interface HistoryResult {
  content: string;
  change: TextChange;
}

export const BLOCK_HISTORY_LIMIT = 50;

export class BlockHistory {
  private done: Step[] = [];
  private undone: Step[] = [];

  constructor(readonly limit = BLOCK_HISTORY_LIMIT) {}

  get canUndo(): boolean {
    return this.done.length > 0;
  }

  get canRedo(): boolean {
    return this.undone.length > 0;
  }

  get depth(): number {
    return this.done.length;
  }

  /** Records `before` → `after` as one step; false (and nothing recorded) when they are equal. */
  record(before: string, after: string): boolean {
    if (before === after) return false;
    const change = diffChange(before, after);
    this.done.push({
      from: change.from,
      removed: before.slice(change.from, change.to),
      inserted: change.insert,
      beforeLength: before.length,
      afterLength: after.length,
    });
    if (this.done.length > this.limit) this.done.splice(0, this.done.length - this.limit);
    this.undone = [];
    return true;
  }

  undo(content: string): HistoryResult | null {
    const step = this.done.at(-1);
    if (!step) return null;
    if (!matches(content, step.from, step.inserted, step.afterLength)) {
      this.clear();
      return null;
    }
    this.done.pop();
    this.undone.push(step);
    const change = { from: step.from, to: step.from + step.inserted.length, insert: step.removed };
    return { content: applyChange(content, change), change };
  }

  redo(content: string): HistoryResult | null {
    const step = this.undone.at(-1);
    if (!step) return null;
    if (!matches(content, step.from, step.removed, step.beforeLength)) {
      this.clear();
      return null;
    }
    this.undone.pop();
    this.done.push(step);
    const change = { from: step.from, to: step.from + step.removed.length, insert: step.inserted };
    return { content: applyChange(content, change), change };
  }

  clear(): void {
    this.done = [];
    this.undone = [];
  }
}

function matches(content: string, from: number, text: string, length: number): boolean {
  return content.length === length && content.startsWith(text, from);
}

/** One history per file, the least recently used dropped past `maxFiles`. */
export class BlockHistories {
  private map = new Map<string, BlockHistory>();

  constructor(
    readonly maxFiles = 20,
    readonly limit = BLOCK_HISTORY_LIMIT,
  ) {}

  get(key: string): BlockHistory {
    let history = this.map.get(key);
    if (history) this.map.delete(key);
    else history = new BlockHistory(this.limit);
    this.map.set(key, history);
    while (this.map.size > this.maxFiles) this.map.delete(this.map.keys().next().value!);
    return history;
  }

  clear(key: string): void {
    this.map.get(key)?.clear();
  }
}
