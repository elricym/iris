package notion

import (
	"regexp"
	"strings"
)

// Notion's MCP server returns "Notion-flavored Markdown": standard Markdown
// plus XML-like tags (<page>, <mention-page>, <callout>, <columns>, …),
// tab-indented child blocks and {color="…"} attribute suffixes. Iris's reader
// renders plain GFM, so the page is normalized to clean Markdown here.

var (
	emptyBlockTag = regexp.MustCompile(`<empty-block\s*/?>(?:</empty-block>)?`)
	mentionTag    = regexp.MustCompile(`(?s)<mention-([a-z-]+)((?:\s[^>]*?)?)\s*(?:/>|>(.*?)</mention-[a-z-]+>)`)
	pageLinkTag   = regexp.MustCompile(`(?s)<(page|database|data-source)((?:\s[^>]*?)?)\s*(?:/>|>(.*?)</(?:page|database|data-source)>)`)
	mediaTag      = regexp.MustCompile(`(?s)<(image|file|pdf|video|audio)((?:\s[^>]*?)?)\s*(?:/>|>(.*?)</(?:image|file|pdf|video|audio)>)`)
	calloutBlock  = regexp.MustCompile(`(?s)<callout((?:\s[^>]*?)?)\s*>\n?(.*?)\n?[ \t]*</callout>`)
	spanTag       = regexp.MustCompile(`</?span(?:\s[^>]*)?>`)
	droppedTag    = regexp.MustCompile(`<(?:unknown|table_of_contents|breadcrumb)(?:\s[^>]*)?/?>(?:</(?:unknown|table_of_contents|breadcrumb)>)?`)
	attrSuffix    = regexp.MustCompile(`(?m)[ \t]*\{(?:[a-z_-]+="[^"]*"[ \t]*)+\}[ \t]*$`)
	containerLine = regexp.MustCompile(`^</?(?:columns|column|synced_block|synced_block_reference|content)(?:\s[^>]*)?>$`)
	detailsOpen   = regexp.MustCompile(`^<details(?:\s[^>]*)?>$`)
	listMarker    = regexp.MustCompile(`^(?:[-*+]|\d+[.)])(?:\s|$)`)
	fenceLine     = regexp.MustCompile("^(```|~~~)")
	blankRuns     = regexp.MustCompile(`\n{3,}`)
	summaryClose  = regexp.MustCompile(`(?m)</summary>[ \t]*\n`)
	detailsClose  = regexp.MustCompile(`(?m)^([ \t]*)</details>`)
)

