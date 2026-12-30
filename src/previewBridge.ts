import { getLocale, resolveLocale, tr, type Language } from "./i18n";
import { loadSettings } from "./lib/settings";
import type {
  AgentSession,
  AuthInfo,
  BatchCleanupResult,
  ChangedFile,
  CleanupItem,
  Commit,
  CommitDetail,
  CommitDiff,
  CommitPage,
  CommitMainResult,
  EnvStatus,
  FileNode,
  FileStat,
  LineHistory,
  LogEvent,
  MainBranchStatus,
  MatchRange,
  RecentRepo,
  RemoteItem,
  GDriveBrowseItem,
  GDriveFile,
  GDriveImportRequest,
  GDriveImportResult,
  GDriveMount,
  GDriveNode,
  GDriveOAuthClientStatus,
  GDriveSidebarState,
  NotionMount,
  NotionNode,
  NotionPage,
  NotionSidebarState,
  RepoInfo,
  SearchHit,
  SessionMessage,
  State as UpdateState,
  SubmitResult,
  TaskInfo,
  WorktreeStatus,
  WorktreeStatusReport,
} from "./mygo";

function classifyPreviewFile(name: string): { kind: string; ext: string } {
  const lower = name.toLowerCase();
  const idx = lower.lastIndexOf(".");
  const ext = idx >= 0 ? lower.slice(idx) : "";
  if ([".md", ".markdown", ".mdx"].includes(ext)) return { kind: "markdown", ext };
  if ([".html", ".htm"].includes(ext)) return { kind: "html", ext };
  if (ext === ".pdf") return { kind: "pdf", ext };
  if ([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg"].includes(ext)) return { kind: "image", ext };
  if ([".mp4", ".mov", ".webm", ".m4v", ".mp3", ".wav", ".m4a", ".ogg", ".flac"].includes(ext)) return { kind: "media", ext };
  if ([".csv", ".tsv"].includes(ext)) return { kind: "table", ext };
  return { kind: "code", ext };
}

// Minimal valid 1-page PDF for browser QA preview
const SAMPLE_PDF_BYTES = `%PDF-1.4
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj
2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj
3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj
4 0 obj << /Length 74 >> stream
BT /F1 22 Tf 72 700 Td (Iris PDF Preview Demo) Tj /F1 13 Tf 0 -36 Td (Rendered natively inside WKWebView / Browser PDF Viewer.) Tj ET
endstream endobj
5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj
xref
0 6
0000000000 65535 f 
0000000009 00000 n 
0000000058 00000 n 
0000000115 00000 n 
0000000241 00000 n 
0000000365 00000 n 
trailer << /Size 6 /Root 1 0 R >>
startxref
435
%%EOF`;

// Messages that normally arrive from Go. Keep sample paths, document text and chat history intact.
const mockMessages = {
  "PR #39 已合并 · 可清理": "PR #39 merged · Ready for cleanup",
  "已创建": "Created",
  "已完成编辑": "Editing complete",
  "已创建 PR": "PR opened",
  "PR #39 已合并": "PR #39 merged",
  "符合清理条件": "Eligible for cleanup",
  "PR #39 已合并，工作区无未提交变更": "PR #39 merged. The worktree has no uncommitted changes.",
  "PR #36 已合并 · 可清理": "PR #36 merged · Ready for cleanup",
  "PR #36 已合并": "PR #36 merged",
  "PR #36 已合并，工作区无未提交变更": "PR #36 merged. The worktree has no uncommitted changes.",
  "PR #42 已批准 · 无冲突 · 等待合并": "PR #42 approved · No conflicts · Awaiting merge",
  "PR #42 已批准": "PR #42 approved",
  "待合并": "Ready to merge",
  "合并后可清理": "Remove after merging",
  "PR #42 仍在审核中，尚未合并": "PR #42 is in review and has not merged",
  "PR #41 存在冲突 · 等待合并": "PR #41 has conflicts · Awaiting merge",
  "PR #41 存在冲突": "PR #41 has conflicts",
  "PR #41 仍在审核中，尚未合并": "PR #41 is in review and has not merged",
  "请先解决 PR 冲突，再执行合并": "Resolve PR conflicts before merging",
  "落后 main 分支 2 个提交": "Behind main by 2",
  "PR #35 已合并 · 1 项未提交变更": "PR #35 merged · One uncommitted change",
  "PR #35 已合并": "PR #35 merged",
  "存在未提交变更": "Uncommitted changes",
  "工作区有 1 项未提交变更，请在清理前确认是否保留": "Review pending changes before cleanup (1)",
  "目录已失效 · 可移除记录": "Folder missing · Record can be removed",
  "目录不存在": "Folder missing",
  "无关联 PR": "No linked PR",
  "已失效": "Stale",
  "可移除记录": "Record can be removed",
  "工作树目录已不存在，可移除对应的 Git 记录": "The worktree folder no longer exists. Its Git record can be removed.",
  "本地文件夹（未初始化 Git）": "Local folder (Git not initialized)",
  "本地知识库已打开": "Local workspace opened",
  "文件不存在": "File not found",
  "文件路径无效": "Invalid file path",
  "文件名无效": "Invalid file name",
  "已存在同名文件": "A file with this name already exists",
  "已存在同名文件夹，请使用其他文件名": "A folder already has this name. Choose another file name.",
  "文件夹路径无效": "Invalid folder path",
  "文件夹名称无效": "Invalid folder name",
  "已存在同名文件，请使用其他名称": "A file already has this name. Choose another name.",
  "已存在同名文件夹": "A folder with this name already exists",
  "未找到文档": "Document not found",
  "当前文件夹尚未初始化 Git。请先初始化 Git，再创建独立草稿。": "Choose “Initialize Git” in this folder before creating a draft",
  "暂无变更 · 基于 main": "No changes · Based on main",
  "无本地变更": "No local changes",
  "待编辑": "Awaiting edits",
  "待提交": "Awaiting commit",
  "已合并 / 可清理": "Merged / Removable",
  "存在未合并的本地变更": "Unmerged local changes",
  "当前草稿无变更。如无需保留，可删除草稿。": "This draft has no changes. Delete it if it is no longer needed.",
  "落后 main 分支 1 个提交": "Behind main by 1",
  "该工作树由外部工具创建，清理前需明确确认": "External worktrees require explicit confirmation before cleanup",
  "工作树中存在未提交变更。如需继续，请确认丢弃这些变更。": "The worktree has uncommitted changes. Confirm that these changes can be discarded to continue.",
  "请添加需要整理的资料": "Add material to import",
  "暂无可下载的更新": "No update available to download",
  "更新包尚未下载完成": "Update download is incomplete",
  "无法连接更新服务器，请检查网络或代理": "Cannot reach the update server. Check your connection or proxy.",
  // External sources (Notion) sample data and Go messages.
  "已取消连接": "Connection cancelled",
  "网页链接无效": "Invalid web link",
  "Token 格式无效：应以 ntn_ 或 secret_ 开头": "Invalid token format: it should start with ntn_ or secret_",
  "Notion 拒绝了该 Token，请检查后重试": "Notion rejected this token. Check it and try again.",
  "无法连接 Notion，请检查网络后重试": "Cannot reach Notion. Check your network and try again.",
  "无法访问该页面：它可能已被删除，或未授权给当前连接": "Cannot access this page: it may have been deleted or not shared with this connection",
  "Internal Integration Token 无法远程撤销。如需彻底停用，请在 Notion 集成设置中重新生成或删除该 Token。": "Internal Integration Tokens cannot be revoked remotely. To disable it completely, regenerate or delete the token in Notion's integration settings.",
  "Acme 产品团队": "Acme Product",
  "产品设计总纲": "Product design overview",
  "背景调研": "Background research",
  "用户访谈记录": "User interviews",
  "竞品分析": "Competitive analysis",
  "需求规格": "Requirements",
  "交互细节": "Interaction details",
  "上线追踪": "Launch tracker",
  "私人笔记": "Private notes",
  "Q3 路线图": "Q3 roadmap",
  "团队手册": "Team handbook",
  "规划": "Planning",
  "…Q3 路线图聚焦外部数据源与 AI 协作…": "…the Q3 roadmap focuses on external sources and AI collaboration…",
  "…产品设计总纲汇总了背景、需求与交互约定…": "…the product design overview gathers background, requirements and interaction rules…",
  "…新成员入职请先阅读团队手册…": "…new teammates should start with the team handbook…",
  "里程碑": "Milestones",
  "侧边栏树": "Sidebar tree",
  "后台同步": "Background sync",
  "挂载选择器": "Mount picker",
  "任务看板": "Task board",
  "整理用户访谈": "Sort user interviews",
  "准备评审材料": "Prepare review deck",
  "更新上线说明": "Update release notes",
  "复盘会议": "Retrospective",
  "这是一个数据库，不是页面：请在侧栏中展开它查看其中的条目": "This is a database, not a page. Expand it in the sidebar to see its entries.",
  "风险清单": "Risk register",
  "尚未连接 Notion": "Notion is not connected",
  "Notion 连接已更换，请重试": "The Notion connection changed. Try again.",
  "当前展示首个工作表；完整多工作表请在 Google Sheets 中查看": "Showing the first sheet; open in Google Sheets to view all tabs",
};
function mockText(source: keyof typeof mockMessages) {
  return getLocale() === "en" ? mockMessages[source] : source;
}

/**
 * Dev-only browser preview mock for `globalThis.mygo`.
 * Allows full visual & interactive QA of Iris in a normal web browser via `bun run dev:web`
 * without affecting the native MyGo desktop build (tree-shaken when `import.meta.env.DEV` is false).
 */
export function installBrowserPreviewMock() {
  if ("mygo" in globalThis) return;

  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const emit = (event: string, payload: unknown) => {
    listeners.get(event)?.forEach((fn) => fn(payload));
  };

  const samplePdfUrl = URL.createObjectURL(new Blob([SAMPLE_PDF_BYTES], { type: "application/pdf" }));

  const mainRoot = "/demo-vault";
  const plainRoot = "/local-notes";
  const task1Root = "/.iris/worktrees/demo/task-roadmap";
  const extRoot = "/tmp/claude-agent-wt";

  const downloadsRoot = "/Users/demo/Downloads";
  const filesByRoot: Record<string, Record<string, string>> = {
    [downloadsRoot]: {
      "竞品访谈纪要.md": "# 竞品访谈纪要\n\n> 2026-11-28 · 与 3 家团队的访谈汇总\n\n## 关键发现\n\n- 团队普遍用网盘 + 聊天群收集资料，**整理成本高**\n- 希望拖进来就能自动归档，并能在主分支前审核\n- 对 AI 直接改正式文档仍有顾虑\n\n## 下一步\n\n1. 做一个收件整理的原型\n2. 和设计确认拖放交互\n",
      "报价对比.csv": "厂商,年费(万元),席位,备注\nA 公司,18,50,含私有化\nB 公司,12,30,仅 SaaS\nC 公司,25,100,含培训\n",
      "调研素材/截图说明.md": "# 截图说明\n",
    },
    [mainRoot]: {
      "README.md": `# 欢迎来到 Iris 知识库

此示例知识库介绍文档预览、独立草稿和 AI 辅助审核的使用方式。

## 编辑与协作

1. **选择编辑方式**：直接编辑主分支并保存到本地，或新建独立草稿，审阅后再合并。
2. **多格式原生渲染**：支持 Markdown Live Preview、源码语法高亮、HTML 网页预览、PDF 文档、SVG/图片与 CSV 表格。
3. **提交与合并**：在右侧栏提交变更，并使用本地 \`agy\` 协助检查格式、处理冲突并合并。

## 代码块渲染演示

支持文件名标题、Shiki 双主题高亮、行号切换、自动换行、复制与指定行强调：

\`\`\`ts title="app/api/worktree.ts" showLineNumbers {5-8}
export interface TaskSandbox {
  id: string;
  branch: string;
  worktreePath: string;
}

export async function createIsolatedDraft(repoPath: string, title: string): Promise<TaskSandbox> {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "draft";
  const branch = \`task/\${Date.now()}-\${slug}\`;
  return { id: \`task-\${slug}\`, branch, worktreePath: \`~/.iris/worktrees/\${slug}\` };
}
\`\`\`

终端命令与 Diff 差异示例：

\`\`\`bash title="Terminal"
bun run dev:web && go test -v ./...
\`\`\`

\`\`\`diff title="components/greeting.tsx"
 export function Greeting({ name }: { name: string }) {
-  return <p>Hello, {name}</p>
+  return <p className="text-sm">Hello, {name}!</p>
 }
\`\`\`

无语言标注的纯代码块（悬停或聚焦显示浮动复制栏）：

\`\`\`
status=ready · workspace=/demo-vault · mode=autosave
\`\`\`

## 快速跳转

- 查看 [[产品路线图]]
- 查看 [[人机协作规范]]
- 查看 [[每周同步纪要]]
- 访问 [MyGo 官方仓库](https://github.com/egoist/mygo) 或 https://codemirror.net
`,
      "项目规划/产品路线图.md": `# 产品路线图

> 本文档演示 **Live Preview** 实时排版与双链跳转，返回 [[README]]。

## 第一阶段：基础功能

- [x] 主视图自动同步主干
- [x] 点击编辑自动创建独立草稿副本
- [x] 侧边栏并行展示个人草稿与外部 AI 进展
- [x] 支持 Code 语法高亮、HTML 网页渲染、PDF 与 CSV 表格

## 第二阶段：协作功能

- [ ] 富文本级文档修订对比
- [ ] 粘贴图片自动归档至相对路径
`,
      "项目规划/里程碑排期.csv": `阶段,功能模块,负责人,状态,目标日期
Phase 1,Worktree 自动草稿沙盒,Core,已完成,2026-11-30
Phase 1,CodeMirror 6 源码与 Markdown 渲染,UI,已完成,2026-11-30
Phase 1,HTML / PDF / 图像 / CSV 多格式渲染,UI,进行中,2026-12-02
Phase 2,富文本级差异对比视图,UX,计划中,2026-12-10
Phase 2,截图粘贴自动归档,Editor,计划中,2026-12-15`,
      "代码演示/worktree.ts": `export interface TaskSandbox {
  id: string;
  branch: string;
  worktreePath: string;
  owner: "user" | "external";
}

export type SandboxStatus = "draft" | "submitted" | "merged";

export enum MergeStrategy {
  FastForward = "ff",
  Squash = "squash",
  Rebase = "rebase",
}

export const DEFAULT_WORKTREE_ROOT = "~/.iris/worktrees";

/**
 * 隔离草稿沙盒管理器，支持并行读写与自动清理
 */
export class WorktreeManager {
  private readonly repoPath: string;

  constructor(repoPath: string) {
    this.repoPath = repoPath;
  }

  get baseDir(): string {
    return \`\${DEFAULT_WORKTREE_ROOT}/\${this.repoPath.split("/").pop() ?? "repo"}\`;
  }

  async listActive(): Promise<TaskSandbox[]> {
    return [];
  }

  async cleanup(taskId: string): Promise<void> {
    if (!taskId) throw new Error("taskId is required");
  }
}

/**
 * 为非工程师自动创建隔离的 Git Worktree 草稿沙盒
 */
export async function createIsolatedDraft(repoPath: string, title: string): Promise<TaskSandbox> {
  const stamp = new Date().toISOString().slice(5, 16).replace(/[-:T]/g, "");
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "draft";
  const branch = \`task/\${stamp}-\${slug}\`;

  return {
    id: \`task-\${stamp}\`,
    branch,
    worktreePath: \`\${DEFAULT_WORKTREE_ROOT}/\${slug}\`,
    owner: "user",
  };
}

export const formatSandboxSummary = (sandbox: TaskSandbox, status: SandboxStatus): string => {
  return \`[\${status}] \${sandbox.branch} -> \${sandbox.worktreePath}\`;
};
`,
      "代码演示/server.go": `package workspace

import "path/filepath"

type RepoConfig struct {
	RootDir   string
	MaxDepth  int
	AutoSync  bool
}

type IndexStore interface {
	Rebuild(root string) error
	Query(keyword string) ([]string, error)
}

type Server struct {
	cfg   RepoConfig
	store IndexStore
}

func NewServer(cfg RepoConfig, store IndexStore) *Server {
	return &Server{cfg: cfg, store: store}
}

func (s *Server) ResolvePath(rel string) string {
	return filepath.Join(s.cfg.RootDir, filepath.Clean(rel))
}

func (s *Server) SyncAll() error {
	if !s.cfg.AutoSync {
		return nil
	}
	return s.store.Rebuild(s.cfg.RootDir)
}

func (s *Server) Search(query string) ([]string, error) {
	return s.store.Query(query)
}
`,
      "展示页/产品概览.html": `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <style>
    body { margin: 0; padding: 36px; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; background: #faf8fc; color: #1e1a28; }
    .card { max-width: 580px; margin: 0 auto; background: #fff; border: 1px solid #e7e0f0; border-radius: 14px; padding: 28px; box-shadow: 0 12px 32px rgba(124, 92, 191, 0.10); }
    h1 { margin: 0 0 8px; font-size: 22px; color: #5b3da3; }
    p { margin: 0 0 18px; color: #584f6b; line-height: 1.65; font-size: 14px; }
    .grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; }
    .pill { padding: 12px; border-radius: 10px; background: #f3eff8; font-size: 13px; text-align: center; font-weight: 600; color: #4f3982; }
    button { margin-top: 18px; padding: 8px 14px; border: none; border-radius: 8px; background: #7c5cbf; color: #fff; font-weight: 600; cursor: pointer; }
  </style>
</head>
<body>
  <div class="card">
    <h1>HTML 实时网页渲染演示</h1>
    <p>此 HTML 页面在隔离的 iframe 中运行。选择右上角的「源码」可编辑文件并刷新预览。</p>
    <div class="grid">
      <div class="pill">Code 高亮</div>
      <div class="pill">HTML 预览</div>
      <div class="pill">PDF 原生阅读</div>
    </div>
    <button onclick="this.textContent = '交互脚本正常运行 ✓'">测试页面交互</button>
  </div>
</body>
</html>`,
      "设计稿/架构示意图.svg": `<svg xmlns="http://www.w3.org/2000/svg" width="520" height="220" viewBox="0 0 520 220">
  <rect width="520" height="220" rx="16" fill="#f3eff8"/>
  <rect x="28" y="76" width="124" height="68" rx="12" fill="#ffffff" stroke="#7c5cbf" stroke-width="2"/>
  <text x="90" y="106" text-anchor="middle" font-family="sans-serif" font-size="14" font-weight="600" fill="#1e1a28">主分支</text>
  <text x="90" y="126" text-anchor="middle" font-family="sans-serif" font-size="11" fill="#584f6b">origin/main</text>
  <line x1="152" y1="110" x2="196" y2="110" stroke="#7c5cbf" stroke-width="2"/>
  <rect x="198" y="76" width="124" height="68" rx="12" fill="#7c5cbf"/>
  <text x="260" y="106" text-anchor="middle" font-family="sans-serif" font-size="14" font-weight="600" fill="#ffffff">独立草稿</text>
  <text x="260" y="126" text-anchor="middle" font-family="sans-serif" font-size="11" fill="#ece5f6">Git Worktree</text>
  <line x1="322" y1="110" x2="366" y2="110" stroke="#7c5cbf" stroke-width="2"/>
  <rect x="368" y="76" width="124" height="68" rx="12" fill="#ffffff" stroke="#257359" stroke-width="2"/>
  <text x="430" y="106" text-anchor="middle" font-family="sans-serif" font-size="14" font-weight="600" fill="#1e1a28">AI 合并至主分支</text>
  <text x="430" y="126" text-anchor="middle" font-family="sans-serif" font-size="11" fill="#257359">agy / PR</text>
</svg>`,
      "文档归档/发布说明.pdf": "",
      "团队笔记/人机协作规范.md": `# 人机协作规范

多人或多个 AI Agent 并行编辑同一知识库时，建议遵循以下规范。

1. **按主题创建草稿**：每个主题使用独立草稿，避免并行编辑相互影响。
2. **人工确认语义冲突**：排版、空行、不同段落由 AI 自动合并；同一段落的含义或数据存在冲突时，AI 应暂停合并，列出差异并等待确认。
3. **保持双链有效**：文档之间优先使用 \`[[文档名]]\` 互链，例如 [[产品路线图]]。
`,
      "团队笔记/每周同步纪要.md": `# 每周同步纪要

## 2026-11-30

### 进展
- 完成 Iris 淡紫雾感视觉体系与沉浸式标题栏
- 上线多格式文件渲染：Code、HTML、PDF、图片、CSV 表格
`,
    },
    [task1Root]: {},
    [extRoot]: {},
    [plainRoot]: {
      "README.md": `# 本地灵感笔记

这是一个尚未初始化 Git 的普通本地文件夹，可以直接在 Iris 中阅读、检索与大纲跳转。

## 本地文件夹的使用方式

- **文件预览**：选中任意本地文件夹即可预览 Markdown、代码、HTML、PDF 与表格。
- **按需初始化 Git**：选择「初始化 Git」后，可创建独立草稿并使用 AI 编辑。

## 关联文档

- 查看 [[读书摘录]]
`,
      "读书摘录.md": `# 读书摘录

> 记录日常阅读与思考，返回 [[README]]。

## 关键观点

1. 好的工具应该让常见操作零门槛，把复杂度留到真正需要的时候。
2. 写作与 AI 协作最好在隔离副本中进行，避免意外覆盖原文。
`,
    },
  };

  let baseFiles = { ...filesByRoot[mainRoot] };
  let unpushedCount = 0;
  filesByRoot[task1Root] = {
    ...baseFiles,
    "项目规划/产品路线图.md":
      (baseFiles["项目规划/产品路线图.md"] ?? "") +
      "\n#### 补充：多格式渲染验收\n- 已支持 Code、HTML 网页预览、PDF、SVG 图像与 CSV 表格。\n",
    "团队笔记/发布检查清单.md": `# 发布检查清单

- [x] 完成 \`go test ./...\` 全部单元测试
- [x] 完成 1280×820 与 860×640 双视口及深浅双色像素走查
- [x] 验证变更对比窗口在双栏与单栏布局间自动切换
- [ ] 打包签名 macOS .app 产物
`,
  };
  filesByRoot[extRoot] = {
    ...baseFiles,
    "团队笔记/每周同步纪要.md":
      (baseFiles["团队笔记/每周同步纪要.md"] ?? "") +
      "\n- [x] 外部 AI 正在同步整理本周竞品动态\n",
  };

  let tasks: TaskInfo[] = [
    {
      id: "task-roadmap",
      title: "补充 Q4 产品路线图",
      note: "新增多格式渲染验收小节",
      owner: "user",
      branch: "task/1130-roadmap",
      baseBranch: "main",
      worktreePath: task1Root,
      status: "draft",
      createdAt: "2026-11-30T16:10:00+08:00",
      updatedAt: "2026-11-30T17:20:00+08:00",
      changedFiles: [
        { path: "项目规划/产品路线图.md", status: "modified", committed: false },
        { path: "团队笔记/发布检查清单.md", status: "added", committed: false },
      ],
    },
    {
      id: "wt-ext-1",
      title: "agent/weekly-summary",
      note: "",
      owner: "external",
      branch: "agent/weekly-summary",
      baseBranch: "main",
      worktreePath: extRoot,
      status: "external",
      createdAt: "2026-11-30T17:05:00+08:00",
      updatedAt: "2026-11-30T17:05:00+08:00",
      changedFiles: [{ path: "团队笔记/每周同步纪要.md", status: "modified", committed: false }],
    },
  ];

  let extraMockStatuses: WorktreeStatus[] = [
    {
      id: "task-docs-merged-clean",
      title: "重构入职指南与 FAQ 章节",
      note: "已按评审意见补充常见问题与双链",
      owner: "user",
      worktreePath: "/.iris/worktrees/demo/task-docs-merged-clean",
      branch: "task/1129-onboarding-faq",
      baseBranch: "main",
      isManaged: true,
      isDirty: false,
      isDetached: false,
      isLocked: false,
      isPrunable: false,
      uncommittedCount: 0,
      committedFileCount: 3,
      changedFiles: [
        { path: "README.md", status: "modified", committed: true },
        { path: "团队笔记/人机协作规范.md", status: "modified", committed: true },
      ],
      commitsAhead: 0,
      commitsBehind: 0,
      hasRemoteBranch: true,
      unpushedCommits: 0,
      isMergedLocally: true,
      lastCommitSha: "a91f42c",
      lastCommitMessage: "docs: 重构入职指南与 FAQ 章节",
      lastActivityAt: new Date(Date.now() - 45 * 60 * 1000).toISOString(),
      createdAt: new Date(Date.now() - 6 * 3600 * 1000).toISOString(),
      pr: {
        number: 39,
        url: "https://github.com/example/team-knowledge/pull/39",
        title: "重构入职指南与 FAQ 章节",
        state: "MERGED",
        mergeable: "UNKNOWN",
        reviewDecision: "APPROVED",
        headRefName: "task/1129-onboarding-faq",
        baseRefName: "main",
        mergedAt: new Date(Date.now() - 45 * 60 * 1000).toISOString(),
      },
      stage: "cleanable",
      progressPercent: 100,
      get statusSummary() { return mockText("PR #39 已合并 · 可清理"); },
      steps: [
        { key: "created", get label() { return mockText("已创建"); }, state: "done", get detail() { return mockText("已创建"); } },
        { key: "edited", get label() { return tr("已编辑"); }, state: "done", get detail() { return mockText("已完成编辑"); } },
        { key: "pr", get label() { return mockText("已创建 PR"); }, state: "done", detail: "PR #39" },
        { key: "merged", get label() { return tr("已合并"); }, state: "done", get detail() { return mockText("PR #39 已合并"); } },
        { key: "cleanable", get label() { return tr("可清理"); }, state: "active", get detail() { return mockText("符合清理条件"); } },
      ],
      canCleanSafely: true,
      get cleanReason() { return mockText("PR #39 已合并，工作区无未提交变更"); },
    },
    {
      id: "wt-ext-codex-merged",
      title: "feat/api-changelog-auto",
      note: "",
      owner: "external",
      worktreePath: "/Users/ming/.codex/worktrees/team-knowledge/api-changelog",
      branch: "feat/api-changelog-auto",
      baseBranch: "main",
      isManaged: false,
      isDirty: false,
      isDetached: false,
      isLocked: false,
      isPrunable: false,
      uncommittedCount: 0,
      committedFileCount: 2,
      changedFiles: [{ path: "项目规划/里程碑排期.csv", status: "modified", committed: true }],
      commitsAhead: 0,
      commitsBehind: 0,
      hasRemoteBranch: true,
      unpushedCommits: 0,
      isMergedLocally: true,
      lastCommitSha: "3e7b11a",
      lastCommitMessage: "chore: automate api changelog table",
      lastActivityAt: new Date(Date.now() - 2 * 3600 * 1000).toISOString(),
      pr: {
        number: 36,
        url: "https://github.com/example/team-knowledge/pull/36",
        title: "chore: automate api changelog table",
        state: "MERGED",
        mergeable: "UNKNOWN",
        headRefName: "feat/api-changelog-auto",
        baseRefName: "main",
        mergedAt: new Date(Date.now() - 2 * 3600 * 1000).toISOString(),
      },
      stage: "cleanable",
      progressPercent: 100,
      get statusSummary() { return mockText("PR #36 已合并 · 可清理"); },
      steps: [
        { key: "created", get label() { return mockText("已创建"); }, state: "done", get detail() { return mockText("已创建"); } },
        { key: "edited", get label() { return tr("已编辑"); }, state: "done", get detail() { return mockText("已完成编辑"); } },
        { key: "pr", get label() { return mockText("已创建 PR"); }, state: "done", detail: "PR #36" },
        { key: "merged", get label() { return tr("已合并"); }, state: "done", get detail() { return mockText("PR #36 已合并"); } },
        { key: "cleanable", get label() { return tr("可清理"); }, state: "active", get detail() { return mockText("符合清理条件"); } },
      ],
      canCleanSafely: true,
      get cleanReason() { return mockText("PR #36 已合并，工作区无未提交变更"); },
    },
    {
      id: "task-pr-review",
      title: "更新桌面端快捷键与无障碍说明",
      note: "补充 ⌘K 与 ⌘⇧G 快捷键速查表",
      owner: "user",
      worktreePath: "/.iris/worktrees/demo/task-shortcuts-guide",
      branch: "task/1202-shortcuts-guide",
      baseBranch: "main",
      isManaged: true,
      isDirty: false,
      isDetached: false,
      isLocked: false,
      isPrunable: false,
      uncommittedCount: 0,
      committedFileCount: 2,
      changedFiles: [
        { path: "README.md", status: "modified", committed: true },
        { path: "项目规划/产品路线图.md", status: "modified", committed: true },
      ],
      commitsAhead: 2,
      commitsBehind: 0,
      hasRemoteBranch: true,
      unpushedCommits: 0,
      isMergedLocally: false,
      lastCommitSha: "8c2d94e",
      lastCommitMessage: "docs: 更新快捷键与无障碍说明",
      lastActivityAt: new Date(Date.now() - 18 * 60 * 1000).toISOString(),
      createdAt: new Date(Date.now() - 3 * 3600 * 1000).toISOString(),
      pr: {
        number: 42,
        url: "https://github.com/example/team-knowledge/pull/42",
        title: "更新桌面端快捷键与无障碍说明",
        state: "OPEN",
        mergeable: "MERGEABLE",
        reviewDecision: "APPROVED",
        headRefName: "task/1202-shortcuts-guide",
        baseRefName: "main",
        updatedAt: new Date(Date.now() - 18 * 60 * 1000).toISOString(),
      },
      stage: "pr_open",
      progressPercent: 74,
      get statusSummary() { return mockText("PR #42 已批准 · 无冲突 · 等待合并"); },
      steps: [
        { key: "created", get label() { return mockText("已创建"); }, state: "done", get detail() { return mockText("已创建"); } },
        { key: "edited", get label() { return tr("已编辑"); }, state: "done", get detail() { return tr("已编辑"); } },
        { key: "pr", get label() { return mockText("已创建 PR"); }, state: "active", get detail() { return mockText("PR #42 已批准"); } },
        { key: "merged", get label() { return tr("已合并"); }, state: "pending", get detail() { return mockText("待合并"); } },
        { key: "cleanable", get label() { return tr("可清理"); }, state: "pending", get detail() { return mockText("合并后可清理"); } },
      ],
      canCleanSafely: false,
      get cleanBlockReason() { return mockText("PR #42 仍在审核中，尚未合并"); },
    },
    {
      id: "wt-ext-conflict-pr",
      title: "claude/architecture-diagram-v2",
      note: "",
      owner: "external",
      worktreePath: "/tmp/claude-arch-diagram-v2",
      branch: "claude/architecture-diagram-v2",
      baseBranch: "main",
      isManaged: false,
      isDirty: false,
      isDetached: false,
      isLocked: false,
      isPrunable: false,
      uncommittedCount: 0,
      committedFileCount: 1,
      changedFiles: [{ path: "设计稿/架构示意图.svg", status: "modified", committed: true }],
      commitsAhead: 3,
      commitsBehind: 2,
      hasRemoteBranch: true,
      unpushedCommits: 0,
      isMergedLocally: false,
      lastCommitSha: "5f09ab1",
      lastCommitMessage: "docs: refresh architecture diagram svg",
      lastActivityAt: new Date(Date.now() - 35 * 60 * 1000).toISOString(),
      pr: {
        number: 41,
        url: "https://github.com/example/team-knowledge/pull/41",
        title: "docs: refresh architecture diagram svg",
        state: "OPEN",
        mergeable: "CONFLICTING",
        headRefName: "claude/architecture-diagram-v2",
        baseRefName: "main",
        updatedAt: new Date(Date.now() - 35 * 60 * 1000).toISOString(),
      },
      stage: "pr_open",
      progressPercent: 65,
      get statusSummary() { return mockText("PR #41 存在冲突 · 等待合并"); },
      steps: [
        { key: "created", get label() { return mockText("已创建"); }, state: "done", get detail() { return mockText("已创建"); } },
        { key: "edited", get label() { return tr("已编辑"); }, state: "done", get detail() { return tr("已编辑"); } },
        { key: "pr", get label() { return mockText("已创建 PR"); }, state: "warning", get detail() { return mockText("PR #41 存在冲突"); } },
        { key: "merged", get label() { return tr("已合并"); }, state: "pending", get detail() { return mockText("待合并"); } },
        { key: "cleanable", get label() { return tr("可清理"); }, state: "pending", get detail() { return mockText("合并后可清理"); } },
      ],
      canCleanSafely: false,
      get cleanBlockReason() { return mockText("PR #41 仍在审核中，尚未合并"); },
      get warnings() { return [mockText("请先解决 PR 冲突，再执行合并"), mockText("落后 main 分支 2 个提交")]; },
    },
    {
      id: "task-merged-dirty",
      title: "补充发布回滚预案",
      note: "合并后又临时记了几条排查笔记",
      owner: "user",
      worktreePath: "/.iris/worktrees/demo/task-rollback-plan",
      branch: "task/1128-rollback-plan",
      baseBranch: "main",
      isManaged: true,
      isDirty: true,
      isDetached: false,
      isLocked: false,
      isPrunable: false,
      uncommittedCount: 1,
      committedFileCount: 1,
      changedFiles: [{ path: "团队笔记/每周同步纪要.md", status: "modified", committed: false }],
      commitsAhead: 0,
      commitsBehind: 1,
      hasRemoteBranch: true,
      unpushedCommits: 0,
      isMergedLocally: true,
      lastCommitSha: "91ac02e",
      lastCommitMessage: "docs: 补充发布回滚预案",
      lastActivityAt: new Date(Date.now() - 95 * 60 * 1000).toISOString(),
      createdAt: new Date(Date.now() - 24 * 3600 * 1000).toISOString(),
      pr: {
        number: 35,
        url: "https://github.com/example/team-knowledge/pull/35",
        title: "补充发布回滚预案",
        state: "MERGED",
        mergeable: "UNKNOWN",
        headRefName: "task/1128-rollback-plan",
        baseRefName: "main",
        mergedAt: new Date(Date.now() - 5 * 3600 * 1000).toISOString(),
      },
      stage: "merged",
      progressPercent: 85,
      get statusSummary() { return mockText("PR #35 已合并 · 1 项未提交变更"); },
      steps: [
        { key: "created", get label() { return mockText("已创建"); }, state: "done", get detail() { return mockText("已创建"); } },
        { key: "edited", get label() { return tr("已编辑"); }, state: "done", get detail() { return mockText("已完成编辑"); } },
        { key: "pr", get label() { return mockText("已创建 PR"); }, state: "done", detail: "PR #35" },
        { key: "merged", get label() { return tr("已合并"); }, state: "done", get detail() { return mockText("PR #35 已合并"); } },
        { key: "cleanable", get label() { return tr("可清理"); }, state: "warning", get detail() { return mockText("存在未提交变更"); } },
      ],
      canCleanSafely: false,
      get cleanBlockReason() { return mockText("工作区有 1 项未提交变更，请在清理前确认是否保留"); },
      get warnings() { return [mockText("工作区有 1 项未提交变更，请在清理前确认是否保留")]; },
    },
    {
      id: "wt-prunable-old",
      title: "experiment/search-v1",
      note: "",
      owner: "external",
      worktreePath: "/tmp/removed-search-v1-wt",
      branch: "experiment/search-v1",
      baseBranch: "main",
      isManaged: false,
      isDirty: false,
      isDetached: false,
      isLocked: false,
      isPrunable: true,
      uncommittedCount: 0,
      committedFileCount: 0,
      changedFiles: [],
      commitsAhead: 0,
      commitsBehind: 0,
      hasRemoteBranch: false,
      unpushedCommits: 0,
      isMergedLocally: false,
      lastActivityAt: new Date(Date.now() - 3 * 24 * 3600 * 1000).toISOString(),
      stage: "cleanable",
      progressPercent: 100,
      get statusSummary() { return mockText("目录已失效 · 可移除记录"); },
      steps: [
        { key: "created", get label() { return mockText("已创建"); }, state: "done", get detail() { return mockText("已创建"); } },
        { key: "edited", get label() { return tr("已编辑"); }, state: "skipped", get detail() { return mockText("目录不存在"); } },
        { key: "pr", get label() { return mockText("已创建 PR"); }, state: "skipped", get detail() { return mockText("无关联 PR"); } },
        { key: "merged", get label() { return tr("已合并"); }, state: "skipped", get detail() { return mockText("已失效"); } },
        { key: "cleanable", get label() { return tr("可清理"); }, state: "active", get detail() { return mockText("可移除记录"); } },
      ],
      canCleanSafely: true,
      get cleanReason() { return mockText("工作树目录已不存在，可移除对应的 Git 记录"); },
    },
  ];

  // ListTasks also exposes every live worktree in the desktop app.
  for (const item of extraMockStatuses) {
    if (item.isPrunable) continue;
    filesByRoot[item.worktreePath] = { ...baseFiles };
    tasks.push({
      ...item,
      status: item.stage === "pr_open" ? "submitted" : item.isMergedLocally ? "merged" : "draft",
      createdAt: item.createdAt ?? "",
      updatedAt: item.lastActivityAt ?? "",
    });
  }

  const repoInfo: RepoInfo = {
    path: mainRoot,
    name: "团队产品知识库",
    repoHash: "demo1234",
    isGitRepo: true,
    defaultBranch: "main",
    remoteUrl: "https://github.com/example/team-knowledge.git",
    hasRemote: true,
    mainDirty: false,
    lastSync: {
      failed: false,
      fetched: true,
      updated: false,
      mainDirty: false,
      get message() { return tr("已是最新版本"); },
      syncedAt: new Date().toISOString(),
    },
  };

  let plainRepoInfo: RepoInfo = {
    path: plainRoot,
    name: "本地灵感笔记",
    repoHash: "plain5678",
    isGitRepo: false,
    defaultBranch: "",
    remoteUrl: "",
    hasRemote: false,
    mainDirty: false,
    lastSync: {
      failed: false,
      fetched: false,
      updated: false,
      mainDirty: false,
      get message() { return mockText("本地文件夹（未初始化 Git）"); },
      syncedAt: new Date().toISOString(),
    },
  };

  let plainTasks: TaskInfo[] = [];

  const now = Date.now();
  const mockSessions: AgentSession[] = [
    {
      key: "claude:6c914674-92a1-4000-92e4-4742479fa470",
      agent: "claude",
      sessionId: "6c914674-92a1-4000-92e4-4742479fa470",
      title: "同步整理本周竞品与周报",
      preview: "帮我把本周竞品动态汇总到每周同步纪要里",
      cwd: extRoot,
      hasWorktree: true,
      worktreePath: extRoot,
      branch: "agent/weekly-summary",
      taskId: "wt-ext-1",
      status: "idle",
      updatedAt: new Date(now - 6 * 60 * 1000).toISOString(),
    },
    {
      key: "agy:9cb4cf4c-6e6c-4ddc-a200-a77bc70d18cf",
      agent: "agy",
      sessionId: "9cb4cf4c-6e6c-4ddc-a200-a77bc70d18cf",
      title: "补充 Q4 产品路线图与多格式验收",
      preview: "给产品路线图补充 Phase 1 多格式渲染验收小节",
      cwd: task1Root,
      hasWorktree: true,
      worktreePath: task1Root,
      branch: "task/1130-roadmap",
      taskId: "task-roadmap",
      status: "idle",
      updatedAt: new Date(now - 24 * 60 * 1000).toISOString(),
    },
    {
      key: "codex:01a22b92-3a48-7513-aaa3-233c569ae9ff",
      agent: "codex",
      sessionId: "01a22b92-3a48-7513-aaa3-233c569ae9ff",
      title: "检查路线图合并冲突与双链",
      preview: "检查分支与主分支之间的双链是否完整",
      cwd: task1Root,
      hasWorktree: true,
      worktreePath: task1Root,
      branch: "task/1130-roadmap",
      taskId: "task-roadmap",
      status: "idle",
      updatedAt: new Date(now - 2 * 60 * 60 * 1000).toISOString(),
    },
    {
      key: "agy:7a1609c0-0fb8-4d67-a0e2-e90170d6ebb1",
      agent: "agy",
      sessionId: "7a1609c0-0fb8-4d67-a0e2-e90170d6ebb1",
      title: "知识库结构梳理（主目录）",
      preview: "快速梳理 README 与目录结构",
      cwd: mainRoot,
      hasWorktree: false,
      worktreePath: "",
      branch: "main",
      taskId: "",
      status: "idle",
      updatedAt: new Date(now - 5 * 60 * 60 * 1000).toISOString(),
    },
  ];

  const mockSessionMessages: Record<string, SessionMessage[]> = {
    "claude:6c914674-92a1-4000-92e4-4742479fa470": [
      {
        id: "m1",
        role: "user",
        content: "帮我在独立 worktree 里把本周竞品动态汇总到 `团队笔记/每周同步纪要.md`。",
        timestamp: new Date(now - 12 * 60 * 1000).toISOString(),
      },
      {
        id: "m2",
        role: "assistant",
        content: `已在分支 \`agent/weekly-summary\` 对应的隔离 worktree 中更新 \`团队笔记/每周同步纪要.md\`，核心改动如下：

### 本周竞品与周报摘要

- **多格式阅读体验**：补充了 PDF / HTML / CSV 渲染验收记录
- **双链校验**：已核对 [[产品路线图]] 与 [[人机协作规范]]，引用均有效
- [x] 整理本周竞品动态并落盘至隔离分支

| 维度 | 现状 | 下一步 |
| --- | --- | --- |
| 排版渲染 | 已支持 GFM 表格与代码块 | 补充导出校验 |
| 协作冲突 | 零语义冲突 | 随时可发起审核 |

> 如需调整小节顺序或补充数据指标，直接回复即可继续在本 Worktree 内修改。`,
        timestamp: new Date(now - 6 * 60 * 1000).toISOString(),
      },
    ],
    "agy:9cb4cf4c-6e6c-4ddc-a200-a77bc70d18cf": [
      {
        id: "m3",
        role: "user",
        content: "请帮我给 `项目规划/产品路线图.md` 补充一段多格式渲染验收说明。",
        timestamp: new Date(now - 28 * 60 * 1000).toISOString(),
      },
      {
        id: "m4",
        role: "assistant",
        content:
          "已在当前草稿 worktree（`task/1130-roadmap`）的 `项目规划/产品路线图.md` 末尾新增「补充：多格式渲染验收」小节，保留了全部原有双链与清单格式。",
        timestamp: new Date(now - 24 * 60 * 1000).toISOString(),
      },
    ],
    "codex:01a22b92-3a48-7513-aaa3-233c569ae9ff": [
      {
        id: "m5",
        role: "user",
        content: "检查一下 `task/1130-roadmap` 和 `main` 有没有语义冲突？",
        timestamp: new Date(now - 125 * 60 * 1000).toISOString(),
      },
      {
        id: "m6",
        role: "assistant",
        content: "已检查差异：仅新增了末尾小节，与主分支无任何语义冲突，双链 `[[README]]` 均有效。",
        timestamp: new Date(now - 120 * 60 * 1000).toISOString(),
      },
    ],
    "agy:7a1609c0-0fb8-4d67-a0e2-e90170d6ebb1": [
      {
        id: "m7",
        role: "user",
        content: "帮我看一下这个知识库的目录结构有哪些核心文档？",
        timestamp: new Date(now - 310 * 60 * 1000).toISOString(),
      },
      {
        id: "m8",
        role: "assistant",
        content: "当前知识库包含 `README.md`、`项目规划/`（路线图与排期表）、`团队笔记/`（协作规范与周报）以及多格式演示目录。",
        timestamp: new Date(now - 300 * 60 * 1000).toISOString(),
      },
    ],
  };

  const envStatus: EnvStatus = {
    git: { available: true, path: "/usr/bin/git", version: "git 2.54.0" },
    gh: { available: true, path: "/opt/homebrew/bin/gh", version: "gh 2.67.0" },
    ghAuth: true,
    ghUser: "demo",
  };
  const providerStatus = {
    agy: { available: true, path: "/Users/demo/.local/bin/agy", version: "agy 2.0" },
    claude: { available: true, path: "/Users/demo/.bun/bin/claude", version: "claude 1.0" },
    codex: { available: true, path: "/usr/local/bin/codex", version: "codex 0.5" },
    gemini: { available: false, path: "", version: "" },
  };

  const dirsByRoot: Record<string, Set<string>> = {};

  const buildTree = (rootDir: string): FileNode[] => {
    const map = filesByRoot[rootDir] ?? filesByRoot[mainRoot] ?? {};
    const extraDirs = dirsByRoot[rootDir];
    interface DirBucket {
      dirs: Map<string, DirBucket>;
      files: FileNode[];
      name: string;
      path: string;
    }
    const rootBucket: DirBucket = { dirs: new Map(), files: [], name: "", path: "" };

    const ensureDir = (dirParts: string[]): DirBucket => {
      let cur = rootBucket;
      for (let i = 0; i < dirParts.length; i++) {
        const seg = dirParts[i]!;
        const dirPath = dirParts.slice(0, i + 1).join("/");
        let next = cur.dirs.get(seg);
        if (!next) {
          next = { dirs: new Map(), files: [], name: seg, path: dirPath };
          cur.dirs.set(seg, next);
        }
        cur = next;
      }
      return cur;
    };

    if (extraDirs) {
      for (const d of extraDirs) {
        ensureDir(d.split("/").filter(Boolean));
      }
    }

    for (const rel of Object.keys(map).sort()) {
      const parts = rel.split("/").filter(Boolean);
      if (parts.length === 0) continue;
      const cur = ensureDir(parts.slice(0, -1));
      const fileName = parts[parts.length - 1]!;
      const { kind, ext } = classifyPreviewFile(fileName);
      cur.files.push({
        name: fileName,
        path: rel,
        isDir: false,
        isMd: kind === "markdown",
        ext,
        kind,
      });
    }

    const toNodes = (bucket: DirBucket): FileNode[] => {
      const dirNodes = [...bucket.dirs.values()]
        .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()))
        .map<FileNode>((d) => ({
          name: d.name,
          path: d.path,
          isDir: true,
          isMd: false,
          children: toNodes(d),
        }));
      const fileNodes = [...bucket.files].sort((a, b) =>
        a.name.toLowerCase().localeCompare(b.name.toLowerCase())
      );
      return [...dirNodes, ...fileNodes];
    };

    return toNodes(rootBucket);
  };

  const PREVIEW_RECENT_KEY = "iris:preview-recent-repos:v1";
  const defaultRecentRepos: RecentRepo[] = [
    { path: mainRoot, name: "团队产品知识库", openedAt: new Date().toISOString() },
    { path: plainRoot, name: "本地灵感笔记", openedAt: new Date().toISOString() },
  ];

  const loadPreviewRecentRepos = (): RecentRepo[] => {
    try {
      const raw = window.localStorage.getItem(PREVIEW_RECENT_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return parsed as RecentRepo[];
      }
    } catch {
      // Ignore storage errors
    }
    return [...defaultRecentRepos];
  };

  let previewRecentRepos: RecentRepo[] = loadPreviewRecentRepos();

  const touchPreviewRecentRepo = (info: RepoInfo) => {
    const entry: RecentRepo = {
      path: info.path,
      name: info.name,
      openedAt: new Date().toISOString(),
    };
    previewRecentRepos = [
      entry,
      ...previewRecentRepos.filter((r) => r.path !== info.path),
    ].slice(0, 8);
    try {
      window.localStorage.setItem(PREVIEW_RECENT_KEY, JSON.stringify(previewRecentRepos));
    } catch {
      // Ignore storage errors
    }
  };

  // ---- External sources (Notion) mock: connect / search / subtree preview ----
  const notionDisconnected = (): AuthInfo => ({ provider: "notion", state: "disconnected" });
  let mockNotion: AuthInfo = notionDisconnected();
  let mockAuthWait: { timer: number; reject: (e: Error) => void } | null = null;
  const sleep = (ms: number) => new Promise((r) => window.setTimeout(r, ms));
  const notionInfo = (method: "mcp-oauth" | "rest-token"): AuthInfo => ({
    provider: "notion",
    state: "connected",
    method,
    workspaceName: mockText("Acme 产品团队"),
    accountLabel: method === "mcp-oauth" ? "Morgan" : "Iris Importer",
    backend: "file",
    features: {
      semanticSearch: method === "mcp-oauth",
      searchSnippets: method === "mcp-oauth",
      breadcrumbs: method === "mcp-oauth",
      fetchMarkdown: method === "mcp-oauth",
      workspaceWide: method === "mcp-oauth",
      remoteRevocation: method === "mcp-oauth",
      workspaceIdentity: true,
    },
  });
  const daysAgo = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString();
  const nid = (n: number) => n.toString(16).padStart(32, "0");
  const notionResults = (): RemoteItem[] => {
    const rest = mockNotion.method === "rest-token";
    const item = (n: number, key: Parameters<typeof mockText>[0], kind: string, edited: string, path: string[], snippet: Parameters<typeof mockText>[0] | ""): RemoteItem => ({
      id: nid(n),
      kind,
      title: mockText(key),
      url: n % 2 ? `https://app.notion.com/p/${nid(n)}?pvs=204` : `https://www.notion.so/${nid(n)}`,
      path: rest ? undefined : path,
      snippet: rest || !snippet ? undefined : mockText(snippet),
      editedAt: edited,
    });
    return [
      item(1, "产品设计总纲", "page", daysAgo(0.1), [mockText("Acme 产品团队")], "…产品设计总纲汇总了背景、需求与交互约定…"),
      item(2, "Q3 路线图", "page", daysAgo(2), [mockText("Acme 产品团队"), mockText("规划")], "…Q3 路线图聚焦外部数据源与 AI 协作…"),
      item(3, "上线追踪", "database", daysAgo(5), [mockText("Acme 产品团队"), mockText("规划")], ""),
      item(4, "团队手册", "page", daysAgo(30), [mockText("Acme 产品团队")], "…新成员入职请先阅读团队手册…"),
    ];
  };
  // ---- Notion sidebar mirror: cached tree, lazy expansion, read-only pages, sync events ----
  type MockNode = { key: Parameters<typeof mockText>[0]; kind?: "page" | "database"; children?: number[]; inaccessible?: boolean };
  const mockTreeDef: Record<number, MockNode> = {
    1: { key: "产品设计总纲", children: [11, 12, 13, 14] },
    11: { key: "背景调研", children: [111, 112] },
    111: { key: "用户访谈记录", children: [] },
    112: { key: "竞品分析", children: [] },
    12: { key: "需求规格", children: [121] },
    121: { key: "交互细节", children: [] },
    13: { key: "上线追踪", kind: "database", children: [131, 132, 133] },
    131: { key: "侧边栏树", children: [] },
    132: { key: "后台同步", children: [] },
    133: { key: "挂载选择器", children: [] },
    14: { key: "私人笔记", inaccessible: true },
    2: { key: "Q3 路线图", children: [21, 22] },
    21: { key: "里程碑", children: [] },
    22: { key: "风险清单", children: [] },
    4: { key: "团队手册", children: [] },
    3: { key: "任务看板", kind: "database", children: [31, 32, 33, 34] },
    31: { key: "整理用户访谈", children: [] },
    32: { key: "准备评审材料", children: [] },
    33: { key: "更新上线说明", children: [] },
    34: { key: "复盘会议", children: [] },
  };
  const mockMountFor = (n: number, parentTitle?: string): NotionMount => ({
    id: nid(n),
    kind: mockTreeDef[n]!.kind ?? "page",
    title: mockText(mockTreeDef[n]!.key),
    url: `https://www.notion.so/${nid(n)}`,
    parentTitle,
  });
  let mockMounts: NotionMount[] = [];
  const mockParentOf = (n: number) => Number(Object.entries(mockTreeDef).find(([, d]) => d.children?.includes(n))?.[0] ?? 0);
  let mockSidebarScope = 0;
  let mockSyncing = false;
  let mockLastSynced = "";
  const mockLoaded = new Set<number>();
  const mockCached = new Set<number>();
  const mockSyncedAt = new Map<number, string>();
  const numOf = (id: string) => Number.parseInt(id, 16);
  const resetMockMirror = (connected: boolean) => {
    mockSidebarScope++;
    mockSyncing = false;
    mockLoaded.clear();
    mockCached.clear();
    mockSyncedAt.clear();
    mockLastSynced = connected ? new Date(Date.now() - 4 * 60_000).toISOString() : "";
    // A fresh connection starts with nothing mounted (the picker guides the user).
    mockMounts = [];
  };
  // The preview opens on an already set-up workspace: a page, a whole
  // database and one entry of another database mounted.
  const seedMockMounts = () => {
    mockMounts = [mockMountFor(1), mockMountFor(13), mockMountFor(32, mockText("任务看板"))];
    for (const n of [1, 11]) mockLoaded.add(n);
    for (const n of [1, 11, 111]) mockCached.add(n);
  };
  const mockNode = (n: number): NotionNode => {
    const def = mockTreeDef[n]!;
    const loaded = mockLoaded.has(n);
    const parent = Object.entries(mockTreeDef).find(([, d]) => d.children?.includes(n))?.[0];
    return {
      id: nid(n),
      title: mockText(def.key),
      kind: def.kind ?? "page",
      parentId: parent ? nid(Number(parent)) : undefined,
      url: n % 2 ? `https://app.notion.com/p/${nid(n)}` : `https://www.notion.so/${nid(n)}`,
      lastEditedAt: daysAgo(n % 7),
      hasChildren: !def.inaccessible && (!loaded || (def.children?.length ?? 0) > 0),
      childrenLoaded: loaded,
      childIds: loaded ? def.children?.map(nid) : undefined,
      cached: def.kind !== "database" && mockCached.has(n),
      syncedAt: mockSyncedAt.get(n) ?? mockLastSynced,
      inaccessible: def.inaccessible,
    };
  };
  const mockSidebar = (): NotionSidebarState => {
    const connected = mockNotion.state === "connected";
    const nodes: Record<string, NotionNode> = {};
    // Only what is mounted (and what was loaded below it) is in the tree.
    const add = (n: number) => {
      if (nodes[nid(n)] || !mockTreeDef[n]) return;
      nodes[nid(n)] = mockNode(n);
      if (mockLoaded.has(n)) for (const c of mockTreeDef[n]!.children ?? []) add(c);
    };
    if (connected) for (const m of mockMounts) add(numOf(m.id));
    return {
      connected,
      scopeKey: connected ? `mock-${mockNotion.method}-${mockSidebarScope}` : undefined,
      needsReauth: mockNotion.state === "reauth-required",
      method: mockNotion.method,
      workspaceName: connected ? mockNotion.workspaceName : undefined,
      accountLabel: connected ? mockNotion.accountLabel : undefined,
      syncing: mockSyncing,
      lastSyncedAt: connected ? mockLastSynced || undefined : undefined,
      rootsLoaded: connected,
      mounts: connected ? [...mockMounts] : [],
      rootIds: connected
        ? mockMounts
            .filter((m) => !mockMounts.some((o) => o.id === nid(mockParentOf(numOf(m.id))) && mockLoaded.has(mockParentOf(numOf(m.id)))))
            .map((m) => m.id)
        : [],
      nodes,
      intervalMinutes: 15,
    };
  };
  const emitNotion = (kind: string) => {
    const state = mockSidebar();
    emit("notion:sync", { kind, scopeKey: state.scopeKey, state });
  };
  const mockPageBody = (n: number): string => {
    const en = getLocale() === "en";
    const def = mockTreeDef[n]!;
    const kids = (def.children ?? []).map((c) => `- [${mockText(mockTreeDef[c]!.key)}](https://www.notion.so/${nid(c)})`).join("\n");
    const intro = en
      ? "This page is a **read-only local copy** of Notion. Iris refreshes it in the background every 15 minutes; use *Refresh page* to fetch it now."
      : "这是 Notion 页面的**只读本地副本**。Iris 每 15 分钟在后台增量刷新一次；也可以点击「刷新页面」立即获取。";
    return [
      `# ${mockText(def.key)}`,
      "",
      intro,
      "",
      en ? "## Highlights" : "## 要点",
      "",
      en ? "- Lazily expanded sidebar tree\n- Cached outside every Git repository\n- [ ] Two-way sync (later)" : "- 侧边栏按需展开\n- 缓存在任何 Git 仓库之外\n- [ ] 双向同步（后续版本）",
      "",
      "> " + (en ? "Links between Notion pages open inside Iris." : "Notion 页面之间的链接会直接在 Iris 中打开。"),
      "",
      "| " + (en ? "Milestone | Owner | Status" : "里程碑 | 负责人 | 状态") + " |",
      "| --- | --- | --- |",
      en ? "| Sidebar tree | Morgan | Done |\n| Background sync | Ada | In progress |" : "| 侧边栏树 | Morgan | 已完成 |\n| 后台同步 | Ada | 进行中 |",
      "",
      "```ts\nconst page = await AppService.readNotionPage(id, false);\n```",
      ...(kids ? ["", en ? "## Subpages" : "## 子页面", "", kids] : []),
    ].join("\n");
  };
  resetMockMirror(false);

  (globalThis as any).__irisMockNotion = (state: "disconnected" | "mcp-oauth" | "rest-token" | "reauth-required") => {
    mockNotion = state === "disconnected" ? notionDisconnected() : state === "reauth-required" ? { provider: "notion", state, method: "mcp-oauth" } : notionInfo(state);
    resetMockMirror(state !== "disconnected");
    emitNotion(state === "disconnected" ? "disconnected" : "updated");
  };
  // The preview starts connected so the sidebar shows a realistic workspace.
  mockNotion = notionInfo("mcp-oauth");
  resetMockMirror(true);
  seedMockMounts();

  let notionEnabled = false;
  let gdriveEnabled = false;
  let mockGDriveClient: GDriveOAuthClientStatus = {
    configured: true,
    source: "builtin",
    clientIdHint: "82910412….apps.googleusercontent.com",
  };
  let mockGDriveScope = 1;
  const gdriveDisconnected = (): AuthInfo => ({ provider: "gdrive", state: "disconnected" });
  const gdriveInfo = (method: "google-picker" | "google-oauth"): AuthInfo => ({
    provider: "gdrive",
    state: "connected",
    method,
    workspaceName: "Ada Lovelace",
    accountLabel: "ada@example.com",
    backend: "file",
    features: {
      pickerAuth: method === "google-picker",
      workspaceWide: method === "google-oauth",
      incrementalSync: true,
      fetchMarkdown: true,
      remoteRevocation: true,
      workspaceIdentity: true,
    },
  });
  let mockGDrive: AuthInfo = gdriveInfo("google-picker");
  const mockGDriveCatalog: Array<{
    id: string;
    kind: "folder" | "doc" | "sheet" | "slide" | "file";
    mimeType: string;
    title: string;
    url: string;
    content?: string;
    renderMode: GDriveFile["renderMode"];
    extension?: string;
    note?: string;
  }> = [
    {
      id: "1GDriveDoc_Roadmap_01",
      kind: "doc",
      mimeType: "application/vnd.google-apps.document",
      title: "2026 Q4 Product Roadmap",
      url: "https://docs.google.com/document/d/1GDriveDoc_Roadmap_01/edit",
      renderMode: "markdown",
      extension: ".md",
      content: "# 2026 Q4 Product Roadmap\n\nThis Google Doc is cached locally as **clean read-only Markdown** and refreshed incrementally every 15 minutes via the Drive Changes API.\n\n## Milestones\n\n- Desktop OnePick zero-config sign-in (`drive.file`)\n- Multi-format viewer (Docs, Sheets CSV, Slides PDF)\n- Global `⌘K` search & one-click import into a Git draft\n",
    },
    {
      id: "1GDriveSheet_Metrics_02",
      kind: "sheet",
      mimeType: "application/vnd.google-apps.spreadsheet",
      title: "Weekly Active Users",
      url: "https://docs.google.com/spreadsheets/d/1GDriveSheet_Metrics_02/edit",
      renderMode: "csv",
      extension: ".csv",
      note: mockText("当前展示首个工作表；完整多工作表请在 Google Sheets 中查看"),
      content: "Week,Active Users,Retention\nW48,1420,64%\nW49,1680,67%\nW50,1950,71%\n",
    },
    {
      id: "1GDriveFile_Spec_03",
      kind: "file",
      mimeType: "application/json",
      title: "drive-sync-config.json",
      url: "https://drive.google.com/file/d/1GDriveFile_Spec_03/view",
      renderMode: "code",
      extension: ".json",
      content: '{\n  "syncIntervalMinutes": 15,\n  "maxBlobCacheMB": 200,\n  "mode": "google-picker"\n}\n',
    },
  ];
  let mockGDriveMounts: GDriveMount[] = mockGDriveCatalog.slice(0, 2).map((it) => ({
    id: it.id,
    kind: it.kind,
    mimeType: it.mimeType,
    title: it.title,
    url: it.url,
  }));
  let mockGDriveSyncing = false;
  let mockGDriveLastSynced = new Date(Date.now() - 4 * 60_000).toISOString();
  const mockGDriveSidebar = (): GDriveSidebarState => {
    const connected = mockGDrive.state === "connected";
    const nodes: Record<string, GDriveNode> = {};
    if (connected) {
      for (const m of mockGDriveMounts) {
        const cat = mockGDriveCatalog.find((c) => c.id === m.id);
        nodes[m.id] = {
          id: m.id,
          title: cat?.title ?? m.title ?? "Untitled",
          kind: m.kind,
          mimeType: m.mimeType,
          url: m.url,
          hasChildren: m.kind === "folder",
          childrenLoaded: m.kind !== "folder",
          cached: m.kind !== "folder",
          syncedAt: mockGDriveLastSynced,
        };
      }
    }
    return {
      connected,
      scopeKey: connected ? `mock-gdrive-${mockGDriveScope}` : undefined,
      needsReauth: mockGDrive.state === "reauth-required",
      method: mockGDrive.method,
      pickerOnly: mockGDrive.method !== "google-oauth",
      workspaceName: connected ? mockGDrive.workspaceName : undefined,
      accountLabel: connected ? mockGDrive.accountLabel : undefined,
      syncing: mockGDriveSyncing,
      lastSyncedAt: connected ? mockGDriveLastSynced : undefined,
      mounts: connected ? [...mockGDriveMounts] : [],
      rootsLoaded: connected,
      rootIds: connected ? mockGDriveMounts.map((m) => m.id) : [],
      nodes,
      intervalMinutes: 15,
    };
  };
  const emitGDrive = (kind: string) => {
    const state = mockGDriveSidebar();
    emit("gdrive:sync", { kind, scopeKey: state.scopeKey, state });
  };

  // A short made-up history: the same commits for every file, newest first.
  const historyFile = "项目规划/产品路线图.md";
  const mockCommits: Commit[] = [
    { subject: "整理 Q4 目标与里程碑", body: "合并评审意见：\n- 明确离线索引的范围\n- 补充多格式渲染验收项", author: "林夏", hours: 3, unshared: true },
    { subject: "Merge pull request #41 from team/roadmap-review", author: "Chen Wei", hours: 28, isMerge: true },
    { subject: "补充里程碑检查清单", author: "Chen Wei", hours: 30, tags: ["v1.2"] },
    { subject: "重命名路线图并归入项目规划", author: "林夏", hours: 24 * 40, status: "renamed", oldPath: "路线图.md" },
    { subject: "初始化 Iris 知识库", author: "林夏", hours: 24 * 420, status: "added", path: "路线图.md" },
  ].map(({ hours, ...c }, i) => {
    const sha = (i + 1).toString(16).repeat(40);
    const date = new Date(Date.now() - hours * 3_600_000).toISOString();
    return { sha, shortSha: sha.slice(0, 7), date, body: "", isMerge: false, tags: [], unshared: false, ...c };
  });

  const handlers: Record<string, (...args: any[]) => any> = {
    "AppService.GetRepoHistory": (_root: string, _base: string, limit: number): CommitPage => ({
      commits: mockCommits.slice(0, limit).map(({ path: _path, oldPath: _old, status: _status, ...c }) => c),
      hasMore: mockCommits.length > limit,
      uncommitted: false,
    }),
    "AppService.GetFileHistory": (rootDir: string, relPath: string, _base: string, limit: number): CommitPage => ({
      commits: mockCommits.filter((c) => !c.isMerge).slice(0, limit).map((c) => ({ path: relPath, status: "modified", ...c })),
      hasMore: false,
      uncommitted: filesByRoot[rootDir]?.[relPath] !== baseFiles[relPath],
    }),
    "AppService.GetLineHistory": (_root: string, _path: string, startLine: number, _end: number, _limit: number): LineHistory => ({
      commits: [mockCommits[0]!, mockCommits[2]!].map((commit, i) => ({
        commit,
        diff: `diff --git a/${historyFile} b/${historyFile}\n--- a/${historyFile}\n+++ b/${historyFile}\n@@ -${startLine},1 +${startLine},1 @@\n-第 ${2 - i} 版的内容\n+第 ${3 - i} 版的内容，补充说明`,
      })),
      hasMore: false,
      uncommitted: false,
      tracked: true,
    }),
    "AppService.GetCommitDetail": (_root: string, sha: string): CommitDetail => ({
      commit: mockCommits.find((c) => c.sha === sha) ?? mockCommits[0]!,
      files: [
        { path: historyFile, status: "modified", additions: 9, deletions: 3, binary: false },
        { path: "团队笔记/发布检查清单.md", status: "added", additions: 6, deletions: 0, binary: false },
      ],
    }),
    "AppService.GetCommitDiff": (_root: string, _sha: string, relPath: string): CommitDiff => ({
      diff: handlers["AppService.GetTaskDiff"]!("", "", relPath === "团队笔记/发布检查清单.md" ? relPath : historyFile),
      truncated: false,
    }),
    "AppService.GetSourceAuthStatus": async (provider: string) => {
      await sleep(180);
      if (provider === "gdrive") return { ...mockGDrive };
      return { ...mockNotion };
    },
    "AppService.ConnectSource": async (provider: string, mode: string, token: string) => {
      if (provider === "gdrive") {
        await new Promise<void>((resolve, reject) => {
          mockAuthWait = { timer: window.setTimeout(resolve, 1200), reject };
        }).finally(() => {
          mockAuthWait = null;
        });
        mockGDrive = gdriveInfo(mode === "google-oauth" ? "google-oauth" : "google-picker");
        mockGDriveScope++;
        window.setTimeout(() => emitGDrive("updated"), 0);
        return { ...mockGDrive };
      }
      if (mode === "rest-token") {
        await sleep(700);
        if (!/^(ntn|secret)_[A-Za-z0-9]{20,}$/.test(token.trim())) throw new Error(mockText("Token 格式无效：应以 ntn_ 或 secret_ 开头"));
        if (/bad/i.test(token)) throw new Error(mockText("Notion 拒绝了该 Token，请检查后重试"));
        mockNotion = notionInfo("rest-token");
        resetMockMirror(true);
        window.setTimeout(() => emitNotion("updated"), 0);
        return { ...mockNotion };
      }
      // Simulated browser sign-in; CancelSourceAuth rejects it.
      await new Promise<void>((resolve, reject) => {
        mockAuthWait = { timer: window.setTimeout(resolve, 2200), reject };
      }).finally(() => {
        mockAuthWait = null;
      });
      mockNotion = notionInfo("mcp-oauth");
      resetMockMirror(true);
      window.setTimeout(() => emitNotion("updated"), 0);
      return { ...mockNotion };
    },
    "AppService.CancelSourceAuth": () => {
      if (!mockAuthWait) return false;
      window.clearTimeout(mockAuthWait.timer);
      mockAuthWait.reject(new Error(mockText("已取消连接")));
      return true;
    },
    "AppService.DisconnectSource": async (provider: string) => {
      await sleep(300);
      if (provider === "gdrive") {
        mockGDrive = gdriveDisconnected();
        mockGDriveScope++;
        emitGDrive("disconnected");
        return { localCleared: true, remoteRevoked: true };
      }
      const wasRest = mockNotion.method === "rest-token";
      mockNotion = notionDisconnected();
      resetMockMirror(false);
      emitNotion("disconnected");
      return wasRest
        ? { localCleared: true, remoteRevoked: false, remoteDetail: mockText("Internal Integration Token 无法远程撤销。如需彻底停用，请在 Notion 集成设置中重新生成或删除该 Token。") }
        : { localCleared: true, remoteRevoked: true };
    },
    "AppService.GetGDriveOAuthClientStatus": async (): Promise<GDriveOAuthClientStatus> => ({ ...mockGDriveClient }),
    "AppService.ConfigureGDriveOAuthClient": async (rawJSON: string): Promise<GDriveOAuthClientStatus> => {
      if (!rawJSON.includes("client_id")) throw new Error("Invalid OAuth JSON");
      mockGDriveClient = { configured: true, source: "custom", clientIdHint: "custom01….apps.googleusercontent.com" };
      return { ...mockGDriveClient };
    },
    "AppService.ClearGDriveOAuthClient": async (): Promise<GDriveOAuthClientStatus> => {
      mockGDriveClient = { configured: true, source: "builtin", clientIdHint: "82910412….apps.googleusercontent.com" };
      return { ...mockGDriveClient };
    },
    "AppService.PickGDriveFiles": async (): Promise<GDriveSidebarState> => {
      await sleep(600);
      for (const it of mockGDriveCatalog) {
        if (!mockGDriveMounts.some((m) => m.id === it.id)) {
          mockGDriveMounts = [...mockGDriveMounts, { id: it.id, kind: it.kind, mimeType: it.mimeType, title: it.title, url: it.url }];
          break;
        }
      }
      emitGDrive("updated");
      return mockGDriveSidebar();
    },
    "AppService.GetGDriveSidebarState": async (): Promise<GDriveSidebarState> => mockGDriveSidebar(),
    "AppService.ExpandGDriveFolder": async (): Promise<GDriveSidebarState> => mockGDriveSidebar(),
    "AppService.SetGDriveMounts": async (mounts: GDriveMount[]): Promise<GDriveSidebarState> => {
      mockGDriveMounts = [...mounts];
      emitGDrive("updated");
      return mockGDriveSidebar();
    },
    "AppService.BrowseGDrive": async (_scope: string, _parent: string, query: string, mimeFilter: string): Promise<GDriveBrowseItem[]> => {
      await sleep(220);
      const q = query.trim().toLowerCase();
      return mockGDriveCatalog
        .filter((it) => (!q || it.title.toLowerCase().includes(q)) && (!mimeFilter || it.kind === mimeFilter))
        .map((it) => ({ id: it.id, kind: it.kind, mimeType: it.mimeType, title: it.title, url: it.url }));
    },
    "AppService.ReadGDriveFile": async (id: string, forceRefresh: boolean): Promise<GDriveFile> => {
      await sleep(forceRefresh ? 350 : 120);
      const it = mockGDriveCatalog.find((c) => c.id === id);
      if (!it) throw new Error("Google Drive file not found");
      return {
        id: it.id,
        title: it.title,
        kind: it.kind,
        mimeType: it.mimeType,
        url: it.url,
        renderMode: it.renderMode,
        content: it.content,
        extension: it.extension,
        syncedAt: mockGDriveLastSynced,
        fromCache: !forceRefresh,
        note: it.note,
      };
    },
    "AppService.SyncGDriveNow": async (): Promise<GDriveSidebarState> => {
      mockGDriveSyncing = true;
      emitGDrive("started");
      await sleep(500);
      mockGDriveSyncing = false;
      mockGDriveLastSynced = new Date().toISOString();
      emitGDrive("finished");
      return mockGDriveSidebar();
    },
    "AppService.ImportGDriveToRepo": async (rootDir: string, req: GDriveImportRequest): Promise<GDriveImportResult> => {
      await sleep(300);
      const it = mockGDriveCatalog.find((c) => c.id === req.id);
      const title = it?.title ?? "Untitled";
      const ext = it?.extension ?? ".md";
      const rel = req.targetDir ? `${req.targetDir}/${title}${ext}` : `${title}${ext}`;
      const map = filesByRoot[rootDir] ?? baseFiles;
      map[rel] = it?.content ?? `# ${title}\n`;
      return {
        title,
        kind: it?.kind ?? "doc",
        mainPath: rel,
        files: [rel],
        assets: [],
        items: 1,
        imagesLocalized: 0,
        imagesFailed: 0,
        renamed: 0,
        overwritten: 0,
        skipped: [],
        warnings: [],
        truncated: false,
      };
    },
    "AppService.SearchRemoteSource": async (_provider: string, query: string): Promise<RemoteItem[]> => {
      await sleep(260 + Math.random() * 240);
      const q = query.trim().toLowerCase();
      if (q === "offline") throw new Error(mockText("无法连接 Notion，请检查网络后重试"));
      const all = notionResults();
      const hits = all.filter((r) => [r.title, r.snippet ?? "", ...(r.path ?? [])].some((t) => t.toLowerCase().includes(q)));
      return hits.length > 0 || q.length < 2 ? hits : all.slice(0, 2);
    },
    "AppService.BrowseNotion": async (query: string): Promise<RemoteItem[]> => {
      await sleep(320);
      const q = query.trim().toLowerCase();
      const items: RemoteItem[] = [1, 2, 4, 11, 12, 13, 3, 21, 32, 131].map((n) => {
        const parent = mockParentOf(n);
        return {
          id: nid(n),
          kind: mockTreeDef[n]!.kind ?? "page",
          title: mockText(mockTreeDef[n]!.key),
          url: `https://www.notion.so/${nid(n)}`,
          parentId: parent && mockTreeDef[parent]!.kind === "database" ? nid(parent) : undefined,
          path: parent && mockTreeDef[parent]!.kind !== "database" ? [mockText(mockTreeDef[parent]!.key)] : undefined,
        };
      });
      return q ? items.filter((it) => it.title.toLowerCase().includes(q)) : items;
    },
    "AppService.ListNotionDatabaseEntries": async (id: string): Promise<RemoteItem[]> => {
      await sleep(420);
      const def = mockTreeDef[numOf(id)];
      if (!def || def.kind !== "database") throw new Error(mockText("无法访问该页面：它可能已被删除，或未授权给当前连接"));
      return (def.children ?? []).map((c) => ({ id: nid(c), kind: "page", title: mockText(mockTreeDef[c]!.key), url: `https://www.notion.so/${nid(c)}`, parentId: id }));
    },
    "AppService.SetNotionMounts": async (mounts: NotionMount[]): Promise<NotionSidebarState> => {
      await sleep(200);
      mockMounts = mounts.filter((m) => mockTreeDef[numOf(m.id)]);
      emitNotion("updated");
      return mockSidebar();
    },
    "AppService.GetNotionSidebarState": async (): Promise<NotionSidebarState> => {
      await sleep(120);
      return mockSidebar();
    },
    "AppService.ExpandNotionNode": async (id: string): Promise<NotionSidebarState> => {
      const scope = mockSidebarScope;
      const n = numOf(id);
      if (!mockLoaded.has(n)) {
        await sleep(450);
        if (scope !== mockSidebarScope) throw new Error(mockText("Notion 连接已更换，请重试"));
        mockLoaded.add(n);
        mockCached.add(n);
        mockSyncedAt.set(n, new Date().toISOString());
        emitNotion("updated");
      }
      return mockSidebar();
    },
    "AppService.ReadNotionPage": async (id: string, forceRefresh: boolean): Promise<NotionPage> => {
      const n = numOf(id);
      const def = mockTreeDef[n];
      const fromCache = mockCached.has(n) && !forceRefresh;
      await sleep(fromCache ? 60 : 520);
      if (!def || def.inaccessible) throw new Error(mockText("无法访问该页面：它可能已被删除，或未授权给当前连接"));
      if (def.kind === "database") throw new Error(mockText("这是一个数据库，不是页面：请在侧栏中展开它查看其中的条目"));
      if (!fromCache) {
        mockCached.add(n);
        mockLoaded.add(n);
        mockSyncedAt.set(n, new Date().toISOString());
        emitNotion("updated");
      }
      const node = mockNode(n);
      return {
        id: node.id,
        title: node.title,
        kind: node.kind,
        url: node.url,
        markdown: mockPageBody(n),
        lastEditedAt: node.lastEditedAt,
        syncedAt: node.syncedAt,
        cachePath: `~/.iris/sources/notion/0f3c…/pages/${node.id}.md`,
        fromCache,
      };
    },
    "AppService.SyncNotionNow": async (): Promise<NotionSidebarState> => {
      if (mockNotion.state !== "connected") throw new Error(mockText("尚未连接 Notion"));
      if (!mockSyncing) {
        mockSyncing = true;
        emitNotion("started");
        await sleep(1100);
        mockSyncing = false;
        mockLastSynced = new Date().toISOString();
        emitNotion("finished");
      } else {
        while (mockSyncing) await sleep(100);
      }
      return mockSidebar();
    },
    "AppService.SetLocale": (language: Language) => {
      previewLanguage = language;
      updateLocale();
    },
    "AppService.ConfigurePlugins": (notionOn: boolean, gdriveOn: boolean) => {
      notionEnabled = notionOn;
      gdriveEnabled = gdriveOn;
    },
    "AppService.CheckProviders": () => providerStatus,
    "AppService.CheckEnv": () => envStatus,
    "AppService.GetRecentRepos": (): RecentRepo[] => [...previewRecentRepos],
    "AppService.PickRepoFolder": () => plainRoot,
    "AppService.OpenRepo": (dir: string) => {
      const info = dir === plainRoot ? { ...plainRepoInfo } : { ...repoInfo };
      touchPreviewRecentRepo(info);
      return info;
    },
    "AppService.InitRepo": (dir: string): RepoInfo => {
      if (dir === plainRoot) {
        plainRepoInfo = {
          ...plainRepoInfo,
          isGitRepo: true,
          defaultBranch: "main",
          lastSync: {
            failed: false,
            fetched: false,
            updated: false,
            mainDirty: false,
            message: mockText("本地知识库已打开"),
            syncedAt: new Date().toISOString(),
          },
        };
        touchPreviewRecentRepo(plainRepoInfo);
        return { ...plainRepoInfo };
      }
      touchPreviewRecentRepo(repoInfo);
      return { ...repoInfo };
    },
    "AppService.SyncRepo": (dir: string) => (dir === plainRoot ? { ...plainRepoInfo } : repoInfo),
    "AppService.CreateDemoRepo": () => {
      touchPreviewRecentRepo(repoInfo);
      return { ...repoInfo };
    },
    "AppService.ListTasks": (repoPath: string) =>
      (repoPath === plainRoot ? (plainRepoInfo.isGitRepo ? plainTasks : []) : tasks).map((t) => ({
        ...t,
        changedFiles: [...t.changedFiles],
      })),
    "AppService.ReconcileTasks": (repoPath: string) =>
      (repoPath === plainRoot ? (plainRepoInfo.isGitRepo ? plainTasks : []) : tasks).map((t) => ({
        ...t,
        changedFiles: [...t.changedFiles],
      })),
    "AppService.ListFiles": (rootDir: string) => buildTree(rootDir),
    "AppService.StatFile": (rootDir: string, relPath: string): FileStat => {
      const map = filesByRoot[rootDir] ?? {};
      if (!(relPath in map) && Object.keys(map).some((k) => k.startsWith(relPath + "/"))) {
        const dirName = relPath.split("/").pop() ?? relPath;
        return { path: relPath, name: dirName, ext: "", kind: "folder", size: 0, isBinary: false, isDir: true };
      }
      if (!(relPath in map)) throw new Error(mockText("文件不存在"));
      const name = relPath.split("/").pop() ?? relPath;
      const { kind, ext } = classifyPreviewFile(name);
      const text = map[relPath] ?? "";
      return {
        path: relPath,
        name,
        ext,
        kind,
        size: kind === "pdf" ? SAMPLE_PDF_BYTES.length : new Blob([text]).size,
        isBinary: kind === "pdf" || (kind === "image" && ext !== ".svg") || kind === "media",
        isDir: false,
      };
    },
    "AppService.GetFileURL": (rootDir: string, relPath: string): string => {
      const map = filesByRoot[rootDir] ?? {};
      const { kind, ext } = classifyPreviewFile(relPath);
      if (kind === "pdf") return samplePdfUrl;
      // Embedded HTML in the continuous reader loads by URL; a data URL stands in for the asset server.
      if (kind === "html") return `data:text/html;charset=utf-8,${encodeURIComponent(map[relPath] ?? "")}`;
      if (ext === ".svg") {
        return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(map[relPath] ?? "")}`;
      }
      return "";
    },
    "AppService.OpenFileExternal": () => {},
    "AppService.ReadAnnotations": (root:string,path:string) =>
      JSON.parse(localStorage.getItem("preview.notes."+JSON.stringify([root,path])) ?? "[]"),
    "AppService.SaveAnnotations": (root:string,path:string,notes:unknown) =>
      localStorage.setItem("preview.notes."+JSON.stringify([root,path]),JSON.stringify(notes)),
    "AppService.ReadFile": (rootDir: string, relPath: string) => {
      const map = filesByRoot[rootDir] ?? {};
      if (!(relPath in map)) throw new Error(mockText("文件不存在"));
      return map[relPath];
    },
    "AppService.WriteFile": (wtPath: string, relPath: string, content: string) => {
      if (!filesByRoot[wtPath]) filesByRoot[wtPath] = { ...baseFiles };
      filesByRoot[wtPath][relPath] = content;
      const match = [...tasks, ...plainTasks].find((t) => t.worktreePath === wtPath);
      if (match && !match.changedFiles.some((f) => f.path === relPath)) {
        match.changedFiles = [...match.changedFiles, { path: relPath, status: "modified", committed: false }];
      }
    },
    "AppService.CreateFile": (wtPath: string, relPath: string, initialContent = "") => {
      const trimmed = relPath.trim().replace(/\\/g, "/");
      if (!trimmed) throw new Error(tr("文件名不能为空"));
      if (trimmed.endsWith("/")) throw new Error(tr("请在路径末尾输入文件名"));
      if (trimmed.startsWith("/")) throw new Error(mockText("文件路径无效"));
      const parts = trimmed.split("/");
      const stack: string[] = [];
      for (const seg of parts) {
        if (!seg || seg === ".") continue;
        if (seg === "..") throw new Error(mockText("文件路径无效"));
        stack.push(seg);
      }
      if (stack.length === 0) throw new Error(mockText("文件名无效"));
      const last = stack[stack.length - 1]!;
      if (!last.includes(".")) {
        stack[stack.length - 1] = `${last}.md`;
      }
      const norm = stack.join("/");
      if (!filesByRoot[wtPath]) filesByRoot[wtPath] = { ...baseFiles };
      if (norm in filesByRoot[wtPath]) throw new Error(mockText("已存在同名文件"));
      if (
        dirsByRoot[wtPath]?.has(norm) ||
        Object.keys(filesByRoot[wtPath]).some((p) => p.startsWith(norm + "/"))
      ) {
        throw new Error(mockText("已存在同名文件夹，请使用其他文件名"));
      }
      const fileName = norm.split("/").pop() ?? norm;
      const { kind } = classifyPreviewFile(fileName);
      const stem = fileName.replace(/\.[^.]+$/, "");
      filesByRoot[wtPath][norm] =
        initialContent || (kind === "markdown" ? `# ${stem}\n\n` : "");
      const match = [...tasks, ...plainTasks].find((t) => t.worktreePath === wtPath);
      if (match && !match.changedFiles.some((f) => f.path === norm)) {
        match.changedFiles = [...match.changedFiles, { path: norm, status: "added", committed: false }];
      }
      return norm;
    },
    "AppService.CreateDir": (wtPath: string, relPath: string) => {
      const trimmed = relPath.trim().replace(/\\/g, "/").replace(/\/+$/, "");
      if (!trimmed) throw new Error(tr("文件夹名不能为空"));
      if (trimmed.startsWith("/")) throw new Error(mockText("文件夹路径无效"));
      const parts = trimmed.split("/");
      const stack: string[] = [];
      for (const seg of parts) {
        if (!seg || seg === ".") continue;
        if (seg === "..") throw new Error(mockText("文件夹路径无效"));
        stack.push(seg);
      }
      if (stack.length === 0) throw new Error(mockText("文件夹名称无效"));
      const norm = stack.join("/");
      if (!filesByRoot[wtPath]) filesByRoot[wtPath] = { ...baseFiles };
      if (!dirsByRoot[wtPath]) dirsByRoot[wtPath] = new Set();
      if (norm in filesByRoot[wtPath]) throw new Error(mockText("已存在同名文件，请使用其他名称"));
      if (
        dirsByRoot[wtPath].has(norm) ||
        Object.keys(filesByRoot[wtPath]).some((p) => p.startsWith(norm + "/"))
      ) {
        throw new Error(mockText("已存在同名文件夹"));
      }
      dirsByRoot[wtPath].add(norm);
      return norm;
    },
    "AppService.SearchFiles": (rootDir: string, query: string): SearchHit[] => {
      const map = filesByRoot[rootDir] ?? baseFiles;
      const trimmed = query.trim();
      const entries = Object.entries(map).map(([rel, content]) => ({
        rel,
        name: rel.split("/").pop() ?? rel,
        content,
      }));

      if (!trimmed) {
        return entries
          .sort((a, b) => {
            const da = a.rel.split("/").length;
            const db = b.rel.split("/").length;
            if (da !== db) return da - db;
            return a.rel.localeCompare(b.rel);
          })
          .map((e) => ({ path: e.rel, name: e.name, line: 0, snippet: "", matchKind: "" }));
      }

      const rawFields = trimmed.split(/\s+/);
      let targetLine = 0;
      const lastField = rawFields[rawFields.length - 1] ?? "";
      const lineMatch = /^(.*?):(\d+)(?::\d+)?$/.exec(lastField);
      if (lineMatch && Number(lineMatch[2]) > 0) {
        const prefix = lineMatch[1] ?? "";
        if (prefix) {
          rawFields[rawFields.length - 1] = prefix;
          targetLine = Number(lineMatch[2]);
        } else if (rawFields.length > 1) {
          rawFields.pop();
          targetLine = Number(lineMatch[2]);
        }
      }
      const tokens = rawFields.map((f) => f.replace(/\\/g, "/")).filter(Boolean);

      const maskToRanges = (mask: boolean[]): MatchRange[] => {
        const out: MatchRange[] = [];
        let start = -1;
        for (let i = 0; i < mask.length; i++) {
          if (mask[i] && start === -1) start = i;
          else if (!mask[i] && start !== -1) {
            out.push({ start, end: i });
            start = -1;
          }
        }
        if (start !== -1) out.push({ start, end: mask.length });
        return out;
      };

      const isWordSep = (ch: string) => /[-_. ()[\]{}@#]/.test(ch);
      const isUpper = (ch: string) => ch !== ch.toLowerCase() && ch === ch.toUpperCase();
      const isLower = (ch: string) => ch !== ch.toUpperCase() && ch === ch.toLowerCase();

      const fuzzyMatch = (
        pOrig: string[],
        pLow: string[],
        tOrig: string[],
        tLow: string[],
        boundary: number[],
        nameStart: number,
        startOffset: number,
        endOffset: number
      ): { score: number; pos: number[] } | null => {
        const subOrig = tOrig.slice(startOffset, endOffset);
        const subLow = tLow.slice(startOffset, endOffset);
        const subBoundary = boundary.slice(startOffset, endOffset);
        const m = pLow.length;
        const n = subLow.length;
        if (m === 0 || m > n) return null;

        let pi = 0;
        for (let ti = 0; ti < n && pi < m; ti++) {
          if (subLow[ti] === pLow[pi]) pi++;
        }
        if (pi < m) return null;

        const NEG = -1e9;
        const matchScore = new Array<number>(m * n).fill(NEG);
        const bestScore = new Array<number>(m * n).fill(NEG);
        const bestPos = new Array<number>(m * n).fill(-1);
        const parent = new Array<number>(m * n).fill(-1);

        for (let i = 0; i < m; i++) {
          const row = i * n;
          const prevRow = (i - 1) * n;
          for (let j = i; j < n; j++) {
            if (pLow[i] === subLow[j]) {
              const absJ = startOffset + j;
              let cs = 4 + (subBoundary[j] ?? 0);
              if (pOrig[i] === subOrig[j]) cs += isUpper(pOrig[i] ?? "") ? 2 : 1;
              if (absJ >= nameStart) cs += 8;
              if (i === 0) {
                matchScore[row + j] = cs;
              } else {
                let bp = NEG;
                let bpj = -1;
                if (j > 0 && (matchScore[prevRow + j - 1] ?? NEG) > NEG / 2) {
                  const cand = (matchScore[prevRow + j - 1] ?? NEG) + cs + 18;
                  if (cand > bp) {
                    bp = cand;
                    bpj = j - 1;
                  }
                }
                if (j >= 2 && (bestScore[prevRow + j - 2] ?? NEG) > NEG / 2) {
                  const cand = (bestScore[prevRow + j - 2] ?? NEG) + cs - 4;
                  if (cand > bp) {
                    bp = cand;
                    bpj = bestPos[prevRow + j - 2] ?? -1;
                  }
                }
                matchScore[row + j] = bp;
                parent[row + j] = bpj;
              }
            }
            let cb = matchScore[row + j] ?? NEG;
            let cp = j;
            if (j > 0 && (bestScore[row + j - 1] ?? NEG) >= cb) {
              cb = bestScore[row + j - 1] ?? NEG;
              cp = bestPos[row + j - 1] ?? -1;
            }
            bestScore[row + j] = cb;
            bestPos[row + j] = cp;
          }
        }

        const finalScore = bestScore[(m - 1) * n + (n - 1)] ?? NEG;
        let curJ = bestPos[(m - 1) * n + (n - 1)] ?? -1;
        if (finalScore <= NEG / 2 || curJ < 0) return null;
        const pos = new Array<number>(m);
        for (let i = m - 1; i >= 0; i--) {
          pos[i] = startOffset + curJ;
          curJ = parent[i * n + curJ] ?? -1;
        }
        return { score: finalScore, pos };
      };

      const scoreFile = (rel: string, name: string, toks: string[]) => {
        const relOrig = Array.from(rel);
        const relLow = relOrig.map((c) => c.toLowerCase());
        const nameLen = Array.from(name).length;
        const nameStart = Math.max(0, relOrig.length - nameLen);
        const nameLow = relLow.slice(nameStart);
        const dotIdx = nameLow.lastIndexOf(".");
        const stemLow = dotIdx > 0 ? nameLow.slice(0, dotIdx) : nameLow;
        const boundary = relOrig.map((c, j) => {
          if (j === nameStart) return 26;
          if (j === 0 || relOrig[j - 1] === "/") return 20;
          if (isWordSep(relOrig[j - 1] ?? "")) return 16;
          if (isLower(relOrig[j - 1] ?? "") && isUpper(c)) return 14;
          return 0;
        });

        const addBonuses = (base: number, pLow: string[], pos: number[]) => {
          let s = base;
          const first = pos[0] ?? 0;
          const last = pos[pos.length - 1] ?? 0;
          const contig = pos.every((v, idx) => idx === 0 || v === (pos[idx - 1] ?? 0) + 1);
          const allInName = first >= nameStart;
          const allInDir = last < nameStart;
          const eq = (a: string[], b: string[]) => a.length === b.length && a.every((v, idx) => v === b[idx]);
          if (allInName) {
            s += 15;
            if (eq(pLow, nameLow)) s += 80;
            else if (eq(pLow, stemLow)) s += 65;
            else if (contig && first === nameStart) s += 40;
            else if (contig) s += (boundary[first] ?? 0) > 0 ? 25 : 10;
            else if (pos.length >= 2 && first === nameStart && pos.every((p) => (boundary[p] ?? 0) >= 14)) s += 24;
          } else if (allInDir && contig) {
            const startsSeg = first === 0 || relLow[first - 1] === "/";
            const endsSeg = last + 1 < relLow.length && relLow[last + 1] === "/";
            if (startsSeg && endsSeg) s += 25;
            else if (startsSeg) s += 15;
          }
          s -= Math.min(12, Math.floor((last - first + 1 - pos.length) / 3));
          return s;
        };

        const mask = new Array<boolean>(relOrig.length).fill(false);
        let total = 0;
        let hasDir = false;
        let hasName = false;

        for (const tok of toks) {
          const pOrig = Array.from(tok);
          const pLow = pOrig.map((c) => c.toLowerCase());
          let best: { score: number; pos: number[] } | null = null;
          if (!tok.includes("/") && nameLen > 0) {
            const mName = fuzzyMatch(pOrig, pLow, relOrig, relLow, boundary, nameStart, nameStart, relOrig.length);
            if (mName) best = { score: addBonuses(mName.score, pLow, mName.pos), pos: mName.pos };
          }
          const mFull = fuzzyMatch(pOrig, pLow, relOrig, relLow, boundary, nameStart, 0, relOrig.length);
          if (mFull) {
            const fullScore = addBonuses(mFull.score, pLow, mFull.pos);
            if (!best || fullScore > best.score) best = { score: fullScore, pos: mFull.pos };
          }
          if (!best) return null;
          total += best.score;
          for (const p of best.pos) {
            mask[p] = true;
            if (p < nameStart) {
              if (relOrig[p] !== "/") hasDir = true;
            } else {
              hasName = true;
            }
          }
        }
        if (toks.length > 1 && hasDir && hasName) total += 24;
        total += mask.filter(Boolean).length * 2;
        return {
          score: total,
          nameMatches: maskToRanges(mask.slice(nameStart)),
          pathMatches: maskToRanges(mask),
        };
      };

      const fileHits: SearchHit[] = [];
      const matched = new Set<string>();
      for (const e of entries) {
        const res = scoreFile(e.rel, e.name, tokens);
        if (!res) continue;
        matched.add(e.rel);
        fileHits.push({
          path: e.rel,
          name: e.name,
          line: targetLine,
          snippet: "",
          score: res.score,
          matchKind: "file",
          nameMatches: res.nameMatches,
          pathMatches: res.pathMatches,
        });
      }
      fileHits.sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || a.path.length - b.path.length || a.path.localeCompare(b.path));

      if (targetLine > 0 && fileHits.length > 0) return fileHits;

      const contentHits: SearchHit[] = [];
      for (const e of entries) {
        if (matched.has(e.rel) || !e.content) continue;
        const relLowStr = e.rel.toLowerCase();
        const pathToks = tokens.length > 1 ? tokens.filter((t) => relLowStr.includes(t.toLowerCase())) : [];
        const contentToks =
          pathToks.length > 0 && pathToks.length < tokens.length
            ? tokens.filter((t) => !relLowStr.includes(t.toLowerCase()))
            : tokens;
        const lowerContentToks = contentToks.map((t) => t.toLowerCase());
        const lines = e.content.split("\n");
        for (let i = 0; i < lines.length; i++) {
          const rawLine = lines[i] ?? "";
          const lowLine = rawLine.toLowerCase();
          if (!lowerContentToks.every((t) => lowLine.includes(t))) continue;
          const snippet = rawLine.trim().slice(0, 110);
          const snipLow = Array.from(snippet).map((c) => c.toLowerCase()).join("");
          const snipMask = new Array<boolean>(Array.from(snippet).length).fill(false);
          for (const ct of lowerContentToks) {
            const ctLen = Array.from(ct).length;
            let from = 0;
            while (from <= snipLow.length) {
              const found = snipLow.indexOf(ct, from);
              if (found < 0) break;
              const runeStart = Array.from(snipLow.slice(0, found)).length;
              for (let k = 0; k < ctLen; k++) snipMask[runeStart + k] = true;
              from = found + ct.length;
            }
          }
          const pathRes = pathToks.length > 0 ? scoreFile(e.rel, e.name, pathToks) : null;
          contentHits.push({
            path: e.rel,
            name: e.name,
            line: i + 1,
            snippet,
            score: 10 + (pathToks.length > 0 ? 20 * pathToks.length : 0),
            matchKind: "content",
            nameMatches: pathRes?.nameMatches,
            pathMatches: pathRes?.pathMatches,
            snippetMatches: maskToRanges(snipMask),
          });
          break;
        }
      }
      contentHits.sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || a.path.localeCompare(b.path));
      return [...fileHits, ...contentHits];
    },
    "AppService.SearchAll": (rootDir: string, query: string): SearchHit[] => {
      const local = rootDir ? (handlers["AppService.SearchFiles"]!(rootDir, query) as SearchHit[]) : [];
      // Mounted Notion & Google Drive items: title (file tier) and cached body (content tier) substring matches.
      const docs: { source: string; id: string; title: string; dir: string; body: string | null }[] = [];
      const st = mockSidebar();
      if (notionEnabled && st.connected) {
        const seen = new Set<string>();
        const walk = (id: string, path: string[]) => {
          const node = st.nodes[id];
          if (!node || seen.has(id) || node.inaccessible) return;
          seen.add(id);
          const title = node.title.trim() || tr("无标题");
          if (node.kind !== "database") docs.push({ source: "notion", id, title, dir: path.join("/"), body: node.cached ? mockPageBody(numOf(id)) : null });
          if (node.childrenLoaded) for (const c of node.childIds ?? []) walk(c, [...path, title]);
        };
        for (const id of st.rootIds) walk(id, []);
      }
      const gst = mockGDriveSidebar();
      if (gdriveEnabled && gst.connected) {
        for (const id of gst.rootIds) {
          const node = gst.nodes[id];
          if (!node || node.inaccessible || node.kind === "folder") continue;
          const cat = mockGDriveCatalog.find((c) => c.id === id);
          docs.push({ source: "gdrive", id, title: node.title.trim() || tr("无标题"), dir: "", body: cat?.content ?? null });
        }
      }
      if (docs.length === 0) return local;
      const q = query.trim().toLowerCase();
      const hitOf = (d: (typeof docs)[number]): SearchHit => ({
        path: d.dir ? `${d.dir}/${d.title}` : d.title,
        name: d.title,
        line: 0,
        snippet: "",
        source: d.source,
        sourceId: d.id,
      });
      if (!q) return [...local, ...docs.slice(0, 15).map(hitOf)].slice(0, 50);
      const titleHits: SearchHit[] = [];
      const contentHits: SearchHit[] = [];
      for (const d of docs) {
        const at = d.title.toLowerCase().indexOf(q);
        if (at >= 0) {
          const start = Array.from(d.title.toLowerCase().slice(0, at)).length;
          titleHits.push({ ...hitOf(d), matchKind: "file", score: 100, nameMatches: [{ start, end: start + Array.from(q).length }] });
          continue;
        }
        const lines = (d.body ?? "").split("\n");
        const idx = lines.findIndex((l) => l.toLowerCase().includes(q));
        if (idx < 0) continue;
        const text = (lines[idx] ?? "").trim();
        const start = Array.from(text.toLowerCase().slice(0, text.toLowerCase().indexOf(q))).length;
        contentHits.push({ ...hitOf(d), line: idx + 1, snippet: text, matchKind: "content", score: 25, snippetMatches: [{ start, end: start + Array.from(q).length }] });
      }
      const files = local.filter((h) => h.matchKind === "file");
      const content = local.filter((h) => h.matchKind !== "file");
      return [...files, ...titleHits, ...content, ...contentHits].slice(0, 50);
    },
    "AppService.ResolveWikiLink": (rootDir: string, target: string) => {
      const map = filesByRoot[rootDir] ?? baseFiles;
      const t = target.toLowerCase();
      const found = Object.keys(map).find(
        (p) => p.toLowerCase().includes(t) || p.toLowerCase().endsWith(t + ".md")
      );
      if (!found) throw new Error(mockText("未找到文档"));
      return found;
    },
    "AppService.ResolveLocalLink": (rootDir: string, _repoRoot: string, currentFile: string, rawHref: string) => {
      const map = filesByRoot[rootDir] ?? baseFiles;
      const [pathPart, rawFrag = ""] = rawHref.trim().split("#");
      const cleanPath = (pathPart ?? "").split("?")[0] ?? "";
      let decoded = cleanPath;
      try {
        decoded = decodeURIComponent(cleanPath);
      } catch {
        // ignore
      }
      const lineMatch = /^L(\d+)(?:-L?\d+)?$/i.exec(rawFrag.trim());
      const line = lineMatch && lineMatch[1] ? Number(lineMatch[1]) : 0;

      const baseParts = currentFile.split("/").slice(0, -1);
      const isRoot = decoded.startsWith("/");
      const segs = (isRoot ? decoded.slice(1) : decoded).split("/");
      const stack = isRoot ? [] : [...baseParts];
      for (const s of segs) {
        if (!s || s === ".") continue;
        if (s === "..") stack.pop();
        else stack.push(s);
      }
      const norm = stack.join("/");
      const candidates = [norm, norm + ".md", decoded.replace(/^\/+/, "")];
      for (const c of candidates) {
        if (c in map) {
          return { path: c, isDir: false, fragment: rawFrag.trim() || undefined, line: line || undefined };
        }
      }
      const lower = decoded.replace(/^\/+/, "").toLowerCase();
      const fuzzy = Object.keys(map).find(
        (p) => p.toLowerCase() === lower || p.toLowerCase().endsWith("/" + lower) || p.toLowerCase().endsWith(lower + ".md")
      );
      if (fuzzy) {
        return { path: fuzzy, isDir: false, fragment: rawFrag.trim() || undefined, line: line || undefined };
      }
      throw new Error(tr("未找到项目内文件：{0}", decoded));
    },
    "AppService.CreateTask": (repoPath: string, title: string): TaskInfo => {
      if (repoPath === plainRoot && !plainRepoInfo.isGitRepo) {
        throw new Error(mockText("当前文件夹尚未初始化 Git。请先初始化 Git，再创建独立草稿。"));
      }
      const id = "task-" + Date.now();
      const wt = `/.iris/worktrees/${repoPath === plainRoot ? "plain" : "demo"}/${id}`;
      filesByRoot[wt] = { ...(repoPath === mainRoot ? baseFiles : filesByRoot[repoPath]) };
      const next: TaskInfo = {
        id,
        title,
        note: "",
        owner: "user",
        branch: `task/${id.slice(-6)}`,
        baseBranch: "main",
        worktreePath: wt,
        status: "draft",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        changedFiles: [],
      };
      if (repoPath === plainRoot) {
        plainTasks = [next, ...plainTasks];
      } else {
        tasks = [next, ...tasks];
      }
      return next;
    },
    "AppService.GetTaskDiff": (_wt: string, _base: string, relPath: string) => {
      const roadmapDiff = `diff --git a/项目规划/产品路线图.md b/项目规划/产品路线图.md
index 8a2c41e..d94f301 100644
--- a/项目规划/产品路线图.md
+++ b/项目规划/产品路线图.md
@@ -5,11 +5,16 @@ ## Q4 核心目标
 - 保持主分支只读，所有修改均在隔离 Worktree 草稿中完成
-- 支持基础 Markdown 渲染与简单文本差异展示
-- 仅支持手动命令行合并变更分支
+- 支持 Markdown 实时预览、左右分栏自适应差异对比与行内精细高亮
+- 支持一键发起审核请求，并生成结构化 AI 自动合并指令
 
 ### 里程碑检查
 - [x] 独立草稿与外部并行 Agent 会话发现
-- [ ] 粘贴图片自动归档至相对路径
+- [x] 粘贴图片自动归档至相对路径
+- [ ] 离线全文索引与跨库双链跳转
+
+#### 补充：多格式渲染验收
+- 已支持 Code、HTML 网页预览、PDF、SVG 图像与 CSV 表格。
+- 变更对比弹窗升级为左右双栏布局，窄窗口自动切换为单栏视图。`;

      const checklistDiff = `diff --git a/团队笔记/发布检查清单.md b/团队笔记/发布检查清单.md
new file mode 100644
index 0000000..c51f0a2
--- /dev/null
+++ b/团队笔记/发布检查清单.md
@@ -0,0 +1,6 @@
+# 发布检查清单
+
+- [x] 完成 ` + "`go test ./...`" + ` 全部单元测试
+- [x] 完成 1280×820 与 860×640 双视口及深浅双色像素走查
+- [x] 验证变更对比窗口在双栏与单栏布局间自动切换
+- [ ] 打包签名 macOS .app 产物`;

      if (relPath === "项目规划/产品路线图.md") return roadmapDiff;
      if (relPath === "团队笔记/发布检查清单.md") return checklistDiff;
      return `${roadmapDiff}\n${checklistDiff}`;
    },
    "AppService.SubmitTask": (_repoPath: string, taskId: string, title: string, note: string): SubmitResult => {
      const found = tasks.find((t) => t.id === taskId) ?? tasks[0]!;
      found.title = title || found.title;
      found.note = note;
      found.status = "submitted";
      found.pr = {
        number: 42,
        url: "https://github.com/example/team-knowledge/pull/42",
        title: found.title,
        state: "OPEN",
        mergeable: "MERGEABLE",
      };
      return {
        task: { ...found },
        committed: true,
        pushed: true,
        pr: found.pr,
        hasRemotePr: true,
        prompt: getLocale() === "en" ? `Check formatting and wiki links, then safely merge PR #42 (${found.title}).` : `请合并知识库审核请求 #42（${found.title}）。请检查格式、双链并安全合并。`,
      };
    },
    "AppService.GenerateMergePrompt": (_repoPath: string, taskId: string) =>
      getLocale() === "en" ? `Check formatting and wiki links for ${taskId}, then squash merge if there are no semantic conflicts.` : `请合并任务 ${taskId}。请检查格式与双链，无语义冲突后 Squash Merge。`,
    "AppService.DiscardTask": (repoPath: string, taskId: string) => {
      if (repoPath === plainRoot) {
        plainTasks = plainTasks.filter((t) => t.id !== taskId);
      } else {
        const target = tasks.find((t) => t.id === taskId);
        tasks = tasks.filter((t) => t.id !== taskId);
        if (target) {
          extraMockStatuses = extraMockStatuses.filter((s) => s.worktreePath !== target.worktreePath);
        }
      }
    },
    "AppService.GetMainBranchStatus": (repoPath: string): MainBranchStatus => {
      const curFiles = filesByRoot[repoPath] ?? {};
      const origFiles = repoPath === mainRoot ? baseFiles : {};
      const changed: ChangedFile[] = [];
      for (const [p, v] of Object.entries(curFiles)) {
        if (!(p in origFiles)) {
          changed.push({ path: p, status: "added", committed: false });
        } else if (origFiles[p] !== v) {
          changed.push({ path: p, status: "modified", committed: false });
        }
      }
      for (const p of Object.keys(origFiles)) {
        if (!(p in curFiles)) {
          changed.push({ path: p, status: "deleted", committed: false });
        }
      }
      return {
        branch: "main",
        dirty: changed.length > 0,
        changedFiles: changed,
        unpushedCount,
        hasRemote: repoPath === mainRoot,
      };
    },
    "AppService.CommitMain": (repoPath: string, message: string, push: boolean): CommitMainResult => {
      const { dirty } = handlers["AppService.GetMainBranchStatus"]!(repoPath) as MainBranchStatus;
      if (dirty && !message.trim()) throw new Error(tr("请输入提交说明"));
      if (repoPath === mainRoot && filesByRoot[mainRoot]) {
        baseFiles = { ...filesByRoot[mainRoot] };
        if (dirty) unpushedCount++;
        if (push) unpushedCount = 0;
      }
      const status = handlers["AppService.GetMainBranchStatus"]!(repoPath) as MainBranchStatus;
      return { committed: dirty, pushed: push && status.hasRemote, status };
    },
    "AppService.DiscardMainChanges": (repoPath: string): MainBranchStatus => {
      if (repoPath === mainRoot) {
        filesByRoot[mainRoot] = { ...baseFiles };
      }
      return handlers["AppService.GetMainBranchStatus"]!(repoPath) as MainBranchStatus;
    },
    "AppService.MoveMainChangesToDraft": (repoPath: string, title: string): TaskInfo => {
      const created = handlers["AppService.CreateTask"]!(repoPath, title || tr("来自主分支的草稿")) as TaskInfo;
      if (repoPath === mainRoot && filesByRoot[mainRoot]) {
        filesByRoot[created.worktreePath] = { ...filesByRoot[mainRoot] };
        const st = handlers["AppService.GetMainBranchStatus"]!(repoPath) as MainBranchStatus;
        created.changedFiles = st.changedFiles;
        filesByRoot[mainRoot] = { ...baseFiles };
      }
      return created;
    },
    "AppService.GetWorktreeStatuses": (repoPath: string, refreshRemote: boolean): WorktreeStatusReport => {
      const nowIso = new Date().toISOString();
      if (repoPath === plainRoot) {
        if (!plainRepoInfo.isGitRepo) {
          return {
            repoPath: plainRoot,
            defaultBranch: "",
            hasRemote: false,
            ghAvailable: true,
            remoteSynced: false,
            syncedAt: nowIso,
            items: [],
          };
        }
        return {
          repoPath: plainRoot,
          defaultBranch: "main",
          hasRemote: false,
          ghAvailable: true,
          remoteSynced: false,
          syncedAt: nowIso,
          items: plainTasks.map((t) => ({
            id: t.id,
            title: t.title,
            note: t.note,
            owner: t.owner,
            worktreePath: t.worktreePath,
            branch: t.branch,
            baseBranch: t.baseBranch,
            isManaged: true,
            isDirty: t.changedFiles.length > 0,
            isDetached: false,
            isLocked: false,
            isPrunable: false,
            uncommittedCount: t.changedFiles.length,
            committedFileCount: 0,
            changedFiles: t.changedFiles,
            commitsAhead: 0,
            commitsBehind: 0,
            hasRemoteBranch: false,
            unpushedCommits: 0,
            isMergedLocally: false,
            lastActivityAt: t.updatedAt,
            createdAt: t.createdAt,
            stage: t.changedFiles.length > 0 ? "edited" : "created",
            progressPercent: t.changedFiles.length > 0 ? 40 : 20,
            statusSummary: t.changedFiles.length > 0 ? tr("{0} 未提交", t.changedFiles.length) : mockText("暂无变更 · 基于 main"),
            steps: [
              { key: "created", label: mockText("已创建"), state: t.changedFiles.length > 0 ? "done" : "active", detail: mockText("无本地变更") },
              { key: "edited", label: tr("已编辑"), state: t.changedFiles.length > 0 ? "active" : "pending", detail: t.changedFiles.length > 0 ? tr("{0} 未提交", t.changedFiles.length) : mockText("待编辑") },
              { key: "committed", label: tr("已提交"), state: "pending", detail: mockText("待提交") },
              { key: "cleanable", label: mockText("已合并 / 可清理"), state: "pending", detail: mockText("合并后可清理") },
            ],
            canCleanSafely: false,
            cleanBlockReason: mockText("存在未合并的本地变更"),
          })),
        };
      }

      const items: WorktreeStatus[] = [
        ...tasks.map((t): WorktreeStatus => {
          const fixture = extraMockStatuses.find((item) => item.id === t.id);
          if (fixture) return { ...fixture, changedFiles: t.changedFiles };
          const isExternal = t.owner === "external";
          if (t.pr && t.pr.state === "OPEN") {
            return {
              id: t.id,
              title: t.title,
              note: t.note,
              owner: t.owner,
              worktreePath: t.worktreePath,
              branch: t.branch,
              baseBranch: t.baseBranch,
              isManaged: !isExternal,
              isDirty: false,
              isDetached: false,
              isLocked: false,
              isPrunable: false,
              uncommittedCount: 0,
              committedFileCount: t.changedFiles.length,
              changedFiles: t.changedFiles,
              commitsAhead: 2,
              commitsBehind: 0,
              hasRemoteBranch: true,
              unpushedCommits: 0,
              isMergedLocally: false,
              lastCommitSha: "d94f301",
              lastCommitMessage: `docs: ${t.title}`,
              lastActivityAt: t.updatedAt,
              createdAt: t.createdAt,
              pr: t.pr,
              stage: "pr_open",
              progressPercent: 65,
              statusSummary: `PR #${t.pr.number} · ${tr("审核中")}`,
              steps: [
                { key: "created", label: mockText("已创建"), state: "done", detail: mockText("已创建") },
                { key: "edited", label: tr("已编辑"), state: "done", detail: tr("已编辑") },
                { key: "pr", label: mockText("已创建 PR"), state: "active", detail: `PR #${t.pr.number} · ${tr("审核中")}` },
                { key: "merged", label: tr("已合并"), state: "pending", detail: mockText("待合并") },
                { key: "cleanable", label: tr("可清理"), state: "pending", detail: mockText("合并后可清理") },
              ],
              canCleanSafely: false,
              cleanBlockReason: `PR #${t.pr.number} · ${tr("审核中")}`,
            };
          }
          const uncommitted = t.changedFiles.filter((f) => !f.committed).length;
          const hasEdits = t.changedFiles.length > 0;
          return {
            id: t.id,
            title: t.title,
            note: t.note,
            owner: t.owner,
            worktreePath: t.worktreePath,
            branch: t.branch,
            baseBranch: t.baseBranch,
            isManaged: !isExternal,
            isDirty: uncommitted > 0,
            isDetached: false,
            isLocked: false,
            isPrunable: false,
            uncommittedCount: uncommitted,
            committedFileCount: t.changedFiles.length - uncommitted,
            changedFiles: t.changedFiles,
            commitsAhead: hasEdits ? 1 : 0,
            commitsBehind: isExternal ? 1 : 0,
            hasRemoteBranch: false,
            unpushedCommits: 0,
            isMergedLocally: false,
            lastCommitSha: isExternal ? "7a1c0b2" : "c51f0a2",
            lastCommitMessage: isExternal ? "docs: sync weekly competitor digest" : "docs: add multi-format checklist",
            lastActivityAt: t.updatedAt,
            createdAt: t.createdAt,
            stage: hasEdits ? "edited" : "created",
            progressPercent: hasEdits ? 40 : 20,
            statusSummary: hasEdits
              ? tr("{0} 未提交", uncommitted) + tr(" · 领先 {0}", 1)
              : mockText("暂无变更 · 基于 main"),
            steps: [
              { key: "created", label: mockText("已创建"), state: hasEdits ? "done" : "active", detail: mockText("已创建") },
              { key: "edited", label: tr("已编辑"), state: hasEdits ? "active" : "pending", detail: hasEdits ? tr("{0} 未提交", uncommitted) : mockText("待编辑") },
              { key: "pr", label: mockText("已创建 PR"), state: "pending", detail: mockText("待提交") },
              { key: "merged", label: tr("已合并"), state: "pending", detail: mockText("待合并") },
              { key: "cleanable", label: tr("可清理"), state: "pending", detail: mockText("合并后可清理") },
            ],
            canCleanSafely: false,
            cleanBlockReason: hasEdits ? mockText("存在未合并的本地变更") : mockText("当前草稿无变更。如无需保留，可删除草稿。"),
            warnings: isExternal ? [mockText("落后 main 分支 1 个提交")] : undefined,
          };
        }),
        ...extraMockStatuses.filter((item) => item.isPrunable),
      ];

      items.sort((a, b) => {
        if (a.canCleanSafely !== b.canCleanSafely) return a.canCleanSafely ? -1 : 1;
        return (b.lastActivityAt ?? "").localeCompare(a.lastActivityAt ?? "");
      });

      return {
        repoPath: mainRoot,
        defaultBranch: "main",
        hasRemote: true,
        ghAvailable: true,
        remoteSynced: refreshRemote,
        syncedAt: nowIso,
        items,
      };
    },
    "AppService.CleanupWorktree": (
      repoPath: string,
      worktreePath: string,
      _branchName: string,
      allowExternal: boolean,
      _deleteBranch: boolean,
      force: boolean
    ) => {
      if (repoPath === plainRoot) {
        plainTasks = plainTasks.filter((t) => t.worktreePath !== worktreePath);
        return;
      }
      const extFound = extraMockStatuses.find((s) => s.worktreePath === worktreePath);
      if (extFound) {
        if (!extFound.isManaged && !allowExternal) {
          throw new Error(mockText("该工作树由外部工具创建，清理前需明确确认"));
        }
        if (extFound.isDirty && !force) {
          throw new Error(mockText("工作树中存在未提交变更。如需继续，请确认丢弃这些变更。"));
        }
        tasks = tasks.filter((t) => t.worktreePath !== worktreePath);
        extraMockStatuses = extraMockStatuses.filter((s) => s.worktreePath !== worktreePath);
        return;
      }
      const taskFound = tasks.find((t) => t.worktreePath === worktreePath);
      if (taskFound) {
        if (taskFound.owner === "external" && !allowExternal) {
          throw new Error(mockText("该工作树由外部工具创建，清理前需明确确认"));
        }
        if (taskFound.changedFiles.some((f) => !f.committed) && !force) {
          throw new Error(mockText("工作树中存在未提交变更。如需继续，请确认丢弃这些变更。"));
        }
        tasks = tasks.filter((t) => t.worktreePath !== worktreePath);
      }
    },
    "AppService.CleanupWorktreesBatch": (repoPath: string, items: CleanupItem[]): BatchCleanupResult => {
      const results: BatchCleanupResult["results"] = [];
      let cleanedCount = 0;
      let failedCount = 0;
      for (const it of items) {
        try {
          handlers["AppService.CleanupWorktree"]!(
            repoPath,
            it.worktreePath,
            it.branch,
            it.allowExternal,
            it.deleteBranch,
            it.force
          );
          cleanedCount++;
          results.push({ worktreePath: it.worktreePath, branch: it.branch, success: true });
        } catch (e) {
          failedCount++;
          results.push({
            worktreePath: it.worktreePath,
            branch: it.branch,
            success: false,
            error: e instanceof Error ? e.message : String(e),
          });
        }
      }
      return { cleanedCount, failedCount, results };
    },
    "AppService.RunEditAgent": (taskId: string, runner: string) => {
      const send = (status: string, chunk: string) =>
        emit("agent:log", {
          taskId,
          mode: "edit",
          runner,
          status,
          chunk,
          timestamp: new Date().toISOString(),
        } satisfies LogEvent);
      send("running", `\x1b[36m▸\x1b[39m ${getLocale() === "en" ? `Started local ${runner} agent. Editing files…` : `${runner} 已启动，正在编辑文件…`}\n`);
      window.setTimeout(() => send("done", `\x1b[32m✓\x1b[39m ${getLocale() === "en" ? `Agent edits complete. Files refreshed.` : `Agent 编辑已完成，文档已刷新。`}\n`), 900);
    },
    // Continuous reading: the same mock run, with the focus list in the first log line.
    "AppService.RunEditAgentWithFocus": (taskId: string, runner: string, _workDir: string, _title: string, focusFiles: string[]) => {
      emit("agent:log", {
        taskId,
        mode: "edit",
        runner,
        status: "running",
        chunk: `${getLocale() === "en" ? "Focus documents" : "聚焦文档"}: ${focusFiles.join(", ")}\n`,
        timestamp: new Date().toISOString(),
      } satisfies LogEvent);
      return handlers["AppService.RunEditAgent"]!(taskId, runner);
    },
    "AppService.IngestToProject": (
      repoPath: string,
      runner: string,
      input: { paths: string[]; blobs: { name: string }[]; urls: string[]; texts: string[]; note: string }
    ) => {
      const names = [
        ...input.paths.map((p) => p.split("/").pop() || p),
        ...input.blobs.map((b) => b.name),
        ...input.urls.map((u) => new URL(u).host),
        ...input.texts.map((_, i) => `pasted-${i + 1}.md`),
      ];
      if (names.length === 0) throw new Error(mockText("请添加需要整理的资料"));
      const title = getLocale() === "en" ? `Import: ${names[0]} (${names.length})` : names.length > 1 ? `导入资料：${names[0]} 等 ${names.length} 项` : `导入资料：${names[0] ?? "粘贴内容"}`;
      const task = handlers["AppService.CreateTask"]!(repoPath, title) as TaskInfo;
      const send = (status: string, chunk: string) =>
        emit("agent:log", { taskId: task.id, mode: "edit", runner, status, chunk, timestamp: new Date().toISOString() } satisfies LogEvent);
      window.setTimeout(() => {
        send("running", `\x1b[36m▸\x1b[39m ${getLocale() === "en" ? `Started ${runner} import. Analyzing ${names.length} items…` : `${runner} 已启动，正在分析 ${names.length} 项资料…`}\n`);
        window.setTimeout(() => {
          const files = filesByRoot[task.worktreePath] ?? (filesByRoot[task.worktreePath] = {});
          const folder = getLocale() === "en" ? "Imports" : "收件整理";
          for (const n of names) {
            files[`${folder}/${n.endsWith(".md") ? n : n + ".md"}`] = `# ${n}\n\n${getLocale() === "en" ? "(Simulated import)" : "（预览模式：模拟整理结果）"}\n`;
          }
          task.changedFiles = names.map((n) => ({ path: `${folder}/${n}`, status: "A", committed: false }));
          send("running", getLocale() === "en" ? "\nMoving files…\n" : "\n正在按整理方案移动文件…\n");
          send("done", `\n\x1b[32m✓\x1b[39m ${getLocale() === "en" ? "Import complete." : "资料导入已完成。"}${names.map((n) => `\n  ✓ ${folder}/${n}`).join("")}\n`);
        }, 1400);
      }, 50);
      return {
        task,
        batchId: "preview",
        items: names.filter((_, i) => i < input.paths.length + input.blobs.length + input.texts.length),
        urls: input.urls,
        skipped: [],
      };
    },
    "AppService.RunMergeAgent": (taskId: string, runner: string) => {
      const send = (status: string, chunk: string) =>
        emit("agent:log", {
          taskId,
          mode: "merge",
          runner,
          status,
          chunk,
          timestamp: new Date().toISOString(),
        } satisfies LogEvent);
      send("running", `\x1b[36m▸\x1b[39m ${getLocale() === "en" ? `Started ${runner}. Checking for merge conflicts…` : `${runner} 已启动，正在检查合并冲突…`}\n`);
      window.setTimeout(() => send("done", `\x1b[32m✓\x1b[39m ${getLocale() === "en" ? `No semantic conflicts. Ready to merge.` : `无语义冲突，已完成合并准备。`}\n`), 900);
    },
    "AppService.StopMergeAgent": () => true,
    "AppService.ListAgentSessions": (repoPath: string): AgentSession[] =>
      repoPath === plainRoot ? [] : mockSessions,
    "AppService.GetSessionMessages": (agent: string, sessionId: string): SessionMessage[] => [
      ...(mockSessionMessages[`${agent}:${sessionId}`] ?? []),
    ],
    "AppService.ResumeAgentSessionWithFocus": (
      sessionKey: string,
      agentName: string,
      sessionId: string,
      workDir: string,
      message: string,
      focusFiles: string[]
    ) =>
      handlers["AppService.ResumeAgentSession"]!(
        sessionKey,
        agentName,
        sessionId,
        workDir,
        focusFiles.length ? `(${focusFiles.join(", ")})\n\n${message}` : message
      ),
    "AppService.ResumeAgentSession": (
      sessionKey: string,
      agentName: string,
      _sessionId: string,
      _workDir: string,
      message: string
    ) => {
      const send = (status: string, chunk: string) =>
        emit("agent:log", {
          taskId: sessionKey,
          mode: "session",
          runner: agentName,
          status,
          chunk,
          timestamp: new Date().toISOString(),
        } satisfies LogEvent);
      const thread = mockSessionMessages[sessionKey] ?? (mockSessionMessages[sessionKey] = []);
      thread.push({
        id: `u-${Date.now()}`,
        role: "user",
        content: message,
        timestamp: new Date().toISOString(),
      });
      send("running", "");
      window.setTimeout(() => {
        const reply = getLocale() === "en" ? `I checked “${message}” in the current worktree. See [[README]] for the index.` : `已根据「${message}」检查当前工作树并更新文档。

- 已同步更新对应文档，可跳转 [[README]] 查看索引
- 校验命令示例：

\`\`\`bash
git status --short
\`\`\`

最新内容已在文档中更新。`;
        thread.push({
          id: `a-${Date.now()}`,
          role: "assistant",
          content: reply,
          timestamp: new Date().toISOString(),
        });
        send("running", reply);
        window.setTimeout(() => send("done", ""), 200);
      }, 650);
    },
    "AppService.StopAgentSession": () => true,
    "AppService.CopyText": (text: string) => {
      void navigator.clipboard?.writeText(text);
    },
    "AppService.OpenExternalURL": (url: string) => {
      // Mirror Go's parseExternalURL: http(s) with a host, or mailto. Anything
      // else (javascript:, data:, file: …) is refused.
      let parsed: URL;
      try {
        parsed = new URL(String(url).trim());
      } catch {
        throw new Error(mockText("网页链接无效"));
      }
      const scheme = parsed.protocol;
      const ok = ((scheme === "http:" || scheme === "https:") && parsed.hostname) || (scheme === "mailto:" && parsed.pathname);
      if (!ok) throw new Error(mockText("网页链接无效"));
      window.open(parsed.href, "_blank", "noopener,noreferrer");
    },
    "AppService.RevealInFinder": () => {},
    "AppService.GetUpdateState": () => mockUpdateState,
    "AppService.CheckForUpdates": (manual: boolean) => {
      if (mockUpdateState.status === "downloading" || mockUpdateState.status === "ready") {
        return { ...mockUpdateState, manualCheck: false };
      }
      const next: UpdateState = {
        ...mockUpdateState,
        manualCheck: manual,
      };
      emit("update:state", next);
      return next;
    },
    "AppService.StartUpdateDownload": () => {
      if (mockUpdateState.status === "downloading" || mockUpdateState.status === "ready") return;
      if (!mockUpdateState.latestVersion) {
        throw new Error(mockText("暂无可下载的更新"));
      }
      if (mockDownloadTimer) {
        window.clearInterval(mockDownloadTimer);
        mockDownloadTimer = null;
      }
      const total = 1_640_000;
      let step = 0;
      mockUpdateState = {
        ...mockUpdateState,
        status: "downloading",
        downloadedBytes: 0,
        totalBytes: total,
        progress: 0,
        error: undefined,
        manualCheck: false,
      };
      emit("update:state", { ...mockUpdateState });

      mockDownloadTimer = window.setInterval(() => {
        step += 1;
        if (step < 8) {
          const progress = step / 8;
          mockUpdateState = {
            ...mockUpdateState,
            status: "downloading",
            downloadedBytes: Math.round(total * progress),
            totalBytes: total,
            progress,
          };
          emit("update:state", { ...mockUpdateState });
        } else {
          if (mockDownloadTimer) {
            window.clearInterval(mockDownloadTimer);
            mockDownloadTimer = null;
          }
          mockUpdateState = {
            ...mockUpdateState,
            status: "ready",
            downloadedBytes: total,
            totalBytes: total,
            progress: 1,
          };
          emit("update:state", { ...mockUpdateState });
        }
      }, 180);
    },
    "AppService.GetActiveAgentCount": () => mockActiveAgentCount,
    "AppService.RelaunchToUpdate": () => {
      if (mockUpdateState.status !== "ready") {
        throw new Error(mockText("更新包尚未下载完成"));
      }
      mockUpdateState = {
        status: "idle",
        currentVersion: mockUpdateState.latestVersion || "0.1.99",
      };
      emit("update:state", { ...mockUpdateState });
    },

    "AppService.GetDefaultMarkdownAppStatus": () => ({ ...mockDefaultAppStatus }),

    "AppService.SetDefaultMarkdownApp": () => {
      mockDefaultAppStatus = {
        ...mockDefaultAppStatus,
        isDefault: true,
        currentHandlerId: mockDefaultAppStatus.bundleId,
        currentHandlerName: "Iris",
      };
      emit("default-app:changed", { status: { ...mockDefaultAppStatus } });
      return { ...mockDefaultAppStatus };
    },

    "AppService.RestoreDefaultMarkdownApp": () => {
      mockDefaultAppStatus = {
        ...mockDefaultAppStatus,
        isDefault: false,
        currentHandlerId: "com.apple.dt.Xcode",
        currentHandlerName: "Xcode",
      };
      emit("default-app:changed", { status: { ...mockDefaultAppStatus } });
      return { ...mockDefaultAppStatus };
    },

    "AppService.TakePendingOpenFiles": () => {
      const drained = mockPendingOpenFiles.splice(0, mockPendingOpenFiles.length);
      return drained;
    },

    "AppService.ResolveExternalOpenTarget": (filePath: string, currentRepoPath: string, activeRootDir: string) => {
      const clean = String(filePath ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
      const idx = clean.lastIndexOf("/");
      const dir = idx <= 0 ? "/" : clean.slice(0, idx);
      const name = idx < 0 ? clean : clean.slice(idx + 1);
      const inside = (root: string) => {
        const r = String(root ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
        return r && clean.startsWith(r + "/") ? clean.slice(r.length + 1) : null;
      };
      const inActive = inside(activeRootDir);
      if (inActive) return { kind: "active", path: clean, repoPath: currentRepoPath, relPath: inActive, dir, name, isDir: false };
      const inMain = inside(currentRepoPath);
      if (inMain) return { kind: "main", path: clean, repoPath: currentRepoPath, relPath: inMain, dir, name, isDir: false };
      if (clean.startsWith(mainRoot + "/")) {
        return {
          kind: "repo",
          path: clean,
          repoPath: mainRoot,
          relPath: clean.slice(mainRoot.length + 1),
          dir,
          name,
          isDir: false,
        };
      }
      return { kind: "preview", path: clean, dir, name, isDir: false };
    },
  };

  const mockPendingOpenFiles: string[] = [];
  let mockDefaultAppStatus = {
    supported: true,
    canSet: true,
    isDefault: false,
    bundleId: "com.iris.app",
    currentHandlerId: "com.apple.dt.Xcode",
    currentHandlerName: "Xcode",
  };

  let mockDownloadTimer: number | null = null;
  const searchParams = new URLSearchParams(window.location.search);
  const parsedMockAgents = Number.parseInt(searchParams.get("mockActiveAgents") ?? "0", 10);
  let mockActiveAgentCount = Number.isFinite(parsedMockAgents) && parsedMockAgents > 0 ? parsedMockAgents : 0;

  const initialMode = searchParams.get("mockUpdate");
  const buildMockUpdateState = (mode: string | null): UpdateState => {
    switch (mode) {
      case "available":
        return {
          status: "available",
          currentVersion: "0.1.12",
          latestVersion: "0.1.13",
          releaseNotes: "优化 Markdown 排版与自动更新体验",
        };
      case "downloading":
        return {
          status: "downloading",
          currentVersion: "0.1.12",
          latestVersion: "0.1.13",
          downloadedBytes: 1_049_600,
          totalBytes: 1_640_000,
          progress: 0.64,
        };
      case "ready":
        return {
          status: "ready",
          currentVersion: "0.1.12",
          latestVersion: "0.1.13",
          downloadedBytes: 1_640_000,
          totalBytes: 1_640_000,
          progress: 1,
        };
      case "error":
        return {
          status: "error",
          currentVersion: "0.1.12",
          latestVersion: "0.1.13",
          error: mockText("无法连接更新服务器，请检查网络或代理"),
        };
      default:
        return {
          status: "idle",
          currentVersion: "0.1.12",
        };
    }
  };

  let mockUpdateState: UpdateState = buildMockUpdateState(initialMode);
  (window as any).__irisMockUpdate = (mode: string | null, opts?: { activeAgents?: number }) => {
    if (mockDownloadTimer) {
      window.clearInterval(mockDownloadTimer);
      mockDownloadTimer = null;
    }
    if (typeof opts?.activeAgents === "number") {
      mockActiveAgentCount = opts.activeAgents;
    }
    mockUpdateState = buildMockUpdateState(mode);
    emit("update:state", { ...mockUpdateState });
  };

  // Dev-only stand-in for a Finder drop: fires the same event MyGo sends with real paths.
  (globalThis as any).__irisMockFileDrop = (paths: string[], x = innerWidth / 2, y = innerHeight / 2) =>
    emit("mygo:file-drop", { paths, x, y });
  (globalThis as any).__irisMockOpenFile = (path: string) => emit("file:opened", path);

  let previewLanguage: Language = loadSettings().language;
  const updateLocale = () => {
    const locale = resolveLocale(previewLanguage, navigator.language);
    emit("mygo:locale", { locale, dir: "ltr" });
  };
  window.addEventListener("languagechange", updateLocale);

  (globalThis as any).mygo = {
    platform: "darwin",
    windowId: 1,
    version: "0.10.0-preview",
    get locale() { return resolveLocale(previewLanguage, navigator.language); },
    dir: "ltr",
    windowActive: true,
    preferences: { accent: null, reduceMotion: false, reduceTransparency: false, highContrast: false, textScale: 1 },
    call: (method: string, ...args: unknown[]) => {
      const fn = handlers[method];
      if (!fn) return Promise.reject(new Error(`Mock missing: ${method}`));
      try {
        return Promise.resolve(fn(...args));
      } catch (e) {
        return Promise.reject(e);
      }
    },
    callWith: (method: string, args: unknown[], options?: { signal?: AbortSignal }) => {
      const fn = handlers[method];
      if (!fn) return Promise.reject(new Error(`Mock missing: ${method}`));
      const signal = options?.signal;
      if (signal?.aborted) return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      let result: Promise<unknown>;
      try {
        result = Promise.resolve(fn(...args));
      } catch (e) {
        return Promise.reject(e);
      }
      if (!signal) return result;
      // Like the real runtime: aborting rejects with the signal's reason.
      return new Promise((resolve, reject) => {
        const onAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
        signal.addEventListener("abort", onAbort, { once: true });
        result.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
      });
    },
    on: (event: string, listener: (payload: unknown) => void) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(listener);
      return () => listeners.get(event)?.delete(listener);
    },
    once: (event: string, listener: (payload: unknown) => void) => {
      const off = (globalThis as any).mygo.on(event, (p: unknown) => {
        off();
        listener(p);
      });
      return off;
    },
  };
}
