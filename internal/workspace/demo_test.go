package workspace

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"iris/internal/i18n"
)

func TestEnglishSampleIsCreatedOnlyOnce(t *testing.T) {
	i18n.SetLocale("en")
	t.Cleanup(func() { i18n.SetLocale("zh-CN") })
	mgr, err := NewManager(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	info, err := mgr.CreateDemoRepo(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	for _, link := range []string{"Product roadmap", "Working with AI", "Weekly sync"} {
		if _, err := mgr.ResolveWikiLink(info.Path, link); err != nil {
			t.Fatal(err)
		}
	}
	path := filepath.Join(info.Path, "README.md")
	if err := os.WriteFile(path, []byte("My edits"), 0644); err != nil {
		t.Fatal(err)
	}
	i18n.SetLocale("zh-CN")
	if _, err := mgr.CreateDemoRepo(context.Background()); err != nil {
		t.Fatal(err)
	}
	if data, err := os.ReadFile(path); err != nil || string(data) != "My edits" {
		t.Fatal("switching languages changed the existing sample")
	}
}
