package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestScrubberRedactsSecretsAndIdentifiers(t *testing.T) {
	access := "at_9f8e7d6c5b4a39281706"
	refresh := "rt_0a1b2c3d4e5f60718293"
	session := "mcp-session-5d41402abc4b2a76"
	pageA := "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d"
	pageADashed := "1a2b3c4d-5e6f-7a8b-9c0d-1e2f3a4b5c6d"

	inner, _ := json.Marshal(map[string]any{
		"results": []map[string]any{{
			"id":    pageADashed,
			"url":   "https://www.notion.so/acme-corp/Roadmap-" + pageA,
			"title": "Roadmap",
			"owner": "Jane Doe",
		}},
		"workspace_name": "Acme Corp",
	})
	raw, _ := json.Marshal(map[string]any{
		"content": []map[string]any{
			{"type": "text", "text": string(inner)},
			{"type": "text", "text": "See <page url=\"https://www.notion.so/" + pageA + "\">x</page> and image " +
				"https://prod-files-secure.s3.us-west-2.amazonaws.com/space/file.png?X-Amz-Signature=abc&X-Amz-Credential=AKIA. " +
				"Contact jane.doe@acme.io. Header: Bearer " + access + " token ntn_abcdefghijklmnopqrstuvwx " +
				"jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"},
		},
		"upload_url": "https://example.com/upload?token=zzz",
		"session":    "Mcp-Session-Id: " + session,
		"note":       "refresh=" + refresh,
	})

	s := NewScrubber(access, refresh, session)
	out, err := s.JSON(raw)
	if err != nil {
		t.Fatal(err)
	}
	got := string(out)
	for _, leak := range []string{access, refresh, session, pageA, pageADashed, "acme-corp", "Acme Corp", "Jane Doe",
		"jane.doe@acme.io", "X-Amz-Signature", "AKIA", "ntn_abcdefghijklmnopqrstuvwx", "eyJhbGciOiJIUzI1NiJ9", "amazonaws.com", "token=zzz"} {
		if strings.Contains(got, leak) {
			t.Errorf("scrubbed output still contains %q:\n%s", leak, got)
		}
	}
	// The same page id maps to the same placeholder in dashed and compact form.
	if !strings.Contains(got, "00000000-0000-4000-8000-000000000001") || !strings.Contains(got, "00000000000040008000000000000001") {
		t.Fatalf("id placeholders not consistent:\n%s", got)
	}
	if !strings.Contains(got, "user1@example.com") || !strings.Contains(got, "https://www.notion.so/workspace/Roadmap-") {
		t.Fatalf("expected pseudonymized values:\n%s", got)
	}
	// Scrubbing is idempotent.
	again, err := s.JSON(out)
	if err != nil || string(again) != got {
		t.Fatalf("second pass changed output:\n%s", again)
	}
	if !json.Valid(out) {
		t.Fatal("scrubbed output is not valid JSON")
	}
}

func TestScrubberKeepsToolSchemas(t *testing.T) {
	raw := []byte(`{"tools":[{"name":"notion-search","description":"Search Notion","inputSchema":{"type":"object","properties":{"query":{"type":"string"}}}}]}`)
	out, err := NewScrubber().JSON(raw)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(out), `"notion-search"`) || !strings.Contains(string(out), `"query"`) {
		t.Fatalf("schema damaged:\n%s", out)
	}
}

func TestSchemaHasProperty(t *testing.T) {
	if !schemaHasProperty(json.RawMessage(`{"properties":{"id":{}}}`), "id") || schemaHasProperty(json.RawMessage(`{}`), "id") {
		t.Fatal("schemaHasProperty")
	}
}

