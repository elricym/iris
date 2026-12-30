package gdrive

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"iris/internal/datasource"
)

func openTestStore(t *testing.T) datasource.CredentialStore {
	t.Helper()
	dir := filepath.Join(realTempDir(t), "creds")
	s, err := datasource.OpenCredentialStore(datasource.StoreOptions{
		Backend:            datasource.BackendFile,
		AllowPlaintextFile: true,
		FileDir:            dir,
	})
	if err != nil {
		t.Fatal(err)
	}
	return s
}

// realTempDir resolves macOS's /var -> /private/var link before passing a
// temporary path to securefs, which intentionally rejects symlink components.
func realTempDir(t *testing.T) string {
	t.Helper()
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return dir
}

func TestNormalizeIDPreservesCaseAndParsesURLs(t *testing.T) {
	cases := []struct {
		in   string
		want string
		ok   bool
	}{
		{"1AbCdEfGhIjKlMnOpQrStUvWxYz", "1AbCdEfGhIjKlMnOpQrStUvWxYz", true},
		{"https://docs.google.com/document/d/1AbCdEfGhIj_123-XYZ/edit?usp=sharing", "1AbCdEfGhIj_123-XYZ", true},
		{"https://docs.google.com/spreadsheets/d/2SheetId_99999/edit#gid=0", "2SheetId_99999", true},
		{"https://docs.google.com/presentation/d/3SlideId_AAAAA/edit", "3SlideId_AAAAA", true},
		{"https://drive.google.com/drive/folders/4FolderID_abcDEF", "4FolderID_abcDEF", true},
		{"https://drive.google.com/open?id=5OpenParamID_0123", "5OpenParamID_0123", true},
		{"https://evil.example.com/document/d/1AbCdEfGhIj_123-XYZ/edit", "", false},
		{"http://docs.google.com/document/d/1AbCdEfGhIj_123-XYZ/edit", "", false},
		{"../etc/passwd", "", false},
		{"short", "", false},
	}
	for _, tc := range cases {
		got, ok := NormalizeID(tc.in)
		if ok != tc.ok || got != tc.want {
			t.Errorf("NormalizeID(%q) = (%q, %v), want (%q, %v)", tc.in, got, ok, tc.want, tc.ok)
		}
	}
}

func TestCleanDocsMarkdownUsesLeadingHeading(t *testing.T) {
	for _, tc := range []struct{ raw, want string }{
		{"# **Report**\n\n# **Part one**", "# **Report**\n\n# **Part one**\n"},
		{"\uFEFF\r\n# Other name\r\n", "# Other name\n"},
		{"#\tReport", "#\tReport\n"},
		{"# File\n\n# Section", "# File\n\n# Section\n"},
		{"## Section", "# File\n\n## Section\n"},
		{"#tag", "# File\n\n#tag\n"},
		{"", "# File\n"},
	} {
		if got := CleanDocsMarkdown("File", tc.raw, nil); got != tc.want {
			t.Errorf("clean %q = %q, want %q", tc.raw, got, tc.want)
		}
	}
}

func TestCachedDocsTitleInPreviewAndSearch(t *testing.T) {
	const id = "1DocFileID_AAAA"
	const body = "# **Report**\n\n# **Intro**\n\nText.\n"
	const cached = "# File\n\n" + body
	lib := &Library{
		cache: &diskCache{root: filepath.Join(realTempDir(t), "cache")},
		scope: strings.Repeat("a", 32), idx: newCacheIndex(), resolved: true,
	}
	lib.idx.RootIDs = []string{id}
	path, err := lib.cache.writePage(lib.scope, id, cached)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		kind, title string
		normalized  bool
		want        string
	}{
		{KindDoc, "File", false, body},
		{KindDoc, "File", true, cached}, // Both headings are the author's.
		{KindDoc, "Other", false, cached},
		{KindFile, "File", false, cached},
	} {
		n := &cacheNode{
			GDriveNode: datasource.GDriveNode{ID: id, Title: tc.title, Kind: tc.kind, Cached: true},
			RenderMode: "markdown", DocsTitleNormalized: tc.normalized,
		}
		lib.idx.Nodes[id] = n
		file, ok := lib.buildCachedFile(lib.scope, n, true)
		if !ok || file.Content != tc.want {
			t.Fatalf("preview for %+v = %q", tc, file.Content)
		}
		docs, _ := lib.SearchDocs(context.Background())
		if len(docs) != 1 || docs[0].Load == nil {
			t.Fatal("missing cached search document")
		}
		if text, ok := docs[0].Load(); !ok || text != file.Content {
			t.Fatalf("search for %+v = %q", tc, text)
		}
	}
	if data, err := os.ReadFile(path); err != nil || string(data) != cached {
		t.Fatalf("original cached page changed: %q, %v", data, err)
	}
}

