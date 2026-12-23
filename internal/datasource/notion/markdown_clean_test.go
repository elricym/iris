package notion

import (
	"strings"
	"testing"
)

func assertMarkdown(t *testing.T, got string, want, bad []string) {
	t.Helper()
	for _, w := range want {
		if !strings.Contains(got, w) {
			t.Errorf("missing %q in:\n%s", w, got)
		}
	}
	for _, b := range bad {
		if strings.Contains(got, b) {
			t.Errorf("leftover %q in:\n%s", b, got)
		}
	}
}

func TestNormalizeHTMLTableToGFM(t *testing.T) {
	in := strings.Join([]string{
		"Before",
		`<table fit-page-width="true" header-row="true" header-column="false">`,
		"\t<colgroup>",
		"\t\t<col color=\"gray\">",
		"\t\t<col>",
		"\t</colgroup>",
		"\t<thead>",
		"\t<tr color=\"blue_bg\">",
		"\t\t<th>Name</th>",
		"\t\t<th>Notes</th>",
		"\t</tr>",
		"\t</thead>",
		"\t<tbody>",
		"\t<tr>",
		"\t\t<td><u>Ada</u> <mention-user url=\"user://1\">Lovelace</mention-user></td>",
		"\t\t<td>line one<br>line two<br/>a|b</td>",
		"\t</tr>",
		"\t<tr>",
		"\t\t<td>",
		"\t\t\tmulti",
		"\t\t\tline",
		"\t\t</td>",
		"\t\t<td></td>",
		"\t</tr>",
		"\t</tbody>",
		"</table>",
		"After",
	}, "\n")
	got := normalizeMCPMarkdown(in)
	assertMarkdown(t, got, []string{
		"Before\n\n| Name | Notes |\n| --- | --- |\n| Ada @Lovelace | line one<br>line two<br>a\\|b |\n| multi<br>line |  |\n\nAfter",
	}, []string{"<table", "<tr", "<td", "<th", "<colgroup", "<col", "<thead", "<tbody", "<u>", "header-row"})
}

func TestNormalizeTableMergedCellsDegradeCleanly(t *testing.T) {
	in := `<table header-row="false"><tr><td colspan="2">Wide</td><td rowspan="2">Tall</td></tr><tr><td>a</td><td>b</td></tr></table>`
	got := normalizeMCPMarkdown(in)
	want := "| Wide |  | Tall |\n| --- | --- | --- |\n| a | b |  |"
	if got != want {
		t.Errorf("got:\n%s\nwant:\n%s", got, want)
	}
}

func TestNormalizeTogglesBecomeLists(t *testing.T) {
	in := strings.Join([]string{
		"- item",
		"\t<details>",
		"\t<summary>Nested <b>toggle</b></summary>",
		"\t\tInner text",
		"\t\t<details><summary>Deeper</summary>Deep text</details>",
		"\t</details>",
		"<details>",
		"<summary>",
		"Multi-line",
		"summary",
		"</summary>",
		"\tBody",
		"</details>",
		"<details>",
		"\tNo summary body",
		"</details>",
		"<summary>Meeting summary</summary>",
	}, "\n")
	got := normalizeMCPMarkdown(in)
	assertMarkdown(t, got, []string{
		"- item\n\t- **Nested toggle**\n\n\t\tInner text",
		"\t\t- **Deeper**\n\n\t\t\tDeep text",
		"- **Multi-line summary**\n\n\tBody",
		"\nNo summary body\n",
		"**Meeting summary**",
	}, []string{"<details", "</details", "<summary", "</summary", "<b>"})
}

