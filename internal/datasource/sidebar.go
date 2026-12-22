package datasource

import "time"

// The Notion sidebar mirrors the connected workspace read-only: a lazily
// expanded tree and cached Markdown pages kept outside every Git repository,
// refreshed by a periodic incremental sync. These are the shapes the UI sees.

// NotionMount is something the user chose to show in the sidebar: a page
// (with its subpages), a whole database (its entries are the children), or
// a single database entry mounted on its own.
type NotionMount struct {
	ID    string `json:"id"`
	Kind  string `json:"kind"` // "page" | "database"
	Title string `json:"title,omitempty"`
	URL   string `json:"url,omitempty"`
	// ParentTitle names the database an individually mounted entry comes
	// from (display only).
	ParentTitle string `json:"parentTitle,omitempty"`
}

// NotionNode is one page or database of the sidebar tree. A database is a
// container: its children are its entries, and it never opens as a page.
type NotionNode struct {
	ID       string `json:"id"`
	Title    string `json:"title"`
	Kind     string `json:"kind"` // "page" | "database"
	ParentID string `json:"parentId,omitempty"`
	URL      string `json:"url,omitempty"`
	// LastEditedAt is the remote edit time of the version Iris last read.
	LastEditedAt time.Time `json:"lastEditedAt,omitzero"`
	// HasChildren: the node may have children (true until they are loaded).
	HasChildren bool `json:"hasChildren"`
	// ChildrenLoaded: ChildIDs is the node's listed children.
	ChildrenLoaded bool     `json:"childrenLoaded"`
	ChildIDs       []string `json:"childIds,omitempty"`
	// Cached: the page's Markdown is stored locally.
	Cached   bool      `json:"cached"`
	SyncedAt time.Time `json:"syncedAt,omitzero"`
	// Inaccessible: deleted, or no longer shared with this connection.
	Inaccessible bool `json:"inaccessible,omitempty"`
}

// NotionSidebarState is everything the sidebar renders.
type NotionSidebarState struct {
	Connected bool `json:"connected"`
	// ScopeKey identifies the connection the tree belongs to (an opaque
	// hash, never a credential). It changes with every new sign-in, account
	// or token, even while Connected stays true, so the UI can drop pages
	// and results of the previous connection. "" when disconnected.
	ScopeKey string `json:"scopeKey,omitempty"`
	// NeedsReauth: the stored authorization was rejected by Notion.
	NeedsReauth   bool      `json:"needsReauth,omitempty"`
	Method        string    `json:"method,omitempty"`
	WorkspaceName string    `json:"workspaceName,omitempty"`
	AccountLabel  string    `json:"accountLabel,omitempty"`
	Syncing       bool      `json:"syncing"`
	LastSyncedAt  time.Time `json:"lastSyncedAt,omitzero"`
	LastError     string    `json:"lastError,omitempty"`
	// Mounts is what the user chose to show; RootIDs are their nodes.
	Mounts []NotionMount `json:"mounts"`
	// RootsLoaded: the mount list is known (the cache index was read).
	RootsLoaded bool                  `json:"rootsLoaded"`
	RootIDs     []string              `json:"rootIds"`
	Nodes       map[string]NotionNode `json:"nodes"`
	// IntervalMinutes is the background sync period.
	IntervalMinutes int `json:"intervalMinutes"`
}

// NotionPage is a page read for the read-only reader.
type NotionPage struct {
	ID           string    `json:"id"`
	Title        string    `json:"title"`
	Kind         string    `json:"kind"`
	URL          string    `json:"url,omitempty"`
	Markdown     string    `json:"markdown"`
	LastEditedAt time.Time `json:"lastEditedAt,omitzero"`
	SyncedAt     time.Time `json:"syncedAt,omitzero"`
	// CachePath is the local Markdown copy (outside every Git repository).
	CachePath string `json:"cachePath,omitempty"`
	// FromCache: served from the local copy without contacting Notion.
	FromCache bool `json:"fromCache"`
	Truncated bool `json:"truncated,omitempty"`
}

// Notion sync event kinds.
const (
	NotionSyncStarted      = "started"
	NotionSyncFinished     = "finished"
	NotionSyncFailed       = "failed"
	NotionSyncUpdated      = "updated"
	NotionSyncDisconnected = "disconnected"
)

// NotionSyncEvent reports a sync transition or a cache change, with the
// resulting sidebar state so the UI never has to poll.
type NotionSyncEvent struct {
	Kind string `json:"kind"`
	// ScopeKey is State.ScopeKey: the connection this event belongs to.
	ScopeKey string             `json:"scopeKey,omitempty"`
	State    NotionSidebarState `json:"state"`
}
