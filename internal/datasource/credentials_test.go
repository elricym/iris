package datasource

import (
	"bytes"
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"iris/internal/mcpclient"
)

// realisticSecrets covers the payloads that break /usr/bin/security: >4 KB
// (the `security -i` buffer), Unicode, and binary with NUL / non-printables
// (which `find-generic-password -w` prints as unmarked hex).
func realisticSecrets(t *testing.T) map[string][]byte {
	t.Helper()
	bin := make([]byte, 6000)
	if _, err := rand.Read(bin); err != nil {
		t.Fatal(err)
	}
	bin[0], bin[1], bin[len(bin)-1] = 0, '\n', 0
	grant := fmt.Sprintf(`{"access_token":"%s","refresh_token":"%s","client_id":"dcr-客户端-🔐"}`,
		strings.Repeat("eyJhbGciOiJSUzI1NiJ9.", 300), strings.Repeat("r", 2048))
	return map[string][]byte{
		"ascii":        []byte("ntn_simple-token"),
		"unicode":      []byte("令牌 ✓ ünïcödé 🔐 ‮ rtl \u0000 nul"),
		"grant>4KB":    []byte(grant),
		"binary6KB":    bin,
		"large256KB":   bytes.Repeat([]byte("页"), 256<<10/3),
		"empty-secret": {},
	}
}

func testKey(name string) CredentialKey {
	return CredentialKey{Service: "iris.datasource.test", Account: "profile-" + name}
}

