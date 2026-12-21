package fileassoc

import (
	"path/filepath"
	"strings"
)

// MarkdownExtensions are the filename extensions Iris registers and handles.
var MarkdownExtensions = []string{"md", "markdown", "mdown", "mkd", "mkdn"}

// PrimaryMarkdownUTI is the standard macOS UTI for Markdown files.
const PrimaryMarkdownUTI = "net.daringfireball.markdown"

// SecondaryMarkdownUTI is an alternate UTI some apps register for Markdown files.
const SecondaryMarkdownUTI = "public.markdown"

// DefaultAppStatus describes whether Iris is currently the OS default app for Markdown files.
type DefaultAppStatus struct {
	Supported          bool   `json:"supported"`
	CanSet             bool   `json:"canSet"`
	IsDefault          bool   `json:"isDefault"`
	BundleID           string `json:"bundleId"`
	CurrentHandlerID   string `json:"currentHandlerId"`
	CurrentHandlerName string `json:"currentHandlerName"`
	Reason             string `json:"reason,omitempty"`
}

// DefaultAppChangeEvent is emitted when the user triggers default-app takeover from the native menu bar.
type DefaultAppChangeEvent struct {
	Status  DefaultAppStatus `json:"status"`
	Message string           `json:"message,omitempty"`
	Error   string           `json:"error,omitempty"`
}

// GetMarkdownDefaultStatus inspects the system's current default handler for .md files.
func GetMarkdownDefaultStatus() DefaultAppStatus {
	return getMarkdownDefaultStatus()
}

// SetDefaultMarkdownApp sets Iris as the system default application for Markdown files.
func SetDefaultMarkdownApp() (DefaultAppStatus, error) {
	return setDefaultMarkdownApp()
}

func appDisplayNameFromPath(appPath, fallbackBundleID string) string {
	trimmed := strings.TrimRight(strings.TrimSpace(appPath), "/")
	if trimmed != "" {
		base := filepath.Base(trimmed)
		if base != "" && base != "." && base != "/" {
			if strings.HasSuffix(strings.ToLower(base), ".app") && len(base) > 4 {
				return base[:len(base)-4]
			}
			return base
		}
	}
	return fallbackBundleID
}

func isPackagedAppBundle(bundleID, bundlePath string) bool {
	if strings.TrimSpace(bundleID) == "" {
		return false
	}
	clean := strings.TrimRight(strings.TrimSpace(bundlePath), "/")
	return strings.HasSuffix(strings.ToLower(clean), ".app")
}

func dedupeUTIs(candidates []string) []string {
	seen := make(map[string]struct{}, len(candidates))
	out := make([]string, 0, len(candidates))
	for _, raw := range candidates {
		u := strings.TrimSpace(raw)
		if u == "" {
			continue
		}
		key := strings.ToLower(u)
		if _, ok := seen[key]; ok {
			continue
		}
		seen[key] = struct{}{}
		out = append(out, u)
	}
	return out
}
