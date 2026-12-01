package agent

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"iris/internal/gitcli"
)

func TestDiscoverAndReadSessions(t *testing.T) {
	ctx := context.Background()
	tmp := t.TempDir()
	home := filepath.Join(tmp, "home")
	repoRoot := filepath.Join(tmp, "repo")
	wtPath := filepath.Join(repoRoot, ".claude", "worktrees", "feat-alpha")
	deadWtPath := filepath.Join(repoRoot, ".claude", "worktrees", "deleted-wt")
	irisWtPath := filepath.Join(home, ".iris", "worktrees", "abc123", "task-01")

	for _, d := range []string{home, repoRoot, wtPath, irisWtPath} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", d, err)
		}
	}

	// Resolve symlinks on macOS (/var -> /private/var)
	repoRoot = evalSymlinksIfExist(repoRoot)
	wtPath = evalSymlinksIfExist(wtPath)
	deadWtPath = filepath.Join(repoRoot, ".claude", "worktrees", "deleted-wt")
	irisWtPath = evalSymlinksIfExist(irisWtPath)

	// --- 1. Seed Claude sessions ---
	claudeWtDir := filepath.Join(home, ".claude", "projects", encodeClaudeProjectDir(wtPath))
	claudeMainDir := filepath.Join(home, ".claude", "projects", encodeClaudeProjectDir(repoRoot))
	claudeDeadDir := filepath.Join(home, ".claude", "projects", encodeClaudeProjectDir(deadWtPath))
	for _, d := range []string{claudeWtDir, claudeMainDir, claudeDeadDir, filepath.Join(home, ".claude", "sessions")} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatalf("mkdir claude: %v", err)
		}
	}

	claudeWtJSONL := `{"type":"custom-title","customTitle":"重构文档大纲","sessionId":"claude-wt-1"}
{"type":"user","cwd":"` + wtPath + `","gitBranch":"claude/feat-alpha","timestamp":"2026-12-01T01:00:00Z","message":{"role":"user","content":"<system-reminder>ignored</system-reminder>\n帮我整理产品路线图"}}
{"type":"assistant","timestamp":"2026-12-01T01:00:05Z","message":{"id":"msg-1","role":"assistant","content":[{"type":"text","text":"好的，我来整理产品路线图。"}]}}
{"type":"last-prompt","lastPrompt":"帮我整理产品路线图","sessionId":"claude-wt-1"}
`
	if err := os.WriteFile(filepath.Join(claudeWtDir, "claude-wt-1.jsonl"), []byte(claudeWtJSONL), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, ".claude", "sessions", "999.json"), []byte(`{"sessionId":"claude-wt-1","cwd":"`+wtPath+`","name":"重构文档大纲","status":"running","updatedAt":1796090000000}`), 0o644); err != nil {
		t.Fatal(err)
	}

	claudeMainJSONL := `{"type":"user","cwd":"` + repoRoot + `","gitBranch":"main","timestamp":"2026-12-01T00:10:00Z","message":{"role":"user","content":"主分支问答"}}
{"type":"assistant","timestamp":"2026-12-01T00:10:05Z","message":{"id":"msg-2","role":"assistant","content":[{"type":"text","text":"主分支回复"}]}}
`
	if err := os.WriteFile(filepath.Join(claudeMainDir, "claude-main-1.jsonl"), []byte(claudeMainJSONL), 0o644); err != nil {
		t.Fatal(err)
	}

	// Dead worktree session should NOT be mistakenly attributed to repoRoot
	claudeDeadJSONL := `{"type":"user","cwd":"` + deadWtPath + `","timestamp":"2026-12-01T01:30:00Z","message":{"role":"user","content":"已删除的 worktree"}}`
	if err := os.WriteFile(filepath.Join(claudeDeadDir, "claude-dead-1.jsonl"), []byte(claudeDeadJSONL), 0o644); err != nil {
		t.Fatal(err)
	}

	// Archived Claude session should be excluded
	claudeArchJSONL := `{"type":"user","cwd":"` + wtPath + `","gitBranch":"claude/feat-alpha","timestamp":"2026-12-01T01:40:00Z","message":{"role":"user","content":"已归档的 Claude 会话"}}`
	if err := os.WriteFile(filepath.Join(claudeWtDir, "claude-arch-1.jsonl"), []byte(claudeArchJSONL), 0o644); err != nil {
		t.Fatal(err)
	}
	claudeDesktopMetaDir := filepath.Join(home, "Library", "Application Support", "Claude", "claude-code-sessions", "org1", "acct1")
	if err := os.MkdirAll(claudeDesktopMetaDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(claudeDesktopMetaDir, "local_arch.json"), []byte(`{"sessionId":"local_arch","cliSessionId":"claude-arch-1","isArchived":true}`), 0o644); err != nil {
		t.Fatal(err)
	}

	// --- 2. Seed Agy & Codex SQLite stores (when sqlite3 CLI is available) ---
	hasSQLite := gitcli.LookBinary("sqlite3") != ""
	if hasSQLite {
		agyDir := filepath.Join(home, ".gemini", "antigravity")
		if err := os.MkdirAll(agyDir, 0o755); err != nil {
			t.Fatal(err)
		}
		agyDB := filepath.Join(agyDir, "conversation_summaries.db")
		agySQL := `CREATE TABLE conversation_summaries (
			conversation_id text PRIMARY KEY,
			title text NOT NULL DEFAULT '',
			preview text NOT NULL DEFAULT '',
			workspace_uris text NOT NULL,
			status text NOT NULL DEFAULT '',
			last_modified_time datetime NOT NULL,
			parent_conversation_id text NOT NULL DEFAULT '',
			killed numeric NOT NULL DEFAULT 0
		);
		INSERT INTO conversation_summaries VALUES
		('agy-wt-1', '润色发布说明', '润色发布说明', '["file://` + irisWtPath + `"]', 'CASCADE_RUN_STATUS_IDLE', '2026-12-01 01:20:00+00:00', '', 0),
		('agy-arch-1', '已归档 Agy 会话', '已归档 Agy 会话', '["file://` + irisWtPath + `"]', 'CASCADE_RUN_STATUS_IDLE', '2026-12-01 01:22:00+00:00', '', 0),
		('agy-sub-1', 'Subagent', 'sub', '["file://` + irisWtPath + `"]', 'CASCADE_RUN_STATUS_IDLE', '2026-12-01 01:25:00+00:00', 'agy-wt-1', 0),
		('agy-main-1', '阅读代码架构', '阅读代码架构', '["file://` + repoRoot + `"]', 'CASCADE_RUN_STATUS_IDLE', '2026-12-01 01:50:00+00:00', '', 0);`
		if _, err := gitcli.RunCmd(ctx, "", "sqlite3", agyDB, agySQL); err != nil {
			t.Fatalf("seed agy db: %v", err)
		}

		agyAnnDir := filepath.Join(agyDir, "annotations")
		if err := os.MkdirAll(agyAnnDir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(agyAnnDir, "agy-arch-1.pbtxt"), []byte(`title:"已归档 Agy 会话"  archived:true`), 0o644); err != nil {
			t.Fatal(err)
		}

		agyTranscriptDir := filepath.Join(agyDir, "brain", "agy-wt-1", ".system_generated", "logs")
		if err := os.MkdirAll(agyTranscriptDir, 0o755); err != nil {
			t.Fatal(err)
		}
		agyTranscript := `{"step_index":0,"type":"USER_INPUT","created_at":"2026-12-01T01:19:00Z","content":"<USER_REQUEST>\n请帮我润色发布说明\n</USER_REQUEST>\n<ADDITIONAL_METADATA>ignored</ADDITIONAL_METADATA>"}
{"step_index":1,"type":"PLANNER_RESPONSE","created_at":"2026-12-01T01:20:00Z","content":"已完成润色并保存到文档。"}
`
		if err := os.WriteFile(filepath.Join(agyTranscriptDir, "transcript.jsonl"), []byte(agyTranscript), 0o644); err != nil {
			t.Fatal(err)
		}

		codexDir := filepath.Join(home, ".codex")
		codexRolloutDir := filepath.Join(codexDir, "sessions", "2026", "12", "01")
		if err := os.MkdirAll(codexRolloutDir, 0o755); err != nil {
			t.Fatal(err)
		}
		rolloutPath := filepath.Join(codexRolloutDir, "rollout-codex-wt-1.jsonl")
		codexRollout := `{"timestamp":"2026-12-01T01:10:00Z","type":"response_item","payload":{"type":"message","id":"m0","role":"user","content":[{"type":"input_text","text":"# AGENTS.md instructions"}]}}
{"timestamp":"2026-12-01T01:10:01Z","type":"response_item","payload":{"type":"message","id":"m1","role":"user","content":[{"type":"input_text","text":"检查并发冲突"}]}}
{"timestamp":"2026-12-01T01:10:05Z","type":"response_item","payload":{"type":"message","id":"m2","role":"assistant","content":[{"type":"output_text","text":"未发现语义冲突，可以直接合并。"}]}}
`
		if err := os.WriteFile(rolloutPath, []byte(codexRollout), 0o644); err != nil {
			t.Fatal(err)
		}

		codexDB := filepath.Join(codexDir, "state_5.sqlite")
		codexSQL := `CREATE TABLE threads (
			id TEXT PRIMARY KEY,
			name TEXT,
			title TEXT NOT NULL,
			preview TEXT NOT NULL DEFAULT '',
			first_user_message TEXT NOT NULL DEFAULT '',
			cwd TEXT NOT NULL,
			git_branch TEXT,
			updated_at INTEGER NOT NULL,
			archived INTEGER NOT NULL DEFAULT 0,
			archived_at INTEGER,
			rollout_path TEXT NOT NULL
		);
		INSERT INTO threads VALUES
		('codex-wt-1', '合并冲突检查', '合并冲突检查', '检查并发冲突', '检查并发冲突', '` + irisWtPath + `', 'task/01-notes', 1796088000, 0, NULL, '` + rolloutPath + `'),
		('codex-arch-1', '已归档', '已归档', '', '', '` + irisWtPath + `', 'task/01-notes', 1796089000, 1, 1796089000, '');`
		if _, err := gitcli.RunCmd(ctx, "", "sqlite3", codexDB, codexSQL); err != nil {
			t.Fatalf("seed codex db: %v", err)
		}
	}

	worktrees := []WorktreeRef{
		{Path: wtPath, Branch: "claude/feat-alpha", TaskID: "wt-ext-alpha", Owner: "external"},
		{Path: irisWtPath, Branch: "task/01-notes", TaskID: "task-01", Owner: "user"},
	}

	sessions := DiscoverSessions(ctx, repoRoot, worktrees, DiscoverOptions{HomeDir: home})

	// Verify dead worktree session is excluded
	for _, s := range sessions {
		if s.SessionID == "claude-dead-1" {
			t.Fatalf("deleted worktree session should not be returned: %+v", s)
		}
		if s.SessionID == "agy-sub-1" || s.SessionID == "agy-arch-1" || s.SessionID == "claude-arch-1" || s.SessionID == "codex-arch-1" {
			t.Fatalf("subagent or archived session should not be returned: %+v", s)
		}
	}

	// Verify worktree sessions sort strictly before non-worktree sessions
	seenNonWT := false
	wtCount := 0
	for _, s := range sessions {
		if s.HasWorktree {
			wtCount++
			if seenNonWT {
				t.Fatalf("expected all worktree sessions before main-repo sessions, got %+v", sessions)
			}
		} else {
			seenNonWT = true
		}
	}
	if hasSQLite && wtCount != 3 {
		t.Fatalf("expected 3 worktree sessions (claude + agy + codex), got %d: %+v", wtCount, sessions)
	}
	if !hasSQLite && wtCount != 1 {
		t.Fatalf("expected 1 worktree session (claude), got %d", wtCount)
	}

	// Verify Claude message reading & system-reminder stripping
	claudeMsgs, err := ReadSessionMessages(ctx, "claude", "claude-wt-1", wtPath, 20, DiscoverOptions{HomeDir: home})
	if err != nil {
		t.Fatalf("ReadSessionMessages claude: %v", err)
	}
	if len(claudeMsgs) != 2 || claudeMsgs[0].Content != "帮我整理产品路线图" || claudeMsgs[1].Content != "好的，我来整理产品路线图。" {
		t.Fatalf("unexpected claude messages: %+v", claudeMsgs)
	}

	if hasSQLite {
		agyMsgs, err := ReadSessionMessages(ctx, "agy", "agy-wt-1", irisWtPath, 20, DiscoverOptions{HomeDir: home})
		if err != nil {
			t.Fatalf("ReadSessionMessages agy: %v", err)
		}
		if len(agyMsgs) != 2 || agyMsgs[0].Content != "请帮我润色发布说明" || agyMsgs[1].Content != "已完成润色并保存到文档。" {
			t.Fatalf("unexpected agy messages: %+v", agyMsgs)
		}

		codexMsgs, err := ReadSessionMessages(ctx, "codex", "codex-wt-1", irisWtPath, 20, DiscoverOptions{HomeDir: home})
		if err != nil {
			t.Fatalf("ReadSessionMessages codex: %v", err)
		}
		if len(codexMsgs) != 2 || codexMsgs[0].Content != "检查并发冲突" || codexMsgs[1].Content != "未发现语义冲突，可以直接合并。" {
			t.Fatalf("unexpected codex messages: %+v", codexMsgs)
		}
	}

	// Verify unsafe session IDs are rejected
	if _, err := ReadSessionMessages(ctx, "claude", "../etc/passwd", wtPath, 10, DiscoverOptions{HomeDir: home}); err == nil {
		t.Fatalf("expected path traversal sessionID to be rejected")
	}
	if _, err := ReadSessionMessages(ctx, "codex", "abc' OR '1'='1", wtPath, 10, DiscoverOptions{HomeDir: home}); err == nil {
		t.Fatalf("expected SQL injection sessionID to be rejected")
	}
}

