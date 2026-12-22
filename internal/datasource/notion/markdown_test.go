package notion

import (
	"context"
	"strings"
	"testing"
)

func TestNormalizeMCPMarkdown(t *testing.T) {
	in := strings.Join([]string{
		"Intro with <mention-page url=\"{{https://www.notion.so/" + nid(42) + "}}\">Roadmap &amp; plan</mention-page>, <mention-user url=\"user://1\">Ada</mention-user> and <mention-date start=\"2026-12-01\" end=\"2026-12-05\"/>.",
		"<empty-block/>",
		"<page url=\"https://app.notion.com/p/" + nid(7) + "?pvs=204\">Child [draft]</page>",
		"<database url=\"{{https://www.notion.so/" + nid(8) + "}}\" inline=\"false\">Tracker</database>",
		"## Heading {color=\"blue\"}",
		"<span color=\"red\">red text</span> stays",
		"<callout icon=\"💡\" color=\"gray_bg\">",
		"\tRemember this",
		"\tSecond line",
		"</callout>",
		"<columns>",
		"\t<column>",
		"\t\tLeft column text",
		"\t</column>",
		"\t<column>",
		"\t\tRight column text",
		"\t</column>",
		"</columns>",
		"- parent item",
		"\t- nested item",
		"\t\tdeep continuation",
		"Toggle paragraph {toggle=\"true\"}",
		"\tToggle child is not code",
		"<details>",
		"<summary>More</summary>",
		"\tHidden **text**",
		"</details>",
		"\t```go",
		"\tfunc main() {",
		"\t\tprintln(1)",
		"\t}",
		"\t```",
		"<image source=\"https://files.example/a.png\">Diagram</image>",
		"<file source=\"https://files.example/spec.pdf\"></file>",
		"<unknown url=\"x\" alt=\"embed\"/>",
	}, "\n")
	got := normalizeMCPMarkdown(in)
	for _, want := range []string{
		"[Roadmap & plan](https://www.notion.so/" + nid(42) + ")",
		"@Ada",
		"2026-12-01 → 2026-12-05",
		"[Child \\[draft\\]](https://app.notion.com/p/" + nid(7) + "?pvs=204)",
		"[Tracker](https://www.notion.so/" + nid(8) + ")",
		"## Heading\n",
		"red text stays",
		"> 💡 Remember this\n> Second line",
		"\nLeft column text\n",
		"\nRight column text\n",
		"- parent item\n\t- nested item\n\t\tdeep continuation",
		"Toggle paragraph\nToggle child is not code",
		"<summary>More</summary>\n\nHidden **text**\n\n</details>",
		"```go\nfunc main() {\n\tprintln(1)\n}\n```",
		"![Diagram](https://files.example/a.png)",
		"[https://files.example/spec.pdf](https://files.example/spec.pdf)",
	} {
		if !strings.Contains(got, want) {
			t.Errorf("missing %q in:\n%s", want, got)
		}
	}
	for _, bad := range []string{"<page", "<database", "<mention", "<span", "<columns", "<column>", "<callout", "<empty-block", "{color=", "{toggle=", "<unknown", "\n\n\n"} {
		if strings.Contains(got, bad) {
			t.Errorf("leftover %q in:\n%s", bad, got)
		}
	}
}

func TestFetchPageNormalizesMCPContent(t *testing.T) {
	f := newFakeNotion(t)
	f.defaultTools()
	id, child := nid(20), nid(21)
	f.tool(toolFetch, func(map[string]any) map[string]any {
		return fetchDoc(id, "Doc", "Text <mention-page url=\"https://www.notion.so/"+nid(9)+"\">Other</mention-page>\n<page url=\"https://www.notion.so/"+child+"\">Kid</page>")
	})
	store := newMemStore()
	f.connectedMCP(t, store)
	page, err := f.provider(t, store).FetchPage(context.Background(), id)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(page.Markdown, "<") || !strings.Contains(page.Markdown, "[Kid](https://www.notion.so/"+child+")") {
		t.Errorf("markdown = %q", page.Markdown)
	}
	if len(page.Children) != 1 || page.Children[0].ID != child || page.Children[0].ParentID != id {
		t.Errorf("children = %+v", page.Children)
	}
}

func rt(text string, ann map[string]any, href string) map[string]any {
	r := map[string]any{"type": "text", "plain_text": text, "annotations": ann}
	if href != "" {
		r["href"] = href
	}
	return r
}

