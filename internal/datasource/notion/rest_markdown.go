package notion

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"strings"
)

// The REST fallback has no Markdown export: a page is rendered from its block
// children. Work is bounded per page (requests, blocks, nesting); anything
// beyond the limits is reported as truncated rather than silently dropped.
const (
	restRenderMaxRequests = 60
	restRenderMaxBlocks   = 3000
	restRenderMaxDepth    = 6
)

type restRichText struct {
	Type        string  `json:"type"`
	PlainText   string  `json:"plain_text"`
	Href        *string `json:"href"`
	Annotations struct {
		Bold          bool `json:"bold"`
		Italic        bool `json:"italic"`
		Strikethrough bool `json:"strikethrough"`
		Code          bool `json:"code"`
	} `json:"annotations"`
	Equation *struct {
		Expression string `json:"expression"`
	} `json:"equation"`
}

type restFileRef struct {
	Type     string `json:"type"`
	External *struct {
		URL string `json:"url"`
	} `json:"external"`
	File *struct {
		URL string `json:"url"`
	} `json:"file"`
}

func (f restFileRef) url() string {
	switch {
	case f.External != nil && f.External.URL != "":
		return f.External.URL
	case f.File != nil:
		return f.File.URL
	}
	return ""
}

// restBlockContent is the type-specific payload of a block (block[type]).
type restBlockContent struct {
	RichText        []restRichText   `json:"rich_text"`
	Checked         bool             `json:"checked"`
	Language        string           `json:"language"`
	Caption         []restRichText   `json:"caption"`
	URL             string           `json:"url"`
	Expression      string           `json:"expression"`
	Name            string           `json:"name"`
	Title           string           `json:"title"`
	HasColumnHeader bool             `json:"has_column_header"`
	Cells           [][]restRichText `json:"cells"`
	PageID          string           `json:"page_id"`
	DatabaseID      string           `json:"database_id"`
	Icon            *struct {
		Type  string `json:"type"`
		Emoji string `json:"emoji"`
	} `json:"icon"`
	restFileRef
}

type restRenderBlock struct {
	restBlock
	content restBlockContent
}

func (b *restRenderBlock) UnmarshalJSON(data []byte) error {
	if err := json.Unmarshal(data, &b.restBlock); err != nil {
		return err
	}
	var all map[string]json.RawMessage
	if err := json.Unmarshal(data, &all); err != nil {
		return err
	}
	if raw, ok := all[b.Type]; ok && len(raw) > 0 && raw[0] == '{' {
		_ = json.Unmarshal(raw, &b.content)
	}
	return nil
}

type restRenderer struct {
	d         *restDriver
	requests  int
	blocks    int
	truncated bool
	children  []childRef
	seen      map[string]bool
}

// renderPage renders a page's blocks as Markdown and collects the child pages
// and databases it contains.
func (d *restDriver) renderPage(ctx context.Context, pageID string) (string, []childRef, bool, error) {
	r := &restRenderer{d: d, seen: map[string]bool{pageID: true}}
	md, err := r.render(ctx, pageID, 0, true)
	if err != nil {
		return "", nil, false, err
	}
	return strings.TrimSpace(blankRuns.ReplaceAllString(md, "\n\n")), r.children, r.truncated, nil
}

func (r *restRenderer) list(ctx context.Context, blockID string) ([]restRenderBlock, error) {
	var out []restRenderBlock
	cursor := ""
	for {
		if r.requests >= restRenderMaxRequests || r.blocks >= restRenderMaxBlocks {
			r.truncated = true
			return out, nil
		}
		r.requests++
		q := url.Values{"page_size": {"100"}}
		if cursor != "" {
			q.Set("start_cursor", cursor)
		}
		var res struct {
			Results    []restRenderBlock `json:"results"`
			HasMore    bool              `json:"has_more"`
			NextCursor string            `json:"next_cursor"`
		}
		if err := r.d.do(ctx, http.MethodGet, "/v1/blocks/"+dashedID(blockID)+"/children", q, nil, &res); err != nil {
			return nil, err
		}
		for _, b := range res.Results {
			if !b.InTrash && !b.Archived {
				out = append(out, b)
			}
		}
		r.blocks += len(res.Results)
		if !res.HasMore || res.NextCursor == "" {
			return out, nil
		}
		cursor = res.NextCursor
	}
}

func (r *restRenderer) addChild(ref childRef) {
	if ref.ID == "" || r.seen[ref.ID] {
		return
	}
	r.seen[ref.ID] = true
	r.children = append(r.children, ref)
}

