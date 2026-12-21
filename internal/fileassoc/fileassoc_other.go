//go:build !darwin || ios

package fileassoc

import "errors"

func getMarkdownDefaultStatus() DefaultAppStatus {
	return DefaultAppStatus{
		Supported: false,
		CanSet:    false,
		Reason:    "仅 macOS 支持设置系统默认打开方式",
	}
}

func setDefaultFileGroups(_ []string) (DefaultAppStatus, error) {
	st := getMarkdownDefaultStatus()
	return st, errors.New(st.Reason)
}

func restoreDefaultFileGroups() (DefaultAppStatus, error) {
	st := getMarkdownDefaultStatus()
	return st, errors.New(st.Reason)
}
