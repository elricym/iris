// Package datasource is the domain layer for external data sources (Notion
// first, Gemini Notebook later): provider contracts and credential storage.
package datasource

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"sort"
	"sync"
	"time"
)

// ErrUnsupported is returned when a provider lacks a requested capability.
var ErrUnsupported = errors.New("datasource: capability not supported by provider")

// Provider is the part every external source implements: identity, declared
// capabilities and connection management. Everything else is an optional
// capability interface (Searcher, TreeReader, PageWriter, AssetUploader,
// SourceAppender), so an append-only source such as Gemini Notebook does not
// have to stub page-writing methods it cannot support.
type Provider interface {
	ID() string // "notion", "gemini-notebook", ...
	DisplayName() string
	Capabilities() Capabilities
	AuthStatus(ctx context.Context) (AuthInfo, error)
	// Connect must not persist anything once ctx is done; a nil error means
	// the new credentials were committed.
	Connect(ctx context.Context, opts ConnectOptions) (AuthInfo, error)
	Disconnect(ctx context.Context) (DisconnectResult, error)
}

// Searcher finds remote items by keyword / semantic query.
type Searcher interface {
	Search(ctx context.Context, req SearchRequest) ([]RemoteItem, error)
}

// TreeReader explores a remote subtree and fetches page content.
type TreeReader interface {
	InspectTree(ctx context.Context, rootID string, opts TreeOptions) (RemoteTree, error)
	FetchPage(ctx context.Context, remoteID string) (RemotePage, error)
}

// TreeBrowser walks a source's hierarchy lazily, one level at a time, for a
// sidebar that expands on demand instead of crawling the whole workspace.
type TreeBrowser interface {
	// ListRoots returns the top-level items the connection can see.
	ListRoots(ctx context.Context) ([]RemoteItem, error)
	// ListChildren returns the immediate children of remoteID.
	ListChildren(ctx context.Context, remoteID string) (RemoteChildren, error)
}

// RemoteChildren is one level of a remote hierarchy.
type RemoteChildren struct {
	Parent RemoteItem   `json:"parent"`
	Items  []RemoteItem `json:"items"`
	// Truncated: the provider could not see every child.
	Truncated bool `json:"truncated,omitempty"`
	// Page is the parent's content when listing its children required
	// fetching it anyway (Notion MCP); nil otherwise.
	Page *RemotePage `json:"page,omitempty"`
}

// PageWriter creates and updates remote pages from Markdown.
type PageWriter interface {
	CreatePage(ctx context.Context, req PageWrite) (RemotePageMeta, error)
	UpdatePage(ctx context.Context, remoteID string, req PageWrite) (RemotePageMeta, error)
}

// AssetUploader uploads local images/attachments for use in written pages.
type AssetUploader interface {
	UploadAsset(ctx context.Context, req AssetUpload) (UploadedAsset, error)
}

// SourceAppender adds a new source document to a remote container without
// editing existing ones (e.g. a Gemini Notebook source).
type SourceAppender interface {
	AppendSource(ctx context.Context, req SourceAppend) (RemoteItem, error)
}

// Capabilities declares what a provider supports. The interface-backed flags
// must match the interfaces the provider implements (see ValidateProvider).
type Capabilities struct {
	Search        bool `json:"search"`
	ReadTree      bool `json:"readTree"`
	BrowseTree    bool `json:"browseTree"`
	WritePages    bool `json:"writePages"`
	UploadAssets  bool `json:"uploadAssets"`
	AppendSources bool `json:"appendSources"`
	// UpdateInPlace: existing remote documents can be overwritten (requires WritePages).
	UpdateInPlace bool `json:"updateInPlace"`
	// DeleteRemote: remote documents can be archived/deleted.
	DeleteRemote bool `json:"deleteRemote"`
}

// AuthState is a provider's connection state.
type AuthState string

const (
	AuthDisconnected AuthState = "disconnected"
	AuthConnected    AuthState = "connected"
	AuthReauth       AuthState = "reauth-required"
	AuthError        AuthState = "error"
)