func TestReadLargeClaudeTranscriptTail(t *testing.T) {
	ctx := context.Background()
	tmp := t.TempDir()
	home := filepath.Join(tmp, "home")
	wtPath := filepath.Join(tmp, "wt")
	if err := os.MkdirAll(wtPath, 0o755); err != nil {
		t.Fatal(err)
	}
	wtPath = evalSymlinksIfExist(wtPath)

	projDir := filepath.Join(home, ".claude", "projects", encodeClaudeProjectDir(wtPath))
	if err := os.MkdirAll(projDir, 0o755); err != nil {
		t.Fatal(err)
	}

	// Build a ~2.6MB file filled with attachment noise followed by real user/assistant turns at the tail
	fPath := filepath.Join(projDir, "large-session.jsonl")
	f, err := os.Create(fPath)
	if err != nil {
		t.Fatal(err)
	}
	noise := `{"type":"attachment","payload":"` + string(make([]byte, 2000)) + `"}` + "\n"
	// Replace null bytes in noise with 'a' so it's valid JSON
	noiseBytes := []byte(noise)
	for i := range noiseBytes {
		if noiseBytes[i] == 0 {
			noiseBytes[i] = 'a'
		}
	}
	for i := 0; i < 1300; i++ {
		_, _ = f.Write(noiseBytes)
	}
	_, _ = f.WriteString(`{"type":"user","timestamp":"2026-12-01T02:00:00Z","message":{"role":"user","content":"最后一条提问"}}` + "\n")
	_, _ = f.WriteString(`{"type":"assistant","timestamp":"2026-12-01T02:00:05Z","message":{"id":"m-last","role":"assistant","content":[{"type":"text","text":"最后一条回复"}]}}` + "\n")
	_ = f.Close()

	msgs, err := ReadSessionMessages(ctx, "claude", "large-session", wtPath, 30, DiscoverOptions{HomeDir: home})
	if err != nil {
		t.Fatalf("ReadSessionMessages large: %v", err)
	}
	if len(msgs) != 2 || msgs[0].Content != "最后一条提问" || msgs[1].Content != "最后一条回复" {
		t.Fatalf("unexpected tail messages: %+v", msgs)
	}
}
