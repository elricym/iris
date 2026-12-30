import { expect, test } from "bun:test";
import { fileTypeLabel } from "../src/lib/fileType";

test("a file is named by what it is, and code by its language", () => {
  const label = (kind: string, ext: string, language?: string) => fileTypeLabel({ kind, ext }, language);
  expect(label("markdown", ".mdx")).toBe("Markdown");
  expect(label("code", ".go", "Go")).toBe("Go");
  expect(label("code", ".toml")).toBe("TOML"); // too large for the code view
  expect(label("code", "")).toBe("纯文本");
  expect(label("image", ".jpg")).toBe("JPEG 图片");
  expect(label("media", ".mp3")).toBe("MP3 音频");
  expect(label("media", ".mov")).toBe("MOV 视频");
  expect(label("table", ".csv")).toBe("CSV");
  expect(label("pdf", ".pdf")).toBe("PDF");
  expect(label("binary", "")).toBe("未知类型");
});
