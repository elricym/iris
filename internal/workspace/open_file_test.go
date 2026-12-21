package workspace

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestResolveExternalOpenTarget(t *testing.T) {
	ctx := context.Background()
	wm, err := NewManager(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}

	root := t.TempDir()
	currentRepo := filepath.Join(root, "current-kb")
	draftRoot := filepath.Join(root, "draft-wt")
	recentRepo := filepath.Join(root, "recent-kb")
	gitRepo := filepath.Join(root, "some-git-repo")
	standaloneDir := filepath.Join(root, "standalone")

	for _, d := range []string{
		filepath.Join(currentRepo, "docs"),
		filepath.Join(currentRepo, "node_modules", "pkg"),
		filepath.Join(draftRoot, "notes"),
		filepath.Join(recentRepo, "guides"),
		filepath.Join(gitRepo, "rfc"),
		standaloneDir,
	} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	writeDoc := func(p string) string {
		if err := os.WriteFile(p, []byte("# Hello\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		return p
	}

	draftFile := writeDoc(filepath.Join(draftRoot, "notes", "wip.md"))
	mainFile := writeDoc(filepath.Join(currentRepo, "docs", "readme.md"))
	hiddenFile := writeDoc(filepath.Join(currentRepo, "node_modules", "pkg", "README.md"))
	recentFile := writeDoc(filepath.Join(recentRepo, "guides", "intro.md"))
	gitFile := writeDoc(filepath.Join(gitRepo, "rfc", "001.md"))
	standaloneFile := writeDoc(filepath.Join(standaloneDir, "scratch.md"))

	// Record recentRepo as a recently opened knowledge base.
	if _, err := wm.OpenRepo(ctx, recentRepo); err != nil {
		t.Fatalf("OpenRepo(recentRepo): %v", err)
	}

	// Initialize gitRepo as an external Git repository.
	if _, err := exec.LookPath("git"); err == nil {
		if out, err := exec.Command("git", "-C", gitRepo, "init", "-b", "main").CombinedOutput(); err != nil {
			t.Fatalf("git init: %v %s", err, out)
		}
	}

	t.Run("file in active draft", func(t *testing.T) {
		got, err := wm.ResolveExternalOpenTarget(ctx, draftFile, currentRepo, draftRoot)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if got.Kind != "active" || got.RelPath != "notes/wip.md" {
			t.Fatalf("got %+v, want kind=active relPath=notes/wip.md", got)
		}
	})

	t.Run("file in current main repo while viewing draft", func(t *testing.T) {
		got, err := wm.ResolveExternalOpenTarget(ctx, mainFile, currentRepo, draftRoot)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if got.Kind != "main" || got.RelPath != "docs/readme.md" {
			t.Fatalf("got %+v, want kind=main relPath=docs/readme.md", got)
		}
	})

	t.Run("tree-hidden file falls back to preview", func(t *testing.T) {
		got, err := wm.ResolveExternalOpenTarget(ctx, hiddenFile, currentRepo, currentRepo)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if got.Kind != "preview" {
			t.Fatalf("got %+v, want kind=preview", got)
		}
	})

	t.Run("file in recent knowledge base", func(t *testing.T) {
		got, err := wm.ResolveExternalOpenTarget(ctx, recentFile, currentRepo, currentRepo)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if got.Kind != "repo" || got.RelPath != "guides/intro.md" || got.RepoPath != canonicalPath(recentRepo) {
			t.Fatalf("got %+v, want kind=repo relPath=guides/intro.md repoPath=%s", got, canonicalPath(recentRepo))
		}
	})

	t.Run("file in external git repository", func(t *testing.T) {
		if _, err := exec.LookPath("git"); err != nil {
			t.Skip("git not installed")
		}
		got, err := wm.ResolveExternalOpenTarget(ctx, gitFile, currentRepo, currentRepo)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if got.Kind != "repo" || got.RelPath != "rfc/001.md" || got.RepoPath != canonicalPath(gitRepo) {
			t.Fatalf("got %+v, want kind=repo relPath=rfc/001.md repoPath=%s", got, canonicalPath(gitRepo))
		}
	})

	t.Run("standalone file outside repos opens in preview", func(t *testing.T) {
		got, err := wm.ResolveExternalOpenTarget(ctx, standaloneFile, currentRepo, currentRepo)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if got.Kind != "preview" || got.Name != "scratch.md" || got.Dir != canonicalPath(standaloneDir) {
			t.Fatalf("got %+v, want kind=preview name=scratch.md", got)
		}
	})

	t.Run("directory opens as repo", func(t *testing.T) {
		got, err := wm.ResolveExternalOpenTarget(ctx, standaloneDir, currentRepo, currentRepo)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if got.Kind != "repo" || !got.IsDir || got.RepoPath != canonicalPath(standaloneDir) {
			t.Fatalf("got %+v, want kind=repo isDir=true", got)
		}
	})

	t.Run("missing file returns error", func(t *testing.T) {
		if _, err := wm.ResolveExternalOpenTarget(ctx, filepath.Join(root, "nope.md"), currentRepo, currentRepo); err == nil {
			t.Fatal("expected error for missing file")
		}
	})
}