func TestCleanDocsMarkdownExtractsBase64AndUnwrapsRedirect(t *testing.T) {
	pngBytes := []byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a}
	b64 := base64.StdEncoding.EncodeToString(pngBytes)
	raw := "Hello [Iris](https://www.google.com/url?q=https%3A%2F%2Fexample.com%2Fdocs&sa=D)!\n\n" +
		"![inline](data:image/png;base64," + b64 + ")\n\n" +
		"![ref][image1]\n\n" +
		"[image1]: <data:image/jpeg;base64," + b64 + ">\n"

	var extracted []string
	out := CleanDocsMarkdown("Design Spec", raw, func(ext string, data []byte) (string, error) {
		extracted = append(extracted, ext)
		return BlobPlaceholderPrefix + "img" + ext, nil
	})
	if len(extracted) != 2 {
		t.Fatalf("extracted %d images, want 2: %v", len(extracted), extracted)
	}
	if !strings.HasPrefix(out, "# Design Spec\n\n") {
		t.Errorf("missing title heading: %q", out)
	}
	if strings.Contains(out, "data:image/") {
		t.Errorf("base64 data URI remained in cleaned markdown: %q", out)
	}
	if !strings.Contains(out, "https://example.com/docs") {
		t.Errorf("google redirect wrapper was not unwrapped: %q", out)
	}

	resolved := ResolveBlobPlaceholders(out, func(name string) (string, bool) {
		return "http://127.0.0.1:9999/blobs/" + name, true
	})
	if !strings.Contains(resolved, "http://127.0.0.1:9999/blobs/img.png") {
		t.Errorf("placeholder not resolved: %q", resolved)
	}
}

func TestParseCredentialsJSONAndMask(t *testing.T) {
	raw := `{"installed":{"client_id":"1234567890-abcdef.apps.googleusercontent.com","client_secret":"GOCSPX-secret123","auth_uri":"https://accounts.google.com/o/oauth2/auth","token_uri":"https://oauth2.googleapis.com/token"}}`
	cfg, err := ParseCredentialsJSON([]byte(raw))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.ClientID != "1234567890-abcdef.apps.googleusercontent.com" || cfg.ClientSecret != "GOCSPX-secret123" {
		t.Fatalf("unexpected parsed cfg: %+v", cfg)
	}
	hint := MaskClientID(cfg.ClientID)
	if !strings.Contains(hint, "….apps.googleusercontent.com") || strings.Contains(hint, "abcdef") {
		t.Errorf("unexpected mask: %q", hint)
	}
	if _, err := ParseCredentialsJSON([]byte(`{"installed":{"client_id":"only"}}`)); !errors.Is(err, ErrInvalidOAuthClient) {
		t.Errorf("expected ErrInvalidOAuthClient, got %v", err)
	}
}

