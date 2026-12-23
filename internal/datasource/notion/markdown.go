package notion

import (
	"regexp"
	"strconv"
	"strings"
)

// Notion's MCP server returns "Notion-flavored Markdown": standard Markdown
// plus XML-like tags (<page>, <mention-page>, <callout>, <columns>, <table>,
// <details>, …), tab-indented child blocks and {color="…"} attribute
// suffixes. Iris reads and edits plain GFM, so every page (MCP, REST and what
// is already in the cache) is normalized to clean Markdown here: the reader,
// the editor and files imported into a repository all get the same text, and
// opening a page in the editor never reveals dozens of lines of HTML.
//
// Code is never touched: fenced blocks, inline code spans and backslash
// escapes are set aside before any tag is rewritten and put back at the end.

var (
	emptyBlockTag  = regexp.MustCompile(`<empty-block\s*/?>(?:</empty-block>)?`)
	emptyBlockLine = regexp.MustCompile(`^\s*<empty-block\s*/?>(?:</empty-block>)?\s*$`)
	mentionTag     = regexp.MustCompile(`(?s)<mention-([a-z-]+)((?:\s[^>]*?)?)\s*(?:/>|>(.*?)</mention-[a-z-]+>)`)
	pageLinkTag    = regexp.MustCompile(`(?s)<(page|database|data-source)((?:\s[^>]*?)?)\s*(?:/>|>(.*?)</(?:page|database|data-source)>)`)
	mediaTag       = regexp.MustCompile(`(?s)<(image|file|pdf|video|audio|bookmark|embed|link_preview|link-preview)((?:\s[^>]*?)?)\s*(?:/>|>(.*?)</(?:image|file|pdf|video|audio|bookmark|embed|link_preview|link-preview)>)`)
	calloutBlock   = regexp.MustCompile(`(?ms)^([ \t]*)<(callout|aside)((?:\s[^>]*?)?)\s*>[ \t]*\n?(.*?)\n?[ \t]*</(?:callout|aside)>[ \t]*$`)
	spanTag        = regexp.MustCompile(`</?span(?:\s[^>]*)?>`)
	droppedTag     = regexp.MustCompile(`<(?:unknown|table_of_contents|breadcrumb)(?:\s[^>]*)?/?>(?:</(?:unknown|table_of_contents|breadcrumb)>)?`)
	attrSuffix     = regexp.MustCompile(`(?m)[ \t]*\{(?:[a-z_-]+=(?:"[^"]*"|[^\s"}]+)[ \t]*)+\}[ \t]*$`)
	containerLine  = regexp.MustCompile(`^</?(?:columns|column|synced_block|synced_block_reference|content|meeting-notes|meeting_notes|notes|transcript|tabs|tab)(?:\s[^>]*)?>$`)
	detailsOpen    = regexp.MustCompile(`^<details(?:\s[^>]*)?>$`)
	listMarker     = regexp.MustCompile(`^(?:[-*+]|\d+[.)])(?:\s|$)`)
	fenceLine      = regexp.MustCompile("^(```|~~~)")
	blankRuns      = regexp.MustCompile(`\n{3,}`)

	// Inline HTML that has a Markdown equivalent (or none worth keeping).
	plainTag  = regexp.MustCompile(`(?is)<(u|underline|mark|ins|font|small|big|color)\b[^>]*>(.*?)</(?:u|underline|mark|ins|font|small|big|color)>`)
	strikeTag = regexp.MustCompile(`(?is)<(s|del|strike)\b[^>]*>(.*?)</(?:s|del|strike)>`)
	boldTag   = regexp.MustCompile(`(?is)<(strong|b)\b[^>]*>(.*?)</(?:strong|b)>`)
	italicTag = regexp.MustCompile(`(?is)<(em|i)\b[^>]*>(.*?)</(?:em|i)>`)
	codeTag   = regexp.MustCompile(`(?is)<code\b[^>]*>(.*?)</code>`)
	anchorTag = regexp.MustCompile(`(?is)<a\b([^>]*)>(.*?)</a>`)
	imgTag    = regexp.MustCompile(`(?i)<img\b([^>]*?)/?>`)
	equation  = regexp.MustCompile(`(?is)<equation\b[^>]*>(.*?)</equation>`)
	brTag     = regexp.MustCompile(`(?i)<br\s*/?>`)
	hrLine    = regexp.MustCompile(`(?im)^[ \t]*<hr\s*/?>[ \t]*$`)
	paraTag   = regexp.MustCompile(`(?i)</?p(?:\s[^>]*)?\s*/?>`)
	anyTag    = regexp.MustCompile(`</?[a-zA-Z][\w-]*(?:\s[^<>]*)?/?>`)
	selfClose = regexp.MustCompile(`<[a-z][a-z0-9_-]*(?:\s[^<>]*?)?\s*/>`)
	noiseLine = regexp.MustCompile(`(?im)^[ \t]*</?(?:colgroup|col|thead|tbody|tfoot|summary|div|section|meeting-notes|meeting_notes|notes|transcript|tabs|tab)(?:\s[^>]*)?>[ \t]*$`)
	thematic  = regexp.MustCompile(`^ {0,3}-{3,}[ \t]*$`)
	// A line that starts a Markdown block other than a paragraph.
	blockStart = regexp.MustCompile("^(?:[-*+] |\\d+[.)] |#|>|\\||\x00|\\$\\$)")
	// A GFM table row, possibly inside a list or blockquote.
	tableRowLine = regexp.MustCompile(`^[ \t>]*\|.*\|[ \t]*$`)

	// Tables.
	tableBlock = regexp.MustCompile(`(?ms)^([ \t]*)<table\b([^>]*)>(.*?)</table>[ \t]*$`)
	tableRow   = regexp.MustCompile(`(?is)<tr\b[^>]*>(.*?)</tr>`)
	tableCell  = regexp.MustCompile(`(?is)<(td|th)\b([^>]*?)(?:/>|>(.*?)</(?:td|th)>)`)

	// HTML lists (<ul>/<ol>/<li>).
	listTag = regexp.MustCompile(`(?i)<(/?)(ul|ol|li)\b[^>]*>`)

	// <details>/<summary> split onto their own lines.
	detailsSplitOpen  = regexp.MustCompile(`(?i)(<details(?:\s[^>]*)?>)[ \t]*(\S)`)
	detailsSplitClose = regexp.MustCompile(`(?i)(\S)[ \t]*(</details>)`)
	summaryAfter      = regexp.MustCompile(`(?i)(</summary>)[ \t]*(\S)`)
	summaryInline     = regexp.MustCompile(`(?is)^<summary(?:\s[^>]*)?>(.*?)</summary>$`)
	summaryOpenLine   = regexp.MustCompile(`(?i)^<summary(?:\s[^>]*)?>$`)
)

