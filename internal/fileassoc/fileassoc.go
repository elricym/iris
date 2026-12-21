package fileassoc

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
)

// PrimaryMarkdownUTI is the standard macOS UTI for Markdown files (.md / .markdown).
const PrimaryMarkdownUTI = "net.daringfireball.markdown"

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

// DefaultAppChangeEvent is emitted when default-app takeover is triggered from the native menu bar.
type DefaultAppChangeEvent struct {
	Status  DefaultAppStatus `json:"status"`
	Message string           `json:"message,omitempty"`
	Error   string           `json:"error,omitempty"`
}

// GetMarkdownDefaultStatus inspects the system's current default handler for .md files.
func GetMarkdownDefaultStatus() DefaultAppStatus {
	return getMarkdownDefaultStatus()
}

// SetDefaultMarkdownApp sets Iris as the macOS default app for the primary Markdown UTI
// (at most one system confirmation dialog, while all other declared types rely on Info.plist Owner rank).
func SetDefaultMarkdownApp() (DefaultAppStatus, error) {
	return setDefaultMarkdownApp()
}

// RestoreDefaultMarkdownApp restores the previous default application for the primary Markdown UTI.
func RestoreDefaultMarkdownApp() (DefaultAppStatus, error) {
	return restoreDefaultMarkdownApp()
}

type handlerBackup struct {
	Handlers map[string]string `json:"handlers"`
}

func defaultBackupPath() string {
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return ""
	}
	return filepath.Join(home, ".iris", "default_app_backup.json")
}

func loadHandlerBackup(path string) map[string]string {
	out := make(map[string]string)
	if path == "" {
		return out
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return out
	}
	var b handlerBackup
	if err := json.Unmarshal(raw, &b); err == nil && b.Handlers != nil {
		for k, v := range b.Handlers {
			if strings.TrimSpace(k) != "" && strings.TrimSpace(v) != "" {
				out[k] = v
			}
		}
	}
	return out
}

func saveHandlerBackup(path string, handlers map[string]string) error {
	if path == "" {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	data, err := json.MarshalIndent(handlerBackup{Handlers: handlers}, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(path, data, 0o644)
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
