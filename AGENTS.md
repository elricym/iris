# Iris Development and Review Guide

> A desktop document collaboration workspace built on `egoist/mygo` (pure Go, zero CGO, native system WebView) + React 19 + TypeScript + CodeMirror 6. Its core model is: **direct local editing by default + isolated Git worktree drafts + non-blocking AI edits in the right panel (`agy`/`claude`/`codex`) with reviewed merges**.

---

## Architecture at a glance

- **Go backend**
  - `main.go`: MyGo window configuration (`TitleBarHiddenInset` immersive title bar), the `AppService` binding, and the `AgentLog` streaming event.
  - `internal/gitcli/`: wrappers around the system `git` / `gh` CLIs (fills in `PATH` for macOS `.app` launches). `history.go` is the read-only history behind the right panel's **历史** tab: `RepoHistory`, `FileHistory` (`--follow`, each commit with the path the file had then; takes a growing limit, since git applies `--skip` before `--follow` filters), `GetLineHistory` (`git log -L`, after `mapLinesToHead` turns working tree line numbers into HEAD's through a `-U0` diff), `GetCommitDetail` (merges against their first parent) and `GetCommitDiff` (cut at 200 KB; an empty SHA is the uncommitted changes). Commit ids must be hex and paths local, so neither is ever read as a git option.
  - `internal/workspace/`: knowledge base management, draft worktree lifecycle (isolated under `~/.iris/worktrees/<repo-hash>/`), discovery of external agent worktrees, wiki link resolution, and search.
  - `internal/agent/`: structured merge/edit prompt builders (edit prompts can name several focus documents for continuous reading) and streaming process management for the local `agy` / `claude` / `codex` / `gemini` CLIs.
  - `internal/mcpclient/` + `internal/datasource/`: external data sources (design: `docs/external-data-sources-design.md` on the `external_data_sources_notebook` branch). `datasource` holds the provider/capability contracts, credential storage (the desktop app uses a private `0700`/`0600` file store under `~/.iris/credentials` by default so ad-hoc signed rebuilds never trigger Keychain password prompts; `IRIS_CREDENTIAL_STORE=keychain` opts in to the macOS Keychain; never a silent fallback between the two), the shared `Retry-After`-aware rate limiter and the `Manager` behind the `*Source*` bindings; `datasource/notion` is the Notion provider with an MCP OAuth driver and an Internal Token REST fallback whose differences are reported in `AuthInfo.Features`. Its `Library` (`library.go`, `cache.go`) mirrors what the user **mounted** (pages with their subpages, whole databases, or single database entries; persisted in `index.json`) read-only for the sidebar. A database is always a container whose children are its entries (`database.go`: MCP `notion-query-data-sources` rows mode, REST `/v1/data_sources/{id}/query`), never a page; children load lazily, pages normalized to clean Markdown (`markdown.go`, `rest_markdown.go`) and cached under `~/.iris/sources/notion/<scope>/` (never inside a Git repo; the scope follows the active credential and is deleted on disconnect), plus a 15-minute incremental background sync tied to `appCtx` that only re-reads mounts and the pages the user expanded or read, and reports through the `notion:sync` event.
  - `internal/notionimport/`: **导入到仓库** — turns a Notion page (optionally its subpage tree, ≤5 levels / ≤50 pages) or a database's entries (never the database itself) into Markdown inside the chosen worktree via `ImportNotionToRepo` (`main.go`, reading through `notion.Library.ExportNode`, which never touches the sidebar cache). It reads everything before writing, sanitizes titles into file names, refuses `..`/absolute/`.git` targets and symlinked directories, renames on conflict unless told to overwrite, writes each file atomically, adds optional source frontmatter (no credentials), and optionally downloads images into `<targetDir>/assets/` through a fetcher that only dials public addresses (checked on the dialed IP and on redirects; 15 MB, 30 s, 100 images).
  - `internal/datasource/gdrive/` + `internal/gdriveimport/`: Google Drive read-only provider and importer. Authenticates directly from the desktop app via loopback PKCE (`127.0.0.1:<port>/callback`) using either the default **Google Picker** (`google-picker`, `drive.file` + Desktop OnePick `trigger_onepick=true&allow_multiple=true` — no cloud backend, no CASA restricted-scope audit) or optional full-drive read-only OAuth (`google-oauth`, `drive.readonly`). Built-in Desktop OAuth credentials are injected via `-ldflags` (`DefaultClientID`/`DefaultClientSecret`), env vars (`IRIS_GDRIVE_CLIENT_ID`/`IRIS_GDRIVE_CLIENT_SECRET`), or an optional custom `credentials.json` stored in `CredentialStore`. `Library` caches mounted/opened files under `~/.iris/sources/gdrive/<scope>/` (never inside a Git repo; `blobs/` capped at 200 MB LRU and unregistered from `assetserver` on disconnect/account switch), exports Google Docs to cleaned Markdown with local blob images, Sheets to CSV, Slides to PDF + text extract, syncs incrementally every 15 minutes via the Drive Changes API (`gdrive:sync`), feeds `SearchAll` as `source: "gdrive"`, and supports `ImportGDriveToRepo` (`internal/gdriveimport/`, ≤5 levels / ≤50 files / 100 MB, public-IP image fetcher).