var mdLinkText = strings.NewReplacer(`\`, `\\`, `[`, `\[`, `]`, `\]`)

// cellBreak marks a line break inside a table cell until the end, so the
// <br> pass never splits a table row.
const cellBreak = "\x01"

// mdLink renders [text](url); an empty text shows the url.
func mdLink(text, href string) string {
	text = strings.TrimSpace(htmlUnescape(tagPattern.ReplaceAllString(text, "")))
	if text == "" {
		text = href
	}
	return "[" + mdLinkText.Replace(text) + "](" + strings.ReplaceAll(href, " ", "%20") + ")"
}

// normalizeMCPMarkdown turns Notion-flavored Markdown into GFM. It is
// idempotent, so cached pages written by older versions can be cleaned again
// when they are read.
func normalizeMCPMarkdown(s string) string {
	s = strings.ReplaceAll(s, "\x00", "")
	s = strings.ReplaceAll(s, cellBreak, "")
	s = strings.ReplaceAll(s, "\r\n", "\n")
	s = flattenIndentation(s)
	var p protector
	s = p.protectCode(s)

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
		src := firstNonEmpty(a["source"], a["src"], a["url"], a["href"])
		caption := strings.TrimSpace(htmlUnescape(tagPattern.ReplaceAllString(sub[3], "")))
		if src == "" {
			return caption
		}
		if sub[1] == "image" {
			return "![" + mdLinkText.Replace(caption) + "](" + strings.ReplaceAll(src, " ", "%20") + ")"
		}
		return mdLink(firstNonEmpty(caption, a["title"], a["name"], a["filename"]), src)
	})
	s = spanTag.ReplaceAllString(s, "")
	s = inlineHTML(s, &p)
	s = attrSuffix.ReplaceAllString(s, "")

	s = tableBlock.ReplaceAllStringFunc(s, htmlTable)
	s = htmlLists(s)
	s = paraTag.ReplaceAllString(s, "\n")
	s = details(s)
	s = calloutBlock.ReplaceAllStringFunc(s, func(m string) string {
		sub := calloutBlock.FindStringSubmatch(m)
		lead := sub[1]
		icon := attrs(sub[3])["icon"]
		lines := strings.Split(strings.Trim(sub[4], "\n"), "\n")
		for i, l := range lines {
			lines[i] = strings.TrimPrefix(l, lead)
		}
		body := strings.TrimSpace(strings.Join(lines, "\n"))
		if icon != "" && !strings.HasPrefix(icon, "http") {
			if blockStart.MatchString(body) {
				// "💡 - item" would no longer be a list.
				body = icon + "\n\n" + body
			} else {
				body = icon + " " + body
			}
		}
		return indentLines(quoteLines(body), lead)
	})
	s = hardBreaks(s)
	s = hrLine.ReplaceAllString(s, "\n---\n")
	s = noiseLine.ReplaceAllString(s, "")
	s = selfClose.ReplaceAllString(s, "")
	s = separateThematicBreaks(s)
	s = blankRuns.ReplaceAllString(s, "\n\n")
	s = p.restore(strings.TrimSpace(s))
	return strings.ReplaceAll(s, cellBreak, "<br>")
}

// protector sets text aside behind \x00<n>\x00 tokens that no other pass
// matches, and restores it at the end.
type protector struct{ saved []string }

var stashToken = regexp.MustCompile("\x00([0-9]+)\x00")

func (p *protector) stash(s string) string {
	p.saved = append(p.saved, s)
	return "\x00" + strconv.Itoa(len(p.saved)-1) + "\x00"
}

func (p *protector) restore(s string) string {
	// Stashed text never holds tokens itself, but restore defensively.
	for range 3 {
		if !strings.Contains(s, "\x00") {
			break
		}
		s = stashToken.ReplaceAllStringFunc(s, func(m string) string {
			n, err := strconv.Atoi(m[1 : len(m)-1])
			if err != nil || n >= len(p.saved) {
				return ""
			}
			return p.saved[n]
		})
	}
	return s
}

// fenceStart reports the fence character and length opening a fenced code
// block (``` or ~~~, at least three), or 0.
func fenceStart(trimmed string) (byte, int) {
	if len(trimmed) < 3 || (trimmed[0] != '`' && trimmed[0] != '~') {
		return 0, 0
	}
	ch := trimmed[0]
	n := 0
	for n < len(trimmed) && trimmed[n] == ch {
		n++
	}
	if n < 3 || (ch == '`' && strings.Contains(trimmed[n:], "`")) {
		return 0, 0
	}
	return ch, n
}

