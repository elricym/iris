package notionimport

import (
	"context"
	"errors"
	"fmt"
	"html"
	"io"
	"mime"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"path"
	"regexp"
	"strings"
	"syscall"
	"time"

	"iris/internal/i18n"
)

// Image localization: Notion serves uploaded images from signed S3 links
// that expire after about an hour, so an imported page would lose its
// images. They are downloaded next to the pages and the links rewritten.

const (
	// DefaultMaxImageBytes caps one image.
	DefaultMaxImageBytes = 15 << 20
	// DefaultMaxImages caps the images downloaded by one import.
	DefaultMaxImages = 100
	imageTimeout     = 30 * time.Second
	maxRedirects     = 5
	imageWorkers     = 4
)

// ErrBlockedAddress reports an image host on a loopback, private, link-local
// or otherwise non-public address; such hosts are never contacted (SSRF).
var ErrBlockedAddress = errors.New("notionimport: image host is not a public address")

// blockedPrefixes are non-public ranges that netip's predicates do not cover.
var blockedPrefixes = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),       // "this network"
	netip.MustParsePrefix("100.64.0.0/10"),   // carrier-grade NAT
	netip.MustParsePrefix("192.0.0.0/24"),    // IETF protocol assignments
	netip.MustParsePrefix("192.0.2.0/24"),    // documentation
	netip.MustParsePrefix("198.18.0.0/15"),   // benchmarking
	netip.MustParsePrefix("198.51.100.0/24"), // documentation
	netip.MustParsePrefix("203.0.113.0/24"),  // documentation
	netip.MustParsePrefix("240.0.0.0/4"),     // reserved, broadcast
	netip.MustParsePrefix("64:ff9b::/96"),    // NAT64 (may embed a private IPv4)
	netip.MustParsePrefix("64:ff9b:1::/48"),  // local-use NAT64
	netip.MustParsePrefix("2001:db8::/32"),   // documentation
	netip.MustParsePrefix("2002::/16"),       // 6to4 (may embed a private IPv4)
	netip.MustParsePrefix("fec0::/10"),       // deprecated site-local
}

// IsPublicAddr reports whether an image may be fetched from addr: never
// loopback, private (RFC 1918, ULA), link-local, multicast, unspecified or
// reserved ranges, including IPv4-mapped IPv6 forms of them.
func IsPublicAddr(addr netip.Addr) bool {
	addr = addr.Unmap()
	if !addr.IsValid() || addr.IsLoopback() || addr.IsPrivate() || addr.IsUnspecified() ||
		addr.IsLinkLocalUnicast() || addr.IsLinkLocalMulticast() || addr.IsInterfaceLocalMulticast() || addr.IsMulticast() {
		return false
	}
	for _, p := range blockedPrefixes {
		if p.Contains(addr) {
			return false
		}
	}
	return true
}

// ImageFetcher downloads images over http(s) from public addresses only.
// The address check runs on the connection actually dialed (after DNS), so a
// name that resolves to an internal address, or is rebound to one, is still
// refused; redirects are checked the same way. No proxy is used.
type ImageFetcher struct {
	client   *http.Client
	maxBytes int64
	allow    func(netip.Addr) bool
}

// NewImageFetcher returns the guarded fetcher used for imports.
func NewImageFetcher() *ImageFetcher { return newImageFetcher(IsPublicAddr, DefaultMaxImageBytes) }

func newImageFetcher(allow func(netip.Addr) bool, maxBytes int64) *ImageFetcher {
	dialer := &net.Dialer{
		Timeout:   10 * time.Second,
		KeepAlive: 30 * time.Second,
		Control: func(_, address string, _ syscall.RawConn) error {
			host, _, err := net.SplitHostPort(address)
			if err != nil {
				return ErrBlockedAddress
			}
			addr, err := netip.ParseAddr(host)
			if err != nil || !allow(addr) {
				return ErrBlockedAddress
			}
			return nil
		},
	}
	transport := &http.Transport{
		Proxy:                 nil,
		DialContext:           dialer.DialContext,
		ForceAttemptHTTP2:     true,
		MaxIdleConns:          imageWorkers * 2,
		IdleConnTimeout:       30 * time.Second,
		TLSHandshakeTimeout:   10 * time.Second,
		ResponseHeaderTimeout: 20 * time.Second,
	}
	client := &http.Client{
		Transport: transport,
		Timeout:   imageTimeout,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= maxRedirects {
				return errors.New(i18n.T("重定向次数过多"))
			}
			return checkImageURL(req.URL, allow)
		},
	}
	return &ImageFetcher{client: client, maxBytes: maxBytes, allow: allow}
}