func TestScrubberCoversCookiesCamelCaseAndSignedURLs(t *testing.T) {
	raw, _ := json.Marshal(map[string]any{
		"accessToken":  "camel-access-123456",
		"refreshToken": "camel-refresh-123456",
		"clientSecret": "camel-secret-123456",
		"Client-Id":    "kebab-client-123456",
		"headers":      "Set-Cookie: notion_session=abcdef123456; Path=/; HttpOnly\nCookie: token_v2=zyxwvu987654",
		"text": "callback https://app.example/cb?access_token=leaked-query-token&x=1 and " +
			"gcs https://storage.googleapis.com/bucket/obj.png?X-Goog-Algorithm=GOOG4-RSA-SHA256&X-Goog-Credential=svc%40proj&X-Goog-Signature=deadbeef " +
			"free text refresh_token=freetext-refresh-99 api_key: freetextkey-77",
	})
	out, err := NewScrubber().JSON(raw)
	if err != nil {
		t.Fatal(err)
	}
	got := string(out)
	for _, leak := range []string{"camel-access-123456", "camel-refresh-123456", "camel-secret-123456", "kebab-client-123456",
		"abcdef123456", "zyxwvu987654", "leaked-query-token", "X-Goog-Signature", "deadbeef", "svc%40proj", "storage.googleapis.com",
		"freetext-refresh-99", "freetextkey-77"} {
		if strings.Contains(got, leak) {
			t.Errorf("leaked %q:\n%s", leak, got)
		}
	}
}

func TestScrubberPlaceholdersConsistentAcrossFixtures(t *testing.T) {
	id := "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d"
	other := "ffffffffffffffffffffffffffffffff"
	doc := []byte(`{"b":"` + other + `","a":"` + id + `","nested":{"z":"x","y":"` + id + `"}}`)
	s := NewScrubber()
	first, _ := s.JSON(doc)
	second, _ := s.JSON([]byte(`{"page":"` + id + `"}`))
	if !strings.Contains(string(first), "00000000000040008000000000000001") || !strings.Contains(string(second), "00000000000040008000000000000001") {
		t.Fatalf("same id got different placeholders across fixtures:\n%s\n%s", first, second)
	}
	// Deterministic: placeholder numbering follows sorted key order, not map iteration.
	for i := 0; i < 20; i++ {
		again, _ := NewScrubber().JSON(doc)
		if string(again) != string(first) {
			t.Fatalf("non-deterministic output:\n%s\nvs\n%s", again, first)
		}
	}
}

func TestWriteFixtureNeverFollowsSymlinks(t *testing.T) {
	base := t.TempDir()
	dir := filepath.Join(base, "out")
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	victim := filepath.Join(base, "victim.txt")
	if err := os.WriteFile(victim, []byte("keep"), 0o644); err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS != "windows" {
		if err := os.Symlink(victim, filepath.Join(dir, "f.json")); err != nil {
			t.Fatal(err)
		}
	}
	if err := writeFixture(dir, "f.json", []byte("new")); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(victim); string(b) != "keep" {
		t.Fatal("fixture write followed a symlink")
	}
	fi, err := os.Lstat(filepath.Join(dir, "f.json"))
	if err != nil || !fi.Mode().IsRegular() {
		t.Fatalf("fixture is not a regular file: %v", err)
	}
	if b, _ := os.ReadFile(filepath.Join(dir, "f.json")); string(b) != "new" {
		t.Fatalf("content %q", b)
	}
	if runtime.GOOS != "windows" {
		dfi, _ := os.Stat(dir)
		if fi.Mode().Perm() != 0o600 || dfi.Mode().Perm() != 0o700 {
			t.Fatalf("file %v dir %v, want 0600/0700", fi.Mode().Perm(), dfi.Mode().Perm())
		}
		link := filepath.Join(base, "link")
		_ = os.Symlink(dir, link)
		if err := writeFixture(link, "g.json", []byte("x")); err == nil {
			t.Fatal("symlinked output directory accepted")
		}
	}
	entries, _ := os.ReadDir(dir)
	for _, e := range entries {
		if strings.HasSuffix(e.Name(), ".tmp") {
			t.Fatalf("temp file left: %s", e.Name())
		}
	}
}
