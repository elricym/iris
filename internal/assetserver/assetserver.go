package assetserver

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"mime"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
)

// Server serves files from registered local repository/worktree roots over 127.0.0.1
// with a per-session random token so WKWebView can natively render PDFs, HTML pages
// (including their relative CSS/JS/image assets), images, and audio/video with Range support.
type Server struct {
	token string
	addr  string

	mu    sync.RWMutex
	roots map[string]string // rootID -> abs path
}

// Start binds an ephemeral loopback HTTP server on 127.0.0.1:0.
func Start() (*Server, error) {
	buf := make([]byte, 16)
	if _, err := rand.Read(buf); err != nil {
		return nil, err
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}

	s := &Server{
		token: hex.EncodeToString(buf),
		addr:  ln.Addr().String(),
		roots: make(map[string]string),
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/v/", s.handleFile)

	srv := &http.Server{Handler: mux}
	go func() {
		_ = srv.Serve(ln)
	}()
	return s, nil
}

// URLFor registers rootDir and returns an authenticated loopback URL for relPath.
func (s *Server) URLFor(rootDir, relPath string) (string, error) {
	if s == nil {
		return "", errors.New("本地资源服务未启动")
	}
	absRoot, err := filepath.Abs(rootDir)
	if err != nil {
		return "", err
	}
	if resolved, err := filepath.EvalSymlinks(absRoot); err == nil {
		absRoot = resolved
	}

	cleaned := filepath.Clean(filepath.FromSlash(relPath))
	if filepath.IsAbs(cleaned) || strings.HasPrefix(cleaned, "..") {
		return "", errors.New("非法文件路径")
	}
	full := filepath.Join(absRoot, cleaned)
	absFull, err := filepath.Abs(full)
	if err != nil {
		return "", err
	}
	if absFull != absRoot && !strings.HasPrefix(absFull, absRoot+string(os.PathSeparator)) {
		return "", errors.New("路径超出仓库边界")
	}

	info, err := os.Stat(absFull)
	if err != nil {
		return "", err
	}

	sum := sha256.Sum256([]byte(absRoot))
	rootID := hex.EncodeToString(sum[:6])

	s.mu.Lock()
	s.roots[rootID] = absRoot
	s.mu.Unlock()

	segs := strings.Split(filepath.ToSlash(cleaned), "/")
	for i, seg := range segs {
		segs[i] = url.PathEscape(seg)
	}
	return fmt.Sprintf("http://%s/v/%s/%s/%s?v=%d",
		s.addr,
		s.token,
		rootID,
		strings.Join(segs, "/"),
		info.ModTime().UnixNano(),
	), nil
}

func (s *Server) handleFile(w http.ResponseWriter, r *http.Request) {
	// Expected path: /v/<token>/<rootID>/<relPath...>
	rest := strings.TrimPrefix(r.URL.Path, "/v/")
	parts := strings.SplitN(rest, "/", 3)
	if len(parts) < 3 {
		http.NotFound(w, r)
		return
	}
	tok, rootID, rel := parts[0], parts[1], parts[2]
	if tok != s.token {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}

	s.mu.RLock()
	rootDir, ok := s.roots[rootID]
	s.mu.RUnlock()
	if !ok {
		http.NotFound(w, r)
		return
	}

	cleaned := filepath.Clean(filepath.FromSlash(rel))
	if filepath.IsAbs(cleaned) || strings.HasPrefix(cleaned, "..") {
		http.Error(w, "invalid path", http.StatusBadRequest)
		return
	}
	full := filepath.Join(rootDir, cleaned)
	absFull, err := filepath.Abs(full)
	if err != nil || (absFull != rootDir && !strings.HasPrefix(absFull, rootDir+string(os.PathSeparator))) {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}

	info, err := os.Stat(absFull)
	if err != nil || info.IsDir() {
		http.NotFound(w, r)
		return
	}

	w.Header().Set("Cache-Control", "no-store")
	ext := strings.ToLower(filepath.Ext(absFull))
	switch ext {
	case ".pdf":
		w.Header().Set("Content-Type", "application/pdf")
		w.Header().Set("Content-Disposition", "inline")
	case ".html", ".htm":
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
	case ".svg":
		w.Header().Set("Content-Type", "image/svg+xml")
	default:
		if ct := mime.TypeByExtension(ext); ct != "" {
			w.Header().Set("Content-Type", ct)
		}
	}

	http.ServeFile(w, r, absFull)
}
