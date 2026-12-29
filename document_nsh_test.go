//go:build nsh

package main

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"
)

func nshService(t *testing.T) *AppService {
	t.Helper()
	t.Setenv("HOME", t.TempDir())
	svc, err := newAppServiceAt(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(svc.shutdown)
	return svc
}

func TestNSHDocumentVersionAndBoundaries(t *testing.T) {
	svc := nshService(t)
	dir := t.TempDir()
	path := "中文 test.md"
	dst := filepath.Join(dir, path)
	first := "# 初稿\r\n"
	if err := os.WriteFile(dst, []byte(first), 0755); err != nil {
		t.Fatal(err)
	}
	doc, err := svc.readDocument(dir, path)
	if err != nil || doc.Text != first || doc.Stat.Kind != "markdown" || doc.Version == "" {
		t.Fatalf("read %+v: %v", doc, err)
	}
	next, err := svc.saveDocument(dir, path, doc.Version, documentChange{Text: "changed"})
	if err != nil || next == doc.Version {
		t.Fatalf("save: %q %v", next, err)
	}
	if _, err = svc.saveDocument(dir, path, doc.Version, documentChange{Text: "old editor"}); err == nil {
		t.Fatal("accepted stale editor")
	}
	if err = os.WriteFile(dst, []byte("edit from git"), 0644); err != nil {
		t.Fatal(err)
	}
	if _, err = svc.saveDocument(dir, path, next, documentChange{Text: "stale edit"}); err == nil {
		t.Fatal("accepted stale version")
	}
	raw, err := os.ReadFile(dst)
	info, _ := os.Stat(dst)
	entries, _ := os.ReadDir(dir)
	if err != nil || string(raw) != "edit from git" || info.Mode().Perm() != 0755 || len(entries) != 1 {
		t.Fatalf("after save %q %v %v", raw, info, entries)
	}
	if err = os.Symlink(dst, filepath.Join(dir, "link.md")); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{"../file.md", dst, "link.md", "."} {
		if _, err = svc.readDocument(dir, bad); err == nil {
			t.Errorf("read %q", bad)
		}
		if _, err = svc.saveDocument(dir, bad, revision(raw), documentChange{Text: "bad"}); err == nil {
			t.Errorf("wrote %q", bad)
		}
	}
}

func TestNSHConcurrentSavesOnlyOneWins(t *testing.T) {
	svc := nshService(t)
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "t.md"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	wg := sync.WaitGroup{}
	answers := make(chan bool, 2)
	for _, body := range []string{"one", "two"} {
		wg.Go(func() {
			_, err := svc.saveDocument(dir, "t.md", revision(nil), documentChange{Text: body})
			answers <- err == nil
		})
	}
	wg.Wait()
	if (<-answers) == (<-answers) {
		t.Fatal("expected exactly one committed version")
	}
}

func TestNSHServiceContract(t *testing.T) {
	svc := nshService(t)
	api := svc.nshMethods()
	// Use the checked-in TS signatures as the shared contract, with NSH's
	// native lifecycle, dialog, clipboard and guarded writes handled apart.
	raw, err := os.ReadFile("src/mygo.ts")
	if err != nil {
		t.Fatal(err)
	}
	re := regexp.MustCompile(`(?m)^  (\w+): bind<`)
	for _, m := range re.FindAllStringSubmatch(string(raw), -1) {
		key := m[1]
		_, ok := api[key]
		excluded := strings.Contains(key, "Update") || strings.Contains(key, "DefaultMarkdown") || key == "takePendingOpenFiles" || key == "copyText" || key == "pickRepoFolder" || key == "writeFile"
		if ok == excluded {
			t.Errorf("unexpected exposure for %s: %v", key, ok)
		}
	}
	if _, ok := api["saveDocument"]; !ok {
		t.Error("no guarded save")
	}
	if _, err := svc.SearchAll(context.Background(), "", ""); err != nil {
		t.Fatal(err)
	}
	if data, _ := json.Marshal(svc.GetRecentRepos()); string(data) != "[]" {
		t.Fatalf("profile shared: %s", data)
	}
}

func TestNSHDocumentChangeByteRanges(t *testing.T) {
	before := []byte("1🤝2中文")
	for _, span := range []byteRange{{2, 5}, {1, 4}, {-1, 1}, {4, 1}, {0, 99}} {
		if _, err := (documentChange{Text: "change", Range: &span}).apply(before); err == nil {
			t.Errorf("accepted %+v", span)
		}
	}
	for span, want := range map[byteRange]string{{1, 5}: "1X2中文", {1, 1}: "1X🤝2中文", {6, len(before)}: "1🤝2X", {len(before), len(before)}: "1🤝2中文X"} {
		after, err := (documentChange{Text: "X", Range: &span}).apply(before)
		if err != nil || string(after) != want {
			t.Errorf("edit %+v = %q %v", span, after, err)
		}
	}
}

func TestNativePicturePolicy(t *testing.T) {
	for _, raw := range []string{"http://127.0.0.1:1/secret.png", "https://[::1]/x", "http://user@localhost/example", "file:///tmp/x"} {
		if _, err := loadRemotePicture(context.Background(), raw); err == nil {
			t.Errorf("unexpected picture access %s", raw)
		}
	}
	for _, body := range []string{"<html>text</html>", "<svg/>", "not an image"} {
		if _, err := rasterImage([]byte(body)); err == nil {
			t.Error("accepted non-raster content")
		}
	}
	bytes, err := os.ReadFile("public/favicon.png")
	if err != nil {
		t.Fatal(err)
	}
	uri, err := rasterImage(bytes)
	if err != nil || !strings.HasPrefix(uri, "data:image/png;base64,") {
		t.Fatal("image type", err)
	}
}
