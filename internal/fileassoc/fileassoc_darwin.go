//go:build darwin && !ios

package fileassoc

import (
	"errors"
	"fmt"
	"strings"
	"sync"

	"github.com/ebitengine/purego"

	"iris/internal/i18n"
)

const (
	kCFStringEncodingUTF8 = 0x08000100
	kCFURLPOSIXPathStyle  = 0

	kLSRolesAll    uint32 = 0xFFFFFFFF
	kLSRolesViewer uint32 = 0x00000002
	kLSRolesEditor uint32 = 0x00000004

	utTagClassFilenameExtension = "public.filename-extension"
	utData                      = "public.data"

	defaultBundleID         = "com.iris.app"
	fallbackRestoreBundleID = "com.apple.TextEdit"
)

var (
	loadOnce sync.Once
	loadErr  error

	cfBundleGetMainBundle             func() uintptr
	cfBundleGetIdentifier             func(bundle uintptr) uintptr
	cfBundleCopyBundleURL             func(bundle uintptr) uintptr
	cfStringCreateWithCString         func(alloc uintptr, cstr string, encoding uint32) uintptr
	cfStringGetLength                 func(str uintptr) int
	cfStringGetMaximumSizeForEncoding func(length int, encoding uint32) int
	cfStringGetCString                func(str uintptr, buf *byte, bufSize int, encoding uint32) bool
	cfURLCopyFileSystemPath           func(url uintptr, pathStyle int) uintptr
	cfArrayGetCount                   func(arr uintptr) int
	cfArrayGetValueAtIndex            func(arr uintptr, idx int) uintptr
	cfRelease                         func(cf uintptr)

	utTypeCreatePreferredIdentifierForTag  func(tagClass, tag, conformingTo uintptr) uintptr
	lsCopyDefaultRoleHandlerForContentType func(contentType uintptr, role uint32) uintptr
	lsSetDefaultRoleHandlerForContentType  func(contentType uintptr, role uint32, bundleID uintptr) int32
	lsCopyApplicationURLsForBundleID       func(bundleID uintptr, outErr uintptr) uintptr
	lsRegisterURL                          func(url uintptr, update uint8) int32
)

func loadFrameworks() error {
	loadOnce.Do(func() {
		cf, err := purego.Dlopen("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation", purego.RTLD_GLOBAL|purego.RTLD_NOW)
		if err != nil {
			loadErr = fmt.Errorf("load CoreFoundation: %w", err)
			return
		}
		cs, err := purego.Dlopen("/System/Library/Frameworks/CoreServices.framework/CoreServices", purego.RTLD_GLOBAL|purego.RTLD_NOW)
		if err != nil {
			loadErr = fmt.Errorf("load CoreServices: %w", err)
			return
		}

		purego.RegisterLibFunc(&cfBundleGetMainBundle, cf, "CFBundleGetMainBundle")
		purego.RegisterLibFunc(&cfBundleGetIdentifier, cf, "CFBundleGetIdentifier")
		purego.RegisterLibFunc(&cfBundleCopyBundleURL, cf, "CFBundleCopyBundleURL")
		purego.RegisterLibFunc(&cfStringCreateWithCString, cf, "CFStringCreateWithCString")
		purego.RegisterLibFunc(&cfStringGetLength, cf, "CFStringGetLength")
		purego.RegisterLibFunc(&cfStringGetMaximumSizeForEncoding, cf, "CFStringGetMaximumSizeForEncoding")
		purego.RegisterLibFunc(&cfStringGetCString, cf, "CFStringGetCString")
		purego.RegisterLibFunc(&cfURLCopyFileSystemPath, cf, "CFURLCopyFileSystemPath")
		purego.RegisterLibFunc(&cfArrayGetCount, cf, "CFArrayGetCount")
		purego.RegisterLibFunc(&cfArrayGetValueAtIndex, cf, "CFArrayGetValueAtIndex")
		purego.RegisterLibFunc(&cfRelease, cf, "CFRelease")

		purego.RegisterLibFunc(&utTypeCreatePreferredIdentifierForTag, cs, "UTTypeCreatePreferredIdentifierForTag")
		purego.RegisterLibFunc(&lsCopyDefaultRoleHandlerForContentType, cs, "LSCopyDefaultRoleHandlerForContentType")
		purego.RegisterLibFunc(&lsSetDefaultRoleHandlerForContentType, cs, "LSSetDefaultRoleHandlerForContentType")
		purego.RegisterLibFunc(&lsCopyApplicationURLsForBundleID, cs, "LSCopyApplicationURLsForBundleIdentifier")
		purego.RegisterLibFunc(&lsRegisterURL, cs, "LSRegisterURL")
	})
	return loadErr
}

