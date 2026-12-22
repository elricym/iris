package mcpclient

import (
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

const (
	// maxMetadataBytes bounds discovery, registration and token responses.
	maxMetadataBytes = 1 << 20
	// maxErrorBodyBytes bounds how much of an error body is kept for diagnostics.
	maxErrorBodyBytes = 4 << 10
	// DefaultMaxResponseBytes bounds a single MCP response (JSON or the whole SSE stream).
	DefaultMaxResponseBytes = 64 << 20
	userAgent               = "Iris-MCP-Client/0.1"
)

// noRedirectClient returns a shallow copy of base (or a default client) that
// never follows redirects. OAuth and MCP endpoints are always called directly:
// following a redirect could silently send a form containing a code, verifier
// or refresh token to a different host.
func noRedirectClient(base *http.Client) *http.Client {
	var c http.Client
	if base != nil {
		c = *base
	}
	c.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return &c
}

// defaultHTTPTimeout applies to OAuth round trips (discovery, DCR, token).
const defaultHTTPTimeout = 30 * time.Second

// isLoopbackHost reports whether host (without port) is a loopback literal or "localhost".
func isLoopbackHost(host string) bool {
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// validateEndpoint requires an absolute https URL without fragment or
// userinfo. Plain http is accepted only for loopback hosts and only when
// allowHTTPLoopback is set (tests and local MCP servers).
func validateEndpoint(raw string, allowHTTPLoopback bool) (*url.URL, error) {
	if raw == "" {
		return nil, errors.New("empty endpoint URL")
	}
	u, err := url.Parse(raw)
	if err != nil {
		return nil, fmt.Errorf("invalid endpoint URL %q: %w", raw, err)
	}
	if !u.IsAbs() || u.Host == "" {
		return nil, fmt.Errorf("endpoint URL %q must be absolute", raw)
	}
	if u.User != nil {
		return nil, fmt.Errorf("endpoint URL %q must not contain credentials", raw)
	}
	if u.Fragment != "" {
		return nil, fmt.Errorf("endpoint URL %q must not contain a fragment", raw)
	}
	switch strings.ToLower(u.Scheme) {
	case "https":
		return u, nil
	case "http":
		if allowHTTPLoopback && isLoopbackHost(u.Hostname()) {
			return u, nil
		}
		return nil, fmt.Errorf("endpoint URL %q must use https", raw)
	default:
		return nil, fmt.Errorf("endpoint URL %q has unsupported scheme", raw)
	}
}

// CanonicalResource returns the RFC 8707 canonical resource identifier for an
// MCP server URL: lower-case scheme and host, no default port, no userinfo,
// no fragment and no trailing slash (except for the bare origin).
//
// The path is kept in its escaped form (percent-escapes normalized to upper
// case hex), so an escaped separator stays distinct: /tenant%2Fadmin/mcp and
// /tenant/admin/mcp are different resources and never canonicalize alike.
func CanonicalResource(serverURL string) (string, error) {
	u, err := url.Parse(serverURL)
	if err != nil {
		return "", fmt.Errorf("invalid MCP server URL: %w", err)
	}
	if !u.IsAbs() || u.Host == "" {
		return "", fmt.Errorf("MCP server URL %q must be absolute", serverURL)
	}
	scheme := strings.ToLower(u.Scheme)
	host := strings.ToLower(u.Hostname())
	port := u.Port()
	if (scheme == "https" && port == "443") || (scheme == "http" && port == "80") {
		port = ""
	}
	switch {
	case port != "":
		host = net.JoinHostPort(host, port)
	case strings.Contains(host, ":"):
		host = "[" + host + "]"
	}
	out := scheme + "://" + host + strings.TrimSuffix(upperEscapes(u.EscapedPath()), "/")
	if u.RawQuery != "" {
		out += "?" + u.RawQuery
	}
	return out, nil
}

// upperEscapes rewrites percent-escapes with upper-case hex (RFC 3986 §6.2.2.1).
func upperEscapes(p string) string {
	b := []byte(p)
	for i := 0; i+2 < len(b); i++ {
		if b[i] == '%' {
			b[i+1] = toUpperHex(b[i+1])
			b[i+2] = toUpperHex(b[i+2])
			i += 2
		}
	}
	return string(b)
}

func toUpperHex(c byte) byte {
	if c >= 'a' && c <= 'f' {
		return c - 'a' + 'A'
	}
	return c
}

// readBounded reads at most limit bytes and reports an error if the body is larger.
func readBounded(r io.Reader, limit int64) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(r, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > limit {
		return nil, fmt.Errorf("response body exceeds %d bytes", limit)
	}
	return data, nil
}

// snippet returns a short, single-line excerpt of an error body for diagnostics.
func snippet(body []byte) string {
	s := strings.TrimSpace(string(body))
	if len(s) > 512 {
		s = s[:512] + "…"
	}
	return strings.Join(strings.Fields(s), " ")
}

// HTTPError is a non-success HTTP status returned by an MCP or OAuth endpoint.
type HTTPError struct {
	Op         string
	StatusCode int
	Body       string
	// WWWAuthenticate holds the parsed Bearer challenge on 401/403 responses.
	WWWAuthenticate *BearerChallenge
	// RetryAfter is the raw Retry-After header (429 / 503), "" when absent.
	RetryAfter string
}

func (e *HTTPError) Error() string {
	msg := fmt.Sprintf("%s: HTTP %d", e.Op, e.StatusCode)
	if e.Body != "" {
		msg += ": " + e.Body
	}
	return msg
}

// BearerChallenge is a parsed RFC 6750 / RFC 9728 Bearer WWW-Authenticate challenge.
type BearerChallenge struct {
	Realm            string
	Error            string
	ErrorDescription string
	Scope            string
	ResourceMetadata string
	Params           map[string]string
}

// ParseBearerChallenge extracts the Bearer challenge from WWW-Authenticate
// header values. It returns nil when no Bearer challenge is present.
func ParseBearerChallenge(values []string) *BearerChallenge {
	for _, v := range values {
		if ch := parseBearer(v); ch != nil {
			return ch
		}
	}
	return nil
}

func parseBearer(header string) *BearerChallenge {
	s := header
	for {
		s = strings.TrimLeft(s, " \t,")
		if s == "" {
			return nil
		}
		scheme, rest, _ := strings.Cut(s, " ")
		if strings.Contains(scheme, "=") {
			// An auth-param of a previous (non-Bearer) challenge; skip it.
			_, s = skipParam(s)
			continue
		}
		if !strings.EqualFold(scheme, "Bearer") {
			s = rest
			continue
		}
		ch := &BearerChallenge{Params: map[string]string{}}
		s = rest
		for {
			s = strings.TrimLeft(s, " \t,")
			if s == "" {
				break
			}
			eq := strings.IndexByte(s, '=')
			sp := strings.IndexAny(s, " \t")
			if eq < 0 || (sp >= 0 && sp < eq) {
				break // next challenge scheme begins
			}
			key := strings.ToLower(strings.TrimSpace(s[:eq]))
			var val string
			val, s = parseParamValue(s[eq+1:])
			ch.Params[key] = val
		}
		ch.Realm = ch.Params["realm"]
		ch.Error = ch.Params["error"]
		ch.ErrorDescription = ch.Params["error_description"]
		ch.Scope = ch.Params["scope"]
		ch.ResourceMetadata = ch.Params["resource_metadata"]
		return ch
	}
}

func skipParam(s string) (string, string) {
	eq := strings.IndexByte(s, '=')
	if eq < 0 {
		return "", ""
	}
	return parseParamValue(s[eq+1:])
}

// parseParamValue parses a token or quoted-string value and returns the rest.
func parseParamValue(s string) (string, string) {
	s = strings.TrimLeft(s, " \t")
	if strings.HasPrefix(s, `"`) {
		var b strings.Builder
		for i := 1; i < len(s); i++ {
			switch s[i] {
			case '\\':
				if i+1 < len(s) {
					i++
					b.WriteByte(s[i])
				}
			case '"':
				return b.String(), s[i+1:]
			default:
				b.WriteByte(s[i])
			}
		}
		return b.String(), ""
	}
	end := strings.IndexAny(s, ", \t")
	if end < 0 {
		return s, ""
	}
	return s[:end], s[end:]
}
