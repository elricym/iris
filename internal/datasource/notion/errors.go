package notion

import (
	"context"
	"errors"
	"fmt"
	"net"
	"strings"
	"time"

	"iris/internal/datasource"
	"iris/internal/i18n"
	"iris/internal/mcpclient"
)

// Error classes the drivers report. Every error the provider returns is a
// *datasource.UserError whose message is localized and whose wrapped chain is
// a *safeError: typed classes only, never remote text (HTTP bodies, tool
// output, OAuth error descriptions), so nothing a server echoes back — a
// token included — can surface through Error() or errors.Unwrap.
var (
	ErrNotConnected   = errors.New("notion: not connected")
	ErrReauthRequired = errors.New("notion: authorization expired or revoked")
	ErrInaccessible   = errors.New("notion: object not found or not shared with this connection")
	ErrInvalidToken   = errors.New("notion: malformed integration token")
	ErrUnexpected     = errors.New("notion: unexpected response")
	ErrMissingTools   = errors.New("notion: MCP server lacks required tools")
)

// apiError is a non-retryable Notion failure: an HTTP status and a Notion
// error code (both validated), never the server's message.
type apiError struct {
	Status int    // HTTP status, 0 for MCP tool errors
	Code   string // Notion error code, e.g. "object_not_found"
	kind   error  // ErrInaccessible / ErrReauthRequired / nil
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
	return b.String()
}

func (e *apiError) Unwrap() error { return e.kind }

// knownCodes is the allow-list of error codes kept in error chains: Notion
// REST / MCP codes, OAuth 2.0 codes (RFC 6749 / 6750), and the driver's own.
// A character-class filter is not enough: a token such as "ntn_…" is a
// perfectly well-formed identifier, so any unknown code is dropped.
var knownCodes = map[string]bool{
	// Notion API
	"unauthorized": true, "restricted_resource": true, "object_not_found": true, "rate_limited": true,
	"validation_error": true, "conflict_error": true, "internal_server_error": true, "service_unavailable": true,
	"invalid_json": true, "invalid_request_url": true, "invalid_request": true, "missing_version": true,
	"database_connection_unavailable": true, "gateway_timeout": true,
	// OAuth 2.0
	"invalid_grant": true, "invalid_token": true, "invalid_client": true, "access_denied": true,
	"insufficient_scope": true, "temporarily_unavailable": true, "server_error": true,
	"unauthorized_client": true, "unsupported_grant_type": true, "invalid_scope": true,
	// Iris
	"rpc_error": true, "archived": true,
}

// safeCode keeps only allow-listed error codes such as "object_not_found".
func safeCode(code string) string {
	code = strings.TrimSpace(code)
	if knownCodes[code] {
		return code
	}
	return ""
}

// netError is the secret-free stand-in for a transport failure.
type netError struct{ timeout bool }

func (e *netError) Error() string {
	if e.timeout {
		return "notion: network timeout"
	}
	return "notion: network error"
}
func (e *netError) Timeout() bool   { return e.timeout }
func (e *netError) Temporary() bool { return true }

var _ net.Error = (*netError)(nil)

// safeSentinels are the classes preserved through sanitize. Their texts are
// constants of this program.
var safeSentinels = []error{
	context.Canceled, context.DeadlineExceeded,
	ErrNotConnected, ErrReauthRequired, ErrInaccessible, ErrInvalidToken, ErrUnexpected, ErrMissingTools, ErrNotAPage,
	datasource.ErrUnsupported, datasource.ErrRateLimited, datasource.ErrAuthCancelled,
	datasource.ErrCredentialNotFound, datasource.ErrKeychainUnavailable, datasource.ErrKeychainLocked,
	datasource.ErrKeychainDenied, datasource.ErrKeychainCancelled, datasource.ErrNoSecureStore,
	datasource.ErrPlaintextNotAllowed, datasource.ErrSecretTooLarge, datasource.ErrInsecureCredentialPath,
	mcpclient.ErrUnauthorized, mcpclient.ErrSessionExpired, mcpclient.ErrNoResponse,
	mcpclient.ErrStateMismatch, mcpclient.ErrIssuerMismatch, mcpclient.ErrCallbackTimeout,
	mcpclient.ErrRegistrationNotOffered, mcpclient.ErrPKCEUnsupported, mcpclient.ErrPublicClientRejected,
	mcpclient.ErrNoGrant, mcpclient.ErrReauthRequired, mcpclient.ErrRevoked, mcpclient.ErrPersistFailed,
	mcpclient.ErrRevocationUnsupported, mcpclient.ErrResourceMismatch, mcpclient.ErrGrantReplaced,
}