// checkImageURL refuses anything but plain http(s) links to a host that is
// not obviously local; the dialer re-checks the resolved address.
func checkImageURL(u *url.URL, allow func(netip.Addr) bool) error {
	if u == nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.User != nil {
		return errors.New(i18n.T("仅支持 http(s) 图片链接"))
	}
	host := strings.TrimSuffix(strings.ToLower(u.Hostname()), ".")
	if host == "" || host == "localhost" || strings.HasSuffix(host, ".localhost") {
		return ErrBlockedAddress
	}
	if addr, err := netip.ParseAddr(host); err == nil && !allow(addr) {
		return ErrBlockedAddress
	}
	return nil
}

// imageExts maps image media types to file extensions.
var imageExts = map[string]string{
	"image/png":                ".png",
	"image/jpeg":               ".jpg",
	"image/jpg":                ".jpg",
	"image/gif":                ".gif",
	"image/webp":               ".webp",
	"image/svg+xml":            ".svg",
	"image/avif":               ".avif",
	"image/bmp":                ".bmp",
	"image/x-icon":             ".ico",
	"image/vnd.microsoft.icon": ".ico",
	"image/tiff":               ".tiff",
	"image/heic":               ".heic",
}

var extTypes = map[string]string{
	".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
	".svg": "image/svg+xml", ".avif": "image/avif", ".bmp": "image/bmp", ".ico": "image/x-icon", ".tif": "image/tiff",
	".tiff": "image/tiff", ".heic": "image/heic",
}

// Fetch downloads one image: at most maxBytes, a 2xx answer whose content is
// an image (by Content-Type, sniffing, or the link's extension for
// generic types). It returns the bytes and a file extension.
func (f *ImageFetcher) Fetch(ctx context.Context, raw string) ([]byte, string, error) {
	u, err := url.Parse(raw)
	if err != nil {
		return nil, "", errors.New(i18n.T("图片链接无效"))
	}
	if err := checkImageURL(u, f.allow); err != nil {
		return nil, "", err
	}
	ctx, cancel := context.WithTimeout(ctx, imageTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return nil, "", err
	}
	req.Header.Set("User-Agent", "Iris")
	req.Header.Set("Accept", "image/*")
	resp, err := f.client.Do(req)
	if err != nil {
		if errors.Is(err, ErrBlockedAddress) {
			return nil, "", ErrBlockedAddress
		}
		return nil, "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		return nil, "", fmt.Errorf(i18n.T("图片服务器返回 HTTP %d"), resp.StatusCode)
	}
	if resp.ContentLength > f.maxBytes {
		return nil, "", errTooLarge(f.maxBytes)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, f.maxBytes+1))
	if err != nil {
		return nil, "", err
	}
	if int64(len(data)) > f.maxBytes {
		return nil, "", errTooLarge(f.maxBytes)
	}
	if len(data) == 0 {
		return nil, "", errors.New(i18n.T("图片内容为空"))
	}
	ext := imageExt(resp.Header.Get("Content-Type"), data, resp.Request.URL)
	if ext == "" {
		return nil, "", errors.New(i18n.T("链接内容不是图片"))
	}
	return data, ext, nil
}

func errTooLarge(max int64) error {
	return fmt.Errorf(i18n.T("图片超过 %d MB 上限"), max>>20)
}

