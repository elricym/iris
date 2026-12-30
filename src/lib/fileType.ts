import { tr } from "../i18n";
import type { FileStat } from "../mygo";

const AUDIO = new Set([".mp3", ".wav", ".m4a", ".ogg", ".flac"]);
const SHORT: Record<string, string> = { ".jpg": "JPEG", ".htm": "HTML" };

/** What the status bar calls a file. Code has a language, which only the code view knows. */
export function fileTypeLabel(stat: Pick<FileStat, "kind" | "ext">, language?: string): string {
  const format = SHORT[stat.ext] ?? stat.ext.slice(1).toUpperCase();
  switch (stat.kind) {
    case "markdown":
      return "Markdown";
    case "image":
      return tr("{0} 图片", format);
    case "media":
      return AUDIO.has(stat.ext) ? tr("{0} 音频", format) : tr("{0} 视频", format);
    case "code":
      return language || format || tr("纯文本");
    default:
      return format || tr("未知类型");
  }
}
