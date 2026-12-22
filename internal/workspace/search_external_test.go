package workspace

import (
	"strings"
	"testing"
	"unicode/utf8"
)

func notionDoc(id, title, dir, text string) ExternalDoc {
	d := ExternalDoc{Source: "notion", ID: id, Name: title, Dir: dir}
	if text != "" {
		d.Load = func() (string, bool) { return text, true }
	}
	return d
}

func externalFixture() []ExternalDoc {
	return []ExternalDoc{
		notionDoc("p1", "Roadmap 2027", "Product", "# Roadmap 2027\n\nShip the OAuth token rotation.\n"),
		notionDoc("p2", "季度规划", "Product/计划", "# 季度规划\n\n"+strings.Repeat("背景说明很长的一段中文内容，", 8)+"富文本协作评审放在第二季度。\n"),
		// Mounted but never read: only its title and breadcrumb are searchable.
		notionDoc("p3", "Onboarding checklist", "Handbook", ""),
		// No source or no title: never a candidate.
		{ID: "x", Name: "Roadmap orphan"},
		{Source: "notion", ID: "y", Name: "  "},
	}
}

func findHit(hits []SearchHit, source, path string) (SearchHit, bool) {
	for _, h := range hits {
		if h.Source == source && h.Path == path {
			return h, true
		}
	}
	return SearchHit{}, false
}

func TestSearchAllRanksExternalDocsWithLocalFiles(t *testing.T) {
	mgr, root := setupSearchFixture(t)
	docs := externalFixture()

	// Title hit: same fuzzy tier, rune-aligned highlight on the title and breadcrumb path.
	hits, err := mgr.SearchAll(root, docs, "roadmap")
	if err != nil {
		t.Fatal(err)
	}
	h, ok := findHit(hits, "notion", "Product/Roadmap 2027")
	if !ok || h.MatchKind != "file" || h.SourceID != "p1" || h.Name != "Roadmap 2027" {
		t.Fatalf("notion title hit missing or wrong: %+v (all %+v)", h, hits)
	}
	if got := extractHighlighted(h.Name, h.NameMatches); !strings.EqualFold(got, "roadmap") {
		t.Errorf("title highlight = %q", got)
	}
	for _, x := range hits {
		if x.Name == "Roadmap orphan" {
			t.Error("a document without a source must be ignored")
		}
	}

	// Breadcrumb tokens combine with the title, like folder + file name.
	hits, _ = mgr.SearchAll(root, docs, "handbook onboard")
	if h, ok := findHit(hits, "notion", "Handbook/Onboarding checklist"); !ok || h.MatchKind != "file" {
		t.Fatalf("breadcrumb + title query: %+v", hits)
	} else if got := extractHighlighted(h.Path, h.PathMatches); got != "HandbookOnboard" {
		t.Errorf("path highlight = %q", got)
	}

	// Content hit in cached text, mixed with local content hits and ranked by the same score.
	hits, _ = mgr.SearchAll(root, docs, "token")
	nh, ok := findHit(hits, "notion", "Product/Roadmap 2027")
	if !ok || nh.MatchKind != "content" || nh.Line != 3 || !strings.Contains(nh.Snippet, "OAuth token rotation") {
		t.Fatalf("notion content hit = %+v (all %+v)", nh, hits)
	}
	if got := extractHighlighted(nh.Snippet, nh.SnippetMatches); got != "token" {
		t.Errorf("snippet highlight = %q", got)
	}
	if _, ok := findHit(hits, "", "docs/api/auth.md"); !ok {
		t.Errorf("local content hit lost next to Notion: %+v", hits)
	}

	// Chinese content deep in a long line: rune-safe snippet and ranges.
	hits, _ = mgr.SearchAll(root, docs, "富文本协作")
	ch, ok := findHit(hits, "notion", "Product/计划/季度规划")
	if !ok || !utf8.ValidString(ch.Snippet) || !strings.HasPrefix(ch.Snippet, "…") {
		t.Fatalf("chinese content hit = %+v", ch)
	}
	if got := extractHighlighted(ch.Snippet, ch.SnippetMatches); got != "富文本协作" {
		t.Errorf("chinese highlight = %q", got)
	}
}

func TestSearchAllWithoutWorkspaceOrDocs(t *testing.T) {
	mgr, root := setupSearchFixture(t)
	docs := externalFixture()

	// No local folder: only Notion.
	hits, err := mgr.SearchAll("", docs, "规划")
	if err != nil {
		t.Fatal(err)
	}
	if len(hits) == 0 {
		t.Fatal("no hits without a local folder")
	}
	for _, h := range hits {
		if h.Source != "notion" {
			t.Errorf("local hit without a folder: %+v", h)
		}
	}

	// No docs: identical to the local search.
	local, _ := mgr.SearchFiles(root, "规划")
	mixed, _ := mgr.SearchAll(root, nil, "规划")
	if len(local) != len(mixed) {
		t.Fatalf("SearchAll without docs differs: %d vs %d", len(local), len(mixed))
	}
	for i := range local {
		if local[i].Path != mixed[i].Path || local[i].Line != mixed[i].Line || mixed[i].Source != "" {
			t.Errorf("hit %d: %+v vs %+v", i, local[i], mixed[i])
		}
	}

	// Empty query: local files first, then the mounted pages (in tree order).
	hits, _ = mgr.SearchAll(root, docs, "")
	var order []string
	for _, h := range hits {
		if h.Source == "notion" {
			order = append(order, h.SourceID)
		}
	}
	if strings.Join(order, ",") != "p1,p2,p3" || hits[0].Source != "" {
		t.Errorf("empty query order = %v (first %+v)", order, hits[0])
	}

	// A huge external corpus never pushes out every local file in the empty listing.
	many := make([]ExternalDoc, 200)
	for i := range many {
		many[i] = notionDoc("id", "Page", "", "")
	}
	hits, _ = mgr.SearchAll(root, many, "")
	localCount := 0
	for _, h := range hits {
		if h.Source == "" {
			localCount++
		}
	}
	if len(hits) > maxEmptyHits || localCount == 0 {
		t.Errorf("empty listing: %d hits, %d local", len(hits), localCount)
	}
}

func TestSearchAllContentScanBudgetIsPerSource(t *testing.T) {
	mgr, _ := setupSearchFixture(t)
	// More external documents than one scan budget: those beyond it are skipped,
	// but a local folder would still be scanned on its own budget.
	docs := make([]ExternalDoc, 0, maxContentScan+5)
	for i := 0; i < maxContentScan+5; i++ {
		docs = append(docs, notionDoc("n", "Page", "", "plain text"))
	}
	docs = append(docs, notionDoc("last", "Last", "", "needle here"))
	hits, _ := mgr.SearchAll("", docs, "needle")
	for _, h := range hits {
		if h.SourceID == "last" {
			t.Error("the scan budget must cap a source")
		}
	}
	// Oversized cached text is skipped like oversized files.
	big := notionDoc("big", "Big", "", strings.Repeat("x", maxContentSize)+"needle")
	if hits, _ := mgr.SearchAll("", []ExternalDoc{big}, "needle"); len(hits) != 0 {
		t.Errorf("oversized text searched: %+v", hits)
	}
}
