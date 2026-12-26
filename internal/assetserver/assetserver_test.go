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

func TestServesContentTypesAndRejectsInvalidRequests(t *testing.T) {
	var nilSrv *Server
	if _, err := nilSrv.URLFor(t.TempDir(), "a.txt"); err == nil {
		t.Fatalf("expected nil Server.URLFor to fail")
	}

	srv := &Server{
		token: "test-token",
		addr:  "127.0.0.1:0",
		roots: make(map[string]string),
	}

	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "doc.pdf"), []byte("%PDF-1.4\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "icon.svg"), []byte("<svg></svg>"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "sub", "笔记 01.html"), []byte("<p>hi</p>"), 0o644); err != nil {
		t.Fatal(err)
	}

	fetch := func(rawURL string) *httptest.ResponseRecorder {
		t.Helper()
		parsed, err := url.Parse(rawURL)
		if err != nil {
			t.Fatalf("parse %q: %v", rawURL, err)
		}
		rec := httptest.NewRecorder()
		srv.handleFile(rec, httptest.NewRequest(http.MethodGet, parsed.RequestURI(), nil))
		return rec
	}

	// 1. PDF sets inline disposition, application/pdf, and no-store cache control
	pdfURL, err := srv.URLFor(root, "doc.pdf")
	if err != nil {
		t.Fatalf("URLFor pdf: %v", err)
	}
	recPDF := fetch(pdfURL)
	if recPDF.Code != http.StatusOK {
		t.Fatalf("expected 200 for pdf, got %d", recPDF.Code)
	}
	if got := recPDF.Header().Get("Content-Type"); got != "application/pdf" {
		t.Fatalf("pdf Content-Type = %q", got)
	}
	if got := recPDF.Header().Get("Content-Disposition"); got != "inline" {
		t.Fatalf("pdf Content-Disposition = %q", got)
	}
	if got := recPDF.Header().Get("Cache-Control"); got != "no-store" {
		t.Fatalf("pdf Cache-Control = %q", got)
	}

	// 2. SVG sets image/svg+xml
	svgURL, err := srv.URLFor(root, "icon.svg")
	if err != nil {
		t.Fatalf("URLFor svg: %v", err)
	}
	recSVG := fetch(svgURL)
	if recSVG.Code != http.StatusOK {
		t.Fatalf("expected 200 for svg, got %d", recSVG.Code)
	}
	if got := recSVG.Header().Get("Content-Type"); got != "image/svg+xml" {
		t.Fatalf("svg Content-Type = %q", got)
	}

	// 3. Unicode + space filename round-trips via URL escaping
	htmlURL, err := srv.URLFor(root, "sub/笔记 01.html")
	if err != nil {
		t.Fatalf("URLFor unicode html: %v", err)
	}
	recHTML := fetch(htmlURL)
	htmlBody, _ := io.ReadAll(recHTML.Result().Body)
	if recHTML.Code != http.StatusOK || string(htmlBody) != "<p>hi</p>" {
		t.Fatalf("unicode html response = (%d, %q)", recHTML.Code, string(htmlBody))
	}
	if got := recHTML.Header().Get("Content-Type"); got != "text/html; charset=utf-8" {
		t.Fatalf("html Content-Type = %q", got)
	}

	// 4. Reject path traversal in URLFor
	if _, err := srv.URLFor(root, "../outside.txt"); err == nil {
		t.Fatalf("expected traversal path to be rejected by URLFor")
	}

	// 5. Direct HTTP edge cases: directory (404), unknown rootID (404), malformed path (404)
	parsedPDF, _ := url.Parse(pdfURL)
	dirPath := strings.Replace(parsedPDF.Path, "doc.pdf", "sub", 1)
	recDir := httptest.NewRecorder()
	srv.handleFile(recDir, httptest.NewRequest(http.MethodGet, dirPath, nil))
	if recDir.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for directory, got %d", recDir.Code)
	}

	recUnknownRoot := httptest.NewRecorder()
	srv.handleFile(recUnknownRoot, httptest.NewRequest(http.MethodGet, "/v/"+srv.token+"/deadbeef0000/doc.pdf", nil))
	if recUnknownRoot.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for unknown rootID, got %d", recUnknownRoot.Code)
	}

	recShort := httptest.NewRecorder()
	srv.handleFile(recShort, httptest.NewRequest(http.MethodGet, "/v/onlytoken", nil))
	if recShort.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for malformed path, got %d", recShort.Code)
	}

	// 6. UnregisterRoot immediately stops serving the root.
	srv.UnregisterRoot(root)
	recGone := fetch(pdfURL)
	if recGone.Code != http.StatusNotFound {
		t.Fatalf("expected 404 after UnregisterRoot, got %d", recGone.Code)
	}
}

