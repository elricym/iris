import { useEffect, useRef, type RefObject } from "react";
import { Compartment, EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { closeSearchPanel, openSearchPanel, searchPanelOpen } from "@codemirror/search";
import { useLocale } from "./index";

// CodeMirror uses its own English phrase IDs and $ substitutions.
const chinese = {
  Find: "查找", Replace: "替换", next: "下一个", previous: "上一个", all: "全部",
  "match case": "区分大小写", "by word": "全字匹配", regexp: "正则表达式",
  replace: "替换", "replace all": "全部替换", close: "关闭", "Go to line": "跳转到行", go: "跳转",
  "Fold line": "折叠行", "Unfold line": "展开行", "folded code": "已折叠代码", unfold: "展开",
  "on line": "所在行", to: "至", "replaced $ matches": "已替换 $ 处匹配",
  "replaced match on line $": "已替换第 $ 行的匹配项", "Selection deleted": "已删除选区",
  "Control character": "控制字符", Completions: "补全建议",
};

// Reconfigure in place to preserve undo history, cursor and unsaved text.
export function useEditorLanguage(ref: RefObject<EditorView | null>) {
  const locale = useLocale();
  const slot = useRef(new Compartment()).current;
  const phrases = EditorState.phrases.of(locale === "zh-CN" ? chinese : {});
  useEffect(() => {
    const view = ref.current;
    if (!view) return;
    const searching = searchPanelOpen(view.state);
    if (searching) closeSearchPanel(view);
    view.dispatch({ effects: slot.reconfigure(phrases) });
    if (searching) openSearchPanel(view);
  }, [locale, ref, slot]);
  return slot.of(phrases);
}
