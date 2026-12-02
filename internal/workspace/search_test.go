package workspace

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"
)

func setupSearchFixture(t *testing.T) (*Manager, string) {
	t.Helper()
	mgr, err := NewManager(t.TempDir())
	if err != nil {
		t.Fatalf("NewManager failed: %v", err)
	}
	root := t.TempDir()
	mustWrite := func(rel, content string) {
		t.Helper()
		full := filepath.Join(root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", rel, err)
		}
		if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
			t.Fatalf("write %s: %v", rel, err)
		}
	}

	mustWrite("README.md", "# Iris Root\n\n查看 [[产品路线图]]。\n")
	mustWrite("docs/README.md", "# Docs Index\n")
	mustWrite("docs/api/auth.md", "# Auth API\n\nOAuth token refresh flow.\n")
	mustWrite("docs/guide/getting-started.md", "# Getting Started\n")
	mustWrite("src/App.tsx", "export function App() {}\n")
	mustWrite("src/components/SearchModal.tsx", "export function SearchModal() {}\n")
	mustWrite("src/components/NativeDialog.tsx", "export function NativeDialog() {}\n")
	mustWrite("src/lib/search.ts", "export function search() {}\n")
	mustWrite("src/assets/prism.js", "// syntax highlighter\n")
	mustWrite("项目规划/产品路线图.md", "# 产品路线图\n\n- [ ] 富文本级文档修订对比\n")
	mustWrite("项目规划/里程碑排期.csv", "阶段,模块\nPhase 1,Worktree 沙盒\nPhase 2,富文本级差异对比视图\n")
	mustWrite("代码演示/worktree.ts", "export interface TaskSandbox {\n  id: string;\n}\n")
	mustWrite("团队笔记/人机协作规范.md", "# 人机协作规范\n\n"+strings.Repeat("这是一段很长的中文正文内容用于测试按字符截取摘要不会截断UTF8编码，", 4)+"关键词在这里出现。\n")

	return mgr, root
}

func extractHighlighted(text string, ranges []MatchRange) string {
	runes := []rune(text)
	var b strings.Builder
	for _, r := range ranges {
		if r.Start < 0 || r.End > len(runes) || r.Start >= r.End {
			continue
		}
		b.WriteString(string(runes[r.Start:r.End]))
	}
	return b.String()
}

func TestSearchFilesFreeOrderNameAndPath(t *testing.T) {
	mgr, root := setupSearchFixture(t)

	// 1. Chinese path + name in both orders
	for _, q := range []string{"规划 路线", "路线 规划", "项目 路线图", "路线图 项目"} {
		hits, err := mgr.SearchFiles(root, q)
		if err != nil {
			t.Fatalf("SearchFiles(%q) err: %v", q, err)
		}
		if len(hits) == 0 || hits[0].Path != "项目规划/产品路线图.md" {
			t.Fatalf("query %q: expected 项目规划/产品路线图.md first, got %+v", q, hits)
		}
		if hits[0].MatchKind != "file" {
			t.Fatalf("query %q: expected matchKind=file, got %q", q, hits[0].MatchKind)
		}
		if len(hits[0].NameMatches) == 0 || len(hits[0].PathMatches) == 0 {
			t.Fatalf("query %q: expected both nameMatches and pathMatches, got %+v", q, hits[0])
		}
	}

	// 2. English path + fuzzy camelCase filename in both orders
	for _, q := range []string{"comp sm", "sm comp", "src modal", "modal src", "src/sm", `src\comp\modal`} {
		hits, err := mgr.SearchFiles(root, q)
		if err != nil {
			t.Fatalf("SearchFiles(%q) err: %v", q, err)
		}
		if len(hits) == 0 || hits[0].Path != "src/components/SearchModal.tsx" {
			t.Fatalf("query %q: expected src/components/SearchModal.tsx first, got %+v", q, hits)
		}
	}

	// 3. Disambiguate duplicate filenames using directory token in either order
	for _, q := range []string{"docs readme", "readme docs", "docs/readme"} {
		hits, err := mgr.SearchFiles(root, q)
		if err != nil {
			t.Fatalf("SearchFiles(%q) err: %v", q, err)
		}
		if len(hits) == 0 || hits[0].Path != "docs/README.md" {
			t.Fatalf("query %q: expected docs/README.md first, got %+v", q, hits)
		}
	}
}