func block(id, typ string, payload map[string]any, hasChildren bool) map[string]any {
	return map[string]any{"object": "block", "id": id, "type": typ, "has_children": hasChildren, typ: payload}
}

func text(s string) []any { return []any{rt(s, nil, "")} }

func TestRESTRenderPage(t *testing.T) {
	r := newRESTFake(t)
	r.tokens[tokenA] = "Acme"
	page, sub, list, toggle, table, kid, db := nid(1), nid(2), nid(3), nid(4), nid(5), nid(6), nid(7)
	r.pages[page] = "Spec"
	r.children[page] = []map[string]any{
		block(nid(100), "heading_1", map[string]any{"rich_text": text("Overview")}, false),
		block(nid(101), "paragraph", map[string]any{"rich_text": []any{
			rt("Plain ", nil, ""), rt("bold", map[string]any{"bold": true}, ""), rt(" and ", nil, ""),
			rt("code", map[string]any{"code": true}, ""), rt(" with ", nil, ""), rt("a link", nil, "/"+nid(9)),
			rt(" and *stars*", nil, ""),
		}}, false),
		block(list, "bulleted_list_item", map[string]any{"rich_text": text("First")}, true),
		block(nid(102), "bulleted_list_item", map[string]any{"rich_text": text("Second")}, false),
		block(nid(103), "numbered_list_item", map[string]any{"rich_text": text("One")}, false),
		block(nid(104), "numbered_list_item", map[string]any{"rich_text": text("Two")}, false),
		block(nid(105), "to_do", map[string]any{"rich_text": text("Done"), "checked": true}, false),
		block(toggle, "toggle", map[string]any{"rich_text": text("Details")}, true),
		block(nid(106), "callout", map[string]any{"rich_text": text("Heads up"), "icon": map[string]any{"type": "emoji", "emoji": "⚠️"}}, false),
		block(nid(107), "code", map[string]any{"rich_text": text("x := 1"), "language": "go"}, false),
		block(table, "table", map[string]any{"table_width": 2, "has_column_header": true}, true),
		block(nid(108), "divider", map[string]any{}, false),
		block(nid(109), "image", map[string]any{"type": "external", "external": map[string]any{"url": "https://img.example/x.png"}, "caption": text("Pic")}, false),
		childPage(kid, "Kid page"),
		childDB(dashedID(db), "Tasks"),
		block(sub, "column_list", map[string]any{}, true),
	}
	r.children[list] = []map[string]any{block(nid(110), "bulleted_list_item", map[string]any{"rich_text": text("Nested")}, false)}
	r.children[toggle] = []map[string]any{block(nid(111), "paragraph", map[string]any{"rich_text": text("Inside toggle")}, false)}
	r.children[table] = []map[string]any{
		block(nid(112), "table_row", map[string]any{"cells": []any{text("A"), text("B|C")}}, false),
		block(nid(113), "table_row", map[string]any{"cells": []any{text("1"), text("2")}}, false),
	}
	r.children[sub] = []map[string]any{block(nid(114), "column", map[string]any{}, true)}
	r.children[nid(114)] = []map[string]any{block(nid(115), "paragraph", map[string]any{"rich_text": text("In a column")}, false)}

	store := newMemStore()
	p := r.f.provider(t, store)
	if _, err := p.Connect(context.Background(), connectREST(tokenA)); err != nil {
		t.Fatal(err)
	}
	got, err := p.FetchPage(context.Background(), page)
	if err != nil {
		t.Fatal(err)
	}
	md := got.Markdown
	for _, want := range []string{
		"# Overview",
		"Plain **bold** and `code` with [a link](https://www.notion.so/" + nid(9) + ") and \\*stars\\*",
		"- First\n\n    - Nested\n- Second",
		"1. One\n2. Two",
		"- [x] Done",
		"<details>\n<summary>Details</summary>\n\nInside toggle\n\n</details>",
		"> ⚠️ Heads up",
		"```go\nx := 1\n```",
		"| A | B\\|C |\n| --- | --- |\n| 1 | 2 |",
		"---",
		"![Pic](https://img.example/x.png)",
		"[Kid page](https://www.notion.so/" + kid + ")",
		"[Tasks](https://www.notion.so/" + db + ")",
		"In a column",
	} {
		if !strings.Contains(md, want) {
			t.Errorf("missing %q in:\n%s", want, md)
		}
	}
	if len(got.Children) != 2 || got.Children[0].ID != kid || got.Children[1].Kind != kindDatabase {
		t.Errorf("children = %+v", got.Children)
	}
	if got.Truncated {
		t.Error("small page must not be truncated")
	}
}
