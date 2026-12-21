package fileassoc

import (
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
		// Verify we actually queried CoreServices and resolved a handler name if one exists.
		if st.CurrentHandlerID != "" && st.CurrentHandlerName == "" {
			t.Fatalf("expected CurrentHandlerName when CurrentHandlerID=%q", st.CurrentHandlerID)
		}
		t.Logf("darwin status: currentHandlerID=%q currentHandlerName=%q", st.CurrentHandlerID, st.CurrentHandlerName)
	}
}