// A previewed page knows its own URL, token included. Opened outside the preview
// iframe it must still be sandboxed, or it could read its sibling files.
func TestServedDocumentsAreSandboxed(t *testing.T) {
	srv, err := Start()
	if err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	for name, wantCSP := range map[string]string{
		"page.html":  documentCSP,
		"page.HTM":   documentCSP,
		"icon.svg":   documentCSP,
		"page.xhtml": documentCSP,
		"feed.xml":   documentCSP,
		"noext":      documentCSP, // sniffed as text/html
		"doc.pdf":    "",
	} {
		if err := os.WriteFile(filepath.Join(root, name), []byte("<html><script>1</script></html>"), 0o644); err != nil {
			t.Fatal(err)
		}
		raw, err := srv.URLFor(root, name)
		if err != nil {
			t.Fatal(err)
		}
		res, err := http.Get(raw)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode != http.StatusOK {
			t.Errorf("%s: status %d", name, res.StatusCode)
		}
		if got := res.Header.Get("Content-Security-Policy"); got != wantCSP {
			t.Errorf("%s: CSP = %q, want %q", name, got, wantCSP)
		}
	}
	if strings.Contains(documentCSP, "allow-same-origin") || strings.Contains(documentCSP, "escape-sandbox") {
		t.Errorf("documentCSP must keep documents in an opaque origin: %q", documentCSP)
	}
}

func TestRejectsForeignHost(t *testing.T) {
	srv, err := Start()
	if err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "a.txt"), []byte("secret"), 0o644); err != nil {
		t.Fatal(err)
	}
	raw, err := srv.URLFor(root, "a.txt")
	if err != nil {
		t.Fatal(err)
	}
	_, port, _ := strings.Cut(srv.addr, ":")
	for host, want := range map[string]int{
		srv.addr:               http.StatusOK,
		"evil.example:" + port: http.StatusForbidden,
		"evil.example":         http.StatusForbidden,
	} {
		req, _ := http.NewRequest(http.MethodGet, raw, nil)
		req.Host = host
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode != want {
			t.Errorf("Host %q: status %d, want %d", host, res.StatusCode, want)
		}
	}
}

func TestOwns(t *testing.T) {
	srv := &Server{addr: "127.0.0.1:4321"}
	for raw, want := range map[string]bool{
		"http://127.0.0.1:4321/v/t/r/a.html": true,
		"http://localhost:4321/v/t/r/a.html": true,
		"http://LOCALHOST.:4321/":            true,
		"http://[::1]:4321/":                 true,
		"http://0.0.0.0:4321/":               true,
		"http://127.0.0.1:3000/":             false,
		"http://localhost/":                  false,
		"https://example.com:4321/":          false,
		"mailto:a@example.com":               false,
	} {
		u, err := url.Parse(raw)
		if err != nil {
			t.Fatal(err)
		}
		if got := srv.Owns(u); got != want {
			t.Errorf("Owns(%q) = %v, want %v", raw, got, want)
		}
	}
	if (*Server)(nil).Owns(&url.URL{}) {
		t.Error("a nil server owns nothing")
	}
}