// render returns the Markdown of blockID's children.
func (r *restRenderer) render(ctx context.Context, blockID string, depth int, root bool) (string, error) {
	blocks, err := r.list(ctx, blockID)
	if err != nil {
		if !root && errors.Is(err, ErrInaccessible) {
			r.truncated = true
			return "", nil
		}
		return "", err
	}
	var b strings.Builder
	prevList := ""
	number := 0
	for i := range blocks {
		blk := &blocks[i]
		listKind := ""
		switch blk.Type {
		case "bulleted_list_item", "to_do":
			listKind = "bullet"
		case "numbered_list_item":
			listKind = "number"
		}
		if listKind == "number" {
			if prevList == "number" {
				number++
			} else {
				number = 1
			}
		}
		// Consecutive items of one list stay together; everything else is
		// separated by a blank line.
		if b.Len() > 0 {
			if listKind != "" && listKind == prevList {
				b.WriteString("\n")
			} else {
				b.WriteString("\n\n")
			}
		}
		prevList = listKind
		text, err := r.block(ctx, blk, depth, number)
		if err != nil {
			return "", err
		}
		b.WriteString(text)
	}
	return b.String(), nil
}

// nested renders a block's children, or "" when it has none or nesting is
// too deep.
func (r *restRenderer) nested(ctx context.Context, blk *restRenderBlock, depth int) (string, error) {
	if !blk.HasChildren {
		return "", nil
	}
	if depth+1 > restRenderMaxDepth {
		r.truncated = true
		return "", nil
	}
	id, ok := NormalizeID(blk.ID)
	if !ok {
		return "", nil
	}
	return r.render(ctx, id, depth+1, false)
}

func indentLines(s, prefix string) string {
	lines := strings.Split(s, "\n")
	for i, l := range lines {
		if l != "" {
			lines[i] = prefix + l
		}
	}
	return strings.Join(lines, "\n")
}

func (r *restRenderer) block(ctx context.Context, blk *restRenderBlock, depth, number int) (string, error) {
	c := blk.content
	text := inlineMarkdown(c.RichText)
	id, _ := NormalizeID(blk.ID)
	withChildren := func(head string, indent string) (string, error) {
		kids, err := r.nested(ctx, blk, depth)
		if err != nil || kids == "" {
			return head, err
		}
		if indent == "" {
			return head + "\n\n" + kids, nil
		}
		return head + "\n\n" + indentLines(kids, indent), nil
	}
	switch blk.Type {
	case "paragraph":
		return withChildren(text, "")
	case "heading_1", "heading_2", "heading_3":
		return withChildren(strings.Repeat("#", int(blk.Type[len(blk.Type)-1]-'0'))+" "+text, "")
	case "bulleted_list_item":
		return withChildren("- "+text, "    ")
	case "numbered_list_item":
		return withChildren(strconv.Itoa(max(number, 1))+". "+text, "    ")
	case "to_do":
		box := "[ ] "
		if c.Checked {
			box = "[x] "
		}
		return withChildren("- "+box+text, "    ")
	case "toggle":
		kids, err := r.nested(ctx, blk, depth)
		if err != nil {
			return "", err
		}
		// A toggle is a list item: its title in bold, its content nested
		// under it (no <details> HTML in the reader or the editor).
		head := "- " + wrapInline("**", text)
		if strings.TrimSpace(text) == "" {
			head = "-"
		}
		if kids == "" {
			return head, nil
		}
		return head + "\n\n" + indentLines(kids, "    "), nil
	case "quote", "callout":
		body := text
		if blk.Type == "callout" && c.Icon != nil && c.Icon.Emoji != "" {
			body = c.Icon.Emoji + " " + body
		}
		kids, err := r.nested(ctx, blk, depth)
		if err != nil {
			return "", err
		}
		if kids != "" {
			body += "\n\n" + kids
		}
		return quoteLines(body), nil
	case "code":
		fence := "```"
		plain := plainText(c.RichText)
		for strings.Contains(plain, fence) {
			fence += "`"
		}
		return fence + strings.ToLower(strings.ReplaceAll(c.Language, " ", "-")) + "\n" + plain + "\n" + fence, nil
	case "divider":
		return "---", nil
	case "equation":
		return "$$\n" + c.Expression + "\n$$", nil
	case "image":
		if u := c.url(); u != "" {
			return "![" + mdLinkText.Replace(plainText(c.Caption)) + "](" + strings.ReplaceAll(u, " ", "%20") + ")", nil
		}
		return "", nil
	case "file", "pdf", "video", "audio":
		if u := c.url(); u != "" {
			return mdLink(firstNonEmpty(plainText(c.Caption), c.Name), u), nil
		}
		return "", nil
	case "bookmark", "embed", "link_preview":
		if u := notionHref(c.URL); u != "" {
			return mdLink(plainText(c.Caption), u), nil
		}
		return "", nil
	case "child_page":
		title := firstNonEmpty(strings.TrimSpace(c.Title), "Untitled")
		edited, label := parseTimeString(blk.LastEditedTime)
		r.addChild(childRef{ID: id, Kind: kindPage, Title: strings.TrimSpace(c.Title), URL: PageURL(id), EditedAt: edited, EditedLabel: label})
		return mdLink(title, PageURL(id)), nil
	case "child_database":
		title := firstNonEmpty(strings.TrimSpace(c.Title), "Untitled")
		r.addChild(childRef{ID: id, Kind: kindDatabase, Title: strings.TrimSpace(c.Title), URL: PageURL(id)})
		return mdLink(title, PageURL(id)), nil
	case "link_to_page":
		if target, ok := NormalizeID(firstNonEmpty(c.PageID, c.DatabaseID)); ok {
			return mdLink("", PageURL(target)), nil
		}
		return "", nil
	case "table":
		return r.table(ctx, blk)
	case "column_list", "column", "synced_block", "template", "tab":
		return r.nested(ctx, blk, depth)
	case "table_of_contents", "breadcrumb", "unsupported":
		return "", nil
	}
	if blk.HasChildren {
		// A block type Iris does not render: its children may still hold content.
		return r.nested(ctx, blk, depth)
	}
	return text, nil
}

