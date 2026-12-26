package gdrive

import (
	"context"
	"errors"
	"net"

	"iris/internal/datasource"
	"iris/internal/i18n"
)

// Typed errors returned by the Google Drive provider and client.
var (
	ErrNotConnected           = errors.New("gdrive: not connected")
	ErrReauth                 = errors.New("gdrive: authorization expired or revoked")
	ErrInaccessible           = errors.New("gdrive: file is not accessible")
	ErrExportTooLarge         = errors.New("gdrive: file exceeds Google Drive 10 MB export limit")
	ErrOAuthClientNotReady    = errors.New("gdrive: OAuth client is not configured")
	ErrInvalidOAuthClient     = errors.New("gdrive: invalid OAuth client configuration")
	ErrNotAFile               = errors.New("gdrive: folder cannot be opened as a file")
	ErrChangeTokenExpired     = errors.New("gdrive: change page token expired")
	ErrRateLimited            = errors.New("gdrive: rate limited")
	ErrUnexpected             = errors.New("gdrive: unexpected response")
)

func userErr(err error, msg string) error {
	return &datasource.UserError{Msg: msg, Err: err}
}

// friendly turns internal Google Drive errors into concise, secret-free,
// localized messages suitable for the UI.
func friendly(err error) error {
	if err == nil {
		return nil
	}
	var ue *datasource.UserError
	if errors.As(err, &ue) {
		return err
	}
	switch {
	case errors.Is(err, datasource.ErrAuthCancelled):
		return userErr(err, i18n.T("已取消连接"))
	case errors.Is(err, ErrOAuthClientNotReady):
		return userErr(err, i18n.T("尚未配置 Google OAuth 客户端。请在设置中导入 Desktop credentials.json，或使用内置客户端构建。"))
	case errors.Is(err, ErrInvalidOAuthClient):
		return userErr(err, i18n.T("Google OAuth 客户端配置无效，请检查 Client ID 和 Client Secret"))
	case errors.Is(err, ErrNotConnected):
		return userErr(err, i18n.T("尚未连接 Google Drive"))
	case errors.Is(err, ErrReauth):
		return userErr(err, i18n.T("Google Drive 授权已失效或过期（若使用测试状态的应用，授权 7 天后会重置），请重新登录"))
	case errors.Is(err, ErrInaccessible):
		return userErr(err, i18n.T("该 Google Drive 文件已无法访问：可能已被删除、移至回收站或未授权给当前连接"))
	case errors.Is(err, ErrExportTooLarge):
		return userErr(err, i18n.T("该 Google 文档超过 10 MB 导出上限，请在 Google Drive 网页中打开查看"))
	case errors.Is(err, ErrNotAFile):
		return userErr(err, i18n.T("文件夹不能作为文档打开，请在侧边栏中展开查看其中的文件"))
	case errors.Is(err, ErrRateLimited):
		return userErr(err, i18n.T("Google Drive 请求过于频繁，请稍后重试"))
	case errors.Is(err, context.DeadlineExceeded):
		return userErr(err, i18n.T("连接 Google Drive 超时，请稍后重试"))
	case errors.Is(err, context.Canceled):
		return err
	}
	var netErr net.Error
	if errors.As(err, &netErr) {
		return userErr(err, i18n.T("无法连接 Google Drive，请检查网络后重试"))
	}
	return userErr(err, i18n.T("Google Drive 请求失败，请稍后重试"))
}

// IsInaccessible reports whether err indicates a deleted, trashed, or unshared file.
func IsInaccessible(err error) bool {
	return errors.Is(err, ErrInaccessible)
}