func TestNormalizeInlineNotionAndHTMLTags(t *testing.T) {
	in := strings.Join([]string{
		`Plain <u>under</u>, <underline color="red">line</underline>, <mark color="yellow">hi</mark>, <s>gone</s>, <del>old</del>, <strong>bold</strong>, <em>it</em>, <code>a<b</code>.`,
		`See <a href="https://example.com/x">the site</a> and <img src="https://img.example/p.png" alt="pic"/>.`,
		`Energy <equation>E=mc^2</equation> and $` + "`" + `a+b` + "`" + `$ inline.`,
		`<equation>\int_0^1 x\,dx</equation>`,
		`first<br>second<br/>`,
		`## Heading<br>tail {color="blue"}`,
		`<bookmark url="https://example.com/b">Example</bookmark>`,
		`<embed source="https://example.com/e"/>`,
		`<link_preview url="https://github.com/a/b"></link_preview>`,
		`Paragraph {toggle=true color="gray_bg"}`,
		`<aside icon="🔥">Aside callout</aside>`,
		`<callout icon="💡">`,
		"\t- nested in callout",
		"\t\t- deeper",
		`</callout>`,
		`Self closing <toc/> noise <column-break />.`,
		`<ul>`,
		`<li></li>`,
		`</ul>`,
		`<ol><li>one</li><li>two<ul><li>sub</li></ul></li></ol>`,
		`<p />`,
		`<p>para</p>`,
		`Text right before`,
		`---`,
		`<hr/>`,
		`<meeting-notes>`,
		"\t<transcript>",
		"\t\tSpoken words",
		"\t</transcript>",
		`</meeting-notes>`,
	}, "\n")
	got := normalizeMCPMarkdown(in)
	assertMarkdown(t, got, []string{
		"Plain under, line, hi, ~~gone~~, ~~old~~, **bold**, *it*, `a<b`.",
		"[the site](https://example.com/x) and ![pic](https://img.example/p.png).",
		"Energy $E=mc^2$ and $a+b$ inline.",
		"$$\n\\int_0^1 x\\,dx\n$$",
		"first  \nsecond\n",
		"## Heading tail\n",
		"[Example](https://example.com/b)",
		"[https://example.com/e](https://example.com/e)",
		"[https://github.com/a/b](https://github.com/a/b)",
		"Paragraph\n",
		"> 🔥 Aside callout",
		"> 💡\n>\n> - nested in callout\n> \t- deeper",
		"Self closing  noise .",
		"1. one\n2. two\n\t- sub",
		"para",
		"Text right before\n\n---",
		"Spoken words",
	}, []string{"<u>", "<underline", "<mark", "<s>", "<del>", "<strong>", "<em>", "<code>", "<a ", "<img", "<equation", "<br", "<bookmark", "<embed", "<link_preview", "{toggle", "{color", "<aside", "<callout", "<toc", "<column-break", "<ul", "<ol", "<li", "<p", "<hr", "<meeting-notes", "<transcript", "\n\n\n"})
}

func TestNormalizeNeverTouchesCode(t *testing.T) {
	fenced := strings.Join([]string{
		"```html",
		`<table header-row="true"><tr><td>x</td></tr></table>`,
		`<details><summary>s</summary></details>`,
		`<u>u</u><br>`,
		`value {color="red"}`,
		"",
		"",
		"",
		`<empty-block/>`,
		"---",
		"```",
	}, "\n")
	tilde := strings.Join([]string{
		"~~~",
		"<callout>keep</callout>",
		"<p />",
		"~~~",
	}, "\n")
	in := strings.Join([]string{
		"Intro <u>x</u> and `<u>inline</u> <br>` and ``a ` <b>b</b>`` and \\<u\\>escaped\\</u\\>.",
		fenced,
		tilde,
		"> ```",
		"> <span>quoted code</span>",
		"> ```",
	}, "\n")
	got := normalizeMCPMarkdown(in)
	assertMarkdown(t, got, []string{
		"Intro x and `<u>inline</u> <br>` and ``a ` <b>b</b>`` and \\<u\\>escaped\\</u\\>.",
		fenced,
		tilde,
		"> ```\n> <span>quoted code</span>\n> ```",
	}, nil)
}

func TestNormalizeIsIdempotent(t *testing.T) {
	in := strings.Join([]string{
		"# Title",
		`<table header-row="true"><tr><td>A</td><td>B</td></tr><tr><td>1<br>2</td><td>x</td></tr></table>`,
		"<details>",
		"<summary>Toggle</summary>",
		"\tBody first<br>second",
		"</details>",
		"Para",
		"---",
		"- list",
		"\t- nested",
		"```go",
		"\tfunc() {}",
		"```",
		"Energy $`E`$",
		`<callout icon="💡">Note</callout>`,
	}, "\n")
	once := normalizeMCPMarkdown(in)
	if twice := normalizeMCPMarkdown(once); twice != once {
		t.Errorf("not idempotent:\nonce:\n%s\ntwice:\n%s", once, twice)
	}
	if !strings.Contains(once, "| 1<br>2 | x |") {
		t.Errorf("table cell break lost:\n%s", once)
	}
}

// The shape found in real cached pages: empty bullets and empty paragraphs
// that Notion leaves behind.
func TestPageMarkdownCleansCachedLeftovers(t *testing.T) {
	cached := "# Page\n\n## Section\n\n<ul>\n<li></li>\n</ul>\n\n<p />\n\n## Links\n\n[Doc](https://example.com)\n\n<p />\n"
	got := pageMarkdown("Page", cached)
	want := "# Page\n\n## Section\n\n## Links\n\n[Doc](https://example.com)\n"
	if got != want {
		t.Errorf("got:\n%q\nwant:\n%q", got, want)
	}
}
