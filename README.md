# Iris

A lightweight desktop workspace for reading, editing, and reviewing documents alongside local AI agents, without needing to know Git.

Iris is built with [MyGo](https://github.com/egoist/mygo) (pure Go, zero CGO, native system WebView), React 19, TypeScript, and CodeMirror 6.

## How it works

Iris is built around three ideas:

1. **Read-only main version.** Opening a folder or Git repository shows a clean, read-only view of the current main branch. Nothing you do while browsing can change it.
2. **Isolated drafts.** When you click **Start editing**, Iris creates a separate Git worktree in the background (under `~/.iris/worktrees/<repo-hash>/`). Every edit happens there, so your changes and the AI agents working in parallel never overwrite each other.
3. **AI edits and reviewed merges.** A side panel that never blocks the editor lets you ask a local agent CLI to change the draft. When the draft is done, Iris either opens a GitHub PR or generates a structured merge prompt for an agent to check and merge.

## Features

- **Rich reading view**: Markdown with Shiki syntax highlighting, `[[wiki links]]`, and a clickable outline. It also previews PDF, HTML, images, audio and video, and CSV files.
- **Draft sandboxes**: Iris creates and cleans up worktrees for you. It also finds worktrees and sessions that external AI agents created, so you can see who is working on what.
- **Live editing**: CodeMirror 6 shows a Markdown live preview, saves automatically with a short delay, and has a diff view.
- **Local agent integration**: works with the `agy`, `claude`, `codex`, and `gemini` CLIs already on your machine. They can edit inside a draft, continue past sessions, or merge a finished draft.
- **Native feel**: macOS inset title bar, light and dark themes, keyboard shortcuts (`⌘K` search, `⌘\` toggle sidebar, `⌘I` AI edit), and in-app updates checked against an Ed25519 signature.

## Getting started

### Requirements

- Go 1.27+
- [Bun](https://bun.sh/)
- `git` on your `PATH`
- Optional: the [`gh`](https://cli.github.com/) CLI for GitHub PRs, and any of the `agy` / `claude` / `codex` / `gemini` agent CLIs

### Development

```bash
# Install frontend dependencies
bun install

# Run the full desktop app with hot reload
bun run dev

# Run only the frontend in a browser, backed by a dev-only mock of the Go API
bun run dev:web
```

### Testing and building

```bash
# Go unit tests
go test -v ./...

# Frontend type check
bun run typecheck

# Regenerate the typed TS client (src/mygo.ts) after changing Go bindings
bun run generate

# Build the macOS .app (skips the DMG)
bun run build:app
```

## Project layout

| Path | Purpose |
| --- | --- |
| `main.go` | Window setup, service bindings (`AppService`), and agent log streaming |
| `internal/workspace/` | Knowledge bases, draft worktree lifecycle, external worktree discovery, wiki links, and search |
| `internal/agent/` | Merge/edit prompt builders, agent CLI process management, and session discovery |
| `internal/gitcli/` | Wrappers around the system `git` and `gh` CLIs |
| `internal/assetserver/` | Local file preview server |
| `internal/updater/` | Signed in-app updates from GitHub Releases |
| `src/App.tsx` | Main app shell, autosave, context switching, and keyboard shortcuts |
| `src/components/` | Reader, editor, file tree, right panel, diff viewer, and other UI |
| `src/previewBridge.ts` | Browser mock of the Go API, active only in `bun run dev:web` |

## Releases

Pushing a version tag or publishing a GitHub release runs [`.github/workflows/release.yml`](.github/workflows/release.yml). That workflow builds a signed, notarized Apple Silicon DMG and the auto-update feed.

## Security

- The local preview server only listens on `127.0.0.1` with a random port. Each session gets a random token, and the server refuses symlinks that point outside the repository. HTML previews run inside a sandboxed `iframe`.
- When you run an AI edit or merge, Iris starts the agent CLI with edit permissions inside the current draft worktree. Be careful with repositories from untrusted sources: their documents may contain prompt injection.

## License

[MIT](./LICENSE)
