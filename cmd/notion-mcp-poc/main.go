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
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"time"

	"iris/internal/datasource"
	"iris/internal/mcpclient"
)

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "error:", err)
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
	flag.BoolVar(&o.reuse, "reuse", false, "reuse a stored grant instead of signing in again (keychain/file)")
	flag.BoolVar(&o.keep, "keep", false, "stay connected on exit (default: revoke and delete credentials)")
	flag.StringVar(&o.search, "search", "", "run notion-search with this query")
	flag.StringVar(&o.fetch, "fetch", "", "run notion-fetch for this page id or URL")
	flag.StringVar(&o.out, "out", "", "directory for scrubbed golden fixture JSON files")
	flag.BoolVar(&o.noBrowser, "no-browser", false, "print the sign-in URL instead of opening a browser")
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

	store, storeDesc, err := openStore(o)
	if err != nil {
		return err
	}
	logf("credential store: %s", storeDesc)

	tm := mcpclient.NewTokenManager(store, mcpclient.TokenManagerOptions{})
	scrub := NewScrubber()
	secrets := func() {
		if g, err := store.Load(context.Background()); err == nil {
			scrub = NewScrubber(append(scrub.secrets, g.AccessToken, g.RefreshToken, g.ClientID)...)
		}
	}

	haveGrant := false
	if o.reuse {
		if _, err := store.Load(ctx); err == nil {
			haveGrant = true
			logf("reusing stored grant")
		} else if !errors.Is(err, mcpclient.ErrNoGrant) {
			return fmt.Errorf("load stored grant: %w", err)
		}
	}
	if !haveGrant {
		if err := login(ctx, o, store); err != nil {
			return err
		}
	}
	secrets()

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
				detail := "no revocation endpoint"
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
			logf("server notification: %s", method)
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
	scrub = NewScrubber(append(scrub.secrets, client.SessionID())...)
	logf("connected: server %q %s, protocol %s, session id %s", info.ServerInfo.Name, info.ServerInfo.Version, info.ProtocolVersion, presence(client.SessionID()))

	tools, err := client.ListTools(ctx)
	if err != nil {
		return err
	}
	secrets()
	names := make([]string, 0, len(tools))
	byName := map[string]mcpclient.Tool{}
	for _, t := range tools {
		names = append(names, t.Name)
		byName[t.Name] = t
	}
	sort.Strings(names)
	logf("tools/list returned %d tools: %s", len(tools), strings.Join(names, ", "))
	toolsJSON, _ := json.Marshal(map[string]any{"protocolVersion": info.ProtocolVersion, "serverInfo": info.ServerInfo, "tools": tools})
	if err := emit(o, scrub, "tools-list", toolsJSON); err != nil {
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
		secrets()
		var toolErr *mcpclient.ToolError
		if err != nil && !errors.As(err, &toolErr) {
			return fmt.Errorf("%s: %s", c.tool, scrub.String(err.Error()))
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
		if err := emit(o, scrub, c.fixture, envelope); err != nil {
			return err
		}
	}
	if o.out != "" {
		logf("fixtures written to %s — page titles and text are kept; review before committing", o.out)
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

func login(ctx context.Context, o options, store mcpclient.TokenStore) error {
	cfg := &mcpclient.OAuthConfig{
		ServerURL:       o.server,
		ClientName:      "Iris (MCP PoC)",
		CallbackTimeout: o.timeout,
		OpenBrowser: func(ctx context.Context, authURL string) error {
			logf("sign in to Notion in your browser; if it does not open, visit:\n\n  %s\n", authURL)
			if o.noBrowser {
				return nil
			}
			if err := openBrowser(authURL); err != nil {
				logf("could not open a browser (%v); use the URL above", err)
			}
			return nil
		},
	}
	logf("discovering authorization server for %s …", o.server)
	d, err := mcpclient.Discover(ctx, cfg)
	if err != nil {
		return err
	}
	logf("authorization server %s (metadata %s, revocation %s)", d.AuthServer.Issuer, presence(d.ResourceMetadataURL), presence(d.AuthServer.RevocationEndpoint))
	g, err := mcpclient.LoginWithDiscovery(ctx, cfg, d)
	if err != nil {
		return err
	}
	if err := store.Save(ctx, g); err != nil {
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

// emit scrubs a fixture, prints a preview and optionally saves it.
func emit(o options, scrub *Scrubber, name string, raw []byte) error {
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
	if err := os.MkdirAll(o.out, 0o755); err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(o.out, name+".json"), clean, 0o644)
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
