<p align="center">
  <img src="src/assets/iris-logo.png" alt="Iris" width="88" />
</p>

<h1 align="center">Iris</h1>

<p align="center">
  <b>A desktop workspace for collaborative writing with multiple AI agents.</b><br />
  Choose Edit to change a document on the local main branch, or work with AI in an isolated draft and review before merging.
</p>

<p align="center">
  macOS (Apple Silicon) · Native Shell 0.11.1 · AppKit · Go · MIT
</p>

<p align="center">
  <b>English</b> · <a href="./README.zh-CN.md">简体中文</a>
</p>

---

**NSH experiment**   The [native Markdown editor](docs/native-editor.md) supports inline preview and selection actions. Run `bun run build:app` to create `build/nsh/Iris NSH.app`. See the [migration report](docs/nsh-experiment.md) for coverage and measurements. Published downloads and earlier demos below still refer to the MyGo release.

## Overview

Iris manages local documents and Git-based knowledge bases. Edit the main branch directly for routine revisions, or create separate drafts for changes that require review or parallel work.

| Workflow | Action |
| --- | --- |
| Edit a document | Double-click Markdown text. Changes are saved locally. Commit and push separately. |
| Create a draft | Select **New draft** to create a separate branch and worktree. The main version remains unchanged. |
| Coordinate agents | Open **All drafts** to review changes, conversations and merge status across drafts. |
| Import material | Select **Import** to add files, links or text. An agent organizes the material in a new draft. |
| Review changes | Select **View changes** to compare files, then use the **Merge** panel to commit or merge the draft. |

---

## Collaboration workflow

```mermaid
flowchart LR
    A[Main version] -- New draft --> B[Isolated draft]
    B -- Manual or AI edits --> B
    B -- Commit and open PR --> C[In review]
    C -- Merge into main --> A
    B -- Local merge --> A
    X[External agent worktree] -. Automatic discovery .-> D[Read-only preview]
```

The **main version** is the repository’s primary working directory. Iris fetches remote updates in the background and only attempts a fast-forward merge when the working directory has no uncommitted changes.

Each **draft** has a separate branch (`task/<time>-<title>`) and Git worktree under `~/.iris/worktrees/<repo-hash>/`. Each draft has its own files and conversation history.

**Review and merge** options depend on the repository configuration. With a GitHub remote, Iris can push the draft branch and open a pull request. Local repositories use commits on the draft branch.

> Choose **Settings → Language** to switch between English, Simplified Chinese and the system default. Iris uses Simplified Chinese for Chinese system locales and English otherwise. The choice is saved locally and applies to new agent instructions. Your documents and previous conversations stay as written.

---

## Features

### Reading and search

- Open a local folder or Git repository. Browsing files does not require Git initialization.
- Formatted Markdown, `[[wiki link]]` navigation, relative links, and `#heading` / `#L42` anchors.
- A clickable outline in the right panel: headings for docs, and functions / classes / types and other symbols for code (parsed with Lezer), with a filter.
- Previews for many formats: Markdown, HTML (in a sandboxed iframe), PDF, images, audio and video, CSV / TSV tables, and Shiki syntax highlighting for dozens of languages.
- `⌘K` searches the whole repo: VS Code-style fuzzy matching on file names and paths, followed by full-text hits. `filename:42` jumps straight to a line.
- Select **Open sample workspace** on the welcome screen to explore sample documents (`~/.iris/demo-vault`).

### Editing and saving

- On main or in your own draft, double-click Markdown text or click **Edit**. Applying formatting to selected text also starts an undoable edit. Click **Done** to save and return to reading.
- CodeMirror 6 inline live preview: what you see is close to the rendered result, but the file stays plain Markdown.
- Debounced autosave. Changes are written to disk before you switch files or close the window (`⌘W`).
- A per-file diff of each draft against the main version.
- Git history in the right panel: all commits, the history of the open file (across renames), or how the selected lines changed, each with its diffs.
- New files and folders go directly into the current checkout.

### AI collaboration

- **AI edit** in the right panel runs an agent CLI already installed on your machine, editing files **inside the current draft folder**. Iris creates a draft by default. When editing the main branch, you can explicitly allow AI to edit it directly.
- Built-in prompt templates: polish the writing, summarize key points, check formatting and wiki links, translate to English. Templates only fill in the input box; they never run on their own.
- Several drafts can each run their own agent at the same time. Status is tracked per draft, and you can stop any run.
- Iris finds past `claude` / `codex` / `agy` sessions for this repo and its worktrees, so you can read their history and **continue the conversation**.

### Review and merge