// protectCode stashes every line of a fenced code block (fences included,
// with their indentation) and the inline code spans, $`math`$ and backslash
// escapes of every other line.
func (p *protector) protectCode(s string) string {
	lines := strings.Split(s, "\n")
	var fence byte
	fenceLen := 0
	for i, line := range lines {
		trimmed := strings.TrimLeft(line, " \t")
		// A fence inside a blockquote ("> ```") is a fence too.
		for strings.HasPrefix(trimmed, ">") {
			trimmed = strings.TrimLeft(trimmed[1:], " \t")
		}
		if fence != 0 {
			lines[i] = p.stash(line)
			n := 0
			for n < len(trimmed) && trimmed[n] == fence {
				n++
			}
			if n >= fenceLen && strings.TrimSpace(trimmed[n:]) == "" {
				fence = 0
			}
			continue
		}
		if ch, n := fenceStart(trimmed); n > 0 {
			fence, fenceLen = ch, n
			lines[i] = p.stash(line)
			continue
		}
		lines[i] = p.protectInline(line)
	}
	return strings.Join(lines, "\n")
}

func isASCIIPunct(c byte) bool {
	return c >= '!' && c <= '/' || c >= ':' && c <= '@' || c >= '[' && c <= '`' || c >= '{' && c <= '~'
}

