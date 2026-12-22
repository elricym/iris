// Command notion-mcp-poc is an opt-in, manual proof of concept for Milestone
// M0 of the external data sources design: it signs in to Notion's hosted MCP
// server through the browser (OAuth 2.1 + PKCE + dynamic client registration
// + loopback redirect, no Iris server), lists the tools and optionally runs
// notion-search / notion-fetch, printing and saving scrubbed golden fixtures.
//
// It only talks to the network when you run it; `go test ./...` never does.
//
//	go run ./cmd/notion-mcp-poc -search "roadmap" -fetch <page-id-or-url> -out ./notion-golden
//
// By default credentials live only in memory and the connection is revoked
// on exit. Use -store keychain (macOS) to exercise Keychain persistence, -keep
// to stay connected, and -reuse to start from a stored grant.
package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"runtime"
	"sort"
	"strings"
	"time"

	"iris/internal/datasource"
	"iris/internal/mcpclient"
	"iris/internal/securefs"
)

// scrub is shared by every log line and fixture so placeholder ids stay
// consistent across files and every secret seen so far is redacted everywhere.
var scrub = NewScrubber()

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "error:", scrub.String(err.Error()))
		os.Exit(1)
	}
}

type options struct {
	server, store, profile, search, fetch, out string
	allowPlaintext, reuse, keep, noBrowser     bool
	discoverOnly                               bool
	timeout                                    time.Duration
}

func parseFlags() options {
	var o options
	flag.StringVar(&o.server, "server", "https://mcp.notion.com/mcp", "MCP endpoint")
	flag.StringVar(&o.store, "store", "memory", "credential store: memory | keychain | file")
	flag.BoolVar(&o.allowPlaintext, "allow-plaintext", false, "required with -store file (0600 file under ~/.iris/credentials)")
	flag.StringVar(&o.profile, "profile", "poc", "credential profile (Keychain account) for keychain/file stores")
	flag.BoolVar(&o.reuse, "reuse", false, "reuse a stored grant for -server instead of signing in again (keychain/file)")
	flag.BoolVar(&o.keep, "keep", false, "stay connected on exit (default: revoke and delete credentials)")
	flag.StringVar(&o.search, "search", "", "run notion-search with this query")
	flag.StringVar(&o.fetch, "fetch", "", "run notion-fetch for this page id or URL")
	flag.StringVar(&o.out, "out", "", "directory for scrubbed golden fixture JSON files (written 0600)")
	flag.BoolVar(&o.noBrowser, "no-browser", false, "manual mode: print the sign-in URL (it contains the one-time state) instead of opening a browser")
	flag.BoolVar(&o.discoverOnly, "discover-only", false, "only run and print OAuth discovery (no sign-in, no registration)")
	flag.DurationVar(&o.timeout, "timeout", 5*time.Minute, "how long to wait for the browser sign-in")
	flag.Parse()
	return o
}

