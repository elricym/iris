//go:build !darwin || ios

package fileassoc

import (
	"errors"

	"iris/internal/i18n"
)

func getMarkdownDefaultStatus() DefaultAppStatus {
	return DefaultAppStatus{
		Supported: false,
		CanSet:    false,
		Reason:    i18n.T("仅 macOS 支持设置系统默认打开方式"),
	}
}

func setDefaultMarkdownApp() (DefaultAppStatus, error) {
	st := getMarkdownDefaultStatus()
	return st, errors.New(st.Reason)
}

func restoreDefaultMarkdownApp() (DefaultAppStatus, error) {
	st := getMarkdownDefaultStatus()
	return st, errors.New(st.Reason)
}
