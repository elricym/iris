package gdrive

import (
	"context"
	"fmt"
	"strings"

	"iris/internal/datasource"
	"iris/internal/i18n"
)

const (
	maxExportDocBytes  = 10 << 20 // Google Drive 10 MB export cap
	maxImportFileBytes = 50 << 20 // 50 MB raw binary import cap
)

// ExportNode is a fresh read from Google Drive for importing into a local Git
// repository. It never mutates the sidebar cache.
type ExportNode struct {
	ID       string
	Title    string
	Kind     string // "folder" | "doc" | "sheet" | "slide" | "file"
	MimeType string
	URL      string
	// Extension is the target file extension (".md", ".csv", ".pdf", or original).
	Extension string
	// IsMarkdown is true for Google Docs and uploaded Markdown files (frontmatter
	// and image localization apply to these).
	IsMarkdown bool
	// Markdown holds cleaned Markdown (raw base64 images are preserved when
	// IsMarkdown is true so the importer can extract them into assets/).
	Markdown string
	// RawBytes holds exported CSV/PDF or downloaded binary content when !IsMarkdown.
	RawBytes []byte
	// Children lists immediate children when Kind == "folder".
	Children  []datasource.RemoteItem
	Truncated bool
}

// ExportNode reads a file or folder fresh from Google Drive for repository import.
func (l *Library) ExportNode(ctx context.Context, rawID string) (ExportNode, error) {
	id, ok := NormalizeID(rawID)
	if !ok {
		return ExportNode{}, userErr(ErrInaccessible, i18n.T("无效的 Google Drive 文件 ID 或链接"))
	}
	ctx, done := l.scoped(ctx, readTimeout)
	defer done()
	if err := l.connected(ctx); err != nil {
		return ExportNode{}, err
	}
	_, scope := l.current()

	c, _, sc, err := l.p.ensureClient(ctx)
	if err != nil {
		return ExportNode{}, friendly(err)
	}
	if sc != "" && sc != scope {
		return ExportNode{}, staleErr()
	}

	meta, err := c.GetFileMeta(ctx, id)
	if err != nil {
		return ExportNode{}, friendly(err)
	}
	resolved, _, _, err := c.ResolveShortcut(ctx, meta)
	if err != nil {
		return ExportNode{}, friendly(err)
	}
	kind := ClassifyKind(resolved.MimeType)
	title := strings.TrimSpace(meta.Name)
	if title == "" {
		title = strings.TrimSpace(resolved.Name)
	}
	out := ExportNode{
		ID:       id,
		Title:    title,
		Kind:     kind,
		MimeType: resolved.MimeType,
		URL:      CleanURL(meta.WebViewLink, id, kind),
	}

	if kind == KindFolder {
		driveQ := fmt.Sprintf("trashed = false and '%s' in parents", escapeDriveQuery(resolved.ID))
		list, err := c.ListFiles(ctx, driveQ, 100, "", "folder,name_natural")
		if err != nil {
			return ExportNode{}, friendly(err)
		}
		out.Children = filesToRemoteItems(list.Files)
		out.Truncated = list.NextPageToken != ""
		if _, now := l.current(); now != scope {
			return ExportNode{}, staleErr()
		}
		return out, nil
	}

	switch kind {
	case KindDoc:
		data, trunc, err := c.ExportFile(ctx, resolved.ID, "text/markdown", maxExportDocBytes)
		if err != nil {
			return ExportNode{}, friendly(err)
		}
		out.Extension = ".md"
		out.IsMarkdown = true
		out.Markdown = CleanDocsMarkdown(title, string(data), nil)
		out.Truncated = trunc
	case KindSheet:
		data, trunc, err := c.ExportFile(ctx, resolved.ID, "text/csv", maxExportDocBytes)
		if err != nil {
			return ExportNode{}, friendly(err)
		}
		out.Extension = ".csv"
		out.RawBytes = data
		out.Truncated = trunc
	case KindSlide:
		data, trunc, err := c.ExportFile(ctx, resolved.ID, "application/pdf", maxExportDocBytes)
		if err != nil {
			return ExportNode{}, friendly(err)
		}
		out.Extension = ".pdf"
		out.RawBytes = data
		out.Truncated = trunc
	default:
		if IsGoogleWorkspaceMime(resolved.MimeType) {
			return ExportNode{}, ErrInaccessible
		}
		if resolved.sizeBytes() > maxImportFileBytes {
			return ExportNode{}, userErr(ErrExportTooLarge, i18n.T("文件超过 50 MB 导入上限，请在 Google Drive 中直接下载"))
		}
		data, trunc, err := c.DownloadFile(ctx, resolved.ID, maxImportFileBytes)
		if err != nil {
			return ExportNode{}, friendly(err)
		}
		ext := ExtensionFromNameOrMime(title, resolved.MimeType)
		out.Extension = ext
		out.Truncated = trunc
		if ext == ".md" || ext == ".markdown" || strings.EqualFold(resolved.MimeType, "text/markdown") {
			out.IsMarkdown = true
			out.Extension = ".md"
			out.Markdown = string(data)
		} else {
			out.RawBytes = data
		}
	}

	if _, now := l.current(); now != scope {
		return ExportNode{}, staleErr()
	}
	return out, nil
}
