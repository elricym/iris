package securefs

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func realTemp(t *testing.T) string {
	t.Helper()
	d, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return d
}

func TestPrepareDir(t *testing.T) {
	tmp := realTemp(t)
	dir, err := PrepareDir(filepath.Join(tmp, "a", "b"))
	if err != nil {
		t.Fatal(err)
	}
	if POSIXPermissions {
		if fi, _ := os.Stat(dir); fi.Mode().Perm() != 0o700 {
			t.Fatalf("mode %v", fi.Mode().Perm())
		}
		loose := filepath.Join(tmp, "loose")
		_ = os.Mkdir(loose, 0o755)
		if _, err := PrepareDir(loose); err != nil {
			t.Fatal(err)
		}
		if fi, _ := os.Stat(loose); fi.Mode().Perm() != 0o700 {
			t.Fatalf("existing dir not tightened: %v", fi.Mode().Perm())
		}
	}

	repo := filepath.Join(tmp, "repo")
	_ = os.MkdirAll(filepath.Join(repo, ".git"), 0o755)
	if _, err := PrepareDir(filepath.Join(repo, "x")); !errors.Is(err, ErrInsecurePath) {
		t.Fatalf("git repo: %v", err)
	}
	if runtime.GOOS != "windows" {
		_ = os.MkdirAll(filepath.Join(repo, "data"), 0o700)
		_ = os.Symlink(filepath.Join(repo, "data"), filepath.Join(tmp, "link"))
		if _, err := PrepareDir(filepath.Join(tmp, "link", "x")); !errors.Is(err, ErrInsecurePath) {
			t.Fatalf("symlinked ancestor: %v", err)
		}
		if _, err := os.Stat(filepath.Join(repo, "data", "x")); err == nil {
			t.Fatal("directory created through a symlink into a repo")
		}
	}
	file := filepath.Join(tmp, "file")
	_ = os.WriteFile(file, nil, 0o600)
	if _, err := PrepareDir(file); !errors.Is(err, ErrInsecurePath) {
		t.Fatalf("regular file as dir: %v", err)
	}
}

func TestPrivateFile(t *testing.T) {
	p := filepath.Join(realTemp(t), "f")
	_ = os.WriteFile(p, nil, 0o600)
	fi, _ := os.Stat(p)
	if !PrivateFile(fi) {
		t.Fatal("0600 file rejected")
	}
	if POSIXPermissions {
		_ = os.Chmod(p, 0o644)
		fi, _ = os.Stat(p)
		if PrivateFile(fi) {
			t.Fatal("0644 file accepted")
		}
	}
	dfi, _ := os.Stat(filepath.Dir(p))
	if PrivateFile(dfi) {
		t.Fatal("directory accepted as private file")
	}
}
