<p align="center">
  <img src="src/assets/iris-logo.png" alt="Iris" width="88" />
</p>

<h1 align="center">Iris</h1>

<p align="center">
  <b>A desktop workspace for writing docs with people and multiple AI agents.</b><br />
  Double-click Markdown text to edit the local main branch directly, or work with AI in an isolated draft and review before merging.
</p>

<p align="center">
  macOS (Apple Silicon) · Pure Go, zero CGO + native system WebView · React 19 · CodeMirror 6 · MIT
</p>

<p align="center">
  <b>English</b> · <a href="./README.zh-CN.md">简体中文</a>
</p>

---

## Why Iris

More and more teams keep their knowledge base, product docs, proposals and weekly reports in a Git repository. The reason is simple: **AI agents (Claude Code, Codex, Gemini CLI…) work best inside a Git repo**. They can read the whole repo for context, edit files directly and open PRs.

In practice, though, a few things get in the way:

| The situation | What you'd usually do | In Iris |
| --- | --- | --- |
| You just want to **read** a doc, but you get raw Markdown with no outline and links you can't click | Switch editors, install plugins, or read it on GitHub | The default view is a formatted **live preview** with an outline, `[[wiki links]]`, code highlighting, and previews for PDFs, images and tables |
| You want to change one sentence but are afraid of messing up the main branch, and `branch` / `worktree` mean nothing to you | Learn Git first, or edit the main folder and hope for the best | Click **New draft**. Iris quietly creates an **isolated draft** (a Git worktree). The main version doesn't change at all |
| Several agents are editing the same repo, overwriting each other, and you can't tell who is changing what | Create worktrees by hand, open a terminal per agent, keep track of paths | Every draft is isolated by design. Iris also **finds** worktrees and sessions that outside agents are already using and shows them in the sidebar |
| You ask an AI to edit a doc, and a chat dialog takes over the whole screen | Switch to a terminal and wait | The right panel runs your local `claude` / `codex` / `agy` / `gemini` **in the background**. You keep reading and writing while its output streams in |
| You're done, and now you need to commit, push, open a PR and resolve conflicts | A string of Git commands, and deciding yourself which version wins in a conflict | **Submit for review** commits, pushes and opens a PR in one step. Then one more click has an AI merge it using **structured merge instructions**: it resolves mechanical conflicts itself and **stops to ask you** about real disagreements |

In short: **Iris uses Git as a safety net you never have to see.** Non-engineers can edit with confidence without learning Git. Heavy users can run many agents at once, each in its own space, then review and merge in order.

### Who it's for

- **Non-engineers who are afraid of breaking the repo** (product managers, operators, researchers, writers): three steps, *read → new draft → submit for review*, cover the whole workflow. Every risky action (deleting a draft, merging) asks for confirmation, and external worktrees are unchecked by default during batch cleanup.
- **Heavy users running several agents at once**: one window shows every draft, whether you or an agent created it, together with its conversations, which files it changed and how it differs from the main version.

---

## How it works

```mermaid
flowchart LR
    A["📖 Main version<br/>your repo folder"] -- "New draft / ⌘I" --> B["✏️ Isolated draft<br/>~/.iris/worktrees/…"]
    B -- "you edit" --> B
    B -- "AI edit in the right panel<br/>claude / codex / agy / gemini" --> B
    B -- "Submit for review<br/>commit + push + PR" --> C["🔍 In review"]
    C -- "Let AI merge<br/>no conflict: merge<br/>real conflict: ask you first" --> A
    X["🤖 Outside agents' worktrees / sessions"] -. "auto-discovered, read-only preview, resumable" .-> B
```

**Three core ideas:**

