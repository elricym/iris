# Iris 开发与审查指南

> 基于 `egoist/mygo`（纯 Go 零 CGO + 原生系统 WebView）+ React 19 + TypeScript + CodeMirror 6 构建的桌面端文档协作空间，核心模型为「只读正式版 + 自动隔离 Git Worktree 草稿 + 非阻塞右侧 AI 修改（`agy`/`claude`/`codex`）与审核合并」。

---

## 核心架构速览

- **Go 后端**
  - `main.go`：MyGo 窗口配置（`TitleBarHiddenInset` 沉浸式标题栏）、服务绑定 `AppService` 与流式事件 `AgentLog`。
  - `internal/gitcli/`：系统 `git` / `gh` CLI 封装（自动补齐 macOS `.app` PATH）。
  - `internal/workspace/`：知识库管理、Worktree 草稿生命周期（隔离存于 `~/.iris/worktrees/<repo-hash>/`）、外部 Agent Worktree 自动发现、双链解析与搜索。
  - `internal/agent/`：结构化合并/修改 Prompt 构建与本机 `agy` / `claude` / `codex` / `gemini` 流式进程调度。
- **前端工作台**
  - `src/App.tsx`：主壳层、安全防抖保存与上下文切换、快捷键（`⌘K` 搜索、`⌘\` 侧栏、`⌘I` AI 修改）。
  - `src/components/RightPanel.tsx`：非阻塞右侧协作栏（AI 修改 / 提交审核 / 可跳转大纲），多任务运行状态按 `taskId` 隔离。
  - `src/components/MarkdownEditor.tsx` & `MarkdownReader.tsx`：CodeMirror 6 行内 Live Preview 与只读排版阅读器。
  - `src/previewBridge.ts`：**仅开发态生效**的 `globalThis.mygo` 浏览器预览 Mock（`import.meta.env.DEV` 保护，生产打包自动剔除）。

---

## 常用命令

```bash
# 运行 Go 核心引擎单元测试
go test -v ./...

# 根据 Go 绑定重新生成强类型 TS 客户端 (src/mygo.ts)
bun run generate

# 仅启动前端 Vite 服务（自动启用 previewBridge Mock，用于浏览器像素走查）
bun run dev:web

# 完整 MyGo 桌面热重载开发模式
bun run dev

# 打包签名 macOS .app（跳过 dmg，约 2 秒）
bun run build:app
```

---

## 验证策略

- **默认优先单元测试验证**：后端逻辑、算法/搜索升级、API 绑定及局部功能/组件改动，直接通过单元测试（`go test ./...`）、类型检查（`bun run typecheck`）和必要时的构建验证（`bun run build:app`）即可完成验收，**不要**主动启动浏览器做 UI 像素走查。
- **按需执行 UI 走查**：仅在用户明确要求浏览器/视觉验收，或完成重大页面重构、视觉体系改版等里程碑时，才执行下方「UI 迭代审查组合拳」。

---

## UI 迭代审查组合拳（仅大改版或明确要求时执行）

仅在重大 UI / 布局改版、里程碑验收或用户明确要求时，按以下 **两阶段组合拳** 走查验收，避免只看代码漏掉像素级与焦点级缺陷：

### 第一阶段：静态双代理走查（查信息架构、防错与状态逻辑）
1. **独立 Design Review（Assessment A）**：由隔离视角对照 Nielsen 10 原则、认知负荷（决策点数、术语泄漏）与双角色（怕弄坏 Git 的非工程师 / 并行开多 Agent 的重度用户）走查 `src/` 源码。
2. **机械规则扫描（Assessment B）**：运行静态检测确认无低级样式/无障碍违例：
   ```bash
   ~/.agents/skills/impeccable/scripts/impeccable detect --json src
   ```
   期望退出码为 `0`（`[]`）。

### 第二阶段：网页真像素走查（补齐 WKWebView 无 CDP 的视觉闭环）
由于 macOS MyGo 应用基于 `WKWebView` 无法挂载 CDP 截图，统一通过开发态 Mock 在浏览器里完成真像素、真实焦点与响应式走查：
1. 启动前端服务：`bun run dev:web`（`http://localhost:5173`，`src/previewBridge.ts` 会自动注入示例知识库、草稿任务、外部并行 Agent 与流式日志）。
2. 用内置浏览器按桌面标准尺寸 **`1280×820`** 与窄窗口尺寸 **`860×640`** 逐屏验收：
   - **欢迎页**：布局平衡、加载反馈、环境摘要折叠态。
   - **只读正式版**：行内代码不误解析 `[[双链]]`、待办列表无双圆点、右侧大纲点击平滑滚动并高亮。
   - **独立草稿编辑态**：CodeMirror 6 标题无下划线、Live Preview 与阅读器排版对齐、顶栏仅一个实心主按钮。
   - **非阻塞右侧栏**：3 个 Tab + 关闭按钮单行不换行；AI 快捷模板只填入不误触发；提交审核两步清晰且清理有二次确认。
   - **深浅双色 + 键盘流**：深色模式下 Toast 与 Agent 控制台无刺眼白/黑块；`⌘K` 打开搜索框焦点直接落在 `<input>` 且 `↑/↓/Enter` 立即可用；收起侧栏后顶栏避让红黄绿窗口按钮。
   - **窄窗口适配（`860×640`）**：打开宽右侧栏时自动收起左侧栏，确保正文写作区保持舒适宽度。
3. 修复发现的问题并在浏览器中逐项复验，确认控制台零报错后关闭 `vite` 服务。
4. 运行 `go test ./... && bun run build:app` 重新打包验证 `.app` 产物。
