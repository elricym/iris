/** Human-readable label for a GitHub PR state ("OPEN" / "MERGED" / "CLOSED"). */
export function prStateLabel(state: string): string {
  switch (state.toUpperCase()) {
    case "OPEN":
      return "审核中";
    case "MERGED":
      return "已合并";
    case "CLOSED":
      return "已关闭";
    default:
      return state;
  }
}