- Enter a title and description in the **Merge** panel. Select **Merge into main** to commit and start an AI-assisted merge. If no local assistant is available, commit the changes and copy the merge instructions to an external assistant.
- Merge instructions allow agents to resolve formatting, blank-line and separate-paragraph conflicts. If versions of the same passage differ in meaning, the agent is instructed to pause, explain the differences in the interface language and recommend a resolution.
- PR status (in review / merged / closed) refreshes each time the repo syncs. After a merge you can delete the draft (with a confirmation).

### Desktop integration

- Immersive macOS title bar, light and dark themes, and left and right sidebars you can resize (widths are remembered).
- In a narrow window, opening the right panel collapses the left sidebar so the text keeps a comfortable width, and closing it brings the sidebar back.
- In-app updates, verified with Ed25519 signatures, with delta patches. Iris checks every 30 minutes; one click downloads the update and restarts.

---

## Getting started

### Install

Download the latest `iris-<version>-arm64.dmg` from [GitHub Releases](https://github.com/elricym/iris/releases) and drag it into Applications. Only macOS on Apple Silicon is available for now.

### Requirements

| Tool | Required? | Used for |
| --- | --- | --- |
| `git` | **Yes** (for editing) | Draft worktrees, commits, sync |
| `gh` | Optional | Pushing and creating / tracking GitHub PRs (run `gh auth login` first) |
| `claude` / `codex` / `agy` / `gemini` | Optional; any one is enough | AI edit, AI merge, continuing sessions |

> Iris adds Homebrew and other common install paths automatically, so these commands are found even when you launch the `.app` from Finder. The welcome screen shows what it detected.

### First run

1. Open Iris and select **Open local folder** or **Open sample workspace**.
2. Browse the file tree on the left. Double-click Markdown text to edit it in place.
3. Type directly on the main branch, choose **New draft** for isolation, or press `⌘I` to open the AI panel.
4. For direct edits, review the changes and commit locally. Push when ready. For drafts, review the merge panel before starting the merge.

### Keyboard shortcuts

| Shortcut | Action |
| --- | --- |
| `⌘K` | Search files and full text (`↑` / `↓` / `Enter` to pick) |
| `⌘N` | New file in the current folder |
| `⌘⇧G` | Toggle the draft overview while keeping your document open. Select a draft for files, conversations, merge and cleanup actions. |
| `⌘I` | Open **AI edit** in the right panel |
| `⌘\` | Show / hide the left sidebar |
| `⌘W` | Save, then close the window |

---

## Data and security

**What Iris stores, and where:**

| Path | Contents |
| --- | --- |
| `~/.iris/state.json` | Recently opened repos and draft metadata (title, branch, PR status) |
| `~/.iris/worktrees/<repo-hash>/` | One Git worktree per draft |
| `~/.iris/demo-vault/` | The sample knowledge base (only created if you open it) |

**Sync and data handling**

- Iris only fast-forwards a clean working tree, preserving uncommitted changes.
- Batch cleanup excludes external worktrees by default.
- Iris calls AI services through locally installed command-line tools. The selected agent’s configuration and data policies determine whether document content is sent to external services.

**Security boundaries:**

- The local file preview server binds only to a random port on `127.0.0.1`, uses a random per-session token, and checks that symlinks don't escape the repo root. HTML previews run in a `sandbox` iframe.
- When the right panel runs an agent, it runs in edit-allowed mode (for example `claude --permission-mode acceptEdits`), with its working directory set to the current draft worktree or the main repository when explicitly selected. Be careful with repos from unknown sources: their documents may contain prompt injection.

---

## Development

### Requirements

- Go 1.27+
- [Bun](https://bun.sh/)
- System `git`

### Common commands

```bash
# Install frontend dependencies
bun install

# Native AppKit dev mode on macOS 14+. First use downloads and verifies NSH.
bun run dev
bun run check:nsh
bun run test:nsh

# Original MyGo + Vite frontend
bun run dev:mygo

# Frontend only (http://localhost:5173), with a dev-only mock that injects
# a sample knowledge base, drafts, outside agents and streaming logs for UI work in the browser
bun run dev:web

# Regenerate the typed TS client src/mygo.ts after changing Go bindings
bun run generate

# Tests and type checks (same as CI)
go vet ./...
go test -v ./...
bun run test
bun run typecheck

# Build the macOS .app (skips the DMG, fast)
bun run build:app
bun run build:mygo:app
bun run bench:nsh
```

For macOS loading, rendering and Zed measurements, see the [benchmark guide](./benchmarks/README.md).

See [AGENTS.md](./AGENTS.md) for detailed development and UI review guidelines.

---

## License

[MIT](./LICENSE)