// AuthInfo is non-secret connection status for the UI.
type AuthInfo struct {
	Provider      string    `json:"provider"`
	State         AuthState `json:"state"`
	Method        string    `json:"method,omitempty"` // "mcp-oauth" | "rest-token"
	WorkspaceName string    `json:"workspaceName,omitempty"`
	AccountLabel  string    `json:"accountLabel,omitempty"`
	ExpiresAt     time.Time `json:"expiresAt,omitzero"`
	Detail        string    `json:"detail,omitempty"`
	// Backend is where credentials are stored ("keychain" or "file").
	Backend Backend `json:"backend,omitempty"`
	// Features lists what the active driver can actually do (Feature*
	// keys), so the UI never implies parity between drivers that differ.
	Features map[string]bool `json:"features,omitempty"`
	// Warnings report problems that did not prevent the connection, e.g. a
	// replaced credential that could not be revoked remotely.
	Warnings []Warning `json:"warnings,omitempty"`
}

// Warning is a localized, secret-free note with a stable code.
type Warning struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

// Warning codes.
const (
	// WarnRemoteRevokeFailed: a replaced or removed credential may stay valid
	// on the remote service until it expires.
	WarnRemoteRevokeFailed = "remote-revoke-failed"
	// WarnCleanupPending: a credential that is no longer active could not be
	// deleted locally; Iris retries on the next operation.
	WarnCleanupPending = "cleanup-pending"
)

// Driver feature keys reported in AuthInfo.Features.
const (
	// FeatureSemanticSearch: search matches page content semantically, not only titles.
	FeatureSemanticSearch = "semanticSearch"
	// FeatureSearchSnippets: search hits carry a highlighted excerpt.
	FeatureSearchSnippets = "searchSnippets"
	// FeatureBreadcrumbs: search hits carry their ancestor path.
	FeatureBreadcrumbs = "breadcrumbs"
	// FeatureFetchMarkdown: page content can be fetched as Markdown.
	FeatureFetchMarkdown = "fetchMarkdown"
	// FeatureWorkspaceWide: one sign-in covers everything the user can see;
	// false means only pages explicitly shared with an integration.
	FeatureWorkspaceWide = "workspaceWide"
	// FeatureRemoteRevocation: disconnecting revokes the credential remotely.
	FeatureRemoteRevocation = "remoteRevocation"
	// FeatureWorkspaceIdentity: the workspace / account name is known.
	FeatureWorkspaceIdentity = "workspaceIdentity"
	// FeatureIncrementalSync: the provider supports delta/changes-based sync.
	FeatureIncrementalSync = "incrementalSync"
	// FeaturePickerAuth: files are authorized per-selection via the provider's native picker.
	FeaturePickerAuth = "pickerAuth"
)

// ConnectOptions configures Connect.
type ConnectOptions struct {
	Method string `json:"method"` // "mcp-oauth" (default) | "rest-token"
	// Token is a user-pasted integration token for "rest-token". Never logged
	// or serialized.
	Token string `json:"-"`
	// OpenBrowser opens the OAuth consent page (MyGo openExternalURL in the app).
	OpenBrowser func(ctx context.Context, url string) error `json:"-"`
}

// DisconnectResult discloses whether remote revocation completed.
type DisconnectResult struct {
	LocalCleared  bool   `json:"localCleared"`
	RemoteRevoked bool   `json:"remoteRevoked"`
	RemoteDetail  string `json:"remoteDetail,omitempty"`
	// Warnings: e.g. a credential that could not be deleted locally yet (the
	// provider is disconnected regardless and retries the cleanup).
	Warnings []Warning `json:"warnings,omitempty"`
}

// RemoteItem is a search hit or tree node.
type RemoteItem struct {
	ID       string    `json:"id"`
	Kind     string    `json:"kind"` // "page", "database", "source", ...
	Title    string    `json:"title"`
	URL      string    `json:"url,omitempty"`
	ParentID string    `json:"parentId,omitempty"`
	Path     []string  `json:"path,omitempty"`
	Snippet  string    `json:"snippet,omitempty"`
	EditedAt time.Time `json:"editedAt,omitzero"`
	// EditedLabel is the provider's own timestamp text when it is not a
	// parseable date (e.g. a relative "2 days ago").
	EditedLabel string `json:"editedLabel,omitempty"`
}