func imageExt(contentType string, data []byte, u *url.URL) string {
	mt, _, _ := mime.ParseMediaType(contentType)
	mt = strings.ToLower(mt)
	if ext, ok := imageExts[mt]; ok {
		return ext
	}
	if strings.HasPrefix(mt, "image/") {
		return extFromURL(u)
	}
	if mt == "" || mt == "application/octet-stream" || mt == "binary/octet-stream" {
		if ext, ok := imageExts[strings.SplitN(http.DetectContentType(data), ";", 2)[0]]; ok {
			return ext
		}
		return extFromURL(u)
	}
	return ""
}

func extFromURL(u *url.URL) string {
	if u == nil {
		return ""
	}
	ext := strings.ToLower(path.Ext(u.Path))
	if t, ok := extTypes[ext]; ok {
		return imageExts[t]
	}
	return ""
}

// ---- finding and rewriting image links ----

var (
	mdImage  = regexp.MustCompile(`!\[([^\]\n]*)\]\(\s*(<[^>\n]+>|[^\s()]+)((?:\s+"[^"\n]*")?\s*)\)`)
	htmlImg  = regexp.MustCompile(`(?i)(<img\b[^>]*?\bsrc\s*=\s*)("([^"]*)"|'([^']*)')`)
	codeSpan = regexp.MustCompile("(?s)```.*?```|~~~.*?~~~|`[^`\n]*`")
)

func remoteImage(raw string) (string, bool) {
	raw = strings.TrimSpace(raw)
	lower := strings.ToLower(raw)
	return raw, strings.HasPrefix(lower, "https://") || strings.HasPrefix(lower, "http://")
}

// outsideCode runs fn on the parts of md that are not code (fenced blocks
// and inline code spans keep their text) and reassembles the document.
func outsideCode(md string, fn func(string) string) string {
	var b strings.Builder
	last := 0
	for _, loc := range codeSpan.FindAllStringIndex(md, -1) {
		b.WriteString(fn(md[last:loc[0]]))
		b.WriteString(md[loc[0]:loc[1]])
		last = loc[1]
	}
	b.WriteString(fn(md[last:]))
	return b.String()
}

// ImageURLs lists the http(s) images of a Markdown document, in order and
// without duplicates (Markdown images and HTML <img> tags; code is ignored).
func ImageURLs(md string) []string {
	var out []string
	seen := map[string]bool{}
	add := func(raw string) {
		if u, ok := remoteImage(raw); ok && !seen[u] {
			seen[u] = true
			out = append(out, u)
		}
	}
	outsideCode(md, func(s string) string {
		for _, m := range mdImage.FindAllStringSubmatch(s, -1) {
			add(strings.TrimSuffix(strings.TrimPrefix(m[2], "<"), ">"))
		}
		for _, m := range htmlImg.FindAllStringSubmatch(s, -1) {
			add(html.UnescapeString(m[3] + m[4]))
		}
		return s
	})
	return out
}

// RewriteImages replaces image links found in local (original URL → local
// relative path) and leaves every other link untouched.
func RewriteImages(md string, local map[string]string) string {
	if len(local) == 0 {
		return md
	}
	return outsideCode(md, func(s string) string {
		s = mdImage.ReplaceAllStringFunc(s, func(m string) string {
			sub := mdImage.FindStringSubmatch(m)
			u, _ := remoteImage(strings.TrimSuffix(strings.TrimPrefix(sub[2], "<"), ">"))
			p, ok := local[u]
			if !ok {
				return m
			}
			return "![" + sub[1] + "](" + markdownDest(p) + sub[3] + ")"
		})
		return htmlImg.ReplaceAllStringFunc(s, func(m string) string {
			sub := htmlImg.FindStringSubmatch(m)
			u, _ := remoteImage(html.UnescapeString(sub[3] + sub[4]))
			p, ok := local[u]
			if !ok {
				return m
			}
			return sub[1] + `"` + html.EscapeString(p) + `"`
		})
	})
}

// markdownDest writes a link destination, in angle brackets when it has
// spaces or parentheses.
func markdownDest(p string) string {
	if strings.ContainsAny(p, " ()") {
		return "<" + p + ">"
	}
	return p
}
