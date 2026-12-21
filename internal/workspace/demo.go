package workspace

import "iris/internal/i18n"

// Select a complete sample once so file names and wiki links always agree.
func demoFiles() map[string]string {
	if i18n.English() {
		return map[string]string{
			"README.md": `# Welcome to Iris

Work alongside **AI agents** in this workspace, even if you have never used Git.

## Getting started

1. **Edit directly**. Open a file on the main branch. Changes save locally as you type.
2. **Create a draft**. Choose New draft to start from the latest commit, or move your current changes into a draft from the Commit panel.
3. **Commit and push**. Review your changes before committing locally or pushing to a remote.

## Quick links

- [[Product roadmap]]
- [[Working with AI]]
- [[Weekly sync]]
`,
			"Planning/Product roadmap.md": `# Product roadmap

> Try **Live Preview** and wiki links. Return to [[README]].

## Phase 1 — The basics

- [x] Sync the main branch automatically
- [x] Isolate drafts in Git worktrees
- [x] List personal drafts alongside external agent worktrees
- [x] Submit a PR and copy merge instructions or run a local agent

## Phase 2 — Collaboration

- [ ] Compare rich text changes
- [ ] Clean up merged worktrees automatically
- [ ] Store pasted images with relative paths

` + "```mermaid\n" + `flowchart LR
  Read[Main] --> Task[Draft worktree]
  Task --> PR[Open PR]
  PR --> Agent[Agent merge]
  Agent --> Read
` + "```\n",
			"Team notes/Working with AI.md": `# Working with AI

When multiple agents and people edit the same workspace, follow these guidelines.

1. **Separate tasks**. Start a draft for each topic so edits stay independent.
2. **Resolve conflicting meanings together**. Agents can merge formatting and separate passages. Ask them to pause and compare conflicting wording or data.
3. **Keep wiki links intact**. Link to other notes by name, such as [[Product roadmap]].
`,
			"Team notes/Weekly sync.md": `# Weekly sync

## 2026-11-30

### Progress
- Designed the core Iris worktree model
- Chose MyGo and CodeMirror 6 for the desktop app

### Next steps
- Try editing this paragraph, then choose View changes.
`,
		}
	}
	return map[string]string{
		"README.md": `# 欢迎来到 Iris 知识库

这是一个无需懂 Git 也能与 **AI Agents 并行协作**的文档空间。

## 核心工作方式

1. **直接编辑**：打开主分支里的文件即可修改，改动自动保存到本地。
2. **独立草稿**：点「新建草稿」从已提交的版本开始，或在提交面板将现有改动转为草稿。
3. **提交与推送**：先查看改动，再决定是否提交到本地或推送到远端。

## 快速跳转

- 查看 [[产品路线图]]
- 查看 [[人机协作规范]]
- 查看 [[每周同步纪要]]
`,
		"项目规划/产品路线图.md": `# 产品路线图

> 本文档演示 **Live Preview** 实时排版与双链跳转，返回 [[README]]。

## Phase 1：最小可用闭环

- [x] 主视图自动同步主干
- [x] 点击编辑自动创建 Worktree Task 沙盒
- [x] 侧边栏并行展示个人 Tasks 与外部 Agent Worktrees
- [x] 提交 PR + 一键复制 Merge Prompt / 唤起本地 Agent CLI

## Phase 2：深度人机协作

- [ ] 富文本级文档 Diff 对比
- [ ] 自动清理已合并的 Worktree
- [ ] 粘贴图片自动归档至相对路径

` + "```mermaid\n" + `flowchart LR
  Read[主分支] --> Task[Worktree 草稿任务]
  Task --> PR[自动提交 PR]
  PR --> Agent[Agent 智能合并]
  Agent --> Read
` + "```\n",
		"团队笔记/人机协作规范.md": `# 人机协作规范

当人类和多个 AI Agent 同时编辑同一个知识库时，遵循以下三条约定：

1. **永远不直接改主工作区**：每个独立主题开一个 Task，互不干扰。
2. **语义冲突交给人类拍板**：排版、空行、不同段落由 Agent 自动合并；同一句话或数据指标冲突时，Agent 必须暂停并给出中文对比。
3. **保持双链有效**：文档之间优先使用 ` + "`[[文档名]]`" + ` 互链，例如回到 [[产品路线图]]。
`,
		"团队笔记/每周同步纪要.md": `# 每周同步纪要

## 2026-11-30

### 进展
- 完成 Iris 核心 Worktree 抽象设计
- 确定使用 MyGo + CodeMirror 6 构建轻量桌面端

### 待办
- 试着直接修改本段内容，然后点击「查看改动」。
`,
	}

}
