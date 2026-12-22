package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/url"
	"regexp"
	"sort"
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
// in addition to pattern-based scrubbing. Short values are ignored. Reuse one
// Scrubber for a whole run so placeholders stay consistent across fixtures.
func NewScrubber(secrets ...string) *Scrubber {
	s := &Scrubber{ids: map[string]int{}, emails: map[string]int{}}
	s.AddSecrets(secrets...)
	return s
}

// AddSecrets registers more exact values to redact (longest first, so a
// secret containing another is removed whole).
func (s *Scrubber) AddSecrets(secrets ...string) {
	for _, v := range secrets {
		if len(v) >= 8 && !contains(s.secrets, v) {
			s.secrets = append(s.secrets, v)
		}
	}
	sort.Slice(s.secrets, func(i, j int) bool { return len(s.secrets[i]) > len(s.secrets[j]) })
}

func contains(list []string, v string) bool {
	for _, x := range list {
		if x == v {
			return true
		}
	}
	return false
}

var (
	reBearer      = regexp.MustCompile(`(?i)\bbearer\s+[A-Za-z0-9._~+/=-]{8,}`)
	reNotionToken = regexp.MustCompile(`\b(?:ntn|secret|nmcp)_[A-Za-z0-9]{16,}\b`)
	reJWT         = regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b`)
	reURL         = regexp.MustCompile(`(?i)\b(?:https?|wss?)://[^\s"'<>\x60\\{}|^]+`)
	reDashedUUID  = regexp.MustCompile(`(?i)\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b`)
	reCompactID   = regexp.MustCompile(`(?i)(?:\b|_|-)([0-9a-f]{32})\b`)
	reEmail       = regexp.MustCompile(`(?i)\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b`)
	reCookie      = regexp.MustCompile(`(?im)\b(set-cookie|cookie)(\s*:\s*)[^\r\n]*`)
	reKeyValue    = regexp.MustCompile(`(?i)\b([a-z0-9_-]*(?:token|secret|password|passwd|session[_-]?id|api[_-]?key|client[_-]?id|code[_-]?verifier|signature)[a-z0-9_-]*)(\s*[=:]\s*"?)([^\s"'&,;<>]{6,})`)
)

// Keys whose string values are always redacted, wherever they appear. Keys
// are compared after lower-casing and removing "_" and "-", so snake_case,
// kebab-case and camelCase spellings all match (accessToken, access_token).
var sensitiveKeys = map[string]bool{
	"accesstoken": true, "refreshtoken": true, "idtoken": true, "token": true, "bearertoken": true,
	"apikey": true, "apitoken": true, "secret": true, "clientsecret": true, "clientid": true,
	"code": true, "codeverifier": true, "state": true, "authorization": true, "password": true,
	"cookie": true, "setcookie": true, "sessionid": true, "mcpsessionid": true,
	"uploadurl": true, "signedurl": true, "presignedurl": true,
	"workspacename": true, "workspaceid": true, "spaceid": true, "teamid": true,
	"botid": true, "owner": true, "email": true,
}

func normalizeKey(k string) string {
	return strings.NewReplacer("_", "", "-", "").Replace(strings.ToLower(k))
}

// A URL query is treated as signed / credential-bearing when any parameter
// name starts with one of signedQueryPrefixes or contains one of
// signedQuerySubstrings (AWS SigV4, Google signed URLs, Azure SAS, OAuth).
var (
	signedQueryPrefixes   = []string{"x-amz-", "x-goog-", "googleaccessid", "key-pair-id", "policy", "expires", "sig", "se", "sp", "sv", "skoid", "sktid", "code", "state"}
	signedQuerySubstrings = []string{"token", "signature", "credential", "secret", "session", "auth", "password", "apikey", "api_key"}
)

func signedQueryKey(k string) bool {
	lk := strings.ToLower(k)
	for _, p := range signedQueryPrefixes {
		if lk == p || strings.HasPrefix(lk, p) {
			return true
		}
	}
	for _, sub := range signedQuerySubstrings {
		if strings.Contains(lk, sub) {
			return true
		}
	}
	return false
}

// String scrubs one free-text value.
func (s *Scrubber) String(in string) string {
	out := in
	for _, sec := range s.secrets {
		out = strings.ReplaceAll(out, sec, "<redacted>")
	}
	out = reCookie.ReplaceAllString(out, "${1}${2}<redacted>")
	out = reBearer.ReplaceAllString(out, "Bearer <redacted>")
	out = reJWT.ReplaceAllString(out, "<redacted-jwt>")
	out = reNotionToken.ReplaceAllString(out, "<redacted-token>")
	out = reURL.ReplaceAllStringFunc(out, s.scrubURL)
	out = reKeyValue.ReplaceAllStringFunc(out, func(m string) string {
		sub := reKeyValue.FindStringSubmatch(m)
		if sub[3] == "<redacted>" || strings.HasPrefix(sub[3], "<redacted") {
			return m
		}
		return sub[1] + sub[2] + "<redacted>"
	})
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
			if signedQueryKey(k) {
				signed = true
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
		host == "storage.googleapis.com" || strings.HasSuffix(host, ".storage.googleapis.com") ||
		strings.HasSuffix(host, ".blob.core.windows.net") ||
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
		// Sorted traversal: placeholder numbers depend only on the document.
		keys := make([]string, 0, len(t))
		for k := range t {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			t[k] = s.walk(t[k], k)
		}
		return t
	case []any:
		for i, child := range t {
			t[i] = s.walk(child, key)
		}
		return t
	case string:
		if sensitiveKeys[normalizeKey(key)] && t != "" {
			return "<redacted:" + normalizeKey(key) + ">"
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
