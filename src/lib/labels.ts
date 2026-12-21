import { tr } from "../i18n";
/** Human-readable label for a GitHub PR state ("OPEN" / "MERGED" / "CLOSED"). */
export function prStateLabel(state: string): string {
  switch (state.toUpperCase()) {
    case "OPEN":
      return tr("审核中");
    case "MERGED":
      return tr("已合并");
    case "CLOSED":
      return tr("已关闭");
    default:
      return state;
  }
}