func TestDesktopOnePickOAuthLoginAndPKCE(t *testing.T) {
	var gotChallenge string
	var gotVerifier string
	var gotScope string

	tokenSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := r.ParseForm(); err != nil {
			t.Fatal(err)
		}
		gotVerifier = r.FormValue("code_verifier")
		if r.FormValue("client_id") != "cid-1" || r.FormValue("client_secret") != "sec-1" {
			http.Error(w, "bad client", http.StatusUnauthorized)
			return
		}
		sum := sha256.Sum256([]byte(gotVerifier))
		wantChal := base64.RawURLEncoding.EncodeToString(sum[:])
		if wantChal != gotChallenge {
			http.Error(w, "pkce mismatch", http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"access_token":  "ya29.access",
			"refresh_token": "1//refresh",
			"expires_in":    3600,
			"token_type":    "Bearer",
			"scope":         ScopeDriveFile,
		})
	}))
	defer tokenSrv.Close()

	grant, err := Login(context.Background(), LoginConfig{
		Client: OAuthClientConfig{
			ClientID:     "cid-1",
			ClientSecret: "sec-1",
			AuthURI:      tokenSrv.URL + "/auth",
			TokenURI:     tokenSrv.URL + "/token",
			RevokeURI:    tokenSrv.URL + "/revoke",
		},
		Method:            datasource.MethodGooglePicker,
		AllowHTTPLoopback: true,
		OpenBrowser: func(ctx context.Context, rawAuthURL string) error {
			u, err := url.Parse(rawAuthURL)
			if err != nil {
				return err
			}
			q := u.Query()
			gotChallenge = q.Get("code_challenge")
			gotScope = q.Get("scope")
			if q.Get("trigger_onepick") != "true" || q.Get("allow_multiple") != "true" || q.Get("prompt") != "consent" {
				t.Errorf("missing OnePick params in %s", rawAuthURL)
			}
			cb := q.Get("redirect_uri") + "?code=authcode123&state=" + url.QueryEscape(q.Get("state")) + "&picked_file_ids=1DocFileID_AAAA,2SlideID_BBBB"
			go func() {
				resp, err := http.Get(cb)
				if err == nil {
					resp.Body.Close()
				}
			}()
			return nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if gotScope != ScopeDriveFile {
		t.Errorf("scope = %q, want %q", gotScope, ScopeDriveFile)
	}
	if grant.AccessToken != "ya29.access" || grant.RefreshToken != "1//refresh" {
		t.Errorf("unexpected grant: %+v", grant)
	}
	if len(grant.PickedFileIDs) != 2 || grant.PickedFileIDs[0] != "1DocFileID_AAAA" || grant.PickedFileIDs[1] != "2SlideID_BBBB" {
		t.Errorf("picked files = %v", grant.PickedFileIDs)
	}
}

func TestLibraryLifecycleReadSyncSearchAndBlobLRU(t *testing.T) {
	var mu sync.Mutex
	docVersion := 1
	docTrashed := false
	revoked := false
	pngBytes := []byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a}
	b64 := base64.StdEncoding.EncodeToString(pngBytes)

	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		ver := docVersion
		trashed := docTrashed
		mu.Unlock()

		switch {
		case r.URL.Path == "/revoke":
			mu.Lock()
			revoked = true
			mu.Unlock()
			w.WriteHeader(http.StatusOK)

		case r.URL.Path == "/drive/v3/about":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"user": map[string]any{
					"displayName":  "Ada Lovelace",
					"emailAddress": "ada@example.com",
					"permissionId": "perm-ada-001",
				},
			})

		case r.URL.Path == "/drive/v3/files/1DocFileID_AAAA":
			if trashed {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"id":           "1DocFileID_AAAA",
				"name":         "Product Plan",
				"mimeType":     MimeDoc,
				"webViewLink":  "https://docs.google.com/document/d/1DocFileID_AAAA/edit",
				"modifiedTime": time.Date(2026, 12, 20, ver, 0, 0, 0, time.UTC).Format(time.RFC3339),
			})

		case r.URL.Path == "/drive/v3/files/1DocFileID_AAAA/export":
			w.Header().Set("Content-Type", "text/markdown")
			_, _ = w.Write([]byte("Version " + string(rune('0'+ver)) + " roadmap.\n\n![pic][image1]\n\n[image1]: <data:image/png;base64," + b64 + ">\n"))

		case r.URL.Path == "/drive/v3/files/2SlideID_BBBB":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"id":           "2SlideID_BBBB",
				"name":         "Q4 Deck",
				"mimeType":     MimeSlide,
				"webViewLink":  "https://docs.google.com/presentation/d/2SlideID_BBBB/edit",
				"modifiedTime": "2026-12-20T01:00:00Z",
			})

		case r.URL.Path == "/drive/v3/files/2SlideID_BBBB/export":
			if r.URL.Query().Get("mimeType") == "application/pdf" {
				_, _ = w.Write([]byte("%PDF-1.4 mock slide bytes"))
			} else {
				_, _ = w.Write([]byte("Quarterly Revenue Highlights"))
			}

		case r.URL.Path == "/drive/v3/files/3SheetID_CCCC":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"id":           "3SheetID_CCCC",
				"name":         "Metrics",
				"mimeType":     MimeSheet,
				"modifiedTime": "2026-12-20T01:00:00Z",
			})

		case r.URL.Path == "/drive/v3/files/3SheetID_CCCC/export":
			_, _ = w.Write([]byte("Month,Users\nNov,120\nDec,240\n"))

		case r.URL.Path == "/drive/v3/changes/startPageToken":
			_ = json.NewEncoder(w).Encode(map[string]any{"startPageToken": "tok-1"})

		case r.URL.Path == "/drive/v3/changes":
			if ver > 1 {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"newStartPageToken": "tok-2",
					"changes": []map[string]any{
						{
							"fileId":  "1DocFileID_AAAA",
							"removed": trashed,
							"file": map[string]any{
								"id":           "1DocFileID_AAAA",
								"name":         "Product Plan",
								"mimeType":     MimeDoc,
								"trashed":      trashed,
								"modifiedTime": time.Date(2026, 12, 20, ver, 0, 0, 0, time.UTC).Format(time.RFC3339),
							},
						},
					},
				})
			} else {
				_ = json.NewEncoder(w).Encode(map[string]any{"newStartPageToken": "tok-1", "changes": []any{}})
			}

		default:
			http.NotFound(w, r)
		}
	}))
	defer api.Close()

	store := openTestStore(t)
	p := New(Options{
		APIBaseURL:        api.URL,
		OpenStore:         func() (datasource.CredentialStore, error) { return store, nil },
		LockDir:           filepath.Join(realTempDir(t), "locks"),
		AllowHTTPLoopback: true,
		DefaultClient:     OAuthClientConfig{ClientID: "cid", ClientSecret: "sec", AuthURI: api.URL, TokenURI: api.URL, RevokeURI: api.URL + "/revoke"},
		Login: func(ctx context.Context, cfg LoginConfig) (*Grant, error) {
			return &Grant{
				AccessToken:   "tok-abc",
				RefreshToken:  "ref-abc",
				ExpiresAt:     time.Now().Add(time.Hour),
				Method:        datasource.MethodGooglePicker,
				ClientID:      "cid",
				ClientSecret:  "sec",
				RevokeURI:     api.URL + "/revoke",
				GrantID:       "g1",
				PickedFileIDs: []string{"1DocFileID_AAAA", "2SlideID_BBBB", "3SheetID_CCCC"},
			}, nil
		},
	})

	info, err := p.Connect(context.Background(), datasource.ConnectOptions{
		Method:      datasource.MethodGooglePicker,
		OpenBrowser: func(context.Context, string) error { return nil },
	})
	if err != nil {
		t.Fatal(err)
	}
	if info.AccountLabel != "ada@example.com" || !info.Features[datasource.FeaturePickerAuth] {
		t.Fatalf("unexpected info: %+v", info)
	}

	var droppedScopes []string
	cacheDir := filepath.Join(realTempDir(t), "cache")
	lib, err := NewLibrary(context.Background(), p, LibraryOptions{
		Dir: cacheDir,
		AssetURL: func(rootDir, relPath string) (string, error) {
			return "http://127.0.0.1:4321/" + relPath, nil
		},
		OnScopeDropped: func(scopeDir string) { droppedScopes = append(droppedScopes, scopeDir) },
	})
	if err != nil {
		t.Fatal(err)
	}

	lib.OnConnected()
	st, err := lib.State(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if !st.Connected || !st.PickerOnly || len(st.RootIDs) != 3 {
		t.Fatalf("unexpected sidebar state: connected=%v pickerOnly=%v roots=%v", st.Connected, st.PickerOnly, st.RootIDs)
	}

	// Read Google Doc -> cleaned Markdown with base64 extracted to blobs/ and resolved to AssetURL.
	doc, err := lib.Read(context.Background(), "1DocFileID_AAAA", false)
	if err != nil {
		t.Fatal(err)
	}
	if doc.RenderMode != "markdown" || !strings.Contains(doc.Content, "Version 1 roadmap.") || !strings.Contains(doc.Content, "http://127.0.0.1:4321/blobs/1DocFileID_AAAA-img1.png") {
		t.Fatalf("unexpected doc read: %+v", doc)
	}

	// Read Google Slides -> PDF assetUrl + searchable text extract.
	slide, err := lib.Read(context.Background(), "2SlideID_BBBB", false)
	if err != nil {
		t.Fatal(err)
	}
	if slide.RenderMode != "pdf" || slide.AssetURL != "http://127.0.0.1:4321/blobs/2SlideID_BBBB.pdf" {
		t.Fatalf("unexpected slide read: %+v", slide)
	}

	// Read Google Sheet -> CSV + first-sheet note.
	sheet, err := lib.Read(context.Background(), "3SheetID_CCCC", false)
	if err != nil {
		t.Fatal(err)
	}
	if sheet.RenderMode != "csv" || !strings.Contains(sheet.Content, "Nov,120") || sheet.Note == "" {
		t.Fatalf("unexpected sheet read: %+v", sheet)
	}

	// Global search indexes Docs Markdown AND Slides plain-text extract!
	sdocs, current := lib.SearchDocs(context.Background())
	if !current() || len(sdocs) != 3 {
		t.Fatalf("expected 3 search docs, got %d", len(sdocs))
	}
	foundSlideText := false
	for _, sd := range sdocs {
		if sd.ID == "2SlideID_BBBB" && sd.Load != nil {
			if txt, ok := sd.Load(); ok && strings.Contains(txt, "Quarterly Revenue Highlights") {
				foundSlideText = true
			}
		}
	}
	if !foundSlideText {
		t.Error("expected Slides plain-text search extract to be loadable via SearchDocs")
	}

	// First sync records startPageToken; then update doc version and verify Changes API refreshes it.
	if _, err := lib.SyncNow(context.Background()); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	docVersion = 2
	mu.Unlock()
	if _, err := lib.SyncNow(context.Background()); err != nil {
		t.Fatal(err)
	}
	doc2, err := lib.Read(context.Background(), "1DocFileID_AAAA", false)
	if err != nil {
		t.Fatal(err)
	}
	if !doc2.FromCache || !strings.Contains(doc2.Content, "Version 2 roadmap.") {
		t.Fatalf("Changes API did not refresh doc: %+v", doc2)
	}

	// Disconnect revokes remotely, wipes local cache, and notifies OnScopeDropped + invalidates search current().
	res, err := p.Disconnect(context.Background())
	if err != nil || !res.LocalCleared || !res.RemoteRevoked || !revoked {
		t.Fatalf("disconnect failed: res=%+v revoked=%v err=%v", res, revoked, err)
	}
	lib.OnDisconnected()
	if current() {
		t.Error("search current() should be false after disconnect")
	}
	if len(droppedScopes) == 0 {
		t.Error("expected OnScopeDropped callback on disconnect")
	}
	entries, _ := os.ReadDir(cacheDir)
	if len(entries) != 0 {
		t.Errorf("expected empty cache dir after disconnect, found %d entries", len(entries))
	}
}

func TestBlobLRUEviction(t *testing.T) {
	dc := &diskCache{root: realTempDir(t), maxBlobBytes: 20}
	scope := "0123456789abcdef0123456789abcdef"
	if _, err := dc.writeBlob(scope, "1FileOne_AAAA.pdf", make([]byte, 12)); err != nil {
		t.Fatal(err)
	}
	time.Sleep(15 * time.Millisecond)
	if _, err := dc.writeBlob(scope, "2FileTwo_BBBB.pdf", make([]byte, 12)); err != nil {
		t.Fatal(err)
	}
	if _, ok := dc.blobExists(scope, "1FileOne_AAAA.pdf"); ok {
		t.Error("oldest blob should have been evicted by LRU cap")
	}
	if _, ok := dc.blobExists(scope, "2FileTwo_BBBB.pdf"); !ok {
		t.Error("newest blob should remain cached")
	}
}
