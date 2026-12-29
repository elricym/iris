package workspace

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"iris/internal/gitcli"
)

const testOriginURL = "https://example.invalid/notes.git"

func addTestOrigin(t testing.TB, root string) {
	t.Helper()
	for _, args := range [][]string{
		{"remote", "add", "origin", testOriginURL},
		{"update-ref", "refs/remotes/origin/trunk", "HEAD"},
		{"symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk"},
	} {
		if _, err := gitcli.RunGit(t.Context(), root, args...); err != nil {
			t.Fatal(err)
		}
	}
}

func TestOpenRepoGitMetadata(t *testing.T) {
	mgr, err := NewManager(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	local, err := mgr.CreateDemoRepo(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if !local.IsGitRepo || local.DefaultBranch != "main" || local.HasRemote || local.RemoteURL != "" || local.MainDirty || local.LastSync.MainDirty {
		t.Fatalf("unexpected clean local repo: %+v", local)
	}

	addTestOrigin(t, local.Path)
	subdir := filepath.Join(local.Path, "notes")
	if err := os.Mkdir(subdir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(subdir, "new.md"), []byte("new"), 0o644); err != nil {
		t.Fatal(err)
	}
	info, err := mgr.OpenRepo(t.Context(), subdir)
	if err != nil {
		t.Fatal(err)
	}
	if !info.IsGitRepo || info.Path != local.Path || info.RepoHash != local.RepoHash || info.DefaultBranch != "trunk" ||
		!info.HasRemote || info.RemoteURL != testOriginURL || !info.MainDirty || !info.LastSync.MainDirty {
		t.Fatalf("unexpected dirty repo opened from subdirectory: %+v", info)
	}

	// A failed root probe still opens the selected folder as a plain directory.
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	plain, err := mgr.OpenRepo(ctx, subdir)
	if err != nil || plain.Path != subdir || plain.IsGitRepo || plain.DefaultBranch != "" || plain.HasRemote || plain.RemoteURL != "" || plain.MainDirty {
		t.Fatalf("canceled root probe: %+v, %v", plain, err)
	}
}

func BenchmarkOpenRepo(b *testing.B) {
	mgr, err := NewManager(b.TempDir())
	if err != nil {
		b.Fatal(err)
	}
	repo, err := mgr.CreateDemoRepo(b.Context())
	if err != nil {
		b.Fatal(err)
	}
	open := func(b *testing.B) {
		for b.Loop() {
			if info, err := mgr.OpenRepo(b.Context(), repo.Path); err != nil || !info.IsGitRepo {
				b.Fatalf("OpenRepo: %+v, %v", info, err)
			}
		}
	}
	b.Run("Local", open)
	addTestOrigin(b, repo.Path)
	b.Run("OriginHEAD", open)
}
