// Package i18n localizes Iris-owned messages in the single-window desktop app.
package i18n

import "sync/atomic"

var english atomic.Bool

func SetLocale(locale string) {
	english.Store(locale == "en")
}

func English() bool { return english.Load() }

func T(source string) string {
	if english.Load() {
		if text, ok := en[source]; ok {
			return text
		}
	}
	return source
}
