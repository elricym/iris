package datasource

import "time"

// The Notion sidebar mirrors the connected workspace read-only: a lazily
// expanded tree and cached Markdown pages kept outside every Git repository,
// refreshed by a periodic incremental sync. These are the shapes the UI sees.

// NotionNode is one page or database of the sidebar tree.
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
	// NeedsReauth: the stored authorization was rejected by Notion.
	NeedsReauth   bool      `json:"needsReauth,omitempty"`
	Method        string    `json:"method,omitempty"`
	WorkspaceName string    `json:"workspaceName,omitempty"`
	AccountLabel  string    `json:"accountLabel,omitempty"`
	Syncing       bool      `json:"syncing"`
	LastSyncedAt  time.Time `json:"lastSyncedAt,omitzero"`
	LastError     string    `json:"lastError,omitempty"`
	// RootsLoaded: RootIDs reflects a completed root listing.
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
	Kind  string             `json:"kind"`
	State NotionSidebarState `json:"state"`
}