func newTestFileStore(t *testing.T) (CredentialStore, string) {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "iris-home", "credentials")
	s, err := OpenCredentialStore(StoreOptions{Backend: BackendFile, AllowPlaintextFile: true, FileDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	return s, dir
}

func TestFileStoreRoundTripRealisticPayloads(t *testing.T) {
	s, dir := newTestFileStore(t)
	for name, secret := range realisticSecrets(t) {
		k := testKey(name)
		if err := s.Set(k, secret); err != nil {
			t.Fatalf("%s: Set: %v", name, err)
		}
		got, err := s.Get(k)
		if err != nil || !bytes.Equal(got, secret) {
			t.Fatalf("%s: round trip mismatch (%d vs %d bytes): %v", name, len(got), len(secret), err)
		}
	}
	// Replace, then delete idempotently.
	k := testKey("ascii")
	if err := s.Set(k, []byte("rotated")); err != nil {
		t.Fatal(err)
	}
	if got, _ := s.Get(k); string(got) != "rotated" {
		t.Fatalf("after replace = %q", got)
	}
	if err := s.Delete(k); err != nil {
		t.Fatal(err)
	}
	if err := s.Delete(k); err != nil {
		t.Fatalf("second delete: %v", err)
	}
	if _, err := s.Get(k); !errors.Is(err, ErrCredentialNotFound) {
		t.Fatalf("Get after delete = %v", err)
	}
	entries, _ := os.ReadDir(dir)
	for _, e := range entries {
		if strings.HasSuffix(e.Name(), ".tmp") {
			t.Fatalf("temp file left behind: %s", e.Name())
		}
	}
}

func TestFileStorePermissions(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX permissions")
	}
	base := filepath.Join(t.TempDir(), "dot-iris")
	// ~/.iris is created 0755 by the workspace manager.
	if err := os.MkdirAll(base, 0o755); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(base, "credentials")
	if err := os.Mkdir(dir, 0o755); err != nil { // pre-existing, too open
		t.Fatal(err)
	}
	s, err := NewFileCredentialStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	if fi, _ := os.Stat(dir); fi.Mode().Perm() != 0o700 {
		t.Fatalf("dir mode = %v, want 0700", fi.Mode().Perm())
	}
	k := testKey("perm")
	if err := s.Set(k, []byte("secret")); err != nil {
		t.Fatal(err)
	}
	p := s.(*fileStore).path(k)
	if fi, _ := os.Stat(p); fi.Mode().Perm() != 0o600 {
		t.Fatalf("file mode = %v, want 0600", fi.Mode().Perm())
	}
	if strings.Contains(filepath.Base(p), "perm") {
		t.Fatal("file name leaks the account name")
	}

	// A file that became group/world readable is refused, not silently used.
	if err := os.Chmod(p, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Get(k); !errors.Is(err, ErrInsecureCredentialPath) {
		t.Fatalf("Get on 0644 file = %v", err)
	}
	// Set replaces it with a fresh 0600 file.
	if err := s.Set(k, []byte("secret2")); err != nil {
		t.Fatal(err)
	}
	if got, err := s.Get(k); err != nil || string(got) != "secret2" {
		t.Fatalf("after re-set = %q, %v", got, err)
	}
}

func TestFileStoreRejectsSymlinks(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlinks need privileges on Windows")
	}
	root := t.TempDir()
	real := filepath.Join(root, "real")
	if err := os.Mkdir(real, 0o700); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(root, "link")
	if err := os.Symlink(real, link); err != nil {
		t.Fatal(err)
	}
	if _, err := NewFileCredentialStore(link); !errors.Is(err, ErrInsecureCredentialPath) {
		t.Fatalf("symlinked dir err = %v", err)
	}

	s, err := NewFileCredentialStore(real)
	if err != nil {
		t.Fatal(err)
	}
	k := testKey("sym")
	target := filepath.Join(root, "elsewhere.json")
	if err := os.WriteFile(target, []byte(`{"version":1}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, s.(*fileStore).path(k)); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Get(k); !errors.Is(err, ErrInsecureCredentialPath) {
		t.Fatalf("symlinked file err = %v", err)
	}
	// Set replaces the link itself and never writes through it.
	if err := s.Set(k, []byte("x")); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(target); string(b) != `{"version":1}` {
		t.Fatal("write followed the symlink")
	}
}

func TestFileStoreRefusesGitWorkTree(t *testing.T) {
	repo := t.TempDir()
	if err := os.Mkdir(filepath.Join(repo, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := NewFileCredentialStore(filepath.Join(repo, "notes", ".iris", "credentials")); !errors.Is(err, ErrInsecureCredentialPath) {
		t.Fatalf("err = %v", err)
	}
	// Git worktrees use a .git file.
	wt := t.TempDir()
	if err := os.WriteFile(filepath.Join(wt, ".git"), []byte("gitdir: /x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := NewFileCredentialStore(filepath.Join(wt, "creds")); !errors.Is(err, ErrInsecureCredentialPath) {
		t.Fatalf("worktree err = %v", err)
	}
}

func TestFileStoreDetectsTamperedRecord(t *testing.T) {
	s, _ := newTestFileStore(t)
	a, b := testKey("a"), testKey("b")
	if err := s.Set(a, []byte("secret-a")); err != nil {
		t.Fatal(err)
	}
	fs := s.(*fileStore)
	data, _ := os.ReadFile(fs.path(a))
	if err := os.WriteFile(fs.path(b), data, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Get(b); err == nil {
		t.Fatal("record copied from another key was accepted")
	}
}

func TestFileStoreConcurrentWriters(t *testing.T) {
	s, _ := newTestFileStore(t)
	k := testKey("race")
	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_ = s.Set(k, []byte("value-"+strconv.Itoa(i)))
			if v, err := s.Get(k); err != nil || !strings.HasPrefix(string(v), "value-") {
				t.Errorf("torn read %q %v", v, err)
			}
		}(i)
	}
	wg.Wait()
}

func TestStoreSelectionNeverSilentlyDowngrades(t *testing.T) {
	if _, err := OpenCredentialStore(StoreOptions{Backend: BackendFile, FileDir: t.TempDir()}); !errors.Is(err, ErrPlaintextNotAllowed) {
		t.Fatalf("file without opt-in = %v", err)
	}
	if _, err := OpenCredentialStore(StoreOptions{Backend: "bogus"}); err == nil {
		t.Fatal("unknown backend accepted")
	}
	s, err := OpenCredentialStore(StoreOptions{FileDir: filepath.Join(t.TempDir(), "c")})
	if keychainAvailable() == nil {
		if err != nil || s.Backend() != BackendKeychain {
			t.Fatalf("auto on a keychain platform = %v, %v", s, err)
		}
	} else {
		if !errors.Is(err, ErrNoSecureStore) {
			t.Fatalf("auto without keychain or opt-in = %v", err)
		}
		s, err = OpenCredentialStore(StoreOptions{AllowPlaintextFile: true, FileDir: filepath.Join(t.TempDir(), "c")})
		if err != nil || s.Backend() != BackendFile {
			t.Fatalf("auto with opt-in = %v, %v", s, err)
		}
		if _, err := OpenCredentialStore(StoreOptions{Backend: BackendKeychain}); !errors.Is(err, ErrKeychainUnavailable) {
			t.Fatalf("explicit keychain = %v", err)
		}
	}
}

func TestClassifyKeychainStatus(t *testing.T) {
	cases := map[int32]error{
		errSecItemNotFound:          ErrCredentialNotFound,
		errSecUserCanceled:          ErrKeychainCancelled,
		errSecInteractionNotAllowed: ErrKeychainLocked,
		errSecAuthFailed:            ErrKeychainDenied,
		errSecNoSuchKeychain:        ErrKeychainUnavailable,
		errSecMissingEntitlement:    ErrKeychainUnavailable,
	}
	for status, want := range cases {
		got := classifyKeychainStatus(status)
		if !errors.Is(got, want) {
			t.Errorf("status %d = %v, want %v", status, got, want)
		}
		ke := &KeychainError{Op: "read", Status: status, kind: got}
		if !errors.Is(ke, want) || (want != ErrCredentialNotFound && errors.Is(ke, ErrCredentialNotFound)) {
			t.Errorf("KeychainError(%d) does not unwrap to %v", status, want)
		}
	}
	if classifyKeychainStatus(0) != nil {
		t.Fatal("success classified as error")
	}
	if err := classifyKeychainStatus(-99999); err == nil || errors.Is(err, ErrCredentialNotFound) {
		t.Fatalf("unknown status = %v", err)
	}
}

func TestKeyAndSecretValidation(t *testing.T) {
	s, _ := newTestFileStore(t)
	for _, k := range []CredentialKey{{}, {Service: "s"}, {Service: "s", Account: "a\x00b"}, {Service: strings.Repeat("s", 300), Account: "a"}} {
		if err := s.Set(k, []byte("x")); err == nil {
			t.Errorf("key %q accepted", k)
		}
	}
	if err := s.Set(testKey("big"), make([]byte, MaxSecretBytes+1)); !errors.Is(err, ErrSecretTooLarge) {
		t.Fatalf("oversized secret = %v", err)
	}
	if k := ProviderCredentialKey("notion", "default"); k.Service != "iris.datasource.notion" || k.Account != "default" {
		t.Fatalf("ProviderCredentialKey = %+v", k)
	}
}

func TestGrantStoreAdapter(t *testing.T) {
	s, _ := newTestFileStore(t)
	gs := GrantStore{Store: s, Key: ProviderCredentialKey("notion", "default")}
	ctx := context.Background()
	if _, err := gs.Load(ctx); !errors.Is(err, mcpclient.ErrNoGrant) {
		t.Fatalf("empty Load = %v", err)
	}
	g := &mcpclient.Grant{Version: 1, ClientID: "dcr-1", AccessToken: strings.Repeat("a", 5000), RefreshToken: "r-令牌", TokenEndpoint: "https://mcp.notion.com/token", Expiry: time.Now().Round(time.Second)}
	if err := gs.Save(ctx, g); err != nil {
		t.Fatal(err)
	}
	got, err := gs.Load(ctx)
	if err != nil || got.AccessToken != g.AccessToken || got.RefreshToken != g.RefreshToken || got.ClientID != "dcr-1" || !got.Expiry.Equal(g.Expiry) {
		t.Fatalf("Load = %+v, %v", got, err)
	}
	if err := gs.Delete(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := gs.Load(ctx); !errors.Is(err, mcpclient.ErrNoGrant) {
		t.Fatalf("Load after delete = %v", err)
	}
}

// lockedStore simulates a locked Keychain.
type lockedStore struct{}

func (lockedStore) Get(CredentialKey) ([]byte, error) {
	return nil, &KeychainError{Op: "read", Status: errSecInteractionNotAllowed, kind: ErrKeychainLocked}
}
func (lockedStore) Set(CredentialKey, []byte) error { return ErrKeychainLocked }
func (lockedStore) Delete(CredentialKey) error      { return ErrKeychainLocked }
func (lockedStore) Backend() Backend                { return BackendKeychain }

func TestLockedKeychainIsNotLoggedOut(t *testing.T) {
	gs := GrantStore{Store: lockedStore{}, Key: ProviderCredentialKey("notion", "default")}
	_, err := gs.Load(context.Background())
	if !errors.Is(err, ErrKeychainLocked) || errors.Is(err, mcpclient.ErrNoGrant) {
		t.Fatalf("Load = %v", err)
	}
	tm := mcpclient.NewTokenManager(gs, mcpclient.TokenManagerOptions{})
	if _, err := tm.Token(context.Background()); !errors.Is(err, ErrKeychainLocked) || errors.Is(err, mcpclient.ErrReauthRequired) {
		t.Fatalf("Token = %v", err)
	}
}

// TestNoCommandLineSecrets guards the rule that secrets never reach argv: the
// datasource package must not shell out (e.g. to /usr/bin/security).
func TestNoCommandLineSecrets(t *testing.T) {
	files, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatal(err)
	}
	fset := token.NewFileSet()
	for _, f := range files {
		if strings.HasSuffix(f, "_test.go") {
			continue
		}
		af, err := parser.ParseFile(fset, f, nil, parser.ImportsOnly)
		if err != nil {
			t.Fatal(err)
		}
		for _, imp := range af.Imports {
			if p, _ := strconv.Unquote(imp.Path.Value); p == "os/exec" || p == "syscall/exec" {
				t.Errorf("%s imports %s; credentials must not be passed to subprocesses", f, p)
			}
		}
	}
}
