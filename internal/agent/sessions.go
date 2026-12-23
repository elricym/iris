package agent

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"iris/internal/gitcli"
	"iris/internal/i18n"
)

// WorktreeRef links an active Git worktree path to its Iris task ID and branch.
type WorktreeRef struct {
	Path   string
	Branch string
	TaskID string
	Owner  string
}

// AgentSession represents a discoverable local CLI session (agy / claude / codex)
// associated with the current repository or one of its Git worktrees.
type AgentSession struct {
	Key          string `json:"key"`          // unique key: "<agent>:<sessionId>"
	Agent        string `json:"agent"`        // "agy", "claude", "codex"
	SessionID    string `json:"sessionId"`    // native session/conversation ID
	Title        string `json:"title"`        // human-readable title
	Preview      string `json:"preview"`      // short snippet of recent prompt/summary
	Cwd          string `json:"cwd"`          // working directory used to resume
	HasWorktree  bool   `json:"hasWorktree"`  // true if bound to an active Git worktree (not main repo root)
	WorktreePath string `json:"worktreePath"` // matched worktree root path (empty when on main repo)
	Branch       string `json:"branch"`       // git branch of worktree or session
	TaskID       string `json:"taskId"`       // matching Iris TaskInfo.ID if known
	Status       string `json:"status"`       // "running" or "idle"
	UpdatedAt    string `json:"updatedAt"`    // RFC3339 timestamp
}

// SessionMessage is a cleaned user or assistant turn from an agent session transcript.
type SessionMessage struct {
	ID        string `json:"id"`
	Role      string `json:"role"`      // "user" or "assistant"
	Content   string `json:"content"`   // readable text content
	Timestamp string `json:"timestamp"` // RFC3339 or empty
}

// DiscoverOptions configures where local agent session stores live (primarily for testing).
type DiscoverOptions struct {
	Enabled map[string]bool // nil allows all providers
	HomeDir string
}

var (
	safeSessionIDRe     = regexp.MustCompile(`^[a-zA-Z0-9._-]+$`)
	claudeEncodeCharRe  = regexp.MustCompile(`[^a-zA-Z0-9-]`)
	systemTagBlockRe    = regexp.MustCompile(`(?s)<(system-reminder|local-command-caveat|command-name|command-message|command-args|local-command-stdout|environment_context|permissions instructions|ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>.*?</[^>]+>`)
	userRequestTagRe    = regexp.MustCompile(`(?s)<USER_REQUEST>\s*(.*?)\s*</USER_REQUEST>`)
	whitespaceCollapseR = regexp.MustCompile(`\s+`)
)

// DiscoverSessions scans local agy, claude, and codex stores for sessions matching
// repoRoot or any of its active worktrees. Worktree-backed sessions are sorted first.
func DiscoverSessions(ctx context.Context, repoRoot string, worktrees []WorktreeRef, opts DiscoverOptions) []AgentSession {
	if strings.TrimSpace(repoRoot) == "" {
		return []AgentSession{}
	}
	home := opts.HomeDir
	if home == "" {
		h, err := os.UserHomeDir()
		if err != nil {
			return []AgentSession{}
		}
		home = h
	}

	matcher := newWorkspaceMatcher(repoRoot, worktrees)

	var (
		agySessions    []AgentSession
		claudeSessions []AgentSession
		codexSessions  []AgentSession
		wg             sync.WaitGroup
	)
	wg.Add(3)
	go func() {
		defer wg.Done()
		if opts.Enabled != nil && !opts.Enabled["agy"] {
			return
		}
		agySessions = discoverAgySessions(ctx, home, matcher)
	}()
	go func() {
		defer wg.Done()
		if opts.Enabled != nil && !opts.Enabled["claude"] {
			return
		}
		claudeSessions = discoverClaudeSessions(home, matcher)
	}()
	go func() {
		defer wg.Done()
		if opts.Enabled != nil && !opts.Enabled["codex"] {
			return
		}
		codexSessions = discoverCodexSessions(ctx, home, matcher)
	}()
	wg.Wait()

	all := make([]AgentSession, 0, len(agySessions)+len(claudeSessions)+len(codexSessions))
	all = append(all, agySessions...)
	all = append(all, claudeSessions...)
	all = append(all, codexSessions...)

	// Deduplicate by Key, keeping the fresher/richer entry.
	dedup := make(map[string]AgentSession, len(all))
	for _, s := range all {
		if existing, ok := dedup[s.Key]; ok {
			if (!existing.HasWorktree && s.HasWorktree) || (existing.HasWorktree == s.HasWorktree && s.UpdatedAt > existing.UpdatedAt) {
				dedup[s.Key] = s
			}
			continue
		}
		dedup[s.Key] = s
	}

	result := make([]AgentSession, 0, len(dedup))
	for _, s := range dedup {
		result = append(result, s)
	}

	// Sort: sessions with an active worktree first, then most recently updated.
	sort.Slice(result, func(i, j int) bool {
		if result[i].HasWorktree != result[j].HasWorktree {
			return result[i].HasWorktree
		}
		if result[i].UpdatedAt != result[j].UpdatedAt {
			return result[i].UpdatedAt > result[j].UpdatedAt
		}
		return result[i].Key < result[j].Key
	})

	// Bound total sessions returned so IPC & sidebar rendering remain snappy even on huge monorepos.
	const (
		maxWorktreeSessions = 50
		maxMainSessions     = 30
	)
	bounded := make([]AgentSession, 0, min(len(result), maxWorktreeSessions+maxMainSessions))
	wtCount := 0
	mainCount := 0
	for _, s := range result {
		if s.HasWorktree {
			if wtCount >= maxWorktreeSessions {
				continue
			}
			wtCount++
			bounded = append(bounded, s)
		} else {
			if mainCount >= maxMainSessions {
				continue
			}
			mainCount++
			bounded = append(bounded, s)
		}
	}

	return bounded
}

