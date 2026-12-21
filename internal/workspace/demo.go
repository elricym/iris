package workspace

import "iris/internal/i18n"

// Select a complete sample once so file names and wiki links always agree.
func demoFiles() map[string]string {
	if i18n.English() {
		return map[string]string{
			"README.md": `# Welcome to Iris

Use this sample workspace to explore direct editing, isolated drafts and AI-assisted review.

## Getting started

1. **Edit directly**. Open a file on the main branch. Changes are saved locally as you type.
2. **Create a draft**. Choose New draft to start from the latest commit, or move your current changes into a draft from the Commit panel.
3. **Commit and push**. Review your changes before committing locally or pushing to a remote.

## Quick links

- [[Product roadmap]]
- [[Working with AI]]
- [[Weekly sync]]
`,
			"Planning/Product roadmap.md": `# Product roadmap

> This document demonstrates **Live Preview** and wiki links. Return to [[README]].

## Phase 1 — Core features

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
2. **Review semantic conflicts**. Agents can merge formatting and separate passages. Ask them to pause and compare conflicting wording or data.
3. **Keep wiki links intact**. Link to other notes by name, such as [[Product roadmap]].
`,
			"Team notes/Weekly sync.md": `# Weekly sync

## 2026-11-30

### Progress
- Designed the core Iris worktree model
- Chose MyGo and CodeMirror 6 for the desktop app

### Next steps
- Edit this paragraph and select View changes to review the revision.
`,
		}
	}
	return map[string]string{
		"README.md": `# 欢迎来到 Iris 知识库

此示例知识库介绍本地编辑、独立草稿和 AI 辅助审核的使用方式。

## 编辑与协作

1. **直接编辑**：在主分支打开并编辑文件，变更将自动保存到本地。
2. **独立草稿**：选择「新建草稿」从最近一次提交开始编辑，或在「提交」面板中将现有变更转为草稿。
3. **提交与推送**：选择「查看变更」核对内容，确认后提交至本地，并按需推送至远程仓库。

## 快速跳转

- 查看 [[产品路线图]]
- 查看 [[人机协作规范]]
- 查看 [[每周同步纪要]]
`,
		"项目规划/产品路线图.md": `# 产品路线图

> 本文档演示 **Live Preview** 实时排版与双链跳转，返回 [[README]]。

## 第一阶段：基础功能

- [x] 自动同步主分支
- [x] 通过 Git 工作树隔离草稿
- [x] 在侧边栏展示个人草稿和外部 Agent 草稿
- [x] 创建 PR 后可复制合并指令或启动本地 Agent

## 第二阶段：协作功能

- [ ] 富文本文档差异对比
- [ ] 自动清理已合并的工作树
- [ ] 粘贴图片自动归档至相对路径

` + "```mermaid\n" + `flowchart LR
  Read[主分支] --> Task[独立草稿]
  Task --> PR[自动提交 PR]
  PR --> Agent[Agent 合并]
  Agent --> Read
` + "```\n",
		"团队笔记/人机协作规范.md": `# 人机协作规范

多人或多个 AI Agent 并行编辑同一知识库时，建议遵循以下规范。

1. **按主题创建草稿**：每个主题使用独立草稿，避免并行编辑相互影响。
2. **人工确认语义冲突**：排版、空行、不同段落由 Agent 自动合并；同一段落的含义或数据存在冲突时，Agent 应暂停合并，列出差异并等待确认。
3. **保持双链有效**：文档之间优先使用 ` + "`[[文档名]]`" + ` 互链，例如 [[产品路线图]]。
`,
		"团队笔记/每周同步纪要.md": `# 每周同步纪要

## 2026-11-30

### 进展
- 完成 Iris 核心 Worktree 抽象设计
- 确定使用 MyGo + CodeMirror 6 构建轻量桌面端

### 待办
- 编辑本段内容，然后选择「查看变更」核对修改。
`,
	}

}