func (p *protector) protectInline(line string) string {
	if !strings.ContainsAny(line, "`\\") {
		return line
	}
	out := make([]byte, 0, len(line))
	for i := 0; i < len(line); {
		c := line[i]
		if c == '\\' && i+1 < len(line) && isASCIIPunct(line[i+1]) {
			out = append(out, p.stash(line[i:i+2])...)
			i += 2
			continue
		}
		if c != '`' {
			out = append(out, c)
			i++
			continue
		}
		n := 0
		for i+n < len(line) && line[i+n] == '`' {
			n++
		}
		end := closingTicks(line, i+n, n)
		if end < 0 {
			out = append(out, line[i:i+n]...)
			i += n
			continue
		}
		// Notion writes inline math as $`E=mc^2`$.
		if n == 1 && len(out) > 0 && out[len(out)-1] == '$' && end+1 < len(line) && line[end+1] == '$' {
			out = append(out[:len(out)-1], p.stash("$"+line[i+1:end]+"$")...)
			i = end + 2
			continue
		}
		out = append(out, p.stash(line[i:end+n])...)
		i = end + n
	}
	return string(out)
}

// closingTicks finds the next run of exactly n backticks at or after from.
func closingTicks(line string, from, n int) int {
	for j := from; j < len(line); {
		if line[j] != '`' {
			j++
			continue
		}
		k := j
		for k < len(line) && line[k] == '`' {
			k++
		}
		if k-j == n {
			return j
		}
		j = k
	}
	return -1
}

// wrapInline wraps text in a Markdown emphasis marker; surrounding spaces
// stay outside it, and multi-line or empty text is left unwrapped.
func wrapInline(marker, inner string) string {
	core := strings.TrimSpace(inner)
	if core == "" || strings.Contains(core, "\n") || strings.HasPrefix(core, marker) && strings.HasSuffix(core, marker) {
		return inner
	}
	lead := inner[:len(inner)-len(strings.TrimLeft(inner, " "))]
	trail := inner[len(strings.TrimRight(inner, " ")):]
	return lead + marker + core + marker + trail
}

func inlineHTML(s string, p *protector) string {
	s = codeTag.ReplaceAllStringFunc(s, func(m string) string {
		code := htmlUnescape(codeTag.FindStringSubmatch(m)[1])
		if code == "" {
			return ""
		}
		tick := "`"
		for strings.Contains(code, tick) {
			tick += "`"
		}
		return p.stash(tick + code + tick)
	})
	for range 3 { // nested formatting (<b><i>…</i></b>)
		before := s
		s = plainTag.ReplaceAllString(s, "$2")
		s = strikeTag.ReplaceAllStringFunc(s, func(m string) string { return wrapInline("~~", strikeTag.FindStringSubmatch(m)[2]) })
		s = boldTag.ReplaceAllStringFunc(s, func(m string) string { return wrapInline("**", boldTag.FindStringSubmatch(m)[2]) })
		s = italicTag.ReplaceAllStringFunc(s, func(m string) string { return wrapInline("*", italicTag.FindStringSubmatch(m)[2]) })
		if s == before {
			break
		}
	}
	s = anchorTag.ReplaceAllStringFunc(s, func(m string) string {
		sub := anchorTag.FindStringSubmatch(m)
		if href := attrs(sub[1])["href"]; href != "" {
			return mdLink(sub[2], href)
		}
		return sub[2]
	})
	s = imgTag.ReplaceAllStringFunc(s, func(m string) string {
		a := attrs(imgTag.FindStringSubmatch(m)[1])
		if a["src"] == "" {
			return ""
		}
		return "![" + mdLinkText.Replace(a["alt"]) + "](" + strings.ReplaceAll(a["src"], " ", "%20") + ")"
	})
	// <equation> alone on its line is a block equation, otherwise inline.
	var b strings.Builder
	last := 0
	for _, loc := range equation.FindAllStringSubmatchIndex(s, -1) {
		expr := strings.TrimSpace(htmlUnescape(s[loc[2]:loc[3]]))
		lineStart := strings.LastIndexByte(s[:loc[0]], '\n') + 1
		lineEnd := len(s)
		if e := strings.IndexByte(s[loc[1]:], '\n'); e >= 0 {
			lineEnd = loc[1] + e
		}
		b.WriteString(s[last:loc[0]])
		switch {
		case expr == "":
		case strings.TrimSpace(s[lineStart:loc[0]]) == "" && strings.TrimSpace(s[loc[1]:lineEnd]) == "":
			b.WriteString(p.stash("$$\n" + expr + "\n$$"))
		default:
			b.WriteString(p.stash("$" + expr + "$"))
		}
		last = loc[1]
	}
	b.WriteString(s[last:])
	return b.String()
}

