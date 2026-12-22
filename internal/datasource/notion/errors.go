package notion

import (
	"context"
	"errors"
	"fmt"
	"net"
	"regexp"
	"strings"
	"time"

	"iris/internal/datasource"
	"iris/internal/i18n"
	"iris/internal/mcpclient"
)

// Error classes the drivers report. User-facing errors wrap one of these in a
// *datasource.UserError whose message is localized and carries no secrets.
var (
	ErrNotConnected   = errors.New("notion: not connected")
	ErrReauthRequired = errors.New("notion: authorization expired or revoked")
	ErrInaccessible   = errors.New("notion: object not found or not shared with this connection")
	ErrInvalidToken   = errors.New("notion: malformed integration token")
	ErrUnexpected     = errors.New("notion: unexpected response")
	ErrMissingTools   = errors.New("notion: MCP server lacks required tools")
)

// apiError is a non-retryable Notion failure (REST status or MCP tool error).
type apiError struct {
	Status  int    // HTTP status, 0 for MCP tool errors
	Code    string // Notion error code, e.g. "object_not_found"
	Message string // already redacted
	kind    error  // ErrInaccessible / ErrReauthRequired / nil
}

func (e *apiError) Error() string {
	var b strings.Builder
	b.WriteString("notion API error")
	if e.Status != 0 {
		fmt.Fprintf(&b, " (HTTP %d)", e.Status)
	}
	if e.Code != "" {
		b.WriteString(" " + e.Code)
	}
	if e.Message != "" {
		b.WriteString(": " + e.Message)
	}
	return b.String()
}

func (e *apiError) Unwrap() error { return e.kind }

// Token shapes Notion issues: internal integration tokens (ntn_…, legacy
// secret_…) and OAuth bearer tokens in JWT-like or opaque form.
var secretPattern = regexp.MustCompile(`\b(?:ntn|secret)_[A-Za-z0-9_\-]{8,}|\b[Bb]earer\s+[A-Za-z0-9._~+/=\-]{8,}`)

// redact removes every secret it knows or recognizes from s.
func redact(s string, secrets ...string) string {
	for _, sec := range secrets {
		if len(sec) >= 6 {
			s = strings.ReplaceAll(s, sec, "[redacted]")
		}
	}
	s = secretPattern.ReplaceAllString(s, "[redacted]")
	if len([]rune(s)) > 240 {
		s = string([]rune(s)[:240]) + "…"
	}
	return s
}

func userErr(err error, msg string) error {
	return &datasource.UserError{Msg: msg, Err: err}
}

// friendly turns a driver error into a localized *datasource.UserError. The
// wrapped error keeps its class for errors.Is; its text is never shown.
func friendly(err error) error {
	if err == nil {
		return nil
	}
	var ue *datasource.UserError
	if errors.As(err, &ue) {
		return err
	}
	var rl *datasource.RateLimitError
	var ae *apiError
	var ne net.Error
	var tool *mcpclient.ToolError
	switch {
	case errors.Is(err, context.Canceled):
		return userErr(err, i18n.T("操作已取消"))
	case errors.Is(err, context.DeadlineExceeded):
		return userErr(err, i18n.T("Notion 响应超时，请稍后重试"))
	case errors.Is(err, mcpclient.ErrCallbackTimeout):
		return userErr(err, i18n.T("等待浏览器授权超时，请重新连接"))
	case errors.Is(err, mcpclient.ErrStateMismatch), errors.Is(err, mcpclient.ErrIssuerMismatch):
		return userErr(err, i18n.T("授权回调校验失败，请重新连接"))
	case errors.As(err, &rl):
		if rl.RetryAfter > 0 {
			secs := int((rl.RetryAfter + time.Second - 1) / time.Second)
			return userErr(err, fmt.Sprintf(i18n.T("Notion 请求过于频繁，请 %d 秒后重试"), secs))
		}
		return userErr(err, i18n.T("Notion 请求过于频繁，请稍后重试"))
	case errors.Is(err, ErrNotConnected), errors.Is(err, mcpclient.ErrRevoked):
		return userErr(err, i18n.T("尚未连接 Notion"))
	case errors.Is(err, ErrReauthRequired), errors.Is(err, mcpclient.ErrReauthRequired), errors.Is(err, mcpclient.ErrUnauthorized):
		return userErr(err, i18n.T("Notion 授权已失效，请重新连接"))
	case errors.Is(err, ErrInvalidToken):
		return userErr(err, i18n.T("Token 格式无效：应以 ntn_ 或 secret_ 开头"))
	case errors.Is(err, ErrInaccessible):
		return userErr(err, i18n.T("无法访问该页面：它可能已被删除，或未授权给当前连接"))
	case errors.Is(err, datasource.ErrUnsupported):
		return userErr(err, i18n.T("当前连接方式不支持此操作"))
	case errors.Is(err, ErrMissingTools):
		return userErr(err, i18n.T("Notion MCP 服务缺少搜索或读取工具，暂时无法使用"))
	case errors.Is(err, datasource.ErrKeychainLocked), errors.Is(err, datasource.ErrKeychainDenied), errors.Is(err, datasource.ErrKeychainCancelled):
		return userErr(err, i18n.T("无法访问钥匙串：请解锁钥匙串并允许 Iris 访问后重试"))
	case errors.Is(err, datasource.ErrNoSecureStore), errors.Is(err, datasource.ErrKeychainUnavailable):
		return userErr(err, i18n.T("此设备没有可用的安全凭证存储，无法保存 Notion 凭证"))
	case errors.As(err, &ae):
		if ae.Status != 0 {
			return userErr(err, fmt.Sprintf(i18n.T("Notion 请求失败（HTTP %d）"), ae.Status))
		}
		return userErr(err, i18n.T("Notion 请求失败"))
	case errors.As(err, &tool):
		return userErr(err, i18n.T("Notion 请求失败"))
	case errors.As(err, &ne):
		return userErr(err, i18n.T("无法连接 Notion，请检查网络后重试"))
	case errors.Is(err, ErrUnexpected):
		return userErr(err, i18n.T("Notion 返回了无法识别的数据"))
	}
	var he *mcpclient.HTTPError
	if errors.As(err, &he) {
		return userErr(err, fmt.Sprintf(i18n.T("Notion 请求失败（HTTP %d）"), he.StatusCode))
	}
	return userErr(err, i18n.T("Notion 请求失败"))
}