var mdLinkText = strings.NewReplacer(`\`, `\\`, `[`, `\[`, `]`, `\]`)

// mdLink renders [text](url); an empty text shows the url.
func mdLink(text, href string) string {
	text = strings.TrimSpace(htmlUnescape(tagPattern.ReplaceAllString(text, "")))
	if text == "" {
		text = href
	}
	return "[" + mdLinkText.Replace(text) + "](" + strings.ReplaceAll(href, " ", "%20") + ")"
}

// normalizeMCPMarkdown turns Notion-flavored Markdown into GFM.
func normalizeMCPMarkdown(s string) string {
	s = strings.ReplaceAll(s, "\r\n", "\n")
	s = emptyBlockTag.ReplaceAllString(s, "")
	s = droppedTag.ReplaceAllString(s, "")
	s = mentionTag.ReplaceAllStringFunc(s, func(m string) string {
		sub := mentionTag.FindStringSubmatch(m)
		a, text := attrs(sub[2]), strings.TrimSpace(sub[3])
		switch sub[1] {
		case "page", "database", "data-source":
			ref := firstNonEmpty(a["url"], a["id"])
			id, _ := NormalizeID(ref)
			if href := cleanURL(ref, id); href != "" {
				return mdLink(text, href)
			}
		case "user":
			return "@" + firstNonEmpty(htmlUnescape(text), a["name"], "user")
		case "date":
			if end := a["end"]; end != "" {
				return a["start"] + " → " + end
			}
			return firstNonEmpty(a["start"], htmlUnescape(text))
		case "link":
			if href := notionHref(a["url"]); href != "" {
				return mdLink(text, href)
			}
		}
		return htmlUnescape(tagPattern.ReplaceAllString(text, ""))
	})
	s = pageLinkTag.ReplaceAllStringFunc(s, func(m string) string {
		sub := pageLinkTag.FindStringSubmatch(m)
		a := attrs(sub[2])
		ref := firstNonEmpty(a["url"], a["id"])
		id, ok := NormalizeID(ref)
		if !ok {
			return htmlUnescape(tagPattern.ReplaceAllString(sub[3], ""))
		}
		return mdLink(firstNonEmpty(sub[3], a["title"]), cleanURL(ref, id))
	})
	s = mediaTag.ReplaceAllStringFunc(s, func(m string) string {
		sub := mediaTag.FindStringSubmatch(m)
		a := attrs(sub[2])
		src := firstNonEmpty(a["source"], a["src"], a["url"])
		caption := strings.TrimSpace(htmlUnescape(tagPattern.ReplaceAllString(sub[3], "")))
		if src == "" {
			return caption
		}
		if sub[1] == "image" {
			return "![" + mdLinkText.Replace(caption) + "](" + strings.ReplaceAll(src, " ", "%20") + ")"
		}
		return mdLink(firstNonEmpty(caption, a["name"], a["filename"]), src)
	})
	s = spanTag.ReplaceAllString(s, "")
	s = attrSuffix.ReplaceAllString(s, "")
	s = flattenIndentation(s)
	s = calloutBlock.ReplaceAllStringFunc(s, func(m string) string {
		sub := calloutBlock.FindStringSubmatch(m)
		icon := attrs(sub[1])["icon"]
		body := strings.TrimSpace(sub[2])
		if icon != "" && !strings.HasPrefix(icon, "http") {
			body = icon + " " + body
		}
		return quoteLines(body)
	})
	// Markdown inside <details> is only parsed after a blank line.
	s = summaryClose.ReplaceAllString(s, "</summary>\n\n")
	s = detailsClose.ReplaceAllString(s, "\n$1</details>")
	s = blankRuns.ReplaceAllString(s, "\n\n")
	return strings.TrimSpace(s)
}

func quoteLines(s string) string {
	lines := strings.Split(s, "\n")
	for i, l := range lines {
		if strings.TrimSpace(l) == "" {
			lines[i] = ">"
		} else {
			lines[i] = "> " + strings.TrimLeft(l, " \t")
		}
	}
	return strings.Join(lines, "\n")
}

type indentFrame struct {
	tabs   int
	list   bool
	output int // indentation (in tabs) this line was written at
}

// flattenIndentation rewrites Notion's tab-indented child blocks. Children
// of list items stay nested (one tab per list level, which GFM reads as a
// nested block); children of anything else (toggles, callouts, columns,
// paragraphs) move to their parent's level, since an indented paragraph
// would otherwise render as a code block. Container-only tags (columns,
// synced blocks) are dropped. Fenced code keeps its inner indentation.
func flattenIndentation(s string) string {
	lines := strings.Split(s, "\n")
	out := make([]string, 0, len(lines))
	var stack []indentFrame
	fence := ""
	fenceStrip := 0
	for _, line := range lines {
		if fence != "" {
			trimmed := strings.TrimLeft(line, "\t")
			strip := min(fenceStrip, len(line)-len(trimmed))
			out = append(out, line[strip:])
			if strings.HasPrefix(strings.TrimSpace(line), fence) {
				fence = ""
			}
			continue
		}
		body := strings.TrimLeft(line, "\t")
		if strings.TrimSpace(body) == "" {
			out = append(out, "")
			continue
		}
		tabs := len(line) - len(body)
		for len(stack) > 0 && stack[len(stack)-1].tabs >= tabs {
			stack = stack[:len(stack)-1]
		}
		indent := 0
		if n := len(stack); n > 0 {
			indent = stack[n-1].output
			if stack[n-1].list {
				indent++
			}
		}
		trimmed := strings.TrimSpace(body)
		if containerLine.MatchString(trimmed) {
			stack = append(stack, indentFrame{tabs: tabs, output: indent})
			continue
		}
		isList := listMarker.MatchString(body)
		stack = append(stack, indentFrame{tabs: tabs, list: isList, output: indent})
		if m := fenceLine.FindStringSubmatch(body); m != nil {
			fence, fenceStrip = m[1], tabs-indent
		}
		if detailsOpen.MatchString(trimmed) || trimmed == "</details>" {
			body = trimmed
		}
		out = append(out, strings.Repeat("\t", indent)+body)
	}
	return strings.Join(out, "\n")
}
