package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/url"
	"regexp"
	"strings"
)

// Scrubber removes credentials and workspace identifiers from MCP responses
// before they are printed or saved as golden fixtures. Identifiers are
// replaced with stable placeholders (the same Notion id always maps to the
// same placeholder, in dashed and compact form) so fixture structure — links
// between pages, parent/child ids — survives scrubbing.
type Scrubber struct {
	secrets []string
	ids     map[string]int // normalized 32-hex id -> placeholder number
	emails  map[string]int
}

// NewScrubber redacts the given exact values (tokens, session id, client id)
// in addition to pattern-based scrubbing. Short values are ignored.
func NewScrubber(secrets ...string) *Scrubber {
	s := &Scrubber{ids: map[string]int{}, emails: map[string]int{}}
	for _, v := range secrets {
		if len(v) >= 8 {
			s.secrets = append(s.secrets, v)
		}
	}
	return s
}

var (
	reBearer      = regexp.MustCompile(`(?i)\bbearer\s+[A-Za-z0-9._~+/=-]{8,}`)
	reNotionToken = regexp.MustCompile(`\b(?:ntn|secret|nmcp)_[A-Za-z0-9]{16,}\b`)
	reJWT         = regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b`)
	reURL         = regexp.MustCompile(`(?i)\b(?:https?|wss?)://[^\s"'<>\x60\\{}|^]+`)
	reDashedUUID  = regexp.MustCompile(`(?i)\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b`)
	reCompactID   = regexp.MustCompile(`(?i)(?:\b|_|-)([0-9a-f]{32})\b`)
	reEmail       = regexp.MustCompile(`(?i)\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b`)
)

// Keys whose string values are always redacted, wherever they appear.
var sensitiveKeys = map[string]bool{
	"access_token": true, "refresh_token": true, "id_token": true, "token": true,
	"code": true, "code_verifier": true, "client_secret": true, "client_id": true,
	"state": true, "authorization": true, "password": true, "cookie": true,
	"session_id": true, "sessionid": true, "mcp-session-id": true,
	"upload_url": true, "uploadurl": true, "signed_url": true, "signedurl": true,
	"workspace_name": true, "workspacename": true, "workspace_id": true, "workspaceid": true,
	"space_id": true, "spaceid": true, "team_id": true, "teamid": true,
	"bot_id": true, "botid": true, "owner": true, "email": true,
}

// signedQueryKeys mark a URL query as a short-lived signature / credential.
var signedQueryKeys = []string{
	"x-amz-", "signature", "sig", "expires", "token", "key-pair-id", "policy",
	"se", "sp", "sv", "skoid", "code", "state", "session", "auth", "credential",
}

// String scrubs one free-text value.
func (s *Scrubber) String(in string) string {
	out := in
	for _, sec := range s.secrets {
		out = strings.ReplaceAll(out, sec, "<redacted>")
	}
	out = reBearer.ReplaceAllString(out, "Bearer <redacted>")
	out = reJWT.ReplaceAllString(out, "<redacted-jwt>")
	out = reNotionToken.ReplaceAllString(out, "<redacted-token>")
	out = reURL.ReplaceAllStringFunc(out, s.scrubURL)
	out = s.scrubIDs(out)
	out = reEmail.ReplaceAllStringFunc(out, func(e string) string {
		k := strings.ToLower(e)
		if strings.HasSuffix(k, "@example.com") {
			return e
		}
		if _, ok := s.emails[k]; !ok {
			s.emails[k] = len(s.emails) + 1
		}
		return fmt.Sprintf("user%d@example.com", s.emails[k])
	})
	return out
}

func (s *Scrubber) idNumber(hex32 string) int {
	k := strings.ToLower(hex32)
	if _, ok := s.ids[k]; !ok {
		s.ids[k] = len(s.ids) + 1
	}
	return s.ids[k]
}

// placeholderPrefix starts every pseudonymized id (compact form), which makes
// scrubbing idempotent: placeholders are never re-mapped.
const placeholderPrefix = "00000000000040008000"