1. **Main version**: the contents of your repo folder. Markdown opens in reading view. Edits autosave locally. Commit and push are separate actions. If the repo has a remote, Iris syncs it safely in the background: only `fetch` plus a `--ff-only` fast-forward, and never when the main folder has uncommitted changes.
2. **Draft**: when you choose New draft, Iris creates a Git worktree on its own branch (`task/<time>-<title>`) under `~/.iris/worktrees/<repo-hash>/`. It is fully isolated from the main version and from other drafts. Changes save automatically as you type, and you can view the diff at any time.
3. **Review and merge**: when you submit, Iris pushes and opens a PR if the repo has a GitHub remote. For a local-only repo, it commits to the draft branch. You can then have a local agent merge it using the instructions Iris generates, or copy those instructions to any agent you like.

> Choose **Settings → Language** to switch between English, Simplified Chinese and the system default. Iris uses Simplified Chinese for Chinese system locales and English otherwise. The choice is saved locally and applies to new agent instructions. Your documents and previous conversations stay as written.

---

## Features

### Reading: open and read

- Open any local folder or Git repo. Folders without Git can still be browsed; when you want to edit, one click initializes Git.
- Formatted Markdown, `[[wiki link]]` navigation, relative links, and `#heading` / `#L42` anchors.
- A clickable outline in the right panel: headings for docs, and functions / classes / types and other symbols for code (parsed with Lezer), with a filter.
- Previews for many formats: Markdown, HTML (in a sandboxed iframe), PDF, images, audio and video, CSV / TSV tables, and Shiki syntax highlighting for dozens of languages.
- `⌘K` searches the whole repo: VS Code-style fuzzy matching on file names and paths, followed by full-text hits. `filename:42` jumps straight to a line.
- First time? The welcome screen can open a sample knowledge base (`~/.iris/demo-vault`) in one click.

### Editing: change things without worry

- On main or in your own draft, double-click Markdown text or click **Edit** (编辑). Applying formatting to selected text also starts an undoable edit. Click **Done** (完成) to save and return to reading.
- CodeMirror 6 inline live preview: what you see is close to the rendered result, but the file stays plain Markdown.
- Debounced autosave. Changes are written to disk before you switch files or close the window (`⌘W`).
- A per-file diff of each draft against the main version.
- New files and folders go directly into the current checkout.

### AI collaboration: edits beside you, no interruptions

- **AI edit** in the right panel runs an agent CLI already installed on your machine, editing files **inside the current draft folder**. Iris creates a draft by default. When editing the main branch, you can explicitly allow AI to edit it directly.
- Built-in prompt templates: polish the writing, summarize key points, check formatting and wiki links, translate to English. Templates only fill in the input box; they never run on their own.
- Several drafts can each run their own agent at the same time. Status is tracked per draft, and you can stop any run.
- Iris finds past `claude` / `codex` / `agy` sessions for this repo and its worktrees, so you can read their history and **continue the conversation**.

### Review and merge: finish cleanly

- **Submit for review** has two steps: ① give it a title and a note and commit (with a remote, Iris also pushes and opens a PR); ② let an AI merge it, or copy the merge instructions.
- The merge instructions Iris generates tell the agent to check that Markdown structure, image paths and wiki links are intact, and to **resolve only mechanical conflicts** on its own. If the same passage was changed to mean different things, the agent must **stop, show both versions side by side in plain language, suggest a resolution, and wait for you**.
- PR status (in review / merged / closed) refreshes each time the repo syncs. After a merge you can delete the draft (with a confirmation).

### Native feel

- Immersive macOS title bar, light and dark themes, and left and right sidebars you can resize (widths are remembered).
- In a narrow window, opening the right panel collapses the left sidebar so the text keeps a comfortable width.
- In-app updates, verified with Ed25519 signatures, with delta patches.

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

1. Open Iris and pick a folder (or open the sample knowledge base).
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

**What Iris never does:**

- Overwrite uncommitted changes during sync. Iris only fast-forwards a clean working tree.
- Automatically remove external worktrees. Batch cleanup leaves them unchecked by default.
- Upload your documents: every AI call goes through a CLI already installed and signed in on your machine. Iris has no server of its own.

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

# Full desktop dev mode with hot reload (MyGo + Vite)
bun run dev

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
```

See [AGENTS.md](./AGENTS.md) for detailed development and UI review guidelines.

---

## License

[MIT](./LICENSE)