// SearchRequest is a Search query.
type SearchRequest struct {
	Query string `json:"query"`
	Limit int    `json:"limit,omitempty"`
}

// TreeOptions bounds subtree exploration. MaxDepth counts levels below the
// root: nodes at MaxDepth are listed but not expanded.
type TreeOptions struct {
	MaxDepth int `json:"maxDepth"`
	MaxNodes int `json:"maxNodes"`
	// IncludeDatabases expands database entries. Not supported yet: databases
	// are listed as read-only leaves.
	IncludeDatabases bool `json:"includeDatabases"`
}

// Default subtree limits from the design (maxDepth 6, maxNodes 150).
const (
	DefaultTreeMaxDepth = 6
	DefaultTreeMaxNodes = 150
)

// Normalized fills unset or out-of-range limits with the defaults.
func (o TreeOptions) Normalized() TreeOptions {
	if o.MaxDepth <= 0 || o.MaxDepth > 32 {
		o.MaxDepth = DefaultTreeMaxDepth
	}
	if o.MaxNodes <= 0 || o.MaxNodes > 2000 {
		o.MaxNodes = DefaultTreeMaxNodes
	}
	return o
}

// RemoteTree is the result of InspectTree.
type RemoteTree struct {
	Root      *TreeNode `json:"root"`
	NodeCount int       `json:"nodeCount"`
	// Truncated is true when any node's children are incomplete.
	Truncated bool `json:"truncated"`
	// InaccessibleCount counts nodes that could not be read.
	InaccessibleCount int `json:"inaccessibleCount"`
	// MaxDepth / MaxNodes are the limits actually applied.
	MaxDepth int `json:"maxDepth"`
	MaxNodes int `json:"maxNodes"`
	// Method is the driver that produced the tree ("mcp-oauth" | "rest-token").
	Method string `json:"method,omitempty"`
}

// Why a node's children are incomplete (TreeNode.TruncatedBy).
const (
	TruncatedMaxDepth  = "max-depth"  // not expanded: MaxDepth reached
	TruncatedMaxNodes  = "max-nodes"  // some children dropped: MaxNodes reached
	TruncatedRemote    = "remote"     // the provider cut the page content short
	TruncatedScanLimit = "scan-limit" // nested blocks too deep or too many to scan
)

// TreeNode is one node of a RemoteTree.
type TreeNode struct {
	Item     RemoteItem `json:"item"`
	ReadOnly bool       `json:"readOnly,omitempty"`
	// Inaccessible: the node is referenced by its parent but could not be
	// read (deleted, or not shared with this connection).
	Inaccessible bool `json:"inaccessible,omitempty"`
	// TruncatedBy is set when this node's children are incomplete.
	TruncatedBy string      `json:"truncatedBy,omitempty"`
	Children    []*TreeNode `json:"children,omitempty"`
}

// RemotePageMeta identifies a remote page version.
type RemotePageMeta struct {
	ID       string    `json:"id"`
	Title    string    `json:"title"`
	URL      string    `json:"url,omitempty"`
	ParentID string    `json:"parentId,omitempty"`
	EditedAt time.Time `json:"editedAt,omitzero"`
}

// RemoteAsset is a file referenced by a page (often a short-lived signed URL).
type RemoteAsset struct {
	URL       string    `json:"url"`
	Filename  string    `json:"filename,omitempty"`
	MimeType  string    `json:"mimeType,omitempty"`
	ExpiresAt time.Time `json:"expiresAt,omitzero"`
}

// RemotePage is fetched page content.
type RemotePage struct {
	Meta     RemotePageMeta `json:"meta"`
	Markdown string         `json:"markdown"`
	Assets   []RemoteAsset  `json:"assets,omitempty"`
	// Children are the child pages and databases the content references.
	Children []RemoteItem `json:"children,omitempty"`
	// Truncated: the provider cut the content (or its child list) short.
	Truncated bool `json:"truncated,omitempty"`
}

// PageWrite is the content for CreatePage / UpdatePage.
type PageWrite struct {
	ParentID string `json:"parentId,omitempty"`
	Title    string `json:"title"`
	Markdown string `json:"markdown"`
}

