package notion

import (
	"net/url"
	"regexp"
	"strings"
)

// Notion identifies pages, databases and data sources by a UUID. Iris keeps
// the canonical form: 32 lowercase hex digits without hyphens.

var (
	hexIDPattern   = regexp.MustCompile(`(?i)^[0-9a-f]{32}$`)
	uuidPattern    = regexp.MustCompile(`(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
	trailingHexID  = regexp.MustCompile(`(?i)(?:^|[^0-9a-f])([0-9a-f]{32})$`)
	trailingUUIDID = regexp.MustCompile(`(?i)(?:^|[^0-9a-f-])([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$`)
)

// unwrapRef strips the {{…}} placeholder braces and quotes some Notion MCP
// responses put around URLs.
func unwrapRef(s string) string {
	s = strings.TrimSpace(s)
	s = strings.TrimPrefix(s, "{{")
	s = strings.TrimSuffix(s, "}}")
	return strings.Trim(strings.TrimSpace(s), `"'`)
}

// NormalizeID returns the canonical id from a bare id (with or without
// hyphens) or a Notion link, e.g.
//
//	https://app.notion.com/p/<id>?pvs=204
//	https://www.notion.so/Title-<id>
//	https://www.notion.so/<workspace>/<db-id>?v=<view>&p=<id>
//	https://acme.notion.site/Title-<id>
//	collection://<data-source-uuid>
func NormalizeID(raw string) (string, bool) {
	s := unwrapRef(raw)
	if s == "" {
		return "", false
	}
	if id, ok := bareID(s); ok {
		return id, true
	}
	if !strings.Contains(s, "://") {
		return "", false
	}
	u, err := url.Parse(s)
	if err != nil {
		return "", false
	}
	switch strings.ToLower(u.Scheme) {
	case "collection":
		return bareID(strings.Trim(u.Host+u.Path, "/"))
	case "https", "http":
	default:
		return "", false
	}
	if !isNotionHost(u.Hostname()) {
		return "", false
	}
	// ?p= names the page peeked inside a database view; it wins over the path.
	if p := u.Query().Get("p"); p != "" {
		if id, ok := bareID(p); ok {
			return id, true
		}
	}
	segs := strings.Split(strings.Trim(u.Path, "/"), "/")
	last := segs[len(segs)-1]
	if m := trailingHexID.FindStringSubmatch(last); m != nil {
		return strings.ToLower(m[1]), true
	}
	if m := trailingUUIDID.FindStringSubmatch(last); m != nil {
		return strings.ToLower(strings.ReplaceAll(m[1], "-", "")), true
	}
	return "", false
}

func bareID(s string) (string, bool) {
	if hexIDPattern.MatchString(s) {
		return strings.ToLower(s), true
	}
	if uuidPattern.MatchString(s) {
		return strings.ToLower(strings.ReplaceAll(s, "-", "")), true
	}
	return "", false
}

func isNotionHost(host string) bool {
	host = strings.ToLower(host)
	switch host {
	case "notion.so", "www.notion.so", "notion.com", "www.notion.com", "app.notion.com":
		return true
	}
	return strings.HasSuffix(host, ".notion.site")
}

// dashedID formats a canonical id as a hyphenated UUID (REST paths accept both).
func dashedID(id string) string {
	if len(id) != 32 {
		return id
	}
	return id[0:8] + "-" + id[8:12] + "-" + id[12:16] + "-" + id[16:20] + "-" + id[20:]
}

// PageURL is a stable link for a canonical id.
func PageURL(id string) string { return "https://www.notion.so/" + id }

// cleanURL keeps a provider-supplied https Notion link for the "open in
// Notion" button, or falls back to the canonical link for id.
func cleanURL(raw, id string) string {
	s := unwrapRef(raw)
	if u, err := url.Parse(s); err == nil && strings.EqualFold(u.Scheme, "https") && isNotionHost(u.Hostname()) {
		return u.String()
	}
	if id != "" {
		return PageURL(id)
	}
	return ""
}
