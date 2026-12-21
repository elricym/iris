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

func TestHandlerBackupRoundTrip(t *testing.T) {
	p := filepath.Join(t.TempDir(), "nested", "backup.json")
	in := map[string]string{
		"net.daringfireball.markdown": "com.apple.dt.Xcode",
	}
	if err := saveHandlerBackup(p, in); err != nil {
		t.Fatalf("saveHandlerBackup: %v", err)
	}
	got := loadHandlerBackup(p)
	if len(got) != 1 || got["net.daringfireball.markdown"] != in["net.daringfireball.markdown"] {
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
		t.Logf("darwin status: isDefault=%v currentHandlerID=%q currentHandlerName=%q", st.IsDefault, st.CurrentHandlerID, st.CurrentHandlerName)
	}
}