// AssetUpload is a local file to upload.
type AssetUpload struct {
	Filename string `json:"filename"`
	MimeType string `json:"mimeType"`
	Data     []byte `json:"-"`
	SHA256   string `json:"sha256,omitempty"`
}

// UploadedAsset is how written Markdown should reference an uploaded file.
type UploadedAsset struct {
	RemoteID    string `json:"remoteId"`
	MarkdownRef string `json:"markdownRef"`
}

// SourceAppend adds a source to a remote container (e.g. a notebook).
type SourceAppend struct {
	ContainerID string `json:"containerId"`
	Title       string `json:"title"`
	Markdown    string `json:"markdown,omitempty"`
	URL         string `json:"url,omitempty"`
}

var providerIDPattern = regexp.MustCompile(`^[a-z][a-z0-9-]{0,39}$`)

// ImplementedCapabilities derives the interface-backed capability flags from
// the interfaces p actually implements.
func ImplementedCapabilities(p Provider) Capabilities {
	_, search := p.(Searcher)
	_, tree := p.(TreeReader)
	_, browse := p.(TreeBrowser)
	_, write := p.(PageWriter)
	_, upload := p.(AssetUploader)
	_, appendSrc := p.(SourceAppender)
	return Capabilities{Search: search, ReadTree: tree, BrowseTree: browse, WritePages: write, UploadAssets: upload, AppendSources: appendSrc}
}

// ValidateProvider checks the provider id and that declared capabilities match
// the implemented interfaces in both directions.
func ValidateProvider(p Provider) error {
	if p == nil {
		return errors.New("datasource: nil provider")
	}
	if !providerIDPattern.MatchString(p.ID()) {
		return fmt.Errorf("datasource: invalid provider id %q", p.ID())
	}
	decl, impl := p.Capabilities(), ImplementedCapabilities(p)
	check := []struct {
		name       string
		decl, impl bool
	}{
		{"Search", decl.Search, impl.Search},
		{"ReadTree", decl.ReadTree, impl.ReadTree},
		{"BrowseTree", decl.BrowseTree, impl.BrowseTree},
		{"WritePages", decl.WritePages, impl.WritePages},
		{"UploadAssets", decl.UploadAssets, impl.UploadAssets},
		{"AppendSources", decl.AppendSources, impl.AppendSources},
	}
	for _, c := range check {
		if c.decl != c.impl {
			return fmt.Errorf("datasource: provider %q declares %s=%v but implementation says %v", p.ID(), c.name, c.decl, c.impl)
		}
	}
	if decl.UpdateInPlace && !decl.WritePages {
		return fmt.Errorf("datasource: provider %q declares UpdateInPlace without WritePages", p.ID())
	}
	return nil
}

// Capability returns p as capability interface T (e.g. Searcher), or
// ErrUnsupported when p does not implement it.
func Capability[T any](p Provider) (T, error) {
	if c, ok := p.(T); ok {
		return c, nil
	}
	var zero T
	return zero, fmt.Errorf("%w: %s lacks %T", ErrUnsupported, p.ID(), (*T)(nil))
}

// Registry holds the available providers by id.
type Registry struct {
	mu        sync.RWMutex
	providers map[string]Provider
}

// NewRegistry returns an empty registry.
func NewRegistry() *Registry { return &Registry{providers: map[string]Provider{}} }

// Register validates and adds p.
func (r *Registry) Register(p Provider) error {
	if err := ValidateProvider(p); err != nil {
		return err
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if _, dup := r.providers[p.ID()]; dup {
		return fmt.Errorf("datasource: provider %q already registered", p.ID())
	}
	r.providers[p.ID()] = p
	return nil
}

// Get returns the provider with id.
func (r *Registry) Get(id string) (Provider, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	p, ok := r.providers[id]
	return p, ok
}

// IDs returns registered provider ids in sorted order.
func (r *Registry) IDs() []string {
	r.mu.RLock()
	defer r.mu.RUnlock()
	ids := make([]string, 0, len(r.providers))
	for id := range r.providers {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	return ids
}
