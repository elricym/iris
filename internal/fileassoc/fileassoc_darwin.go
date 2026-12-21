//go:build darwin && !ios

package fileassoc

import (
	"errors"
	"fmt"
	"strings"
	"sync"

	"github.com/ebitengine/purego"
)

const (
	kCFStringEncodingUTF8 = 0x08000100
	kCFURLPOSIXPathStyle  = 0

	kLSRolesAll    uint32 = 0xFFFFFFFF
	kLSRolesViewer uint32 = 0x00000002
	kLSRolesEditor uint32 = 0x00000004

	utTagClassFilenameExtension = "public.filename-extension"
	utPlainText                 = "public.plain-text"
)

var (
	loadOnce sync.Once
	loadErr  error

	cfBundleGetMainBundle              func() uintptr
	cfBundleGetIdentifier              func(bundle uintptr) uintptr
	cfBundleCopyBundleURL              func(bundle uintptr) uintptr
	cfStringCreateWithCString          func(alloc uintptr, cstr string, encoding uint32) uintptr
	cfStringGetLength                  func(str uintptr) int
	cfStringGetMaximumSizeForEncoding  func(length int, encoding uint32) int
	cfStringGetCString                 func(str uintptr, buf *byte, bufSize int, encoding uint32) bool
	cfURLCopyFileSystemPath            func(url uintptr, pathStyle int) uintptr
	cfArrayGetCount                    func(arr uintptr) int
	cfArrayGetValueAtIndex             func(arr uintptr, idx int) uintptr
	cfRelease                          func(cf uintptr)

	utTypeCreatePreferredIdentifierForTag   func(tagClass, tag, conformingTo uintptr) uintptr
	lsCopyDefaultRoleHandlerForContentType  func(contentType uintptr, role uint32) uintptr
	lsSetDefaultRoleHandlerForContentType   func(contentType uintptr, role uint32, bundleID uintptr) int32
	lsCopyApplicationURLsForBundleID        func(bundleID uintptr, outErr uintptr) uintptr
	lsRegisterURL                           func(url uintptr, update uint8) int32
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
	conforming := makeCFString(utPlainText)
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

	if cfArrayGetCount(arr) <= 0 {
		return bundleID
	}
	firstURL := cfArrayGetValueAtIndex(arr, 0)
	appPath := cfURLToPath(firstURL)
	return appDisplayNameFromPath(appPath, bundleID)
}

func getMarkdownDefaultStatus() DefaultAppStatus {
	if err := loadFrameworks(); err != nil {
		return DefaultAppStatus{
			Supported: false,
			CanSet:    false,
			Reason:    fmt.Sprintf("无法加载 macOS Launch Services：%v", err),
		}
	}

	bundleID, bundlePath, bundleURL := mainBundleInfo()
	if bundleURL != 0 {
		defer cfRelease(bundleURL)
	}

	canSet := isPackagedAppBundle(bundleID, bundlePath)
	reason := ""
	if !canSet {
		reason = "当前为开发运行模式，请使用打包后的 Iris.app 来设为系统默认 Markdown 应用"
	}

	currentID := copyDefaultHandlerID(primaryMarkdownUTI())
	isDefault := canSet && currentID != "" && strings.EqualFold(currentID, bundleID)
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
		return getMarkdownDefaultStatus(), fmt.Errorf("无法加载 macOS Launch Services: %w", err)
	}

	bundleID, bundlePath, bundleURL := mainBundleInfo()
	if bundleURL != 0 {
		defer cfRelease(bundleURL)
	}
	if !isPackagedAppBundle(bundleID, bundlePath) {
		st := getMarkdownDefaultStatus()
		return st, errors.New(st.Reason)
	}

	// Ensure Launch Services knows about this .app bundle even if it was just moved or built.
	if bundleURL != 0 {
		_ = lsRegisterURL(bundleURL, 1)
	}

	cfBundleID := makeCFString(bundleID)
	if cfBundleID == 0 {
		return getMarkdownDefaultStatus(), errors.New("无法创建应用标识 CFString")
	}
	defer cfRelease(cfBundleID)

	primaryUTI := primaryMarkdownUTI()
	candidates := []string{primaryUTI, PrimaryMarkdownUTI, SecondaryMarkdownUTI}
	for _, ext := range MarkdownExtensions {
		if u := preferredUTIForExt(ext); u != "" {
			candidates = append(candidates, u)
		}
	}
	utis := dedupeUTIs(candidates)

	var primaryErr error
	for _, uti := range utis {
		cfUTI := makeCFString(uti)
		if cfUTI == 0 {
			continue
		}
		// Set kLSRolesAll first (used by Finder double-click and NSWorkspace), and also align
		// editor/viewer roles so no stale per-role override remains for another app.
		status := lsSetDefaultRoleHandlerForContentType(cfUTI, kLSRolesAll, cfBundleID)
		_ = lsSetDefaultRoleHandlerForContentType(cfUTI, kLSRolesEditor, cfBundleID)
		_ = lsSetDefaultRoleHandlerForContentType(cfUTI, kLSRolesViewer, cfBundleID)
		cfRelease(cfUTI)
		if status != 0 && strings.EqualFold(uti, primaryUTI) {
			primaryErr = fmt.Errorf("macOS Launch Services 返回错误码 %d（UTI: %s）", status, uti)
		}
	}

	updated := getMarkdownDefaultStatus()
	if primaryErr != nil {
		return updated, primaryErr
	}
	if !updated.IsDefault {
		return updated, fmt.Errorf("未能接管默认 .md 打开方式（当前仍为 %s）", updated.CurrentHandlerName)
	}
	return updated, nil
}