func (r *restRenderer) table(ctx context.Context, blk *restRenderBlock) (string, error) {
	id, ok := NormalizeID(blk.ID)
	if !ok || !blk.HasChildren {
		return "", nil
	}
	rows, err := r.list(ctx, id)
	if err != nil {
		if errors.Is(err, ErrInaccessible) {
			r.truncated = true
			return "", nil
		}
		return "", err
	}
	width := 0
	for _, row := range rows {
		width = max(width, len(row.content.Cells))
	}
	if width == 0 {
		return "", nil
	}
	// A line break inside a cell (inlineMarkdown writes "  \n") stays a <br>.
	cell := strings.NewReplacer("|", `\|`, "  \n", "<br>", "\n", "<br>")
	line := func(cells []string) string {
		for len(cells) < width {
			cells = append(cells, "")
		}
		return "| " + strings.Join(cells, " | ") + " |"
	}
	var out []string
	for i, row := range rows {
		cells := make([]string, 0, width)
		for _, rt := range row.content.Cells {
			cells = append(cells, cell.Replace(inlineMarkdown(rt)))
		}
		out = append(out, line(cells))
		if i == 0 {
			sep := make([]string, width)
			for j := range sep {
				sep[j] = "---"
			}
			out = append(out, line(sep))
		}
	}
	return strings.Join(out, "\n"), nil
}

var mdEscaper = strings.NewReplacer(`\`, `\\`, "*", `\*`, "_", `\_`, "`", "\\`", "[", `\[`, "]", `\]`, "<", `\<`, ">", `\>`)

func plainText(rt []restRichText) string {
	var b strings.Builder
	for _, t := range rt {
		b.WriteString(t.PlainText)
	}
	return b.String()
}

// inlineMarkdown renders annotated rich text as inline Markdown. Emphasis markers
// hug the text: surrounding spaces move outside them.
func inlineMarkdown(rt []restRichText) string {
	var b strings.Builder
	for _, t := range rt {
		raw := t.PlainText
		if raw == "" {
			continue
		}
		lead := raw[:len(raw)-len(strings.TrimLeft(raw, " "))]
		trail := raw[len(strings.TrimRight(raw, " ")):]
		core := strings.TrimSpace(raw)
		if core == "" {
			b.WriteString(raw)
			continue
		}
		var s string
		switch {
		case t.Type == "equation" && t.Equation != nil:
			s = "$" + t.Equation.Expression + "$"
		case t.Annotations.Code:
			tick := "`"
			for strings.Contains(core, tick) {
				tick += "`"
			}
			s = tick + core + tick
		default:
			s = mdEscaper.Replace(core)
		}
		if t.Annotations.Bold {
			s = "**" + s + "**"
		}
		if t.Annotations.Italic {
			s = "*" + s + "*"
		}
		if t.Annotations.Strikethrough {
			s = "~~" + s + "~~"
		}
		if t.Href != nil {
			if href := notionHref(*t.Href); href != "" {
				s = "[" + s + "](" + strings.ReplaceAll(href, " ", "%20") + ")"
			}
		}
		b.WriteString(lead + s + trail)
	}
	return strings.ReplaceAll(b.String(), "\n", "  \n")
}
