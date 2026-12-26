package datasource

import "time"

// The Google Drive sidebar mirrors authorized Drive files and folders read-only:
// cached Markdown/text and bounded binary blobs kept outside every Git repository,
// refreshed by a periodic incremental sync (Changes API). These are the shapes
// the UI sees.

// GDriveMount is a file or folder the user mounted into the sidebar.
type GDriveMount struct {
	ID          string `json:"id"`
	Kind        string `json:"kind"` // "folder" | "doc" | "sheet" | "slide" | "file"
	MimeType    string `json:"mimeType,omitempty"`
	Title       string `json:"title,omitempty"`
	URL         string `json:"url,omitempty"`
	ParentTitle string `json:"parentTitle,omitempty"`
}

// GDriveNode is one file or folder of the Google Drive sidebar tree.
// Folders are containers and never open as files.
type GDriveNode struct {
	ID           string    `json:"id"`
	Title        string    `json:"title"`
	Kind         string    `json:"kind"` // "folder" | "doc" | "sheet" | "slide" | "file"
	MimeType     string    `json:"mimeType,omitempty"`
	ParentID     string    `json:"parentId,omitempty"`
	URL          string    `json:"url,omitempty"`
	Size         int64     `json:"size,omitempty"`
	LastEditedAt time.Time `json:"lastEditedAt,omitzero"`
	MD5Checksum  string    `json:"md5Checksum,omitempty"`
	// HasChildren is true for folders (until children are known to be empty).
	HasChildren    bool      `json:"hasChildren"`
	ChildrenLoaded bool      `json:"childrenLoaded"`
	ChildIDs       []string  `json:"childIds,omitempty"`
	Cached         bool      `json:"cached"`
	SyncedAt       time.Time `json:"syncedAt,omitzero"`
	Inaccessible   bool      `json:"inaccessible,omitempty"`
	IsShortcut     bool      `json:"isShortcut,omitempty"`
	TargetID       string    `json:"targetId,omitempty"`
}

// GDriveSidebarState is everything the Google Drive sidebar renders.
type GDriveSidebarState struct {
	Connected       bool                  `json:"connected"`
	ScopeKey        string                `json:"scopeKey,omitempty"`
	NeedsReauth     bool                  `json:"needsReauth,omitempty"`
	Method          string                `json:"method,omitempty"` // "google-picker" | "google-oauth"
	PickerOnly      bool                  `json:"pickerOnly,omitempty"`
	WorkspaceName   string                `json:"workspaceName,omitempty"`
	AccountLabel    string                `json:"accountLabel,omitempty"`
	Syncing         bool                  `json:"syncing"`
	LastSyncedAt    time.Time             `json:"lastSyncedAt,omitzero"`
	LastError       string                `json:"lastError,omitempty"`
	Mounts          []GDriveMount         `json:"mounts"`
	RootsLoaded     bool                  `json:"rootsLoaded"`
	RootIDs         []string              `json:"rootIds"`
	Nodes           map[string]GDriveNode `json:"nodes"`
	IntervalMinutes int                   `json:"intervalMinutes"`
}

// GDriveFile is a file read for the read-only viewer.
type GDriveFile struct {
	ID       string `json:"id"`
	Title    string `json:"title"`
	Kind     string `json:"kind"`
	MimeType string `json:"mimeType,omitempty"`
	URL      string `json:"url,omitempty"`
	// RenderMode selects the frontend renderer:
	// "markdown" | "csv" | "code" | "pdf" | "image" | "media" | "html" | "unsupported"
	RenderMode string `json:"renderMode"`
	// Content holds text for markdown, csv, or code files.
	Content string `json:"content,omitempty"`
	// AssetURL is the local loopback assetserver URL for binary/embedded files.
	AssetURL     string    `json:"assetUrl,omitempty"`
	Extension    string    `json:"extension,omitempty"`
	Size         int64     `json:"size,omitempty"`
	LastEditedAt time.Time `json:"lastEditedAt,omitzero"`
	SyncedAt     time.Time `json:"syncedAt,omitzero"`
	CachePath    string    `json:"cachePath,omitempty"`
	FromCache    bool      `json:"fromCache"`
	Truncated    bool      `json:"truncated,omitempty"`
	// Note carries a localized hint (e.g. first-sheet CSV export notice or size limit).
	Note string `json:"note,omitempty"`
}

// GDrive sync event kinds (same lifecycle values as Notion).
const (
	GDriveSyncStarted      = "started"
	GDriveSyncFinished     = "finished"
	GDriveSyncFailed       = "failed"
	GDriveSyncUpdated      = "updated"
	GDriveSyncDisconnected = "disconnected"
)

// GDriveSyncEvent reports a Google Drive sync transition or cache change.
type GDriveSyncEvent struct {
	Kind     string             `json:"kind"`
	ScopeKey string             `json:"scopeKey,omitempty"`
	State    GDriveSidebarState `json:"state"`
}

// GDriveOAuthClientStatus reports whether an OAuth Desktop Client is configured
// for Google Drive, without ever exposing client secrets.
type GDriveOAuthClientStatus struct {
	Configured   bool   `json:"configured"`
	Source       string `json:"source,omitempty"` // "builtin" | "env" | "custom" | ""
	ClientIDHint string `json:"clientIdHint,omitempty"`
}

// GDriveBrowseItem is one file, folder, or shared drive returned when browsing Drive.
type GDriveBrowseItem struct {
	ID           string    `json:"id"`
	Kind         string    `json:"kind"` // "folder" | "doc" | "sheet" | "slide" | "file"
	MimeType     string    `json:"mimeType,omitempty"`
	Title        string    `json:"title"`
	URL          string    `json:"url,omitempty"`
	ParentID     string    `json:"parentId,omitempty"`
	Size         int64     `json:"size,omitempty"`
	EditedAt     time.Time `json:"editedAt,omitzero"`
	IsSharedDrive bool     `json:"isSharedDrive,omitempty"`
}
