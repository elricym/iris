package gdriveimport

import (
	"context"
	"encoding/base64"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"iris/internal/datasource/gdrive"
)

type fakeSource map[string]Node

func (f fakeSource) Fetch(_ context.Context, id string) (Node, error) {
	n, ok := f[id]
	if !ok {
		return Node{}, ErrInaccessible
	}
	return n, nil
}

type fakeImages map[string]struct {
	data []byte
	ext  string
}

func (f fakeImages) Fetch(_ context.Context, rawURL string) ([]byte, string, error) {
	it, ok := f[rawURL]
	if !ok {
		return nil, "", os.ErrNotExist
	}
	return it.data, it.ext, nil
}

func TestImportGoogleDocWithBase64AndFrontmatter(t *testing.T) {
	root := t.TempDir()
	png := []byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a}
	b64 := base64.StdEncoding.EncodeToString(png)

	src := fakeSource{
		"1DocID_ABCDEF": {
			ID:         "1DocID_ABCDEF",
			Title:      "Architecture / Notes",
			Kind:       gdrive.KindDoc,
			URL:        "https://docs.google.com/document/d/1DocID_ABCDEF/edit",
			Extension:  ".md",
			IsMarkdown: true,
			Markdown:   "# Architecture / Notes\n\nBody text.\n\n![img](data:image/png;base64," + b64 + ")\n",
		},
	}

	res, err := Import(context.Background(), src, root, GDriveImportRequest{
		ID:             "1DocID_ABCDEF",
		TargetDir:      "gdrive",
		Frontmatter:    true,
		DownloadImages: true,
		Conflict:       ConflictRename,
	}, Options{
		Now: func() time.Time { return time.Date(2026, 12, 25, 10, 0, 0, 0, time.UTC) },
	})
	if err != nil {
		t.Fatal(err)
	}
	if res.Items != 1 || res.ImagesLocalized != 1 || len(res.Assets) != 1 {
		t.Fatalf("unexpected result: %+v", res)
	}
	if res.MainPath != "gdrive/Architecture - Notes.md" {
		t.Fatalf("unexpected mainPath: %q", res.MainPath)
	}
	raw, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(res.MainPath)))
	if err != nil {
		t.Fatal(err)
	}
	content := string(raw)
	if !strings.Contains(content, "source: gdrive") || !strings.Contains(content, "gdrive_id: \"1DocID_ABCDEF\"") {
		t.Errorf("missing frontmatter: %s", content)
	}
	if strings.Contains(content, "data:image/") || !strings.Contains(content, "assets/") {
		t.Errorf("base64 image was not localized to assets/: %s", content)
	}
}

func TestImportFolderConflictAndPathTraversalGuards(t *testing.T) {
	root := t.TempDir()
	// Pre-create an existing file to exercise rename policy.
	if err := os.MkdirAll(filepath.Join(root, "docs", "Project"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "docs", "Project", "Budget.csv"), []byte("old"), 0o644); err != nil {
		t.Fatal(err)
	}

	src := fakeSource{
		"1Folder_AAAA": {
			ID:    "1Folder_AAAA",
			Title: "Project",
			Kind:  gdrive.KindFolder,
			Children: []Ref{
				{ID: "2Sheet_BBBB", Kind: gdrive.KindSheet, Title: "Budget"},
				{ID: "3Missing_CC", Kind: gdrive.KindDoc, Title: "Deleted"},
			},
		},
		"2Sheet_BBBB": {
			ID:        "2Sheet_BBBB",
			Title:     "Budget",
			Kind:      gdrive.KindSheet,
			Extension: ".csv",
			RawBytes:  []byte("Item,Cost\nServer,0\n"),
		},
	}

	// Path traversal must be rejected before writing anything.
	if _, err := Import(context.Background(), src, root, GDriveImportRequest{ID: "1Folder_AAAA", TargetDir: "../escape"}, Options{}); err == nil {
		t.Fatal("expected path traversal error")
	}
	if _, err := Import(context.Background(), src, root, GDriveImportRequest{ID: "1Folder_AAAA", TargetDir: ".git/hooks"}, Options{}); err == nil {
		t.Fatal("expected .git rejection")
	}

	res, err := Import(context.Background(), src, root, GDriveImportRequest{
		ID:        "1Folder_AAAA",
		TargetDir: "docs",
		Conflict:  ConflictRename,
	}, Options{})
	if err != nil {
		t.Fatal(err)
	}
	if res.Items != 1 || res.Renamed != 1 || len(res.Skipped) != 1 {
		t.Fatalf("unexpected folder import result: %+v", res)
	}
	if res.MainPath != "docs/Project/Budget (2).csv" {
		t.Fatalf("expected renamed file, got %q", res.MainPath)
	}
}