- **Frontend**
  - `src/App.tsx`: main shell, safe debounced saving and context switching, keyboard shortcuts (`⌘K` search, `⌘\` sidebar, `⌘I` AI edit).
  - Dropped files: dragging files over the window shows `src/components/FileDropOverlay.tsx`, split into **查看** (left) and **交给 Agent 整理导入** (right). `App.tsx` remembers the half the user let go on and routes MyGo's native `onFileDrop` paths accordingly (`decideDropAction` in `src/lib/inbox.ts`): view opens the file in place when it is inside the open draft / main version, else in `FilePreviewDialog`; import adds it to the inbox sheet. Only file drags show the overlay, so text drags into the editor keep working.
  - `src/components/InboxCapture.tsx`: the inbox sheet. An agent organizes the material into a fresh draft; it writes `.iris-inbox/<batch>/plan.json` and Go (`internal/workspace/ingest.go`) applies the moves, with unplaced items landing in `inbox/`.
  - Sidebar layout: main branch, drafts, bookmarks, files and each connected source follow each other in `.sidebar-scroll`, the only scroll bar in the sidebar. `src/components/SidebarSection.tsx` is the one collapsible header (28px, a quiet `detail` after the title, a plain count, at most two hover actions, the rest in a `⋯` menu; `page` gives the title a click of its own, as for the drafts overview). Rows pass only their depth (`rowDepth`); `src/style.css` puts them on one grid: 28px rows, chevrons at 8px, icons and section titles at 26px, 14px per level. Open states live together in `iris:sidebar-sections:v1` (`src/lib/sidebarSections.ts`). The inbox button sits next to the search trigger so its drop zone never scrolls away.
  - `src/components/FileTreeSection.tsx` + `FileTree.tsx`: the local file tree. Folder states are the pure model in `src/lib/treeExpansion.ts`, kept per listed root: the default (open up to 80 nodes) is decided once when a root is first listed, "折叠全部子目录" keeps a snapshot to restore, and `⌥`-click folds a whole subtree. Opening a file reveals and scrolls to it once; a folder the user closes afterwards stays closed and is emphasized instead. The section is hidden with `hidden`, never unmounted; creating a file opens it.
  - `src/components/BookmarkSection.tsx`: sidebar bookmarks sorted into one level of folders. Stored per worktree in `localStorage` by `src/lib/reading.ts`, never in the repo; deleting a folder keeps its bookmarks. Bookmarks and file tree rows drop into folders through the same pointer drag as split view (`startInternalDrag` in `App.tsx`); `BookmarkFolderPicker.tsx` is the folder menu shared with the document's bookmark button.
  - Notion & Google Drive bookmarks: Notion pages are stored as `notion:<32 hex id>` (`src/lib/notionBookmarks.ts`, titles in `iris.notionTitles.v1`) and Google Drive files as `gdrive:<case-sensitive id>` (`src/lib/gdriveBookmarks.ts`, titles in `iris.gdriveTitles.v1`) in the same per-worktree list and folders as local bookmarks. Bookmarks open in `NotionPageView` / `GDriveFileView`; disconnected or inaccessible items explain themselves instead of opening.
  - `src/components/NotionImportDialog.tsx` & `src/components/GDriveImportDialog.tsx`: import forms (target folder, children/subpages, frontmatter, local images, conflict policy; `src/lib/notionImport.ts`, `src/lib/gdriveImport.ts`). `App.tsx` imports into the editable root, or into a new draft (`导入 Notion：<title>` / `导入 Google Drive：<title>`) when there is none, like `CreateFile`, then opens the main file.
  - `src/components/NotionSidebarTree.tsx` & `src/components/GDriveSidebarTree.tsx`: sidebar sections for the connected external sources, right after the file tree (settings open from the plug button in the sidebar's title bar; while nothing is connected `ConnectSourcesRow` offers one "连接…" row; the shared header parts are in `SourceSection.tsx`) — cached mounted trees (lazy folder/database expansion), a quick filter from 12 loaded nodes on, a `+` for the mount picker / file picker, and a `⋯` menu with the sync time, manual sync, collapse all and settings; `useRevealAncestors` reveals the open page once (`src/lib/notionTree.ts`, `src/lib/gdriveTree.ts`).
  - `src/components/NotionMountPicker.tsx` & `src/components/GDriveMountPicker.tsx`: mount management dialogs — Notion search + database entry selection (`src/lib/notionMounts.ts`), and Google Drive browser picker (`drive.file`) or My Drive / Shared with me / Shared Drives browser (`drive.readonly`).
  - `src/components/SearchModal.tsx` (`⌘K`): one ranked list of local files, mounted Notion pages (`source: "notion"`), and mounted Google Drive files (`source: "gdrive"`) through `SearchAll` (`main.go`), feeding cached `ExternalDoc`s into `workspace.SearchAll` so titles, breadcrumbs and cached text share local scoring and rune-aligned `MatchRange` highlights (also from the welcome screen, without a knowledge base); hits that outlive an account switch are dropped.
  - `src/components/NotionPageView.tsx` & `src/components/GDriveFileView.tsx`: read-only external document views in the main pane (`MarkdownReader` for Docs/Markdown, `RichFileViewer` for Sheets CSV / Slides PDF / images / media / code / HTML, fallback metadata card for unsupported formats) sitting above local documents like the drafts overview.
  - `src/components/ExternalSourcesDialog.tsx` & `src/components/GDriveSettings.tsx`: external source connection & sync settings inside `SettingsPage` (opt-in per source in `src/lib/plugins.ts`). `src/lib/sourceSearch.ts` holds the `LatestRequest` stale-response guard and Notion / Google Drive link allow-lists.
  - `src/components/RightPanel.tsx`: the non-blocking right panel (AI edit / Submit for review / History / clickable Outline / Notes). Running state for concurrent tasks is isolated by `taskId`. Every tab shares one width (`src/lib/rightPanel.ts`, `iris:right-panel-width:v2`, 280–600px; narrow windows and split view only clamp what is shown) and one background, tabs are text only, and a file without an outline or notes shows an empty state instead of closing the panel.
  - `src/lib/typography.ts`: applies the text sizes from the settings page (`src/lib/settings.ts`: body 12–24px, code 10–22px) as `--prose-size` / `--prose-scale` / `--code-size` and makes open CodeMirror editors re-measure. In `style.css`, sizes and spacing that belong to body text are multiples of `--prose-rem` (never `rem`, which ignores the setting), and code uses `--code-size`.
  - `src/lib/shellLayout.ts`: below 1000px the left sidebar steps aside while the right panel is open and returns with the space (24px hysteresis); switching tabs never moves it, and after the user toggles it themselves the layout leaves it alone. Closed side panels are `inert`.
  - `src/components/HistoryPanel.tsx` (right panel tab **历史**, helpers in `src/lib/history.ts`): one read-only panel with three scopes, **全部提交** (the open checkout), **当前文件** (the open document, or the one being read in the continuous stream) and **选中行**. A commit opens over the list with its files and unified diffs (`FileDiffSection` from `DiffModal`), the file it was opened from first and expanded. Badges mark commits only in the draft (`仅在草稿中`) or not pushed (`待推送`). Lines come from the code view's cursor (followed live) or from the history button in `SelectionToolbar`; `App.tsx` clears them (`historyLines`) whenever an edit or reload may have shifted the numbers. Other entries: the top bar's history button and **查看文件历史** in a file's context menu.
  - Continuous reading (local file tree only): `⌘`-click (Ctrl elsewhere) toggles files, `Shift`-click selects the visible range from the anchor (collapsed folders skipped), `⌘⇧`-click adds a range, and a folder's context menu offers **连贯阅读此目录** (≤50 files). The pure selection model lives in `src/lib/fileSelection.ts`: selections are always in file tree order, fewer than two files is no selection (the remaining file opens), tree reloads drop deleted paths, plain clicks / `switchFile` / split view clear it, and drafts of the same knowledge base keep it. Adjacent selected rows are drawn as one block (`selectionJoins`); the tree has no selection bar, since the top bar carries the count and the exit. With ≥2 files selected (and no Notion page or drafts overview on top), `App.tsx` swaps the panes (kept mounted, hidden) for `src/components/ContinuousReader.tsx`: one read-only `.document-scroll` stream with numbered section heads (title opens the file on its own, × removes it), Markdown through `MarkdownArticle` (shared with `MarkdownReader`, heading ids prefixed `doc-<i>-h-<n>`), images inline, code/CSV as code blocks, audio/video in a player (`MediaPlayer`, `preload="metadata"`, never autoplay; an unplayable codec falls back to "使用默认播放器打开"; only one `<video>`/`<audio>` in the window plays at a time — `installSingleMediaPlayback` in `src/lib/singlePlayback.ts`, installed in `main.tsx`, pauses the others on any `play` without touching their position), HTML in a sandboxed iframe with a 预览/源码 switch and PDF in WebKit's viewer, both through `ScrollTrapFrame` (`src/components/Embeds.tsx`): locked frames ignore the pointer so the wheel keeps scrolling the stream; a click unlocks, and an outside click, `Esc` or 锁定滚动 locks again. Media, HTML and PDF stream from the local asset server (`GetFileURL`, Range requests); binary/over-1 MB text files stay cards. Files load four at a time with per-file abort; one failure only marks its section. Each Markdown section owns `useAnnotations` + `SelectionToolbar`, so notes are written to that file alone. Wiki and relative links to files in the stream scroll there; others open normally. The top bar shows the badge, count and the document being read (scroll-spy), **用 AI 一起读** and **退出连贯阅读** (`Esc` too); the outline becomes two levels (documents, then H1–H4) with filter and scroll-spy. While the stream is open the AI tab shows a collapsible "当前聚焦连贯阅读中的 N 篇文档" hint and sends the paths through `RunEditAgentWithFocus` / `ResumeAgentSessionWithFocus` (`main.go`); `agent.BuildEditPrompt` lists them via `EditPromptInput.FocusFiles` (sanitized by `agent.NormalizeFocusFiles`), and single-file `RunEditAgent` calls are unchanged.
  - `src/components/MarkdownEditor.tsx` & `MarkdownReader.tsx`: CodeMirror 6 inline Live Preview and the read-only reader. When the reader knows its repository file (`localMedia`), a paragraph that is only `![](x.mp4)` (or another local audio/video path, resolved by `src/lib/localMedia.ts`, never above the root) becomes a `LocalMedia` player and inline references become links; web URLs are left alone. Reader images (Markdown and HTML) are bounded by `.markdown-prose img` (never wider than the column, never upscaled, tall images capped to one viewport) after `src/lib/readerImages.ts` strips inline sizes in the reader's own DOMPurify hook; clicking one opens `ImageLightbox`.
  - `src/previewBridge.ts`: a **dev-only** browser mock of `globalThis.mygo` (guarded by `import.meta.env.DEV`, stripped from production builds).

---

## Common commands

```bash
# Run the Go unit tests
go test -v ./...

# Regenerate the typed TS client (src/mygo.ts) from the Go bindings
bun run generate

# Start only the Vite frontend (enables the previewBridge mock, for in-browser visual review)
bun run dev:web

# Full MyGo desktop dev mode with hot reload
bun run dev

# Build the signed macOS .app (skips the DMG, ~2 seconds)
bun run build:app
```

---

## Verification policy

- **Default to unit-level verification**: for backend logic, algorithm/search upgrades, API bindings, and localized feature or component changes, unit tests (`go test ./...`), type checking (`bun run typecheck`), and a build when needed (`bun run build:app`) are sufficient. **Do not** proactively launch a browser for pixel-level UI review.
- **Run UI review only on demand**: perform the "UI review playbook" below only when the user explicitly asks for browser/visual verification, or at milestones such as a major page restructure or visual system overhaul.

---

## UI style rule: no outlines on boxes

- Do **not** draw an `outline` or an outline-like focus ring on any UI box (buttons, inputs, panels, cards, menus, code blocks, etc.). `src/style.css` resets `*:focus, *:focus-visible { outline: none; }` globally; keep it that way.
- Don't reintroduce outline-like halos either, such as `box-shadow: 0 0 0 2px var(--accent-soft)` on `:focus` / `:focus-within`. To mark focus or selection, change the existing `border-color` or `background` instead.
- Every interactive element still needs a visible keyboard focus: `src/style.css` gives `button`, `[role=tab|radio|option|menuitem|treeitem]` and links a `:focus-visible` border-color + background change. Borderless controls carry `border: 1px solid transparent` so there is a border to colour.

---

## Delivery policy: every finished task ends in a PR

- When a task is done and verified, **always** commit it on a feature branch (never directly on `main`), push it, and open a pull request against `main` with `gh pr create`. Do not stop at uncommitted or unpushed changes.
- One task, one PR: keep the scope focused and describe what changed and how it was verified in the PR body.

---

## UI review playbook (major redesigns or explicit requests only)

Only for major UI/layout redesigns, milestone sign-off, or explicit user requests, run the following **two-phase review** so that pixel-level and focus-level defects aren't missed by reading code alone:

### Phase 1: Static dual review (information architecture, error prevention, state logic)
1. **Independent design review (Assessment A)**: from an isolated perspective, review the `src/` source against Nielsen's 10 heuristics, cognitive load (number of decision points, jargon leakage), and two personas (a non-engineer afraid of breaking Git / a power user running several agents in parallel).
2. **Mechanical rule scan (Assessment B)**: run the static detector to confirm there are no basic style or accessibility violations:
   ```bash
   ~/.agents/skills/impeccable/scripts/impeccable detect --json src
   ```
   The expected exit code is `0` (`[]`).

### Phase 2: Real-pixel browser review (closes the visual loop, since WKWebView has no CDP)
The macOS MyGo app runs on `WKWebView`, which can't be attached to CDP for screenshots, so do the real-pixel, real-focus, and responsive review in a browser via the dev mock:
1. Start the frontend: `bun run dev:web` (`http://localhost:5173`; `src/previewBridge.ts` injects a sample knowledge base, draft tasks, parallel external agents, and streaming logs).
2. Using the built-in browser, check each screen at the standard desktop size **`1280×820`** and the narrow size **`860×640`**:
   - **Welcome page**: balanced layout, loading feedback, collapsed environment summary.
   - **Read-only main version**: inline code doesn't get parsed as `[[wiki links]]`, task lists have no double bullets, clicking the right-panel outline scrolls smoothly and highlights.
   - **Draft editing**: no underline on CodeMirror 6 headings, Live Preview typography matches the reader, only one solid primary button in the top bar.
   - **Non-blocking right panel**: the 5 tabs + close button stay on one line without wrapping; AI quick templates only fill the input and never auto-run; Submit for review has two clear steps and cleanup asks for confirmation.
   - **Light/dark themes + keyboard flow**: in dark mode, toasts and the agent console have no glaring white/black blocks; `⌘K` puts focus directly in the search `<input>` and `↑/↓/Enter` work immediately; with the sidebar collapsed, the top bar clears the red/yellow/green window buttons.
   - **Narrow window (`860×640`)**: opening the right panel auto-collapses the left sidebar (closing it brings the sidebar back) so the writing area stays comfortably wide; switching its tabs moves nothing.
3. Fix the issues found, re-verify each one in the browser, confirm the console has zero errors, then stop the `vite` server.
4. Run `go test ./... && bun run build:app` to rebuild and verify the `.app` bundle.
