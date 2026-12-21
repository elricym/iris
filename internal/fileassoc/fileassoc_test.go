package fileassoc

import (
	"path/filepath"
	"runtime"
	"testing"
)

func TestAppDisplayNameFromPath(t *testing.T) {
	cases := []struct {
		path     string
		fallback string
		want     string
	}{
		{"/Applications/Xcode.app", "com.apple.dt.Xcode", "Xcode"},
		{"/Applications/Iris.app/", "com.iris.app", "Iris"},
		{"/System/Applications/TextEdit.app", "com.apple.TextEdit", "TextEdit"},
		{"", "com.example.App", "com.example.App"},
	}
	for _, tc := range cases {
		if got := appDisplayNameFromPath(tc.path, tc.fallback); got != tc.want {
			t.Errorf("appDisplayNameFromPath(%q, %q) = %q, want %q", tc.path, tc.fallback, got, tc.want)
		}
	}
}

func TestIsPackagedAppBundle(t *testing.T) {
	if !isPackagedAppBundle("com.iris.app", "/Applications/Iris.app") {
		t.Fatal("expected packaged .app bundle to be eligible")
	}
	if isPackagedAppBundle("", "/Applications/Iris.app") {
		t.Fatal("expected empty bundle ID to be ineligible")
	}
	if isPackagedAppBundle("com.iris.app", "/tmp/go-build/iris") {
		t.Fatal("expected non-.app path to be ineligible")
	}
}

func TestDedupeUTIs(t *testing.T) {
	got := dedupeUTIs([]string{
		"net.daringfireball.markdown",
		"NET.DARINGFIREBALL.MARKDOWN",
		"",
		"  public.markdown ",
		"dyn.ah62d4rv4ge8043dts71a",
	})
	want := []string{"net.daringfireball.markdown", "public.markdown", "dyn.ah62d4rv4ge8043dts71a"}
	if len(got) != len(want) {
		t.Fatalf("len(got) = %d, want %d (%v)", len(got), len(want), got)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("got[%d] = %q, want %q", i, got[i], want[i])
		}
	}
}

func TestSummarizeHandlerNames(t *testing.T) {
	cases := []struct {
		in   []string
		want string
	}{
		{nil, ""},
		{[]string{"Cursor", "Cursor"}, "Cursor"},
		{[]string{"Cursor", "Xcode"}, "Cursor、Xcode"},
		{[]string{"Cursor", "Xcode", "Warp"}, "Cursor、Xcode 等"},
	}
	for _, tc := range cases {
		if got := summarizeHandlerNames(tc.in); got != tc.want {
			t.Errorf("summarizeHandlerNames(%v) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestSelectGroupSpecs(t *testing.T) {
	if got := selectGroupSpecs(nil); len(got) != len(RecommendedGroups) {
		t.Fatalf("selectGroupSpecs(nil) len = %d, want %d", len(got), len(RecommendedGroups))
	}
	got := selectGroupSpecs([]string{"markdown", "table"})
	if len(got) != 2 || got[0].ID != GroupMarkdown || got[1].ID != GroupTable {
		t.Fatalf("selectGroupSpecs([markdown, table]) = %+v", got)
	}
}

func TestHandlerBackupRoundTrip(t *testing.T) {
	p := filepath.Join(t.TempDir(), "nested", "backup.json")
	in := map[string]string{
		"net.daringfireball.markdown": "com.apple.dt.Xcode",
		"public.json":                 "com.todesktop.230313mzl4w4u92",
	}
	if err := saveHandlerBackup(p, in); err != nil {
		t.Fatalf("saveHandlerBackup: %v", err)
	}
	got := loadHandlerBackup(p)
	if len(got) != 2 || got["public.json"] != in["public.json"] || got["net.daringfireball.markdown"] != in["net.daringfireball.markdown"] {
		t.Fatalf("loadHandlerBackup = %+v, want %+v", got, in)
	}
}

func TestGetMarkdownDefaultStatusReadOnly(t *testing.T) {
	st := GetMarkdownDefaultStatus()
	if runtime.GOOS == "darwin" {
		if !st.Supported {
			t.Fatalf("expected Supported=true on darwin, got %+v", st)
		}
		// Under `go test`, the binary is not packaged as a .app bundle.
		if st.CanSet {
			t.Fatalf("expected CanSet=false under go test binary, got %+v", st)
		}
		if st.Reason == "" {
			t.Fatalf("expected non-empty Reason when CanSet=false, got %+v", st)
		}
		if len(st.Groups) != len(RecommendedGroups) {
			t.Fatalf("len(st.Groups) = %d, want %d", len(st.Groups), len(RecommendedGroups))
		}
		for _, g := range st.Groups {
			t.Logf("group %s (%s): %d/%d default, current=%q", g.ID, g.Label, g.DefaultCount, g.TotalCount, g.CurrentHandlerName)
		}
	}
}