// ReadSessionMessages loads the most recent cleaned user/assistant messages for a session.
func ReadSessionMessages(ctx context.Context, agentName, sessionID, workDir string, limit int, opts DiscoverOptions) ([]SessionMessage, error) {
	if !isSafeSessionID(sessionID) {
		return nil, errors.New(i18n.T("会话 ID 无效"))
	}
	if limit <= 0 {
		limit = 30
	}
	if limit > 100 {
		limit = 100
	}
	home := opts.HomeDir
	if home == "" {
		h, err := os.UserHomeDir()
		if err != nil {
			return nil, err
		}
		home = h
	}

	var msgs []SessionMessage
	var err error
	switch agentName {
	case "agy":
		msgs, err = readAgyMessages(home, sessionID)
	case "claude":
		msgs, err = readClaudeMessages(home, sessionID, workDir)
	case "codex":
		msgs, err = readCodexMessages(ctx, home, sessionID)
	default:
		return []SessionMessage{}, nil
	}
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return []SessionMessage{}, nil
		}
		return nil, err
	}
	if len(msgs) > limit {
		msgs = msgs[len(msgs)-limit:]
	}
	return msgs, nil
}

func isSafeSessionID(id string) bool {
	return id != "" && len(id) <= 128 && safeSessionIDRe.MatchString(id) && !strings.Contains(id, "..")
}

// --- Workspace & Worktree Matcher ---

type workspaceMatch struct {
	Matched      bool
	HasWorktree  bool
	WorktreePath string
	Branch       string
	TaskID       string
	Normalized   string
}

type workspaceMatcher struct {
	repoRoot  string
	worktrees []WorktreeRef // sorted longest path first
}

func evalSymlinksIfExist(p string) string {
	clean := filepath.Clean(p)
	if resolved, err := filepath.EvalSymlinks(clean); err == nil {
		return resolved
	}
	return clean
}

func newWorkspaceMatcher(repoRoot string, worktrees []WorktreeRef) *workspaceMatcher {
	normRoot := evalSymlinksIfExist(repoRoot)
	wts := make([]WorktreeRef, 0, len(worktrees))
	for _, wt := range worktrees {
		if strings.TrimSpace(wt.Path) == "" {
			continue
		}
		np := evalSymlinksIfExist(wt.Path)
		if np == normRoot {
			continue
		}
		wts = append(wts, WorktreeRef{
			Path:   np,
			Branch: wt.Branch,
			TaskID: wt.TaskID,
			Owner:  wt.Owner,
		})
	}
	// Longest path first so nested paths match their exact worktree before repoRoot.
	sort.Slice(wts, func(i, j int) bool {
		return len(wts[i].Path) > len(wts[j].Path)
	})
	return &workspaceMatcher{
		repoRoot:  normRoot,
		worktrees: wts,
	}
}

func isSubpathOrEqual(path, base string) bool {
	if path == base {
		return true
	}
	sep := string(filepath.Separator)
	if !strings.HasSuffix(base, sep) {
		base += sep
	}
	return strings.HasPrefix(path, base)
}

func looksLikeWorktreeSubdir(p string) bool {
	slash := filepath.ToSlash(p)
	return strings.Contains(slash, "/.claude/worktrees/") ||
		strings.Contains(slash, "/.worktrees/") ||
		strings.Contains(slash, "/.iris/worktrees/") ||
		strings.Contains(slash, "/.codex/worktrees/")
}

func (m *workspaceMatcher) match(rawDir string) workspaceMatch {
	if strings.TrimSpace(rawDir) == "" {
		return workspaceMatch{}
	}
	norm := evalSymlinksIfExist(rawDir)

	// 1. Check active worktrees first.
	for _, wt := range m.worktrees {
		if isSubpathOrEqual(norm, wt.Path) {
			return workspaceMatch{
				Matched:      true,
				HasWorktree:  true,
				WorktreePath: wt.Path,
				Branch:       wt.Branch,
				TaskID:       wt.TaskID,
				Normalized:   norm,
			}
		}
	}

	// 2. Avoid attributing deleted/pruned worktrees nested inside repoRoot back to main repo.
	if looksLikeWorktreeSubdir(norm) {
		return workspaceMatch{}
	}

	// 3. Match main repository root.
	if isSubpathOrEqual(norm, m.repoRoot) {
		return workspaceMatch{
			Matched:    true,
			Normalized: norm,
		}
	}

	return workspaceMatch{}
}

// --- SQLite Read-Only JSON Helper (Zero CGO) ---

func querySQLiteJSON(ctx context.Context, dbPath, query string, dest any) error {
	if _, err := os.Stat(dbPath); err != nil {
		return err
	}
	tctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	out, err := gitcli.RunCmd(tctx, "", "sqlite3", "-cmd", ".timeout 1500", "-json", dbPath, "PRAGMA query_only=ON; "+query)
	if err != nil {
		return err
	}
	out = strings.TrimSpace(out)
	if out == "" {
		return nil
	}
	return json.Unmarshal([]byte(out), dest)
}

// --- 1. Agy (Antigravity) Session Discovery & Reader ---

type agySummaryRow struct {
	ConversationID   string `json:"conversation_id"`
	Title            string `json:"title"`
	Preview          string `json:"preview"`
	WorkspaceURIs    string `json:"workspace_uris"`
	Status           string `json:"status"`
	LastModifiedTime string `json:"last_modified_time"`
}

