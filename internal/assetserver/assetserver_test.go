package assetserver

import (
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestServerServesInRepoFileAndBlocksSymlinkEscape(t *testing.T) {
	parent := t.TempDir()
	root := filepath.Join(parent, "repo")
	if err := os.MkdirAll(filepath.Join(root, "docs"), 0o755); err != nil {
		t.Fatal(err)
	}

	insideFile := filepath.Join(root, "docs", "hello.html")
	if err := os.WriteFile(insideFile, []byte("<h1>hello</h1>"), 0o644); err != nil {
		t.Fatal(err)
	}

	outsideFile := filepath.Join(parent, "secret.txt")
	if err := os.WriteFile(outsideFile, []byte("top-secret"), 0o644); err != nil {
		t.Fatal(err)
	}

	escapeLink := filepath.Join(root, "docs", "leak.txt")
	if err := os.Symlink(outsideFile, escapeLink); err != nil {
		t.Fatal(err)
	}

	internalLink := filepath.Join(root, "docs", "alias.html")
	if err := os.Symlink(insideFile, internalLink); err != nil {
		t.Fatal(err)
	}

	srv := &Server{
		token: "test-token",
		addr:  "127.0.0.1:0",
		roots: make(map[string]string),
	}

	// Normal file inside root works.
	rawURL, err := srv.URLFor(root, "docs/hello.html")
	if err != nil {
		t.Fatalf("URLFor valid file failed: %v", err)
	}

	parsed, err := url.Parse(rawURL)
	if err != nil {
		t.Fatal(err)
	}
	rec := httptest.NewRecorder()
	srv.handleFile(rec, httptest.NewRequest(http.MethodGet, parsed.Path, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 for valid file, got %d", rec.Code)
	}
	body, _ := io.ReadAll(rec.Result().Body)
	if string(body) != "<h1>hello</h1>" {
		t.Fatalf("unexpected body: %q", string(body))
	}

	// Internal symlink staying inside root works.
	if _, err := srv.URLFor(root, "docs/alias.html"); err != nil {
		t.Fatalf("URLFor internal symlink failed: %v", err)
	}

	// Symlink escaping root must be blocked in URLFor.
	if _, err := srv.URLFor(root, "docs/leak.txt"); err == nil {
		t.Fatalf("expected URLFor to reject symlink escaping repo root")
	}

	// Direct HTTP request targeting the escaping symlink must return 403.
	escapePath := strings.Replace(parsed.Path, "docs/hello.html", "docs/leak.txt", 1)
	recEscape := httptest.NewRecorder()
	srv.handleFile(recEscape, httptest.NewRequest(http.MethodGet, escapePath, nil))
	if recEscape.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for symlink escape, got %d", recEscape.Code)
	}

	// Wrong token must return 403.
	badTokPath := strings.Replace(parsed.Path, "test-token", "wrong-token", 1)
	recBadTok := httptest.NewRecorder()
	srv.handleFile(recBadTok, httptest.NewRequest(http.MethodGet, badTokPath, nil))
	if recBadTok.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for bad token, got %d", recBadTok.Code)
	}
}