func run() error {
	o := parseFlags()
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()

	if o.discoverOnly {
		d, err := mcpclient.Discover(ctx, &mcpclient.OAuthConfig{ServerURL: o.server})
		if err != nil {
			return err
		}
		out, _ := json.MarshalIndent(d, "", "  ")
		fmt.Println(string(out))
		return nil
	}

	resource, err := mcpclient.CanonicalResource(o.server)
	if err != nil {
		return err
	}
	store, storeDesc, err := openStore(o)
	if err != nil {
		return err
	}
	logf("credential store: %s", storeDesc)

	tm, err := mcpclient.NewTokenManager(store, mcpclient.TokenManagerOptions{Resource: resource})
	if err != nil {
		return err
	}
	learnSecrets := func() {
		if g, err := store.Load(context.Background()); err == nil {
			scrub.AddSecrets(g.AccessToken, g.RefreshToken, g.ClientID)
		}
	}

	haveGrant := false
	if o.reuse {
		g, err := store.Load(ctx)
		switch {
		case err == nil && !g.BoundTo(resource):
			return fmt.Errorf("stored grant for profile %q belongs to a different MCP server; refusing to send it to %s", o.profile, resource)
		case err == nil:
			haveGrant = true
			logf("reusing stored grant")
		case !errors.Is(err, mcpclient.ErrNoGrant):
			return fmt.Errorf("load stored grant: %w", err)
		}
	}
	if !haveGrant {
		if err := login(ctx, o, tm); err != nil {
			return err
		}
	}
	learnSecrets()

	if !o.keep {
		defer func() {
			rctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
			defer cancel()
			res, err := tm.Revoke(rctx)
			switch {
			case err != nil:
				logf("disconnect: local credentials NOT cleared: %s", scrub.String(err.Error()))
			case res.RemoteRevoked:
				logf("disconnected: local credentials cleared, tokens revoked at Notion")
			default:
				detail := "nothing to revoke"
				if res.RemoteErr != nil {
					detail = scrub.String(res.RemoteErr.Error())
				}
				logf("disconnected locally, but remote revocation is INCOMPLETE (%s); remove the connection in Notion settings if needed", detail)
			}
		}()
	} else if o.store == "memory" {
		logf("note: -keep with -store memory drops the tokens on exit without revoking them")
	}

	client, err := mcpclient.NewClient(o.server, mcpclient.ClientOptions{
		TokenSource: tm,
		ClientInfo:  mcpclient.Implementation{Name: "iris-notion-mcp-poc", Version: "0.1"},
		OnNotification: func(method string, _ json.RawMessage) {
			logf("server notification: %s", scrub.String(method))
		},
	})
	if err != nil {
		return err
	}
	defer func() {
		cctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = client.Close(cctx)
	}()

	info, err := client.Initialize(ctx)
	if err != nil {
		return err
	}
	scrub.AddSecrets(client.SessionID())
	logf("connected: server %q %s, protocol %s, session id %s", scrub.String(info.ServerInfo.Name), scrub.String(info.ServerInfo.Version), info.ProtocolVersion, presence(client.SessionID()))

	tools, err := client.ListTools(ctx)
	learnSecrets()
	if err != nil {
		return err
	}
	names := make([]string, 0, len(tools))
	byName := map[string]mcpclient.Tool{}
	for _, t := range tools {
		names = append(names, t.Name)
		byName[t.Name] = t
	}
	sort.Strings(names)
	logf("tools/list returned %d tools: %s", len(tools), scrub.String(strings.Join(names, ", ")))
	toolsJSON, _ := json.Marshal(map[string]any{"protocolVersion": info.ProtocolVersion, "serverInfo": info.ServerInfo, "tools": tools})
	if err := emit(o, "tools-list", toolsJSON); err != nil {
		return err
	}

	calls := []struct {
		fixture, tool, value, arg string
	}{
		{"notion-search", "notion-search", o.search, "query"},
		{"notion-fetch", "notion-fetch", o.fetch, "id"},
	}
	for _, c := range calls {
		if c.value == "" {
			continue
		}
		t, ok := byName[c.tool]
		if !ok {
			logf("skipping %s: server does not offer it", c.tool)
			continue
		}
		if !schemaHasProperty(t.InputSchema, c.arg) {
			logf("warning: %s input schema has no %q property; sending it anyway", c.tool, c.arg)
		}
		args := map[string]any{c.arg: c.value}
		res, err := client.CallTool(ctx, c.tool, args)
		learnSecrets()
		var toolErr *mcpclient.ToolError
		if err != nil && !errors.As(err, &toolErr) {
			return fmt.Errorf("%s: %w", c.tool, err)
		}
		if toolErr != nil {
			logf("%s reported a tool error (saved as fixture)", c.tool)
		}
		envelope, _ := json.Marshal(map[string]any{
			"tool":       c.tool,
			"arguments":  args,
			"capturedAt": time.Now().UTC().Format(time.RFC3339),
			"result":     res.Raw,
		})
		if err := emit(o, c.fixture, envelope); err != nil {
			return err
		}
	}
	if o.out != "" {
		logf("fixtures written to %s (0600) — page titles and text are kept; review before committing", o.out)
	}
	return nil
}

func openStore(o options) (mcpclient.TokenStore, string, error) {
	key := datasource.ProviderCredentialKey("notion-mcp-poc", o.profile)
	switch o.store {
	case "memory":
		if o.reuse {
			return nil, "", errors.New("-reuse needs -store keychain or -store file")
		}
		return &mcpclient.MemoryTokenStore{}, "memory (discarded on exit)", nil
	case "keychain":
		s, err := datasource.OpenCredentialStore(datasource.StoreOptions{Backend: datasource.BackendKeychain})
		if err != nil {
			return nil, "", err
		}
		return datasource.GrantStore{Store: s, Key: key}, "macOS Keychain service " + key.Service + ", account " + key.Account, nil
	case "file":
		s, err := datasource.OpenCredentialStore(datasource.StoreOptions{Backend: datasource.BackendFile, AllowPlaintextFile: o.allowPlaintext})
		if err != nil {
			if errors.Is(err, datasource.ErrPlaintextNotAllowed) {
				return nil, "", errors.New("-store file keeps tokens in a plaintext 0600 file; pass -allow-plaintext to confirm")
			}
			return nil, "", err
		}
		dir, _ := datasource.DefaultCredentialDir()
		return datasource.GrantStore{Store: s, Key: key}, "plaintext file store in " + dir, nil
	default:
		return nil, "", fmt.Errorf("unknown -store %q", o.store)
	}
}

