// Package gdrive is the Google Drive provider for Iris external data sources.
// It supports two OAuth modes over Google Drive REST API v3 (pure Go stdlib,
// zero external SDK dependencies):
//
//   - google-picker (default): non-sensitive drive.file scope combined with
//     Google's Desktop OnePick OAuth flow (trigger_onepick=true), allowing
//     zero-config file selection without CASA restricted-scope audits.
//   - google-oauth (optional): full read-only drive.readonly scope for
//     workspace-wide search, directory browsing and folder mounting.
package gdrive

import (
	"net/url"
	"path/filepath"
	"regexp"
	"strings"
)

// ProviderID identifies the Google Drive data source.
const ProviderID = "gdrive"

// Canonical Google Workspace MIME types.
const (
	MimeFolder   = "application/vnd.google-apps.folder"
	MimeDoc      = "application/vnd.google-apps.document"
	MimeSheet    = "application/vnd.google-apps.spreadsheet"
	MimeSlide    = "application/vnd.google-apps.presentation"
	MimeShortcut = "application/vnd.google-apps.shortcut"
)

// Node kinds surfaced to the UI.
const (
	KindFolder   = "folder"
	KindDoc      = "doc"
	KindSheet    = "sheet"
	KindSlide    = "slide"
	KindFile     = "file"
	KindShortcut = "shortcut"
)

// Drive file IDs are case-sensitive URL-safe base64-like tokens.
var fileIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{10,128}$`)

// Safe Google Drive/Docs hosts for external links.
var safeHostPattern = regexp.MustCompile(`^(?:drive|docs|sheets|slides)\.google\.com$`)

// NormalizeID extracts a canonical (case-sensitive!) Google Drive file ID from
// either a raw ID or a Google Drive/Docs/Sheets/Slides URL.
func NormalizeID(raw string) (string, bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", false
	}
	if fileIDPattern.MatchString(s) {
		return s, true
	}
	u, err := url.Parse(s)
	if err != nil || !strings.EqualFold(u.Scheme, "https") || u.User != nil {
		return "", false
	}
	if !safeHostPattern.MatchString(strings.ToLower(u.Hostname())) {
		return "", false
	}
	if qid := strings.TrimSpace(u.Query().Get("id")); fileIDPattern.MatchString(qid) {
		return qid, true
	}
	segs := strings.Split(strings.Trim(u.Path, "/"), "/")
	for i := 0; i < len(segs)-1; i++ {
		if (segs[i] == "d" || segs[i] == "folders") && fileIDPattern.MatchString(segs[i+1]) {
			return segs[i+1], true
		}
	}
	return "", false
}

// ClassifyKind maps a Google Drive MIME type to an Iris GDriveNode kind.
func ClassifyKind(mimeType string) string {
	switch strings.TrimSpace(mimeType) {
	case MimeFolder:
		return KindFolder
	case MimeDoc:
		return KindDoc
	case MimeSheet:
		return KindSheet
	case MimeSlide:
		return KindSlide
	case MimeShortcut:
		return KindShortcut
	default:
		return KindFile
	}
}

// IsGoogleWorkspaceMime reports whether mimeType is a Google-native document
// that must be exported rather than downloaded via alt=media.
func IsGoogleWorkspaceMime(mimeType string) bool {
	return strings.HasPrefix(strings.TrimSpace(mimeType), "application/vnd.google-apps.")
}

// FileURL constructs a canonical web link for a Google Drive item.
func FileURL(id, kind string) string {
	id, ok := NormalizeID(id)
	if !ok {
		return ""
	}
	switch kind {
	case KindFolder:
		return "https://drive.google.com/drive/folders/" + id
	case KindDoc:
		return "https://docs.google.com/document/d/" + id + "/edit"
	case KindSheet:
		return "https://docs.google.com/spreadsheets/d/" + id + "/edit"
	case KindSlide:
		return "https://docs.google.com/presentation/d/" + id + "/edit"
	default:
		return "https://drive.google.com/file/d/" + id + "/view"
	}
}

// CleanURL validates raw as an https link on a Google Drive/Docs host without
// credentials, falling back to FileURL(id, kind).
func CleanURL(raw, id, kind string) string {
	s := strings.TrimSpace(raw)
	if s != "" {
		if u, err := url.Parse(s); err == nil && strings.EqualFold(u.Scheme, "https") && u.User == nil && safeHostPattern.MatchString(strings.ToLower(u.Hostname())) {
			return s
		}
	}
	return FileURL(id, kind)
}

// SafeBlobExt validates a file extension for cached binary blobs (lowercase,
// leading dot, alphanumeric only, <=10 chars).
func SafeBlobExt(ext string) string {
	ext = strings.ToLower(strings.TrimSpace(ext))
	if ext == "" {
		return ""
	}
	if !strings.HasPrefix(ext, ".") {
		ext = "." + ext
	}
	if len(ext) < 2 || len(ext) > 10 {
		return ""
	}
	for _, r := range ext[1:] {
		if !((r >= 'a' && r <= 'z') || (r >= '0' && r <= '9')) {
			return ""
		}
	}
	return ext
}

// ExtensionFromNameOrMime determines a safe lowercase extension for a file.
func ExtensionFromNameOrMime(name, mimeType string) string {
	if ext := SafeBlobExt(filepath.Ext(name)); ext != "" {
		return ext
	}
	switch strings.ToLower(strings.TrimSpace(strings.Split(mimeType, ";")[0])) {
	case MimeDoc:
		return ".md"
	case MimeSheet:
		return ".csv"
	case MimeSlide, "application/pdf":
		return ".pdf"
	case "text/markdown":
		return ".md"
	case "text/csv":
		return ".csv"
	case "text/tab-separated-values":
		return ".tsv"
	case "text/plain":
		return ".txt"
	case "text/html":
		return ".html"
	case "application/json":
		return ".json"
	case "image/png":
		return ".png"
	case "image/jpeg":
		return ".jpg"
	case "image/gif":
		return ".gif"
	case "image/webp":
		return ".webp"
	case "image/svg+xml":
		return ".svg"
	case "video/mp4":
		return ".mp4"
	case "video/webm":
		return ".webm"
	case "audio/mpeg":
		return ".mp3"
	case "audio/wav":
		return ".wav"
	case "audio/ogg":
		return ".ogg"
	case "audio/mp4":
		return ".m4a"
	default:
		return ""
	}
}