func loadAgyArchivedIDs(ctx context.Context, home, dbPath string) map[string]bool {
	archived := make(map[string]bool)

	// 1. Check ~/.gemini/antigravity/annotations/<conversation_id>.pbtxt (canonical archived flag)
	annDir := filepath.Join(home, ".gemini", "antigravity", "annotations")
	if entries, err := os.ReadDir(annDir); err == nil {
		for _, e := range entries {
			if e.IsDir() || !strings.HasSuffix(e.Name(), ".pbtxt") {
				continue
			}
			data, err := os.ReadFile(filepath.Join(annDir, e.Name()))
			if err != nil {
				continue
			}
			if bytes.Contains(data, []byte("archived:true")) || bytes.Contains(data, []byte("archived: true")) {
				archived[strings.TrimSuffix(e.Name(), ".pbtxt")] = true
			}
		}
	}

	// 2. Also check conversations_fts.archived = 1 in conversation_summaries.db when present
	var ftsRows []struct {
		ConversationID string `json:"conversation_id"`
	}
	if err := querySQLiteJSON(ctx, dbPath, `SELECT DISTINCT conversation_id FROM conversations_fts WHERE archived = 1;`, &ftsRows); err == nil {
		for _, r := range ftsRows {
			if r.ConversationID != "" {
				archived[r.ConversationID] = true
			}
		}
	}

	return archived
}

func discoverAgySessions(ctx context.Context, home string, matcher *workspaceMatcher) []AgentSession {
	dbPath := filepath.Join(home, ".gemini", "antigravity", "conversation_summaries.db")
	var rows []agySummaryRow
	query := `SELECT conversation_id, title, preview, workspace_uris, status, last_modified_time
FROM conversation_summaries
WHERE parent_conversation_id = '' AND killed = 0
ORDER BY last_modified_time DESC
LIMIT 200;`
	if err := querySQLiteJSON(ctx, dbPath, query, &rows); err != nil {
		return nil
	}

	archivedIDs := loadAgyArchivedIDs(ctx, home, dbPath)

	out := make([]AgentSession, 0)
	for _, r := range rows {
		if !isSafeSessionID(r.ConversationID) || archivedIDs[r.ConversationID] {
			continue
		}
		var uris []string
		if err := json.Unmarshal([]byte(r.WorkspaceURIs), &uris); err != nil {
			continue
		}
		var best workspaceMatch
		for _, rawURI := range uris {
			p := uriToPath(rawURI)
			if p == "" {
				continue
			}
			m := matcher.match(p)
			if !m.Matched {
				continue
			}
			if !best.Matched || (!best.HasWorktree && m.HasWorktree) {
				best = m
			}
		}
		if !best.Matched {
			continue
		}

		title := cleanOneLine(r.Title, 80)
		if title == "" || title == "(untitled)" {
			title = cleanOneLine(r.Preview, 80)
		}
		if title == "" {
			title = i18n.T("agy 会话 ") + shortID(r.ConversationID)
		}
		preview := cleanOneLine(r.Preview, 120)
		status := "idle"
		if strings.Contains(strings.ToUpper(r.Status), "RUNNING") {
			status = "running"
		}
		cwd := best.Normalized
		if best.HasWorktree && best.WorktreePath != "" {
			cwd = best.WorktreePath
		}

		out = append(out, AgentSession{
			Key:          "agy:" + r.ConversationID,
			Agent:        "agy",
			SessionID:    r.ConversationID,
			Title:        title,
			Preview:      preview,
			Cwd:          cwd,
			HasWorktree:  best.HasWorktree,
			WorktreePath: best.WorktreePath,
			Branch:       best.Branch,
			TaskID:       best.TaskID,
			Status:       status,
			UpdatedAt:    normalizeTimestamp(r.LastModifiedTime),
		})
	}
	return out
}

func uriToPath(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	if strings.HasPrefix(raw, "file://") {
		if u, err := url.Parse(raw); err == nil && u.Path != "" {
			return u.Path
		}
		return strings.TrimPrefix(raw, "file://")
	}
	if strings.HasPrefix(raw, "/") {
		return raw
	}
	return ""
}

// openTailOrFull positions f near the tail (last maxTailBytes) for very large JSONL files,
// discarding the first partial line so callers only scan the recent tail when reading the last N turns.
func openTailReader(f *os.File, maxTailBytes int64) (io.Reader, bool) {
	info, err := f.Stat()
	if err != nil || info.Size() <= maxTailBytes {
		_, _ = f.Seek(0, io.SeekStart)
		return f, false
	}
	if _, err := f.Seek(-maxTailBytes, io.SeekEnd); err != nil {
		_, _ = f.Seek(0, io.SeekStart)
		return f, false
	}
	rd := bufio.NewReaderSize(f, 64*1024)
	// Skip the potentially truncated first line
	_, _ = rd.ReadSlice('\n')
	return rd, true
}

