package gdrive

import (
	"encoding/base64"
	"net/url"
	"regexp"
	"strings"
)

// BlobPlaceholderPrefix is stored inside cached Google Docs Markdown in place
// of huge inline base64 data URIs. Read() rewrites each placeholder to a live
// session-scoped assetserver loopback URL before returning to the frontend.
const BlobPlaceholderPrefix = "iris-gdrive-blob://"

var (
	// Reference-style base64 image definition emitted by Google Docs Markdown export:
	// [image1]: <data:image/png;base64,iVBORw0K...>
	refDataImgRe = regexp.MustCompile(`(?m)^(\[[^\]]+\]:\s*)<?data:image/([a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+?)>?\s*$`)
	// Inline base64 image: ![alt](data:image/png;base64,...)
	inlineDataImgRe = regexp.MustCompile(`(!\[[^\]]*\]\()data:image/([a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+?)(\))`)
	// Google redirect wrapper links sometimes emitted in exported Docs:
	// https://www.google.com/url?q=https%3A%2F%2Fexample.com&sa=D&...
	googleRedirectRe = regexp.MustCompile(`https://www\.google\.com/url\?[^\s)\]>]+`)
	// Collapse 3+ consecutive blank lines.
	excessBlankLinesRe = regexp.MustCompile(`\n{3,}`)
)

func imageExtForSubtype(sub string) string {
	switch strings.ToLower(strings.TrimSpace(sub)) {
	case "png":
		return ".png"
	case "jpeg", "jpg":
		return ".jpg"
	case "gif":
		return ".gif"
	case "webp":
		return ".webp"
	case "svg+xml", "svg":
		return ".svg"
	default:
		return ".png"
	}
}

func decodeBase64Image(raw string) ([]byte, error) {
	cleaned := strings.Map(func(r rune) rune {
		if r == '\r' || r == '\n' || r == ' ' || r == '\t' {
			return -1
		}
		return r
	}, raw)
	return base64.StdEncoding.DecodeString(cleaned)
}

// CleanDocsMarkdown normalizes Markdown exported from Google Docs:
//   - normalizes line endings and trims trailing noise;
//   - unwraps safe https google.com/url?q=... redirect links;
//   - extracts inline or reference-style base64 images via extractImage (if
//     non-nil), replacing them with the returned URL/path so cached Markdown
//     stays lightweight and searchable;
//   - prepends "# <title>" when the body does not already start with one.
func CleanDocsMarkdown(title, raw string, extractImage func(ext string, data []byte) (string, error)) string {
	s := strings.ReplaceAll(raw, "\r\n", "\n")
	s = strings.ReplaceAll(s, "\r", "\n")
	s = strings.TrimPrefix(s, "\uFEFF")

	if extractImage != nil {
		s = refDataImgRe.ReplaceAllStringFunc(s, func(match string) string {
			m := refDataImgRe.FindStringSubmatch(match)
			if len(m) != 4 {
				return match
			}
			data, err := decodeBase64Image(m[3])
			if err != nil || len(data) == 0 {
				return match
			}
			replacement, err := extractImage(imageExtForSubtype(m[2]), data)
			if err != nil || replacement == "" {
				return match
			}
			return m[1] + "<" + replacement + ">"
		})
		s = inlineDataImgRe.ReplaceAllStringFunc(s, func(match string) string {
			m := inlineDataImgRe.FindStringSubmatch(match)
			if len(m) != 5 {
				return match
			}
			data, err := decodeBase64Image(m[3])
			if err != nil || len(data) == 0 {
				return match
			}
			replacement, err := extractImage(imageExtForSubtype(m[2]), data)
			if err != nil || replacement == "" {
				return match
			}
			return m[1] + replacement + m[4]
		})
	}

	s = googleRedirectRe.ReplaceAllStringFunc(s, func(rawURL string) string {
		u, err := url.Parse(rawURL)
		if err != nil {
			return rawURL
		}
		target := strings.TrimSpace(u.Query().Get("q"))
		if target == "" {
			return rawURL
		}
		tu, err := url.Parse(target)
		if err != nil || (!strings.EqualFold(tu.Scheme, "https") && !strings.EqualFold(tu.Scheme, "http")) || tu.User != nil {
			return rawURL
		}
		return target
	})

	s = excessBlankLinesRe.ReplaceAllString(strings.TrimSpace(s), "\n\n")
	return prependTitleHeading(title, s)
}

// Docs exports headings as ATX Markdown. The author's title can be formatted
// or differ from the filename shown in the Drive breadcrumb.
func startsWithH1(body string) bool {
	return strings.HasPrefix(body, "# ") || strings.HasPrefix(body, "#\t")
}

func prependTitleHeading(title, body string) string {
	title = strings.TrimSpace(title)
	if title == "" || startsWithH1(body) {
		if body == "" {
			return ""
		}
		return body + "\n"
	}
	head := "# " + strings.ReplaceAll(title, "\n", " ")
	if body == "" {
		return head + "\n"
	}
	return head + "\n\n" + body + "\n"
}

var blobPlaceholderRe = regexp.MustCompile(`iris-gdrive-blob://([A-Za-z0-9._-]+)`)

// ResolveBlobPlaceholders replaces iris-gdrive-blob://<filename> placeholders
// in cached Markdown with live assetserver URLs.
func ResolveBlobPlaceholders(markdown string, resolve func(filename string) (string, bool)) string {
	if resolve == nil || !strings.Contains(markdown, BlobPlaceholderPrefix) {
		return markdown
	}
	return blobPlaceholderRe.ReplaceAllStringFunc(markdown, func(match string) string {
		name := strings.TrimPrefix(match, BlobPlaceholderPrefix)
		if u, ok := resolve(name); ok && u != "" {
			return u
		}
		return match
	})
}