func makeCFString(s string) uintptr {
	return cfStringCreateWithCString(0, s, kCFStringEncodingUTF8)
}

func cfStringToGo(cfStr uintptr) string {
	if cfStr == 0 {
		return ""
	}
	length := cfStringGetLength(cfStr)
	if length <= 0 {
		return ""
	}
	maxSize := cfStringGetMaximumSizeForEncoding(length, kCFStringEncodingUTF8) + 1
	if maxSize <= 1 {
		return ""
	}
	buf := make([]byte, maxSize)
	if !cfStringGetCString(cfStr, &buf[0], len(buf), kCFStringEncodingUTF8) {
		return ""
	}
	for i, b := range buf {
		if b == 0 {
			return string(buf[:i])
		}
	}
	return string(buf)
}

func cfURLToPath(cfURL uintptr) string {
	if cfURL == 0 {
		return ""
	}
	pathRef := cfURLCopyFileSystemPath(cfURL, kCFURLPOSIXPathStyle)
	if pathRef == 0 {
		return ""
	}
	defer cfRelease(pathRef)
	return cfStringToGo(pathRef)
}

func mainBundleInfo() (bundleID string, bundlePath string, bundleURL uintptr) {
	bundle := cfBundleGetMainBundle()
	if bundle == 0 {
		return "", "", 0
	}
	bundleID = cfStringToGo(cfBundleGetIdentifier(bundle))
	bundleURL = cfBundleCopyBundleURL(bundle)
	if bundleURL != 0 {
		bundlePath = cfURLToPath(bundleURL)
	}
	return bundleID, bundlePath, bundleURL
}

func preferredUTIForExt(ext string) string {
	tagClass := makeCFString(utTagClassFilenameExtension)
	if tagClass == 0 {
		return ""
	}
	defer cfRelease(tagClass)
	tag := makeCFString(ext)
	if tag == 0 {
		return ""
	}
	defer cfRelease(tag)
	conforming := makeCFString(utData)
	if conforming != 0 {
		defer cfRelease(conforming)
	}
	uti := utTypeCreatePreferredIdentifierForTag(tagClass, tag, conforming)
	if uti == 0 {
		return ""
	}
	defer cfRelease(uti)
	return cfStringToGo(uti)
}

func primaryMarkdownUTI() string {
	if uti := preferredUTIForExt("md"); uti != "" {
		return uti
	}
	return PrimaryMarkdownUTI
}

func copyDefaultHandlerID(uti string) string {
	cfUTI := makeCFString(uti)
	if cfUTI == 0 {
		return ""
	}
	defer cfRelease(cfUTI)

	// Finder / NSWorkspace resolves double-click handlers via kLSRolesAll (preferring Editor over Viewer).
	for _, role := range []uint32{kLSRolesAll, kLSRolesEditor, kLSRolesViewer} {
		if h := lsCopyDefaultRoleHandlerForContentType(cfUTI, role); h != 0 {
			defer cfRelease(h)
			if id := cfStringToGo(h); id != "" {
				return id
			}
		}
	}
	return ""
}

func resolveAppNameForBundleID(bundleID string) string {
	if bundleID == "" {
		return ""
	}
	cfID := makeCFString(bundleID)
	if cfID == 0 {
		return bundleID
	}
	defer cfRelease(cfID)

	arr := lsCopyApplicationURLsForBundleID(cfID, 0)
	if arr == 0 {
		return bundleID
	}
	defer cfRelease(arr)

	if cfArrayGetCount(arr) > 0 {
		firstURL := cfArrayGetValueAtIndex(arr, 0)
		appPath := cfURLToPath(firstURL)
		return appDisplayNameFromPath(appPath, bundleID)
	}
	return bundleID
}

func getMarkdownDefaultStatus() DefaultAppStatus {
	if err := loadFrameworks(); err != nil {
		return DefaultAppStatus{
			Supported: false,
			CanSet:    false,
			Reason:    fmt.Sprintf(i18n.T("无法加载 macOS Launch Services：%v"), err),
		}
	}

	bundleID, bundlePath, bundleURL := mainBundleInfo()
	if bundleURL != 0 {
		defer cfRelease(bundleURL)
	}

	canSet := isPackagedAppBundle(bundleID, bundlePath)
	reason := ""
	if !canSet {
		reason = i18n.T("当前为开发运行模式，请使用打包后的 Iris.app 来设为系统默认应用")
	}

	targetBundleID := bundleID
	if targetBundleID == "" {
		targetBundleID = defaultBundleID
	}

	currentID := copyDefaultHandlerID(primaryMarkdownUTI())
	isDefault := currentID != "" && strings.EqualFold(currentID, targetBundleID)
	currentName := ""
	if isDefault {
		currentName = "Iris"
	} else if currentID != "" {
		currentName = resolveAppNameForBundleID(currentID)
	}

	return DefaultAppStatus{
		Supported:          true,
		CanSet:             canSet,
		IsDefault:          isDefault,
		BundleID:           bundleID,
		CurrentHandlerID:   currentID,
		CurrentHandlerName: currentName,
		Reason:             reason,
	}
}