func readAgyMessages(home, sessionID string) ([]SessionMessage, error) {
	transcriptPath := filepath.Join(home, ".gemini", "antigravity", "brain", sessionID, ".system_generated", "logs", "transcript.jsonl")
	f, err := os.Open(transcriptPath)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	parse := func(rd io.Reader) []SessionMessage {
		var msgs []SessionMessage
		scanner := bufio.NewScanner(rd)
		scanner.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
		idx := 0
		for scanner.Scan() {
			line := bytes.TrimSpace(scanner.Bytes())
			if len(line) == 0 {
				continue
			}
			// Fast pre-filter: skip GENERIC tool outputs and metadata lines without JSON decoding.
			if !bytes.Contains(line, []byte(`"USER_INPUT"`)) && !bytes.Contains(line, []byte(`"PLANNER_RESPONSE"`)) {
				continue
			}
			var entry struct {
				StepIndex int    `json:"step_index"`
				Type      string `json:"type"`
				Content   string `json:"content"`
				Response  string `json:"response"`
				CreatedAt string `json:"created_at"`
			}
			if err := json.Unmarshal(line, &entry); err != nil {
				continue
			}
			switch entry.Type {
			case "USER_INPUT":
				text := extractAgyUserText(entry.Content)
				if text != "" {
					idx++
					msgs = append(msgs, SessionMessage{
						ID:        fmt.Sprintf("agy-%d-%d", entry.StepIndex, idx),
						Role:      "user",
						Content:   truncateRunes(text, 6000),
						Timestamp: normalizeTimestamp(entry.CreatedAt),
					})
				}
			case "PLANNER_RESPONSE":
				text := strings.TrimSpace(entry.Content)
				if text == "" {
					text = strings.TrimSpace(entry.Response)
				}
				if text != "" {
					idx++
					msgs = append(msgs, SessionMessage{
						ID:        fmt.Sprintf("agy-%d-%d", entry.StepIndex, idx),
						Role:      "assistant",
						Content:   truncateRunes(text, 6000),
						Timestamp: normalizeTimestamp(entry.CreatedAt),
					})
				}
			}
		}
		return msgs
	}

	rd, usedTail := openTailReader(f, 2*1024*1024)
	msgs := parse(rd)
	if len(msgs) == 0 && usedTail {
		_, _ = f.Seek(0, io.SeekStart)
		msgs = parse(f)
	}
	return msgs, nil
}

func extractAgyUserText(raw string) string {
	if m := userRequestTagRe.FindStringSubmatch(raw); len(m) == 2 {
		return strings.TrimSpace(m[1])
	}
	cleaned := systemTagBlockRe.ReplaceAllString(raw, "")
	return strings.TrimSpace(cleaned)
}

// --- 2. Claude Code Session Discovery & Reader ---

type claudeLiveSession struct {
	SessionID string `json:"sessionId"`
	Cwd       string `json:"cwd"`
	Name      string `json:"name"`
	Status    string `json:"status"`
	UpdatedAt int64  `json:"updatedAt"`
}

func encodeClaudeProjectDir(p string) string {
	return claudeEncodeCharRe.ReplaceAllString(p, "-")
}

func loadClaudeLiveSessions(home string) map[string]claudeLiveSession {
	dir := filepath.Join(home, ".claude", "sessions")
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	live := make(map[string]claudeLiveSession)
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".json") {
			continue
		}
		data, err := os.ReadFile(filepath.Join(dir, e.Name()))
		if err != nil {
			continue
		}
		var s claudeLiveSession
		if err := json.Unmarshal(data, &s); err != nil || s.SessionID == "" {
			continue
		}
		if prev, ok := live[s.SessionID]; !ok || s.UpdatedAt > prev.UpdatedAt {
			live[s.SessionID] = s
		}
	}
	return live
}

type claudeCachedMeta struct {
	size    int64
	modNano int64
	meta    claudeScannedMeta
}

var claudeMetaCache sync.Map // map[string]claudeCachedMeta

func loadClaudeArchivedIDs(home string) map[string]bool {
	archived := make(map[string]bool)
	roots := []string{
		filepath.Join(home, "Library", "Application Support", "Claude", "claude-code-sessions"),
		filepath.Join(home, "Library", "Application Support", "Claude", "local-agent-mode-sessions"),
		filepath.Join(home, ".config", "Claude", "claude-code-sessions"),
		filepath.Join(home, ".config", "Claude", "local-agent-mode-sessions"),
	}

	for _, root := range roots {
		matches, err := filepath.Glob(filepath.Join(root, "*", "*", "*.json"))
		if err != nil {
			continue
		}
		for _, p := range matches {
			data, err := os.ReadFile(p)
			if err != nil {
				continue
			}
			// Fast byte pre-filter: skip non-archived session files without JSON decoding.
			if !bytes.Contains(data, []byte(`"isArchived":true`)) &&
				!bytes.Contains(data, []byte(`"isArchived": true`)) &&
				!bytes.Contains(data, []byte(`"archived":true`)) &&
				!bytes.Contains(data, []byte(`"archived": true`)) {
				continue
			}
			var meta struct {
				SessionID    string `json:"sessionId"`
				CLISessionID string `json:"cliSessionId"`
				IsArchived   bool   `json:"isArchived"`
				Archived     bool   `json:"archived"`
			}
			if err := json.Unmarshal(data, &meta); err != nil {
				continue
			}
			if meta.IsArchived || meta.Archived {
				if meta.CLISessionID != "" {
					archived[meta.CLISessionID] = true
				}
				if meta.SessionID != "" {
					archived[meta.SessionID] = true
				}
			}
		}
	}

	return archived
}

