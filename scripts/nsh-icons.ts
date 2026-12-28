// Convert the same pinned Lucide icons as the web app into NSH image data at
// build time. No React, SVG DOM or icon package is needed by the running app.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as lucide from "lucide-react";

const names = [
  "PanelLeft",
  "PanelRight",
  "Search",
  "Inbox",
  "Settings2",
  "Plus",
  "X",
  "Ellipsis",
  "Folder",
  "FolderOpen",
  "FileText",
  "FileCode2",
  "FileImage",
  "File",
  "Table2",
  "Film",
  "ChevronDown",
  "ChevronRight",
  "ChevronLeft",
  "ChevronsDownUp",
  "ChevronsUpDown",
  "ArrowRight",
  "Bookmark",
  "BookmarkCheck",
  "BookOpen",
  "BookOpenText",
  "Columns2",
  "Code2",
  "Pencil",
  "GitBranch",
  "GitPullRequest",
  "GitCommitHorizontal",
  "History",
  "List",
  "NotebookPen",
  "Bot",
  "Plug",
  "Cloud",
  "RefreshCw",
  "Check",
  "Send",
  "Square",
  "Copy",
  "ArrowUpRight",
  "Trash2",
  "Archive",
  "Files",
  "Save",
  "FolderPlus",
  "FilePlus",
  "Clock3",
  "CornerDownLeft",
  "CircleAlert",
  "Sun",
  "Moon",
  "Monitor",
  "ArchiveRestore",
  "Laptop",
  "LockKeyhole",
  "Database",
  "CircleCheck",
  "Link2",
  "ArrowLeft",
  "Maximize2",
  "Minus",
  "ChevronsUp",
  "ChevronUp",
  "MessageSquare",
] as const;
const icons: Record<string, string> = {};
for (const name of names) {
  const svg = renderToStaticMarkup(createElement(lucide[name], { size: 24, strokeWidth: 1.8, color: "#000" }));
  icons[name] = "data:image/svg+xml;base64," + Buffer.from(svg).toString("base64");
}
const logo = "data:image/png;base64," + (await Bun.file("public/favicon.png").bytes()).toBase64();
await Bun.write(
  "nsh/.nsh/icons.ts",
  `export const icons = ${JSON.stringify(icons)};\nexport const logo = "${logo}";\n`
);