type tableCellSpec struct {
	text             string
	colspan, rowspan int
}

// htmlTable turns a Notion/HTML <table> into a GFM pipe table. The first row
// is the header (GFM requires one; Notion's REST tables are rendered the same
// way). Merged cells cannot be expressed in GFM: their text stays in the
// first cell and the cells they covered are left empty.
func htmlTable(m string) string {
	sub := tableBlock.FindStringSubmatch(m)
	lead, body := sub[1], sub[3]
	var rows [][]tableCellSpec
	for _, r := range tableRow.FindAllStringSubmatch(body, -1) {
		var cells []tableCellSpec
		for _, c := range tableCell.FindAllStringSubmatch(r[1], -1) {
			a := attrs(c[2])
			span := func(k string) int {
				if n, err := strconv.Atoi(a[k]); err == nil && n > 1 {
					return min(n, 64)
				}
				return 1
			}
			cells = append(cells, tableCellSpec{text: cellText(c[3]), colspan: span("colspan"), rowspan: span("rowspan")})
		}
		rows = append(rows, cells)
	}
	var grid [][]string
	pending := map[int]int{} // column -> rows still covered by a rowspan above
	width := 0
	for _, cells := range rows {
		var out []string
		ci := 0
		for col := 0; ci < len(cells) || pending[col] > 0; {
			if pending[col] > 0 {
				pending[col]--
				out = append(out, "")
				col++
				continue
			}
			c := cells[ci]
			ci++
			for k := range c.colspan {
				if k == 0 {
					out = append(out, c.text)
				} else {
					out = append(out, "")
				}
				if c.rowspan > 1 {
					pending[col+k] = c.rowspan - 1
				}
			}
			col += c.colspan
		}
		width = max(width, len(out))
		grid = append(grid, out)
	}
	if width == 0 {
		return ""
	}
	line := func(cells []string) string {
		for len(cells) < width {
			cells = append(cells, "")
		}
		return lead + "| " + strings.Join(cells, " | ") + " |"
	}
	out := make([]string, 0, len(grid)+1)
	for i, cells := range grid {
		out = append(out, line(cells))
		if i == 0 {
			sep := make([]string, width)
			for j := range sep {
				sep[j] = "---"
			}
			out = append(out, line(sep))
		}
	}
	return "\n" + strings.Join(out, "\n") + "\n"
}

var cellPipe = regexp.MustCompile(`(^|[^\\])\|`)

