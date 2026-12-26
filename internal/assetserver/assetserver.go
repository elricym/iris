package assetserver

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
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

	"iris/internal/i18n"
)

var (
	errInvalidPath = errors.New(i18n.T("文件路径无效"))
	errOutOfBounds = errors.New(i18n.T("文件路径超出仓库范围"))
)

// documentCSP sandboxes every served document exactly like the preview iframes
// do. The iframe attribute only holds inside Iris: without this header, the same
// URL opened as a top-level page would run its scripts with the server's origin
// and could read every file under the registered root.
const documentCSP = "sandbox allow-scripts allow-forms allow-popups"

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

	srv := &http.Server{Handler: s.requireOwnHost(mux)}
	go func() {
		_ = srv.Serve(ln)
	}()
	return s, nil
}

// requireOwnHost rejects requests addressed to any other host name, so a domain
// rebound to 127.0.0.1 (DNS rebinding) cannot become same-origin with the files.
func (s *Server) requireOwnHost(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host != s.addr {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		next.ServeHTTP(w, r)
	})
}

// Owns reports whether u points at this server. Such URLs carry the session
// token and must never be handed to another application.
func (s *Server) Owns(u *url.URL) bool {
	if s == nil || u == nil {
		return false
	}
	_, port, err := net.SplitHostPort(s.addr)
	if err != nil || u.Port() != port {
		return false
	}
	host := strings.TrimSuffix(strings.ToLower(u.Hostname()), ".")
	if host == "localhost" || strings.HasSuffix(host, ".localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && (ip.IsLoopback() || ip.IsUnspecified())
}

func isWithinRoot(absRoot, candidate string) bool {
	return candidate == absRoot || strings.HasPrefix(candidate, absRoot+string(os.PathSeparator))
}

func resolveSafePath(absRoot, relPath string) (string, string, os.FileInfo, error) {
	cleaned := filepath.Clean(filepath.FromSlash(relPath))
	if cleaned == "." || cleaned == "" || filepath.IsAbs(cleaned) || cleaned == ".." || strings.HasPrefix(cleaned, ".."+string(os.PathSeparator)) {
		return "", "", nil, errInvalidPath
	}

	full := filepath.Join(absRoot, cleaned)
	absFull, err := filepath.Abs(full)
	if err != nil {
		return "", "", nil, err
	}
	if !isWithinRoot(absRoot, absFull) {
		return "", "", nil, errOutOfBounds
	}

	realFull, err := filepath.EvalSymlinks(absFull)
	if err != nil {
		return "", "", nil, err
	}
	if !isWithinRoot(absRoot, realFull) {
		return "", "", nil, errOutOfBounds
	}

	info, err := os.Stat(realFull)
	if err != nil {
		return "", "", nil, err
	}
	return cleaned, realFull, info, nil
}

// URLFor registers rootDir and returns an authenticated loopback URL for relPath.
func (s *Server) URLFor(rootDir, relPath string) (string, error) {
	if s == nil {
		return "", errors.New(i18n.T("本地资源服务未启动"))
	}
	absRoot, err := filepath.Abs(rootDir)
	if err != nil {
		return "", err
	}
	if resolved, err := filepath.EvalSymlinks(absRoot); err == nil {
		absRoot = resolved
	}

	cleaned, _, info, err := resolveSafePath(absRoot, relPath)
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

// UnregisterRoot stops serving files under rootDir (e.g. when an external source
// disconnects or switches accounts). Unknown roots are a no-op.
func (s *Server) UnregisterRoot(rootDir string) {
	if s == nil || rootDir == "" {
		return
	}
	candidates := []string{rootDir}
	if abs, err := filepath.Abs(rootDir); err == nil {
		candidates = append(candidates, abs)
		if resolved, err := filepath.EvalSymlinks(abs); err == nil {
			candidates = append(candidates, resolved)
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, c := range candidates {
		sum := sha256.Sum256([]byte(c))
		rootID := hex.EncodeToString(sum[:6])
		delete(s.roots, rootID)
	}
	for id, stored := range s.roots {
		for _, c := range candidates {
			if stored == c {
				delete(s.roots, id)
				break
			}
		}
	}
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
	if subtle.ConstantTimeCompare([]byte(tok), []byte(s.token)) != 1 {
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

	_, realFull, info, err := resolveSafePath(rootDir, rel)
	if err != nil {
		switch {
		case errors.Is(err, errInvalidPath):
			http.Error(w, "invalid path", http.StatusBadRequest)
		case errors.Is(err, errOutOfBounds):
			http.Error(w, "forbidden", http.StatusForbidden)
		default:
			http.NotFound(w, r)
		}
		return
	}
	if info.IsDir() {
		http.NotFound(w, r)
		return
	}

	w.Header().Set("Cache-Control", "no-store")
	ext := strings.ToLower(filepath.Ext(realFull))
	// Not only HTML: SVG, XHTML, XML and sniffed files can run scripts too. PDFs
	// are exempt because browsers' built-in viewers do not load when sandboxed.
	if ext != ".pdf" {
		w.Header().Set("Content-Security-Policy", documentCSP)
	}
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

	http.ServeFile(w, r, realFull)
}