func setDefaultMarkdownApp() (DefaultAppStatus, error) {
	if err := loadFrameworks(); err != nil {
		return getMarkdownDefaultStatus(), fmt.Errorf(i18n.T("无法加载 macOS Launch Services: %w"), err)
	}

	bundleID, bundlePath, bundleURL := mainBundleInfo()
	if bundleURL != 0 {
		defer cfRelease(bundleURL)
	}
	if !isPackagedAppBundle(bundleID, bundlePath) {
		st := getMarkdownDefaultStatus()
		return st, errors.New(st.Reason)
	}

	// Register this .app bundle so Launch Services silently indexes all Info.plist Owner-rank types (zero popups).
	if bundleURL != 0 {
		_ = lsRegisterURL(bundleURL, 1)
	}

	uti := primaryMarkdownUTI()
	cur := copyDefaultHandlerID(uti)
	if cur != "" && strings.EqualFold(cur, bundleID) {
		return getMarkdownDefaultStatus(), nil
	}

	// Save the previous non-Iris handler so turning the switch off restores it cleanly.
	if cur != "" {
		backupPath := defaultBackupPath()
		backup := loadHandlerBackup(backupPath)
		backup[uti] = cur
		_ = saveHandlerBackup(backupPath, backup)
	}

	// Only call LSSetDefaultRoleHandlerForContentType ONCE for the single primary Markdown UTI
	// and kLSRolesAll, so modern macOS shows at most one confirmation dialog instead of a popup flood.
	cfUTI := makeCFString(uti)
	cfBundleID := makeCFString(bundleID)
	if cfUTI == 0 || cfBundleID == 0 {
		if cfUTI != 0 {
			cfRelease(cfUTI)
		}
		if cfBundleID != 0 {
			cfRelease(cfBundleID)
		}
		return getMarkdownDefaultStatus(), errors.New(i18n.T("无法创建 CFString 参数"))
	}
	status := lsSetDefaultRoleHandlerForContentType(cfUTI, kLSRolesAll, cfBundleID)
	cfRelease(cfBundleID)
	cfRelease(cfUTI)

	updated := getMarkdownDefaultStatus()
	if status != 0 {
		return updated, fmt.Errorf(i18n.T("macOS Launch Services 返回错误码 %d"), status)
	}
	return updated, nil
}

func restoreDefaultMarkdownApp() (DefaultAppStatus, error) {
	if err := loadFrameworks(); err != nil {
		return getMarkdownDefaultStatus(), fmt.Errorf(i18n.T("无法加载 macOS Launch Services: %w"), err)
	}

	bundleID, bundlePath, bundleURL := mainBundleInfo()
	if bundleURL != 0 {
		defer cfRelease(bundleURL)
	}
	if !isPackagedAppBundle(bundleID, bundlePath) {
		st := getMarkdownDefaultStatus()
		return st, errors.New(st.Reason)
	}

	uti := primaryMarkdownUTI()
	cur := copyDefaultHandlerID(uti)
	if cur == "" || !strings.EqualFold(cur, bundleID) {
		return getMarkdownDefaultStatus(), nil
	}

	backup := loadHandlerBackup(defaultBackupPath())
	prevID := strings.TrimSpace(backup[uti])
	if prevID == "" || strings.EqualFold(prevID, bundleID) {
		prevID = fallbackRestoreBundleID
	}

	cfUTI := makeCFString(uti)
	cfPrev := makeCFString(prevID)
	if cfUTI == 0 || cfPrev == 0 {
		if cfUTI != 0 {
			cfRelease(cfUTI)
		}
		if cfPrev != 0 {
			cfRelease(cfPrev)
		}
		return getMarkdownDefaultStatus(), errors.New(i18n.T("无法创建 CFString 参数"))
	}
	status := lsSetDefaultRoleHandlerForContentType(cfUTI, kLSRolesAll, cfPrev)
	cfRelease(cfPrev)
	cfRelease(cfUTI)

	updated := getMarkdownDefaultStatus()
	if status != 0 {
		return updated, fmt.Errorf(i18n.T("macOS Launch Services 返回错误码 %d"), status)
	}
	return updated, nil
}