func (s *Scrubber) scrubIDs(in string) string {
	out := reDashedUUID.ReplaceAllStringFunc(in, func(id string) string {
		hex := strings.ReplaceAll(id, "-", "")
		if strings.HasPrefix(hex, placeholderPrefix) {
			return id
		}
		return fmt.Sprintf("00000000-0000-4000-8000-%012d", s.idNumber(hex))
	})
	return reCompactID.ReplaceAllStringFunc(out, func(m string) string {
		prefix, hex := m[:len(m)-32], m[len(m)-32:]
		if strings.HasPrefix(hex, placeholderPrefix) {
			return m
		}
		return prefix + fmt.Sprintf("%s%012d", placeholderPrefix, s.idNumber(hex))
	})
}

// scrubURL drops signed / credential query strings, pseudonymizes workspace
// slugs on notion.so / notion.site and removes userinfo.
func (s *Scrubber) scrubURL(raw string) string {
	trail := ""
	for len(raw) > 0 && strings.ContainsRune(".,;:)]", rune(raw[len(raw)-1])) {
		trail = raw[len(raw)-1:] + trail
		raw = raw[:len(raw)-1]
	}
	u, err := url.Parse(raw)
	if err != nil {
		return "<redacted-url>" + trail
	}
	u.User = nil
	host := strings.ToLower(u.Hostname())
	if u.RawQuery != "" {
		q := u.Query()
		signed := false
		for k := range q {
			lk := strings.ToLower(k)
			for _, p := range signedQueryKeys {
				if lk == p || strings.HasPrefix(lk, p) {
					signed = true
				}
			}
		}
		if signed || isFileHost(host) {
			u.RawQuery = "redacted=signed-query"
		}
	}
	if isFileHost(host) {
		u.Host = "files.example.invalid"
	}
	if strings.HasSuffix(host, ".notion.site") {
		u.Host = "workspace.notion.site"
	}
	if host == "notion.so" || host == "www.notion.so" {
		// https://www.notion.so/<workspace-slug>/<Title>-<id> → drop the slug.
		parts := strings.Split(strings.TrimPrefix(u.Path, "/"), "/")
		if len(parts) >= 2 && !reCompactID.MatchString("-"+parts[0]) && !reDashedUUID.MatchString(parts[0]) {
			parts[0] = "workspace"
			u.Path = "/" + strings.Join(parts, "/")
		}
	}
	u.Fragment = s.scrubIDs(u.Fragment)
	return s.scrubIDs(u.String()) + trail
}

func isFileHost(host string) bool {
	return strings.Contains(host, "amazonaws.com") || strings.HasPrefix(host, "prod-files-secure") ||
		host == "file.notion.so" || strings.HasSuffix(host, ".notion-static.com") ||
		strings.Contains(host, "notionusercontent") || strings.Contains(host, "cloudfront.net")
}

// JSON scrubs a JSON document, including JSON embedded in string values (MCP
// tool results carry JSON inside "text" content), and returns it indented.
func (s *Scrubber) JSON(raw []byte) ([]byte, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		return nil, err
	}
	v = s.walk(v, "")
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func (s *Scrubber) walk(v any, key string) any {
	switch t := v.(type) {
	case map[string]any:
		for k, child := range t {
			t[k] = s.walk(child, k)
		}
		return t
	case []any:
		for i, child := range t {
			t[i] = s.walk(child, key)
		}
		return t
	case string:
		if sensitiveKeys[strings.ToLower(key)] && t != "" {
			return "<redacted:" + strings.ToLower(key) + ">"
		}
		trimmed := strings.TrimSpace(t)
		if len(trimmed) > 1 && (trimmed[0] == '{' || trimmed[0] == '[') && json.Valid([]byte(trimmed)) {
			if inner, err := s.JSON([]byte(trimmed)); err == nil {
				var compact bytes.Buffer
				if json.Compact(&compact, inner) == nil {
					return compact.String()
				}
			}
		}
		return s.String(t)
	default:
		return v
	}
}
