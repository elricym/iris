package main

import "testing"

func TestParseExternalURL(t *testing.T) {
	valid := []struct {
		in   string
		want string
	}{
		{"https://github.com/egoist/mygo", "https://github.com/egoist/mygo"},
		{"  http://localhost:3000/docs?a=1&b=2#top  ", "http://localhost:3000/docs?a=1&b=2#top"},
		{"https://zh.wikipedia.org/wiki/中文", "https://zh.wikipedia.org/wiki/%E4%B8%AD%E6%96%87"},
		{"mailto:team@example.com", "mailto:team@example.com"},
	}
	for _, tc := range valid {
		u, err := parseExternalURL(tc.in)
		if err != nil {
			t.Fatalf("parseExternalURL(%q) unexpected error: %v", tc.in, err)
		}
		if u.String() != tc.want {
			t.Fatalf("parseExternalURL(%q) = %q, want %q", tc.in, u.String(), tc.want)
		}
	}

	invalid := []string{
		"",
		"   ",
		"javascript:alert(1)",
		"file:///etc/passwd",
		"https://",
		"mailto:",
		"/relative/path.md",
	}
	for _, raw := range invalid {
		if u, err := parseExternalURL(raw); err == nil {
			t.Fatalf("parseExternalURL(%q) = %q, want error", raw, u.String())
		}
	}
}

func TestShouldInterceptNavigation(t *testing.T) {
	if target, ok := shouldInterceptNavigation("https://example.com", true, false); !ok || target != "https://example.com" {
		t.Fatalf("expected intercept for external https link, got (%q, %v)", target, ok)
	}
	if _, ok := shouldInterceptNavigation("https://example.com", false, false); ok {
		t.Fatalf("expected non-user-initiated navigation not to be intercepted")
	}
	if _, ok := shouldInterceptNavigation("http://localhost:5173/", true, true); ok {
		t.Fatalf("expected dev localhost navigation not to be intercepted in dev mode")
	}
	if target, ok := shouldInterceptNavigation("http://localhost:3000/", true, false); !ok || target != "http://localhost:3000/" {
		t.Fatalf("expected localhost link to be intercepted in production mode, got (%q, %v)", target, ok)
	}
	if _, ok := shouldInterceptNavigation("mygo://app/index.html", true, false); ok {
		t.Fatalf("expected internal app scheme not to be intercepted")
	}
}