// safeError carries only the classes of an error.
type safeError struct {
	msg    string
	causes []error
}

func (e *safeError) Error() string   { return e.msg }
func (e *safeError) Unwrap() []error { return e.causes }

// sanitize reduces err to its classes: known sentinels, the status / code of
// an API, HTTP or OAuth error, a rate limit's Retry-After, and whether it was
// a network failure. All remote text is dropped.
func sanitize(err error) error {
	if err == nil {
		return nil
	}
	if se, ok := err.(*safeError); ok {
		return se
	}
	s := &safeError{}
	for _, sent := range safeSentinels {
		if errors.Is(err, sent) {
			s.causes = append(s.causes, sent)
		}
	}
	var rl *datasource.RateLimitError
	if errors.As(err, &rl) {
		s.causes = append(s.causes, &datasource.RateLimitError{RetryAfter: rl.RetryAfter})
	}
	var ae *apiError
	if errors.As(err, &ae) {
		s.causes = append(s.causes, &apiError{Status: ae.Status, Code: safeCode(ae.Code), kind: ae.kind})
	}
	var he *mcpclient.HTTPError
	if errors.As(err, &he) {
		s.causes = append(s.causes, &apiError{Status: he.StatusCode})
	}
	var oe *mcpclient.OAuthError
	if errors.As(err, &oe) {
		s.causes = append(s.causes, &apiError{Status: oe.StatusCode, Code: safeCode(oe.Code)})
	}
	var ne net.Error
	if errors.As(err, &ne) {
		s.causes = append(s.causes, &netError{timeout: ne.Timeout()})
	}
	names := make([]string, 0, len(s.causes))
	for _, c := range s.causes {
		names = append(names, c.Error())
	}
	if len(names) == 0 {
		s.msg = "notion: request failed"
	} else {
		s.msg = strings.Join(names, "; ")
	}
	return s
}

func userErr(err error, msg string) error {
	return &datasource.UserError{Msg: msg, Err: sanitize(err)}
}

// friendly turns a driver error into a localized *datasource.UserError whose
// chain is sanitized.
func friendly(err error) error {
	if err == nil {
		return nil
	}
	var ue *datasource.UserError
	if errors.As(err, &ue) {
		return &datasource.UserError{Msg: ue.Msg, Err: sanitize(ue.Err)}
	}
	var rl *datasource.RateLimitError
	var ae *apiError
	var ne net.Error
	var tool *mcpclient.ToolError
	var he *mcpclient.HTTPError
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
	case errors.Is(err, mcpclient.ErrGrantReplaced):
		return userErr(err, i18n.T("Notion 授权已在其他窗口中更换，请重试"))
	case errors.Is(err, ErrNotConnected), errors.Is(err, mcpclient.ErrRevoked):
		return userErr(err, i18n.T("尚未连接 Notion"))
	case errors.Is(err, ErrReauthRequired), errors.Is(err, mcpclient.ErrReauthRequired), errors.Is(err, mcpclient.ErrUnauthorized):
		return userErr(err, i18n.T("Notion 授权已失效，请重新连接"))
	case errors.Is(err, ErrInvalidToken):
		return userErr(err, i18n.T("Token 格式无效：应以 ntn_ 或 secret_ 开头"))
	case errors.Is(err, ErrNotAPage):
		return userErr(err, i18n.T("这是一个数据库，不是页面：请在侧栏中展开它查看其中的条目"))
	case errors.Is(err, ErrInaccessible):
		return userErr(err, i18n.T("无法访问该页面：它可能已被删除，或未授权给当前连接"))
	case errors.Is(err, datasource.ErrUnsupported):
		return userErr(err, i18n.T("当前连接方式不支持此操作"))
	case errors.Is(err, ErrMissingTools):
		return userErr(err, i18n.T("Notion MCP 服务缺少搜索或读取工具，暂时无法使用"))
	case errors.Is(err, datasource.ErrKeychainLocked), errors.Is(err, datasource.ErrKeychainDenied), errors.Is(err, datasource.ErrKeychainCancelled):
		return userErr(err, i18n.T("无法访问钥匙串：请解锁钥匙串并允许 Iris 访问后重试"))
	case errors.Is(err, datasource.ErrInsecureCredentialPath):
		return userErr(err, i18n.T("无法安全保存 Notion 凭证：~/.iris/credentials 是符号链接、权限不安全或位于 Git 仓库中"))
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
	case errors.As(err, &he):
		return userErr(err, fmt.Sprintf(i18n.T("Notion 请求失败（HTTP %d）"), he.StatusCode))
	}
	return userErr(err, i18n.T("Notion 请求失败"))
}