func discoverClaudeSessions(home string, matcher *workspaceMatcher) []AgentSession {
	projectsRoot := filepath.Join(home, ".claude", "projects")
	dirEntries, err := os.ReadDir(projectsRoot)
	if err != nil {
		return nil
	}

	liveMap := loadClaudeLiveSessions(home)
	archivedIDs := loadClaudeArchivedIDs(home)

	// Build candidate encoded prefixes for repoRoot + every active worktree so we skip unrelated projects fast.
	candidateDirs := make(map[string]string) // encodedDirName -> fallbackCwd
	repoEnc := encodeClaudeProjectDir(matcher.repoRoot)
	candidateDirs[repoEnc] = matcher.repoRoot
	for _, wt := range matcher.worktrees {
		candidateDirs[encodeClaudeProjectDir(wt.Path)] = wt.Path
	}

	type matchedProjDir struct {
		dirPath     string
		fallbackCwd string
		isWorktree  bool
	}
	var matchedProjectDirs []matchedProjDir
	for _, de := range dirEntries {
		if !de.IsDir() {
			continue
		}
		name := de.Name()
		if fb, ok := candidateDirs[name]; ok {
			matchedProjectDirs = append(matchedProjectDirs, matchedProjDir{
				dirPath:     filepath.Join(projectsRoot, name),
				fallbackCwd: fb,
				isWorktree:  name != repoEnc,
			})
			continue
		}
		// Also include subdirectories of active worktrees or repoRoot (e.g. monorepo subdir)
		for enc, fb := range candidateDirs {
			if strings.HasPrefix(name, enc+"-") {
				// Skip deleted worktrees under repoRoot that weren't in matcher.worktrees
				if enc == repoEnc && (strings.Contains(name, "--claude-worktrees-") || strings.Contains(name, "--worktrees-")) {
					continue
				}
				matchedProjectDirs = append(matchedProjectDirs, matchedProjDir{
					dirPath:     filepath.Join(projectsRoot, name),
					fallbackCwd: fb,
					isWorktree:  enc != repoEnc,
				})
				break
			}
		}
	}

	type jsonlCandidate struct {
		path        string
		id          string
		fallbackCwd string
		isWorktree  bool
		modTime     time.Time
		size        int64
	}

	const maxFilesPerProject = 15
	const maxTotalScanFiles = 80
	var candidates []jsonlCandidate

	for _, pd := range matchedProjectDirs {
		files, err := os.ReadDir(pd.dirPath)
		if err != nil {
			continue
		}
		var list []jsonlCandidate
		for _, f := range files {
			if f.IsDir() || !strings.HasSuffix(f.Name(), ".jsonl") {
				continue
			}
			id := strings.TrimSuffix(f.Name(), ".jsonl")
			if !isSafeSessionID(id) || archivedIDs[id] {
				continue
			}
			info, err := f.Info()
			if err != nil || info.Size() == 0 {
				continue
			}
			list = append(list, jsonlCandidate{
				path:        filepath.Join(pd.dirPath, f.Name()),
				id:          id,
				fallbackCwd: pd.fallbackCwd,
				isWorktree:  pd.isWorktree,
				modTime:     info.ModTime(),
				size:        info.Size(),
			})
		}
		sort.Slice(list, func(i, j int) bool {
			return list[i].modTime.After(list[j].modTime)
		})
		if len(list) > maxFilesPerProject {
			list = list[:maxFilesPerProject]
		}
		candidates = append(candidates, list...)
	}

	// Prioritize worktree files first, then newest modification time, and cap total scanned files.
	sort.Slice(candidates, func(i, j int) bool {
		if candidates[i].isWorktree != candidates[j].isWorktree {
			return candidates[i].isWorktree
		}
		return candidates[i].modTime.After(candidates[j].modTime)
	})
	if len(candidates) > maxTotalScanFiles {
		candidates = candidates[:maxTotalScanFiles]
	}

	// Scan metadata concurrently (with mtime+size cache) so even dozens of multi-MB files finish in milliseconds.
	metas := make([]claudeScannedMeta, len(candidates))
	var wg sync.WaitGroup
	sem := make(chan struct{}, 4)
	for i, cand := range candidates {
		modNano := cand.modTime.UnixNano()
		if cachedAny, ok := claudeMetaCache.Load(cand.path); ok {
			cached := cachedAny.(claudeCachedMeta)
			if cached.size == cand.size && cached.modNano == modNano {
				metas[i] = cached.meta
				continue
			}
		}
		wg.Add(1)
		go func(idx int, c jsonlCandidate, mNano int64) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			meta := scanClaudeSessionMeta(c.path)
			metas[idx] = meta
			claudeMetaCache.Store(c.path, claudeCachedMeta{
				size:    c.size,
				modNano: mNano,
				meta:    meta,
			})
		}(i, cand, modNano)
	}
	wg.Wait()

	out := make([]AgentSession, 0, len(candidates))
	for i, jf := range candidates {
		meta := metas[i]
		cwd := meta.cwd
		if live, ok := liveMap[jf.id]; ok {
			if cwd == "" {
				cwd = live.Cwd
			}
			if meta.title == "" && live.Name != "" {
				meta.title = live.Name
			}
		}
		if cwd == "" {
			cwd = jf.fallbackCwd
		}

		m := matcher.match(cwd)
		if !m.Matched {
			continue
		}

		title := cleanOneLine(meta.title, 80)
		if title == "" {
			title = cleanOneLine(meta.firstUserPrompt, 80)
		}
		if title == "" {
			title = cleanOneLine(meta.lastPrompt, 80)
		}
		if title == "" {
			// Skip empty/meta-only jsonl with no conversation content.
			continue
		}
		preview := cleanOneLine(meta.lastPrompt, 120)
		if preview == "" {
			preview = cleanOneLine(meta.firstUserPrompt, 120)
		}

		status := "idle"
		updatedAt := jf.modTime.Format(time.RFC3339)
		if live, ok := liveMap[jf.id]; ok {
			if strings.EqualFold(live.Status, "running") || strings.EqualFold(live.Status, "busy") {
				status = "running"
			}
			if live.UpdatedAt > 0 {
				ts := time.UnixMilli(live.UpdatedAt)
				if ts.After(jf.modTime) {
					updatedAt = ts.Format(time.RFC3339)
				}
			}
		}

		branch := m.Branch
		if branch == "" {
			branch = meta.gitBranch
		}
		runCwd := m.Normalized
		if m.HasWorktree && m.WorktreePath != "" {
			runCwd = m.WorktreePath
		}

		out = append(out, AgentSession{
			Key:          "claude:" + jf.id,
			Agent:        "claude",
			SessionID:    jf.id,
			Title:        title,
			Preview:      preview,
			Cwd:          runCwd,
			HasWorktree:  m.HasWorktree,
			WorktreePath: m.WorktreePath,
			Branch:       branch,
			TaskID:       m.TaskID,
			Status:       status,
			UpdatedAt:    updatedAt,
		})
	}

	return out
}

