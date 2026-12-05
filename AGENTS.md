# Iris Development and Review Guide

> A desktop document collaboration workspace built on `egoist/mygo` (pure Go, zero CGO, native system WebView) + React 19 + TypeScript + CodeMirror 6. Its core model is: **read-only main version + automatically isolated Git worktree drafts + non-blocking AI edits in the right panel (`agy`/`claude`/`codex`) with reviewed merges**.

---

## Architecture at a glance

- **Go backend**
  - `main.go`: MyGo window configuration (`TitleBarHiddenInset` immersive title bar), the `AppService` binding, and the `AgentLog` streaming event.
  - `internal/gitcli/`: wrappers around the system `git` / `gh` CLIs (fills in `PATH` for macOS `.app` launches).
  - `internal/workspace/`: knowledge base management, draft worktree lifecycle (isolated under `~/.iris/worktrees/<repo-hash>/`), discovery of external agent worktrees, wiki link resolution, and search.
  - `internal/agent/`: structured merge/edit prompt builders and streaming process management for the local `agy` / `claude` / `codex` / `gemini` CLIs.
- **Frontend**
  - `src/App.tsx`: main shell, safe debounced saving and context switching, keyboard shortcuts (`⌘K` search, `⌘\` sidebar, `⌘I` AI edit).
  - Dropped files: dragging files over the window shows `src/components/FileDropOverlay.tsx`, split into **查看** (left) and **交给 Agent 整理导入** (right). `App.tsx` remembers the half the user let go on and routes MyGo's native `onFileDrop` paths accordingly (`decideDropAction` in `src/lib/inbox.ts`): view opens the file in place when it is inside the open draft / main version, else in `FilePreviewDialog`; import adds it to the inbox sheet. Only file drags show the overlay, so text drags into the editor keep working.
  - `src/components/InboxCapture.tsx`: the inbox sheet. An agent organizes the material into a fresh draft; it writes `.iris-inbox/<batch>/plan.json` and Go (`internal/workspace/ingest.go`) applies the moves, with unplaced items landing in `inbox/`.
  - `src/components/RightPanel.tsx`: the non-blocking right panel (AI edit / Submit for review / clickable Outline). Running state for concurrent tasks is isolated by `taskId`.
  - `src/components/MarkdownEditor.tsx` & `MarkdownReader.tsx`: CodeMirror 6 inline Live Preview and the read-only reader.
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
- **Every interactive element must still show visible keyboard focus** (WCAG 2.4.7). `src/style.css` has shared `:focus-visible` rules for buttons, tabs, tree items, menu items and links that switch `border-color` to `var(--accent)` and `background` to `var(--accent-soft)` (links get a thick underline). Borderless controls carry `border: 1px solid transparent` so there is a border colour to change. A new control that sets its own `background` or `border` must keep a visible `:focus-visible` state.

## UI style rule: use the design tokens

- Font sizes come from `--fs-2xs … --fs-display` in `src/style.css` (11 / 12 / 13 / 14 / 15 / 18 / 22 / 28px; document prose uses `--fs-prose`). Chinese UI text is never smaller than `--fs-xs` (12px); `--fs-2xs` is only for numbers, code and Latin badges.
- Radii come from `--radius-xs / sm / md / lg / pill`, spacing from `--space-1 … --space-6`. Don't add literal `px` font sizes or radii, and don't put literal font sizes or colours in inline `style={{}}`; add a class instead (see the `u-*` utilities at the end of `style.css`).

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
   - **Non-blocking right panel**: the 3 tabs + close button stay on one line without wrapping; AI quick templates only fill the input and never auto-run; Submit for review has two clear steps and cleanup asks for confirmation.
   - **Light/dark themes + keyboard flow**: in dark mode, toasts and the agent console have no glaring white/black blocks; `⌘K` puts focus directly in the search `<input>` and `↑/↓/Enter` work immediately; with the sidebar collapsed, the top bar clears the red/yellow/green window buttons.
   - **Narrow window (`860×640`)**: opening a wide right panel auto-collapses the left sidebar so the writing area stays comfortably wide.
3. Fix the issues found, re-verify each one in the browser, confirm the console has zero errors, then stop the `vite` server.
4. Run `go test ./... && bun run build:app` to rebuild and verify the `.app` bundle.