// cellText flattens a cell to one line: paragraphs and <br> become a cell
// break, other tags are dropped and pipes are escaped.
func cellText(s string) string {
	s = brTag.ReplaceAllString(s, "\n")
	s = paraTag.ReplaceAllString(s, "\n")
	s = anyTag.ReplaceAllString(s, "")
	var parts []string
	for _, l := range strings.Split(s, "\n") {
		if l = strings.TrimSpace(l); l != "" {
			parts = append(parts, l)
		}
	}
	s = strings.Join(parts, cellBreak)
	for cellPipe.MatchString(s) {
		s = cellPipe.ReplaceAllString(s, `$1\|`)
	}
	return s
}

// htmlLists rewrites <ul>/<ol>/<li> as Markdown lists; empty items (Notion
// leaves `<ul><li></li></ul>` for an empty bullet) disappear.
func htmlLists(s string) string {
	for {
		locs := listTag.FindAllStringSubmatchIndex(s, -1)
		start := -1
		for i, loc := range locs {
			if opening, name := s[loc[2]:loc[3]] == "", strings.ToLower(s[loc[4]:loc[5]]); opening && name != "li" {
				start = i
				break
			}
		}
		if start < 0 {
			return s
		}
		type level struct {
			ordered bool
			n       int
		}
		var stack []level
		var items []string
		var text strings.Builder
		flush := func() {
			t := strings.Join(strings.Fields(anyTag.ReplaceAllString(text.String(), " ")), " ")
			text.Reset()
			if t == "" || len(stack) == 0 {
				return
			}
			top := &stack[len(stack)-1]
			marker := "-"
			if top.ordered {
				top.n++
				marker = strconv.Itoa(top.n) + "."
			}
			items = append(items, strings.Repeat("\t", len(stack)-1)+marker+" "+t)
		}
		from, to := locs[start][0], len(s)
		prev := from
		for _, loc := range locs[start:] {
			text.WriteString(s[prev:loc[0]])
			prev = loc[1]
			closing, name := s[loc[2]:loc[3]] == "/", strings.ToLower(s[loc[4]:loc[5]])
			switch {
			case name == "li":
				flush()
			case !closing:
				flush()
				stack = append(stack, level{ordered: name == "ol"})
			default:
				flush()
				if len(stack) > 0 {
					stack = stack[:len(stack)-1]
				}
			}
			if len(stack) == 0 {
				to = loc[1]
				break
			}
		}
		if len(stack) > 0 {
			text.WriteString(s[prev:])
			flush()
		}
		repl := ""
		if len(items) > 0 {
			repl = "\n" + strings.Join(items, "\n") + "\n"
		}
		s = s[:from] + repl + s[to:]
	}
}

// details turns Notion toggles (<details><summary>Title</summary>…</details>)
// into a list item with the title in bold and the toggle's content nested
// under it, which reads (and edits) like the toggle without any HTML.
func details(s string) string {
	if !strings.Contains(strings.ToLower(s), "<details") && !strings.Contains(strings.ToLower(s), "<summary") {
		return s
	}
	// Put every <details>, <summary>…</summary> and </details> on its own
	// line, keeping the line's indentation on each piece.
	var lines []string
	for _, line := range strings.Split(s, "\n") {
		body := strings.TrimLeft(line, " \t")
		lead := line[:len(line)-len(body)]
		body = detailsSplitOpen.ReplaceAllString(body, "$1\n$2")
		body = summaryAfter.ReplaceAllString(body, "$1\n$2")
		body = detailsSplitClose.ReplaceAllString(body, "$1\n$2")
		for _, piece := range strings.Split(body, "\n") {
			lines = append(lines, lead+piece)
		}
	}
	out := make([]string, 0, len(lines))
	var stack []bool // whether each open toggle became a list item
	depth := func() string {
		n := 0
		for _, listed := range stack {
			if listed {
				n++
			}
		}
		return strings.Repeat("\t", n)
	}
	for i := 0; i < len(lines); i++ {
		line := lines[i]
		t := strings.TrimSpace(line)
		lead := line[:len(line)-len(strings.TrimLeft(line, " \t"))]
		switch {
		case detailsOpen.MatchString(t):
			j := i + 1
			for j < len(lines) && strings.TrimSpace(lines[j]) == "" {
				j++
			}
			title, ok := "", false
			if j < len(lines) {
				if m := summaryInline.FindStringSubmatch(strings.TrimSpace(lines[j])); m != nil {
					title, ok, i = m[1], true, j
				} else if summaryOpenLine.MatchString(strings.TrimSpace(lines[j])) {
					var parts []string
					k := j + 1
					for ; k < len(lines) && !strings.EqualFold(strings.TrimSpace(lines[k]), "</summary>"); k++ {
						parts = append(parts, strings.TrimSpace(lines[k]))
					}
					title, ok, i = strings.Join(parts, " "), true, k
				}
			}
			if ok && strings.TrimSpace(title) != "" {
				out = append(out, depth()+lead+"- "+boldTitle(title), "")
				stack = append(stack, true)
			} else {
				stack = append(stack, false)
			}
		case strings.EqualFold(t, "</details>"):
			if len(stack) > 0 {
				stack = stack[:len(stack)-1]
			}
			out = append(out, "")
		case summaryInline.MatchString(t):
			// A summary outside a toggle (meeting notes) is a bold line.
			out = append(out, depth()+lead+boldTitle(summaryInline.FindStringSubmatch(t)[1]))
		case summaryOpenLine.MatchString(t) || strings.EqualFold(t, "</summary>"):
		case t == "":
			out = append(out, "")
		default:
			out = append(out, depth()+line)
		}
	}
	return strings.Join(out, "\n")
}