type claudeScannedMeta struct {
	cwd             string
	gitBranch       string
	title           string
	firstUserPrompt string
	lastPrompt      string
}

type claudeMetaLine struct {
	Type        string          `json:"type"`
	Cwd         string          `json:"cwd"`
	GitBranch   string          `json:"gitBranch"`
	CustomTitle string          `json:"customTitle"`
	AgentName   string          `json:"agentName"`
	LastPrompt  string          `json:"lastPrompt"`
	Message     json.RawMessage `json:"message"`
}

func isInterestingClaudeMetaLine(line []byte, needCwd, needFirstUser bool) bool {
	if bytes.Contains(line, []byte(`"custom-title"`)) ||
		bytes.Contains(line, []byte(`"agent-name"`)) ||
		bytes.Contains(line, []byte(`"last-prompt"`)) {
		return true
	}
	if needFirstUser && (bytes.Contains(line, []byte(`"type":"user"`)) || bytes.Contains(line, []byte(`"type": "user"`))) {
		return true
	}
	if needCwd && bytes.Contains(line, []byte(`"cwd"`)) {
		return true
	}
	return false
}

// scanClaudeSessionMeta inspects only the head (~48KB) and tail (~48KB) of a Claude JSONL file
// with fast byte pre-filtering so multi-megabyte transcripts are indexed in microseconds.
func scanClaudeSessionMeta(filePath string) claudeScannedMeta {
	f, err := os.Open(filePath)
	if err != nil {
		return claudeScannedMeta{}
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil {
		return claudeScannedMeta{}
	}

	const windowBytes = 48 * 1024
	var chunks [][]byte
	if info.Size() <= windowBytes*2 {
		if data, err := io.ReadAll(f); err == nil {
			chunks = append(chunks, data)
		}
	} else {
		head := make([]byte, windowBytes)
		if n, _ := io.ReadFull(f, head); n > 0 {
			chunks = append(chunks, head[:n])
		}
		if _, err := f.Seek(-windowBytes, io.SeekEnd); err == nil {
			tail := make([]byte, windowBytes)
			if n, _ := io.ReadFull(f, tail); n > 0 {
				// Drop partial first line of tail chunk
				if nl := bytes.IndexByte(tail[:n], '\n'); nl >= 0 && nl+1 < n {
					chunks = append(chunks, tail[nl+1:n])
				}
			}
		}
	}

	var meta claudeScannedMeta
	for _, chunk := range chunks {
		for _, line := range bytes.Split(chunk, []byte("\n")) {
			line = bytes.TrimSpace(line)
			if len(line) == 0 || line[0] != '{' {
				continue
			}
			if !isInterestingClaudeMetaLine(line, meta.cwd == "", meta.firstUserPrompt == "") {
				continue
			}
			var parsed claudeMetaLine
			if err := json.Unmarshal(line, &parsed); err != nil {
				continue
			}
			if meta.cwd == "" && parsed.Cwd != "" {
				meta.cwd = parsed.Cwd
			}
			if meta.gitBranch == "" && parsed.GitBranch != "" {
				meta.gitBranch = parsed.GitBranch
			}
			switch parsed.Type {
			case "custom-title":
				if strings.TrimSpace(parsed.CustomTitle) != "" {
					meta.title = parsed.CustomTitle
				}
			case "agent-name":
				if meta.title == "" && strings.TrimSpace(parsed.AgentName) != "" {
					meta.title = parsed.AgentName
				}
			case "last-prompt":
				if strings.TrimSpace(parsed.LastPrompt) != "" {
					meta.lastPrompt = parsed.LastPrompt
				}
			case "user":
				if meta.firstUserPrompt == "" && len(parsed.Message) > 0 {
					if txt := extractClaudeRawMessageText(parsed.Message, true); txt != "" {
						meta.firstUserPrompt = txt
					}
				}
			}
		}
	}
	return meta
}

func extractClaudeRawMessageText(rawMsg json.RawMessage, isUser bool) string {
	var msg struct {
		ID      string          `json:"id"`
		Content json.RawMessage `json:"content"`
	}
	if err := json.Unmarshal(rawMsg, &msg); err != nil || len(msg.Content) == 0 {
		return ""
	}
	trimmed := bytes.TrimSpace(msg.Content)
	if len(trimmed) == 0 {
		return ""
	}
	if trimmed[0] == '"' {
		var s string
		if err := json.Unmarshal(trimmed, &s); err != nil {
			return ""
		}
		cleaned := cleanClaudeText(s)
		if isUser && strings.HasPrefix(cleaned, "[Request interrupted") {
			return ""
		}
		return cleaned
	}
	if trimmed[0] == '[' {
		var blocks []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		}
		if err := json.Unmarshal(trimmed, &blocks); err != nil {
			return ""
		}
		var parts []string
		for _, b := range blocks {
			if b.Type == "text" {
				cleaned := cleanClaudeText(b.Text)
				if cleaned != "" {
					parts = append(parts, cleaned)
				}
			}
		}
		return strings.TrimSpace(strings.Join(parts, "\n"))
	}
	return ""
}

func cleanClaudeText(s string) string {
	s = systemTagBlockRe.ReplaceAllString(s, "")
	return strings.TrimSpace(s)
}