func login(ctx context.Context, o options, tm *mcpclient.TokenManager) error {
	cfg := &mcpclient.OAuthConfig{
		ServerURL:       o.server,
		ClientName:      "Iris (MCP PoC)",
		CallbackTimeout: o.timeout,
		OpenBrowser: func(ctx context.Context, authURL string) error {
			if o.noBrowser {
				// Manual mode only: the URL carries the one-time state value.
				logf("open this URL in your browser to sign in:\n\n  %s\n", authURL)
				return nil
			}
			logf("opening your browser to sign in to Notion …")
			if err := openBrowser(authURL); err != nil {
				return fmt.Errorf("could not open a browser (%v); re-run with -no-browser to get the sign-in URL", err)
			}
			return nil
		},
	}
	logf("discovering authorization server for %s …", scrub.String(o.server))
	d, err := mcpclient.Discover(ctx, cfg)
	if err != nil {
		return err
	}
	logf("authorization server %s (metadata %s, revocation %s)", scrub.String(d.AuthServer.Issuer), presence(d.ResourceMetadataURL), presence(d.AuthServer.RevocationEndpoint))
	g, err := mcpclient.LoginWithDiscovery(ctx, cfg, d)
	if err != nil {
		return err
	}
	scrub.AddSecrets(g.AccessToken, g.RefreshToken, g.ClientID)
	if err := tm.SetGrant(ctx, g); err != nil {
		return fmt.Errorf("persist grant: %w", err)
	}
	exp := "no expiry"
	if !g.Expiry.IsZero() {
		exp = "expires in " + time.Until(g.Expiry).Round(time.Second).String()
	}
	logf("signed in: access token %s, refresh token %s, %s", presence(g.AccessToken), presence(g.RefreshToken), exp)
	return nil
}

// openBrowser launches the system browser. The URL carries only public
// values (client id, PKCE challenge, state); no token is ever placed in argv.
func openBrowser(u string) error {
	switch runtime.GOOS {
	case "darwin":
		return exec.Command("open", u).Start()
	case "windows":
		return exec.Command("rundll32", "url.dll,FileProtocolHandler", u).Start()
	default:
		return exec.Command("xdg-open", u).Start()
	}
}

func schemaHasProperty(schema json.RawMessage, name string) bool {
	var s struct {
		Properties map[string]json.RawMessage `json:"properties"`
	}
	if json.Unmarshal(schema, &s) != nil {
		return false
	}
	_, ok := s.Properties[name]
	return ok
}

// emit scrubs a fixture, prints a preview and optionally saves it (0600).
func emit(o options, name string, raw []byte) error {
	clean, err := scrub.JSON(raw)
	if err != nil {
		return fmt.Errorf("scrub %s: %w", name, err)
	}
	preview := string(clean)
	if len(preview) > 4000 {
		preview = preview[:4000] + "\n… (truncated; see -out for the full fixture)"
	}
	fmt.Printf("── %s ──\n%s\n", name, preview)
	if o.out == "" {
		return nil
	}
	return writeFixture(o.out, name+".json", clean)
}

// writeFixture writes data as dir/name (0600) without ever following a
// symlink: dir must be a real directory (tightened to 0700), and the file is
// created as an exclusive temp file inside an os.Root and renamed into place
// (renameat replaces a symlink at name instead of writing through it).
func writeFixture(dir, name string, data []byte) error {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	fi, err := os.Lstat(dir)
	if err != nil {
		return err
	}
	if fi.Mode()&os.ModeSymlink != 0 || !fi.IsDir() {
		return fmt.Errorf("output path %s must be a real directory, not a symlink", dir)
	}
	if securefs.POSIXPermissions && fi.Mode().Perm()&0o077 != 0 {
		if err := os.Chmod(dir, 0o700); err != nil {
			return fmt.Errorf("tighten %s to 0700: %w", dir, err)
		}
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return err
	}
	defer root.Close()
	if held, err := root.Stat("."); err != nil || !os.SameFile(held, fi) {
		return fmt.Errorf("output directory %s changed while opening", dir)
	}
	var nonce [8]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return err
	}
	tmp := ".fixture-" + hex.EncodeToString(nonce[:]) + ".tmp"
	f, err := root.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	committed := false
	defer func() {
		if !committed {
			_ = root.Remove(tmp)
		}
	}()
	if err := f.Chmod(0o600); err != nil {
		f.Close()
		return err
	}
	if _, err := f.Write(data); err != nil {
		f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	if err := root.Rename(tmp, name); err != nil {
		return err
	}
	committed = true
	return nil
}

func presence(v string) string {
	if v == "" {
		return "absent"
	}
	return "present"
}

func logf(format string, args ...any) {
	fmt.Fprintf(os.Stderr, "[notion-mcp-poc] "+format+"\n", args...)
}
