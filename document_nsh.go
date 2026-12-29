//go:build nsh

package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"unicode/utf8"

	"iris/internal/i18n"
	"iris/internal/notionimport"
	"iris/internal/workspace"
)

type document struct {
	Stat     workspace.FileStat `json:"stat"`
	Text     string             `json:"text,omitempty"`
	Version  string             `json:"version,omitempty"`
	ReadOnly bool               `json:"readOnly,omitempty"`
	URL      string             `json:"url,omitempty"`
}

func revision(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

// The document path is always relative to the currently selected checkout.
// OpenRoot checks links during access, including when re-reading before a save.
func (s *AppService) readDocument(dir, path string) (document, error) {
	var doc document
	root, err := os.OpenRoot(dir)
	if err != nil {
		return doc, err
	}
	defer root.Close()
	info, err := root.Stat(path)
	if err != nil {
		return doc, err
	}
	if !info.Mode().IsRegular() {
		return doc, errors.New("not a regular file")
	}
	doc.Stat, err = s.StatFile(dir, path)
	if err != nil {
		return doc, err
	}
	switch doc.Stat.Kind {
	case "image", "pdf", "media", "html":
		doc.URL, err = s.GetFileURL(dir, path)
	}
	if err != nil || doc.Stat.IsBinary || doc.Stat.Size > 8<<20 {
		return doc, err
	}
	buf, err := root.ReadFile(path)
	if err != nil {
		return doc, err
	}
	if !utf8.Valid(buf) || bytes.IndexByte(buf, 0) >= 0 {
		doc.Stat.IsBinary = true
		return doc, nil
	}
	link, err := root.Lstat(path)
	if err != nil {
		return doc, err
	}
	doc.ReadOnly = !link.Mode().IsRegular() || info.Mode().Perm()&0222 == 0
	doc.Text = string(buf)
	doc.Version = revision(buf)
	return doc, nil
}

type documentChange struct {
	Text  string     `json:"text"`
	Range *byteRange `json:"range,omitempty"`
}

type byteRange struct {
	Start int `json:"start"`
	End   int `json:"end"`
}

func (change documentChange) apply(before []byte) ([]byte, error) {
	span := change.Range
	if span == nil {
		return []byte(change.Text), nil
	}
	if span.Start < 0 || span.Start > span.End || span.End > len(before) ||
		(span.Start < len(before) && !utf8.RuneStart(before[span.Start])) ||
		(span.End < len(before) && !utf8.RuneStart(before[span.End])) {
		return nil, errors.New("invalid edit range")
	}
	buf := make([]byte, 0, len(before)-(span.End-span.Start)+len(change.Text))
	buf = append(buf, before[:span.Start]...)
	buf = append(buf, change.Text...)
	return append(buf, before[span.End:]...), nil
}

// Re-check the version under a single writer lock. A stale editor (including
// another pane, a CLI edit or a Git checkout) cannot blindly overwrite the file.
func (s *AppService) saveDocument(dir, path, version string, change documentChange) (string, error) {
	s.host.saveMu.Lock()
	defer s.host.saveMu.Unlock()
	if !filepath.IsLocal(path) || version == "" || len(change.Text) > 8<<20 {
		return "", errors.New("invalid document")
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return "", err
	}
	defer root.Close()
	info, err := root.Lstat(path)
	if err != nil {
		return "", err
	}
	if !info.Mode().IsRegular() || info.Mode().Perm()&0222 == 0 || info.Size() > 8<<20 {
		return "", errors.New("file is not editable")
	}
	before, err := root.ReadFile(path)
	if err != nil {
		return "", err
	}
	if revision(before) != version {
		if i18n.English() {
			return "", errors.New("File changed on disk. Copy or save your edits separately before reloading.")
		}
		return "", errors.New("文件已在外部更改，未覆盖。请先另存或复制当前内容。")
	}
	data, err := change.apply(before)
	if err != nil {
		return "", err
	}
	if len(data) > 8<<20 {
		return "", errors.New("document exceeds 8 MiB")
	}
	// Replace only a complete file. A short write or a full disk leaves the
	// original in place, including when the service is shutting down.
	tmp := filepath.Join(filepath.Dir(path), ".iris-save-"+rand.Text())
	f, err := root.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return "", err
	}
	defer root.Remove(tmp)
	_, writeErr := f.Write(data)
	if writeErr == nil {
		writeErr = f.Chmod(info.Mode().Perm())
	}
	closeErr := f.Close()
	if writeErr != nil {
		return "", writeErr
	}
	if closeErr != nil {
		return "", closeErr
	}
	// Also catch an edit made while the new file was being written.
	now, err := root.Lstat(path)
	if err != nil {
		return "", err
	}
	if !os.SameFile(info, now) || info.Size() != now.Size() || !info.ModTime().Equal(now.ModTime()) {
		return "", errors.New("file changed while saving")
	}
	if err := root.Rename(tmp, path); err != nil {
		return "", err
	}
	return revision(data), nil
}

// External pictures are loaded only on an explicit press. Reuse the public
// address checks and bounded redirect/download policy of the importer.
// Never give an arbitrary site the preview server URL or user credentials.
func loadRemotePicture(ctx context.Context, raw string) (string, error) {
	data, _, err := notionimport.NewImageFetcher().Fetch(ctx, raw)
	if err != nil {
		return "", errors.New(i18n.T("无法读取图片"))
	}
	return rasterImage(data)
}

func rasterImage(data []byte) (string, error) {
	kind := http.DetectContentType(data)
	switch kind {
	case "image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp":
		return "data:" + kind + ";base64," + base64.StdEncoding.EncodeToString(data), nil
	}
	return "", errors.New(i18n.T("不支持的图片格式"))
}