func findClaudeJSONLPath(home, sessionID, workDir string) string {
	projectsRoot := filepath.Join(home, ".claude", "projects")
	if workDir != "" {
		cand := filepath.Join(projectsRoot, encodeClaudeProjectDir(evalSymlinksIfExist(workDir)), sessionID+".jsonl")
		if _, err := os.Stat(cand); err == nil {
			return cand
		}
		candRaw := filepath.Join(projectsRoot, encodeClaudeProjectDir(workDir), sessionID+".jsonl")
		if _, err := os.Stat(candRaw); err == nil {
			return candRaw
		}
	}
	entries, err := os.ReadDir(projectsRoot)
	if err != nil {
		return ""
	}
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		cand := filepath.Join(projectsRoot, e.Name(), sessionID+".jsonl")
		if _, err := os.Stat(cand); err == nil {
			return cand
		}
	}
	return ""
}

func readClaudeMessages(home, sessionID, workDir string) ([]SessionMessage, error) {
	path := findClaudeJSONLPath(home, sessionID, workDir)
	if path == "" {
		return nil, os.ErrNotExist
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	parse := func(rd io.Reader) []SessionMessage {
		var msgs []SessionMessage
		scanner := bufio.NewScanner(rd)
		scanner.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
		idx := 0
		for scanner.Scan() {
			line := bytes.TrimSpace(scanner.Bytes())
			if len(line) == 0 || line[0] != '{' {
				continue
			}
			// Fast pre-filter: skip attachment / api-request-blob / file-history-snapshot without JSON decoding.
			if !bytes.Contains(line, []byte(`"type":"user"`)) &&
				!bytes.Contains(line, []byte(`"type":"assistant"`)) &&
				!bytes.Contains(line, []byte(`"type": "user"`)) &&
				!bytes.Contains(line, []byte(`"type": "assistant"`)) {
				continue
			}
			var entry struct {
				Type        string          `json:"type"`
				IsSidechain bool            `json:"isSidechain"`
				IsMeta      bool            `json:"isMeta"`
				Timestamp   string          `json:"timestamp"`
				Message     json.RawMessage `json:"message"`
			}
			if err := json.Unmarshal(line, &entry); err != nil {
				continue
			}
			if (entry.Type != "user" && entry.Type != "assistant") || entry.IsSidechain || entry.IsMeta {
				continue
			}
			text := extractClaudeRawMessageText(entry.Message, entry.Type == "user")
			if text == "" {
				continue
			}
			var msgMeta struct {
				ID string `json:"id"`
			}
			_ = json.Unmarshal(entry.Message, &msgMeta)
			idx++
			// Merge consecutive assistant text blocks from streaming chunks when same message id
			if entry.Type == "assistant" && len(msgs) > 0 && msgs[len(msgs)-1].Role == "assistant" &&
				msgMeta.ID != "" && msgs[len(msgs)-1].ID == msgMeta.ID {
				msgs[len(msgs)-1].Content = truncateRunes(msgs[len(msgs)-1].Content+"\n\n"+text, 6000)
				continue
			}
			id := msgMeta.ID
			if id == "" {
				id = fmt.Sprintf("claude-%d", idx)
			}
			msgs = append(msgs, SessionMessage{
				ID:        id,
				Role:      entry.Type,
				Content:   truncateRunes(text, 6000),
				Timestamp: normalizeTimestamp(entry.Timestamp),
			})
		}
		return msgs
	}

	rd, usedTail := openTailReader(f, 2*1024*1024)
	msgs := parse(rd)
	if len(msgs) == 0 && usedTail {
		_, _ = f.Seek(0, io.SeekStart)
		msgs = parse(f)
	}
	return msgs, nil
}

// --- 3. Codex Session Discovery & Reader ---

type codexThreadRow struct {
	ID               string `json:"id"`
	Name             string `json:"name"`
	Title            string `json:"title"`
	Preview          string `json:"preview"`
	FirstUserMessage string `json:"first_user_message"`
	Cwd              string `json:"cwd"`
	GitBranch        string `json:"git_branch"`
	UpdatedAt        int64  `json:"updated_at"`
	RolloutPath      string `json:"rollout_path"`
}

func discoverCodexSessions(ctx context.Context, home string, matcher *workspaceMatcher) []AgentSession {
	dbPath := filepath.Join(home, ".codex", "state_5.sqlite")
	var rows []codexThreadRow
	query := `SELECT id, COALESCE(name,'') AS name, title, preview, first_user_message, cwd, COALESCE(git_branch,'') AS git_branch, updated_at, rollout_path
FROM threads
WHERE archived = 0 AND archived_at IS NULL
ORDER BY updated_at DESC
LIMIT 200;`
	if err := querySQLiteJSON(ctx, dbPath, query, &rows); err != nil {
		return nil
	}

	out := make([]AgentSession, 0)
	for _, r := range rows {
		if !isSafeSessionID(r.ID) {
			continue
		}
		m := matcher.match(r.Cwd)
		if !m.Matched {
			continue
		}

		title := cleanOneLine(r.Name, 80)
		if title == "" {
			title = cleanOneLine(r.Title, 80)
		}
		if title == "" {
			title = cleanOneLine(r.FirstUserMessage, 80)
		}
		if title == "" {
			title = i18n.T("Codex 会话 ") + shortID(r.ID)
		}

		preview := cleanOneLine(r.Preview, 120)
		if preview == "" {
			preview = cleanOneLine(r.FirstUserMessage, 120)
		}

		branch := m.Branch
		if branch == "" {
			branch = r.GitBranch
		}
		runCwd := m.Normalized
		if m.HasWorktree && m.WorktreePath != "" {
			runCwd = m.WorktreePath
		}
		updatedAt := ""
		if r.UpdatedAt > 0 {
			updatedAt = time.Unix(r.UpdatedAt, 0).Format(time.RFC3339)
		}

		out = append(out, AgentSession{
			Key:          "codex:" + r.ID,
			Agent:        "codex",
			SessionID:    r.ID,
			Title:        title,
			Preview:      preview,
			Cwd:          runCwd,
			HasWorktree:  m.HasWorktree,
			WorktreePath: m.WorktreePath,
			Branch:       branch,
			TaskID:       m.TaskID,
			Status:       "idle",
			UpdatedAt:    updatedAt,
		})
	}
	return out
}

func findCodexRolloutPath(ctx context.Context, home, sessionID string) string {
	dbPath := filepath.Join(home, ".codex", "state_5.sqlite")
	var rows []struct {
		RolloutPath string `json:"rollout_path"`
	}
	// sessionID is strictly validated by isSafeSessionID (alphanumeric + ._- only).
	query := fmt.Sprintf("SELECT rollout_path FROM threads WHERE id = '%s' LIMIT 1;", sessionID)
	if err := querySQLiteJSON(ctx, dbPath, query, &rows); err == nil && len(rows) > 0 && rows[0].RolloutPath != "" {
		if _, err := os.Stat(rows[0].RolloutPath); err == nil {
			return rows[0].RolloutPath
		}
	}

	// Fallback glob under ~/.codex/sessions
	pattern := filepath.Join(home, ".codex", "sessions", "*", "*", "*", "*"+sessionID+".jsonl")
	if matches, err := filepath.Glob(pattern); err == nil && len(matches) > 0 {
		return matches[0]
	}
	return ""
}

func readCodexMessages(ctx context.Context, home, sessionID string) ([]SessionMessage, error) {
	path := findCodexRolloutPath(ctx, home, sessionID)
	if path == "" {
		return nil, os.ErrNotExist
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	parse := func(rd io.Reader) []SessionMessage {
		var msgs []SessionMessage
		scanner := bufio.NewScanner(rd)
		scanner.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
		idx := 0
		for scanner.Scan() {
			line := bytes.TrimSpace(scanner.Bytes())
			if len(line) == 0 || line[0] != '{' {
				continue
			}
			// Fast pre-filter: skip event_msg / world_state / turn_context lines without JSON decoding.
			if !bytes.Contains(line, []byte(`"response_item"`)) {
				continue
			}
			var entry struct {
				Timestamp string          `json:"timestamp"`
				Type      string          `json:"type"`
				Payload   json.RawMessage `json:"payload"`
			}
			if err := json.Unmarshal(line, &entry); err != nil {
				continue
			}
			if entry.Type != "response_item" {
				continue
			}
			var payload struct {
				Type    string `json:"type"`
				ID      string `json:"id"`
				Role    string `json:"role"`
				Content []struct {
					Type string `json:"type"`
					Text string `json:"text"`
				} `json:"content"`
			}
			if err := json.Unmarshal(entry.Payload, &payload); err != nil {
				continue
			}
			if payload.Type != "message" || (payload.Role != "user" && payload.Role != "assistant") {
				continue
			}
			var parts []string
			for _, c := range payload.Content {
				if c.Type == "input_text" || c.Type == "output_text" || c.Type == "text" {
					txt := strings.TrimSpace(c.Text)
					if txt == "" {
						continue
					}
					// Skip Codex system/AGENTS boilerplate injected as user messages
					if payload.Role == "user" && (strings.HasPrefix(txt, "# AGENTS.md") || strings.HasPrefix(txt, "<environment_context>") || strings.HasPrefix(txt, "<permissions instructions>")) {
						continue
					}
					parts = append(parts, txt)
				}
			}
			joined := strings.TrimSpace(strings.Join(parts, "\n"))
			if joined == "" {
				continue
			}
			idx++
			id := payload.ID
			if id == "" {
				id = fmt.Sprintf("codex-%d", idx)
			}
			msgs = append(msgs, SessionMessage{
				ID:        id,
				Role:      payload.Role,
				Content:   truncateRunes(joined, 6000),
				Timestamp: normalizeTimestamp(entry.Timestamp),
			})
		}
		return msgs
	}

	rd, usedTail := openTailReader(f, 2*1024*1024)
	msgs := parse(rd)
	if len(msgs) == 0 && usedTail {
		_, _ = f.Seek(0, io.SeekStart)
		msgs = parse(f)
	}
	return msgs, nil
}

// --- Text & Time Utilities ---

func cleanOneLine(s string, maxRunes int) string {
	s = systemTagBlockRe.ReplaceAllString(s, "")
	s = strings.TrimSpace(s)
	if s == "" {
		return ""
	}
	// Prefer first non-empty line if multiline prompt
	for _, line := range strings.Split(s, "\n") {
		l := strings.TrimSpace(line)
		l = strings.TrimLeft(l, "#>-* ")
		if l != "" {
			s = l
			break
		}
	}
	s = whitespaceCollapseR.ReplaceAllString(s, " ")
	return truncateRunes(strings.TrimSpace(s), maxRunes)
}

func truncateRunes(s string, max int) string {
	if max <= 0 || utf8.RuneCountInString(s) <= max {
		return s
	}
	runes := []rune(s)
	return string(runes[:max-1]) + "…"
}

func shortID(id string) string {
	if len(id) > 8 {
		return id[:8]
	}
	return id
}

func normalizeTimestamp(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	layouts := []string{
		time.RFC3339Nano,
		time.RFC3339,
		"2006-01-02 15:04:05.999999999-07:00",
		"2006-01-02 15:04:05.999999999+00:00",
		"2006-01-02 15:04:05-07:00",
		"2006-01-02 15:04:05",
	}
	for _, layout := range layouts {
		if t, err := time.Parse(layout, raw); err == nil {
			return t.UTC().Format(time.RFC3339)
		}
	}
	return raw
}
