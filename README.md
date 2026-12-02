# Iris

基于 [MyGo](https://github.com/egoist/mygo)（纯 Go 零 CGO + 系统原生 WebView）、React 19、TypeScript 与 CodeMirror 6 构建的轻量桌面端文档协作空间。

核心工作模型：**只读正式版 + 自动隔离 Git Worktree 草稿沙盒 + 非阻塞本地 AI Agent 协作与审核合并**。

## 核心特性

- **只读正式主视图**：打开任意本地文件夹或 Git 知识库，默认以干净的只读排版模式浏览（支持 Markdown、Shiki 代码高亮、`[[双链]]`、大纲跳转，以及 PDF / HTML / 图像 / 音视频 / CSV 预览）。
- **自动隔离草稿沙盒**：点击编辑即可在后台自动创建独立 Git Worktree 草稿（存于 `~/.iris/worktrees/<repo-hash>/`），同时支持自动发现外部 AI Agent 正在工作的 Worktree 与本地会话，避免互相覆盖。
- **CodeMirror 6 行内实时编辑**：支持 Markdown Live Preview、自动防抖保存与 Diff 对比视图。
- **本机 AI Agent 协作与合并**：右侧非阻塞协作栏支持直接调用本机已安装的 `agy`、`claude`、`codex`、`gemini` CLI 在草稿沙盒内修改文档、续聊历史会话，或生成结构化 Merge Prompt / GitHub PR 审核合并。
- **原生体验与自动更新**：macOS 原生沉浸式标题栏、深浅双色主题、全键盘快捷流（`⌘K` 搜索、`⌘\` 侧栏、`⌘I` AI 修改）以及 Ed25519 签名校验的应用内更新。

## 本地开发

### 环境要求

- Go 1.27+
- [Bun](https://bun.sh/)
- 系统 `git`（可选安装 `gh` 及本机 AI Agent CLI：`agy` / `claude` / `codex` / `gemini`）

### 常用命令

```bash
# 安装前端依赖
bun install

# 启动完整桌面端热重载开发模式
bun run dev

# 仅启动前端预览服务（自动启用开发态 Mock）
bun run dev:web

# 运行 Go 单元测试与前端类型检查
go test -v ./...
bun run typecheck

# 打包 macOS .app（跳过 DMG）
bun run build:app
```

## 安全说明

- 本地文件预览服务仅绑定 `127.0.0.1` 随机端口并启用单会话随机 Token 与符号链接边界校验；HTML 预览 iframe 运行在 `sandbox` 模式下。
- 在右侧协作栏使用本机 AI Agent 执行编辑或合并时，Iris 会以允许编辑模式调用对应 CLI 在当前草稿 Worktree 中修改文件；打开来源不明的仓库时请注意防范文档中的 Prompt Injection。

## License

[MIT](./LICENSE)
