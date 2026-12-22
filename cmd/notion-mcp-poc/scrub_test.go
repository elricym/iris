package main

import (
	"encoding/json"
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
