package fileassoc

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

// PrimaryMarkdownUTI is the standard macOS UTI for Markdown files.
const PrimaryMarkdownUTI = "net.daringfireball.markdown"

// SecondaryMarkdownUTI is an alternate UTI some apps register for Markdown files.
const SecondaryMarkdownUTI = "public.markdown"

// FileGroupID identifies a logical set of file extensions that Iris can take over as default handler.
type FileGroupID string

const (
	GroupMarkdown FileGroupID = "markdown"
	GroupConfig   FileGroupID = "config"
	GroupText     FileGroupID = "text"
	GroupTable    FileGroupID = "table"
	GroupCode     FileGroupID = "code"
)

// FileGroupSpec defines a group of file types that Iris natively renders and can claim on macOS.
type FileGroupSpec struct {
	ID          FileGroupID
	Label       string
	Description string
	Extensions  []string
	ExtraUTIs   []string
}

// MarkdownExtensions are all Markdown filename extensions Iris registers and handles.
var MarkdownExtensions = []string{
	"md", "markdown", "mdx", "mdown", "mkd", "mkdn", "mdwn", "mdtext", "mdtxt", "mdoc",
}

// RecommendedGroups lists all file-type groups Iris recommends taking over (excluding browser/PDF/media/IDE project files).
var RecommendedGroups = []FileGroupSpec{
	{
		ID:          GroupMarkdown,
		Label:       "Markdown 文档",
		Description: ".md / .markdown / .mdx / .mdown 等",
		Extensions:  MarkdownExtensions,
		ExtraUTIs:   []string{PrimaryMarkdownUTI, SecondaryMarkdownUTI},
	},
	{
		ID:          GroupConfig,
		Label:       "数据与配置",
		Description: ".json / .yaml / .toml / .xml / .plist / .ini 等",
		Extensions: []string{
			"json", "jsonc", "yaml", "yml", "toml", "xml", "plist",
			"ini", "cfg", "conf", "env", "properties",
			"gitignore", "gitattributes", "editorconfig",
		},
		ExtraUTIs: []string{
			"public.json", "public.yaml", "public.toml", "public.xml", "com.apple.property-list",
		},
	},
	{
		ID:          GroupText,
		Label:       "纯文本与日志",
		Description: ".txt / .log / .diff / .patch / .rst",
		Extensions:  []string{"txt", "log", "diff", "patch", "rst"},
		ExtraUTIs:   []string{"public.plain-text", "com.apple.log", "public.patch-file"},
	},
	{
		ID:          GroupTable,
		Label:       "CSV / TSV 表格",
		Description: ".csv / .tsv",
		Extensions:  []string{"csv", "tsv"},
		ExtraUTIs:   []string{"public.comma-separated-values-text", "public.tab-separated-values-text"},
	},
	{
		ID:          GroupCode,
		Label:       "常见源码文件",
		Description: ".go / .ts / .tsx / .js / .py / .rs / .swift / .sh / .sql / .css 等",
		Extensions: []string{
			"go", "ts", "tsx", "js", "jsx", "mjs", "cjs",
			"py", "pyi", "rs", "java", "kt", "kts", "swift",
			"c", "h", "cpp", "hpp", "cc", "cxx", "m", "mm", "cs",
			"rb", "php", "lua", "pl", "r", "dart", "zig",
			"sh", "bash", "zsh", "fish", "ps1",
			"sql", "graphql", "gql", "proto",
			"css", "scss", "sass", "less", "vue", "svelte", "astro",
			"dockerfile", "makefile", "cmake", "nix", "tf", "hcl",
		},
		ExtraUTIs: []string{"com.microsoft.typescript"},
	},
}

// FileGroupStatus summarizes the current default-handler state of one file-type group.
type FileGroupStatus struct {
	ID                 string   `json:"id"`
	Label              string   `json:"label"`
	Description        string   `json:"description"`
	Extensions         []string `json:"extensions"`
	IsDefault          bool     `json:"isDefault"`
	DefaultCount       int      `json:"defaultCount"`
	TotalCount         int      `json:"totalCount"`
	CurrentHandlerName string   `json:"currentHandlerName"`
}

// DefaultAppStatus describes whether Iris is currently the OS default app for Markdown and other recommended file groups.
type DefaultAppStatus struct {
	Supported          bool              `json:"supported"`
	CanSet             bool              `json:"canSet"`
	IsDefault          bool              `json:"isDefault"`
	AllDefault         bool              `json:"allDefault"`
	BundleID           string            `json:"bundleId"`
	CurrentHandlerID   string            `json:"currentHandlerId"`
	CurrentHandlerName string            `json:"currentHandlerName"`
	Reason             string            `json:"reason,omitempty"`
	Groups             []FileGroupStatus `json:"groups"`
}

// DefaultAppChangeEvent is emitted when default-app takeover is triggered (e.g. from the native menu bar).
type DefaultAppChangeEvent struct {
	Status  DefaultAppStatus `json:"status"`
	Message string           `json:"message,omitempty"`
	Error   string           `json:"error,omitempty"`
}

// GetMarkdownDefaultStatus inspects the system's current default handlers for Markdown and all recommended file groups.
func GetMarkdownDefaultStatus() DefaultAppStatus {
	return getMarkdownDefaultStatus()
}

// SetDefaultMarkdownApp sets Iris as the system default application for Markdown files.
func SetDefaultMarkdownApp() (DefaultAppStatus, error) {
	return setDefaultFileGroups([]string{string(GroupMarkdown)})
}

// SetDefaultFileGroups sets Iris as the system default application for the given group IDs.
// When groupIDs is empty, all recommended groups are claimed.
func SetDefaultFileGroups(groupIDs []string) (DefaultAppStatus, error) {
	return setDefaultFileGroups(groupIDs)
}

// RestoreDefaultFileGroups restores previous default applications for the recommended file groups.
func RestoreDefaultFileGroups() (DefaultAppStatus, error) {
	return restoreDefaultFileGroups()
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

func selectGroupSpecs(groupIDs []string) []FileGroupSpec {
	if len(groupIDs) == 0 {
		return RecommendedGroups
	}
	wanted := make(map[string]bool, len(groupIDs))
	for _, id := range groupIDs {
		trimmed := strings.ToLower(strings.TrimSpace(id))
		if trimmed != "" {
			wanted[trimmed] = true
		}
	}
	if len(wanted) == 0 {
		return RecommendedGroups
	}
	var selected []FileGroupSpec
	for _, spec := range RecommendedGroups {
		if wanted[string(spec.ID)] {
			selected = append(selected, spec)
		}
	}
	return selected
}

func summarizeHandlerNames(names []string) string {
	var unique []string
	for _, raw := range names {
		n := strings.TrimSpace(raw)
		if n == "" || slices.Contains(unique, n) {
			continue
		}
		unique = append(unique, n)
	}
	switch len(unique) {
	case 0:
		return ""
	case 1:
		return unique[0]
	case 2:
		return unique[0] + "、" + unique[1]
	default:
		return unique[0] + "、" + unique[1] + " 等"
	}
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
