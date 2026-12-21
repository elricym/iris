//go:build !darwin || ios

package fileassoc

import "errors"

func getMarkdownDefaultStatus() DefaultAppStatus {
	return DefaultAppStatus{
		Supported: false,
		CanSet:    false,
		Reason:    "仅 macOS 支持设置系统默认 Markdown 应用",
	}
}

func setDefaultMarkdownApp() (DefaultAppStatus, error) {
	st := getMarkdownDefaultStatus()
	return st, errors.New(st.Reason)
}