// boldTitle renders a toggle or summary title in bold on one line; bold
// already inside it is merged into the whole.
func boldTitle(title string) string {
	title = strings.Join(strings.Fields(strings.ReplaceAll(title, "**", "")), " ")
	if title == "" {
		return ""
	}
	return "**" + title + "**"
}

// hardBreaks rewrites <br>: a hard line break inside a paragraph, a space in
// a heading, nothing at the end of a line.
func hardBreaks(s string) string {
	if !brTag.MatchString(s) {
		return s
	}
	lines := strings.Split(s, "\n")
	for i, l := range lines {
		if !brTag.MatchString(l) || tableRowLine.MatchString(l) {
			// A <br> in a pipe-table cell is the GFM way to break a cell.
			continue
		}
		if strings.HasPrefix(strings.TrimLeft(l, " \t"), "#") {
			lines[i] = strings.TrimSpace(brTag.ReplaceAllString(l, " "))
			continue
		}
		parts := brTag.Split(l, -1)
		for len(parts) > 1 && strings.TrimSpace(parts[len(parts)-1]) == "" {
			parts = parts[:len(parts)-1]
		}
		for j := range parts {
			if j < len(parts)-1 {
				parts[j] = strings.TrimRight(parts[j], " ") + "  "
			}
			if j > 0 {
				parts[j] = strings.TrimLeft(parts[j], " ")
			}
		}
		lines[i] = strings.Join(parts, "\n")
	}
	return strings.Join(lines, "\n")
}

// separateThematicBreaks puts a blank line before a `---` that follows text,
// which GFM would otherwise read as a Setext heading underline.
func separateThematicBreaks(s string) string {
	lines := strings.Split(s, "\n")
	out := make([]string, 0, len(lines))
	for i, l := range lines {
		if i > 0 && thematic.MatchString(l) && strings.TrimSpace(lines[i-1]) != "" {
			out = append(out, "")
		}
		out = append(out, l)
	}
	return strings.Join(out, "\n")
}

func quoteLines(s string) string {
	lines := strings.Split(s, "\n")
	for i, l := range lines {
		if strings.TrimSpace(l) == "" {
			lines[i] = ">"
		} else {
			lines[i] = "> " + l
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
		if strings.TrimSpace(body) == "" || emptyBlockLine.MatchString(body) {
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
		if m := fenceLine.FindStringSubmatch(strings.TrimLeft(body, " ")); m != nil {
			fence, fenceStrip = m[1], tabs-indent
		}
		if detailsOpen.MatchString(trimmed) || trimmed == "</details>" {
			body = trimmed
		}
		out = append(out, strings.Repeat("\t", indent)+body)
	}
	return strings.Join(out, "\n")
}