func TestSearchFilesRankingAndBoundaries(t *testing.T) {
	mgr, root := setupSearchFixture(t)

	// Shorter root README.md must beat nested docs/README.md for "readme"
	hits, err := mgr.SearchFiles(root, "readme")
	if err != nil {
		t.Fatalf("SearchFiles(readme) err: %v", err)
	}
	if len(hits) < 2 || hits[0].Path != "README.md" || hits[1].Path != "docs/README.md" {
		t.Fatalf("expected README.md before docs/README.md, got %+v", hits)
	}

	// CamelCase boundary "SM" / "sm" should rank SearchModal.tsx above mid-word prism.js
	hits, err = mgr.SearchFiles(root, "sm")
	if err != nil {
		t.Fatalf("SearchFiles(sm) err: %v", err)
	}
	if len(hits) == 0 || hits[0].Path != "src/components/SearchModal.tsx" {
		t.Fatalf("expected SearchModal.tsx first for 'sm', got %+v", hits)
	}
	if got := extractHighlighted(hits[0].Name, hits[0].NameMatches); got != "SM" {
		t.Fatalf("expected highlighted name chars 'SM', got %q (ranges=%+v)", got, hits[0].NameMatches)
	}

	// Trailing slash filters to directory prefix
	hits, err = mgr.SearchFiles(root, "docs/")
	if err != nil {
		t.Fatalf("SearchFiles(docs/) err: %v", err)
	}
	if len(hits) != 3 {
		t.Fatalf("expected 3 files under docs/, got %d: %+v", len(hits), hits)
	}
	for _, h := range hits {
		if !strings.HasPrefix(h.Path, "docs/") {
			t.Fatalf("unexpected non-docs path for 'docs/': %+v", h)
		}
	}
}

func TestSearchFilesLineSuffix(t *testing.T) {
	mgr, root := setupSearchFixture(t)

	for _, tc := range []struct {
		query    string
		wantPath string
		wantLine int
	}{
		{"worktree.ts:15", "代码演示/worktree.ts", 15},
		{"代码 wt:24:8", "代码演示/worktree.ts", 24},
		{"comp sm :42", "src/components/SearchModal.tsx", 42},
	} {
		hits, err := mgr.SearchFiles(root, tc.query)
		if err != nil {
			t.Fatalf("SearchFiles(%q) err: %v", tc.query, err)
		}
		if len(hits) == 0 || hits[0].Path != tc.wantPath || hits[0].Line != tc.wantLine {
			t.Fatalf("query %q: expected (%q, line %d), got %+v", tc.query, tc.wantPath, tc.wantLine, hits)
		}
	}
}

func TestSearchFilesContentAndHybridPathContent(t *testing.T) {
	mgr, root := setupSearchFixture(t)

	// Pure content search
	hits, err := mgr.SearchFiles(root, "富文本")
	if err != nil {
		t.Fatalf("SearchFiles(富文本) err: %v", err)
	}
	if len(hits) < 2 {
		t.Fatalf("expected at least 2 content hits for 富文本, got %+v", hits)
	}
	for _, h := range hits {
		if h.MatchKind != "content" || h.Line <= 0 || len(h.SnippetMatches) == 0 {
			t.Fatalf("invalid content hit: %+v", h)
		}
		if got := extractHighlighted(h.Snippet, h.SnippetMatches); got != "富文本" {
			t.Fatalf("expected snippet highlight '富文本', got %q in %q", got, h.Snippet)
		}
	}

	// Hybrid path + content search: "路线图 富文本" narrows to 产品路线图.md
	hits, err = mgr.SearchFiles(root, "路线图 富文本")
	if err != nil {
		t.Fatalf("SearchFiles(路线图 富文本) err: %v", err)
	}
	if len(hits) == 0 || hits[0].Path != "项目规划/产品路线图.md" || hits[0].MatchKind != "content" {
		t.Fatalf("expected hybrid hit on 项目规划/产品路线图.md, got %+v", hits)
	}

	// Long UTF-8 line cropping must remain valid UTF-8 and include the matched keyword
	hits, err = mgr.SearchFiles(root, "关键词在这里")
	if err != nil {
		t.Fatalf("SearchFiles(关键词在这里) err: %v", err)
	}
	if len(hits) != 1 || hits[0].Path != "团队笔记/人机协作规范.md" {
		t.Fatalf("expected hit on 人机协作规范.md, got %+v", hits)
	}
	if !utf8.ValidString(hits[0].Snippet) {
		t.Fatalf("snippet contains invalid UTF-8: %q", hits[0].Snippet)
	}
	if !strings.Contains(hits[0].Snippet, "关键词在这里") {
		t.Fatalf("cropped snippet lost the matched keyword: %q", hits[0].Snippet)
	}
}

func TestSearchFilesEmptyQueryDeterministic(t *testing.T) {
	mgr, root := setupSearchFixture(t)

	hits, err := mgr.SearchFiles(root, "   ")
	if err != nil {
		t.Fatalf("SearchFiles empty err: %v", err)
	}
	if len(hits) == 0 {
		t.Fatalf("expected non-empty default file list")
	}
	// Root README.md should appear before nested files
	if hits[0].Path != "README.md" {
		t.Fatalf("expected root README.md first on empty query, got %+v", hits[0])
	}
}
