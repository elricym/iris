//go:build darwin && !ios

package datasource

import (
	"errors"
	"fmt"
	"runtime"
	"sync"
	"unsafe"

	"github.com/ebitengine/purego"
)

// Keychain access through Security.framework's SecItem API, bound with
// purego (no CGO). The secret only ever crosses into the framework as CFData
// bytes in-process: no argv, no stdin pipe, no size cap, byte-exact round trips.

const kCFStringEncodingUTF8 uint32 = 0x08000100

var (
	secOnce sync.Once
	secErr  error

	cfRelease               func(cf uintptr)
	cfGetTypeID             func(cf uintptr) uintptr
	cfDataGetTypeID         func() uintptr
	cfDataCreate            func(alloc uintptr, bytes *byte, length int) uintptr
	cfDataGetLength         func(data uintptr) int
	cfDataGetBytePtr        func(data uintptr) *byte
	cfStringCreateWithBytes func(alloc uintptr, bytes *byte, numBytes int, encoding uint32, isExternal bool) uintptr
	cfStringGetLength       func(str uintptr) int
	cfStringGetMaxSize      func(length int, encoding uint32) int
	cfStringGetCString      func(str uintptr, buf *byte, bufSize int, encoding uint32) bool
	cfDictionaryCreate      func(alloc uintptr, keys *uintptr, values *uintptr, n int, keyCallBacks uintptr, valueCallBacks uintptr) uintptr

	secItemAdd                func(attributes uintptr, result uintptr) int32
	secItemCopyMatching       func(query uintptr, result *uintptr) int32
	secItemUpdate             func(query uintptr, attributes uintptr) int32
	secItemDelete             func(query uintptr) int32
	secCopyErrorMessageString func(status int32, reserved uintptr) uintptr

	// CoreFoundation / Security constants (values of exported globals).
	kCFBooleanTrue, kSecClass, kSecClassGenericPassword, kSecAttrService, kSecAttrAccount,
	kSecAttrLabel, kSecValueData, kSecReturnData, kSecMatchLimit, kSecMatchLimitOne uintptr
	// Addresses of the CFDictionary callback structs.
	kCFTypeDictionaryKeyCallBacks, kCFTypeDictionaryValueCallBacks uintptr
)

// derefSymbol reads the pointer-sized value stored at a symbol address
// (exported CFStringRef constants). The double indirection avoids a
// uintptr→unsafe.Pointer conversion that go vet would flag.
func derefSymbol(lib uintptr, name string) (uintptr, error) {
	sym, err := purego.Dlsym(lib, name)
	if err != nil {
		return 0, fmt.Errorf("resolve %s: %w", name, err)
	}
	return **(**uintptr)(unsafe.Pointer(&sym)), nil
}

func loadSecurity() error {
	secOnce.Do(func() {
		cf, err := purego.Dlopen("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation", purego.RTLD_GLOBAL|purego.RTLD_NOW)
		if err != nil {
			secErr = fmt.Errorf("load CoreFoundation: %w", err)
			return
		}
		sec, err := purego.Dlopen("/System/Library/Frameworks/Security.framework/Security", purego.RTLD_GLOBAL|purego.RTLD_NOW)
		if err != nil {
			secErr = fmt.Errorf("load Security: %w", err)
			return
		}
		funcs := []struct {
			lib  uintptr
			name string
			fptr any
		}{
			{cf, "CFRelease", &cfRelease},
			{cf, "CFGetTypeID", &cfGetTypeID},
			{cf, "CFDataGetTypeID", &cfDataGetTypeID},
			{cf, "CFDataCreate", &cfDataCreate},
			{cf, "CFDataGetLength", &cfDataGetLength},
			{cf, "CFDataGetBytePtr", &cfDataGetBytePtr},
			{cf, "CFStringCreateWithBytes", &cfStringCreateWithBytes},
			{cf, "CFStringGetLength", &cfStringGetLength},
			{cf, "CFStringGetMaximumSizeForEncoding", &cfStringGetMaxSize},
			{cf, "CFStringGetCString", &cfStringGetCString},
			{cf, "CFDictionaryCreate", &cfDictionaryCreate},
			{sec, "SecItemAdd", &secItemAdd},
			{sec, "SecItemCopyMatching", &secItemCopyMatching},
			{sec, "SecItemUpdate", &secItemUpdate},
			{sec, "SecItemDelete", &secItemDelete},
			{sec, "SecCopyErrorMessageString", &secCopyErrorMessageString},
		}
		// Resolve every symbol with Dlsym first so a missing one becomes a
		// typed initialization error instead of RegisterLibFunc's panic.
		for _, f := range funcs {
			sym, err := purego.Dlsym(f.lib, f.name)
			if err != nil || sym == 0 {
				secErr = fmt.Errorf("resolve %s: %v", f.name, err)
				return
			}
			purego.RegisterFunc(f.fptr, sym)
		}

		consts := []struct {
			lib  uintptr
			name string
			dst  *uintptr
		}{
			{cf, "kCFBooleanTrue", &kCFBooleanTrue},
			{sec, "kSecClass", &kSecClass},
			{sec, "kSecClassGenericPassword", &kSecClassGenericPassword},
			{sec, "kSecAttrService", &kSecAttrService},
			{sec, "kSecAttrAccount", &kSecAttrAccount},
			{sec, "kSecAttrLabel", &kSecAttrLabel},
			{sec, "kSecValueData", &kSecValueData},
			{sec, "kSecReturnData", &kSecReturnData},
			{sec, "kSecMatchLimit", &kSecMatchLimit},
			{sec, "kSecMatchLimitOne", &kSecMatchLimitOne},
		}
		for _, c := range consts {
			v, err := derefSymbol(c.lib, c.name)
			if err != nil {
				secErr = err
				return
			}
			if v == 0 {
				secErr = fmt.Errorf("symbol %s is nil", c.name)
				return
			}
			*c.dst = v
		}
		if kCFTypeDictionaryKeyCallBacks, err = purego.Dlsym(cf, "kCFTypeDictionaryKeyCallBacks"); err != nil {
			secErr = err
			return
		}
		if kCFTypeDictionaryValueCallBacks, err = purego.Dlsym(cf, "kCFTypeDictionaryValueCallBacks"); err != nil {
			secErr = err
		}
	})
	return secErr
}

func keychainAvailable() error {
	if err := loadSecurity(); err != nil {
		return fmt.Errorf("%w: %v", ErrKeychainUnavailable, err)
	}
	return nil
}

type keychainStore struct {
	mu sync.Mutex // serializes update-or-add within this process
}

func newKeychainStore() (CredentialStore, error) {
	if err := keychainAvailable(); err != nil {
		return nil, err
	}
	return &keychainStore{}, nil
}

func (k *keychainStore) Backend() Backend { return BackendKeychain }

// cfString creates a CFString from UTF-8 bytes (no NUL-termination needed).
func cfString(s string) (uintptr, error) {
	b := []byte(s)
	if len(b) == 0 {
		return 0, errors.New("empty string")
	}
	ref := cfStringCreateWithBytes(0, &b[0], len(b), kCFStringEncodingUTF8, false)
	runtime.KeepAlive(b)
	if ref == 0 {
		return 0, errors.New("CFStringCreateWithBytes failed")
	}
	return ref, nil
}

func cfData(b []byte) (uintptr, error) {
	var zero [1]byte
	p := &zero[0]
	if len(b) > 0 {
		p = &b[0]
	}
	ref := cfDataCreate(0, p, len(b)) // copies the bytes
	runtime.KeepAlive(b)
	if ref == 0 {
		return 0, errors.New("CFDataCreate failed")
	}
	return ref, nil
}

// cfDict builds an immutable CFDictionary from key/value pairs (values retained).
func cfDict(pairs ...uintptr) (uintptr, error) {
	n := len(pairs) / 2
	keys := make([]uintptr, n)
	vals := make([]uintptr, n)
	for i := 0; i < n; i++ {
		keys[i], vals[i] = pairs[2*i], pairs[2*i+1]
	}
	d := cfDictionaryCreate(0, &keys[0], &vals[0], n, kCFTypeDictionaryKeyCallBacks, kCFTypeDictionaryValueCallBacks)
	runtime.KeepAlive(keys)
	runtime.KeepAlive(vals)
	if d == 0 {
		return 0, errors.New("CFDictionaryCreate failed")
	}
	return d, nil
}

func cfStringToGo(ref uintptr) string {
	if ref == 0 {
		return ""
	}
	n := cfStringGetLength(ref)
	size := cfStringGetMaxSize(n, kCFStringEncodingUTF8) + 1
	if n <= 0 || size <= 1 {
		return ""
	}
	buf := make([]byte, size)
	if !cfStringGetCString(ref, &buf[0], len(buf), kCFStringEncodingUTF8) {
		return ""
	}
	for i, c := range buf {
		if c == 0 {
			return string(buf[:i])
		}
	}
	return string(buf)
}

func keychainErr(op string, status int32) error {
	kind := classifyKeychainStatus(status)
	if kind == nil {
		return nil
	}
	msg := ""
	if ref := secCopyErrorMessageString(status, 0); ref != 0 {
		msg = cfStringToGo(ref)
		cfRelease(ref)
	}
	return &KeychainError{Op: op, Status: status, Message: msg, kind: kind}
}

// itemQuery returns a query dictionary for one generic-password item plus
// extra key/value pairs. The caller releases the dictionary.
func itemQuery(key CredentialKey, extra ...uintptr) (uintptr, error) {
	svc, err := cfString(key.Service)
	if err != nil {
		return 0, err
	}
	defer cfRelease(svc)
	acct, err := cfString(key.Account)
	if err != nil {
		return 0, err
	}
	defer cfRelease(acct)
	pairs := append([]uintptr{kSecClass, kSecClassGenericPassword, kSecAttrService, svc, kSecAttrAccount, acct}, extra...)
	return cfDict(pairs...)
}

func (k *keychainStore) Get(key CredentialKey) ([]byte, error) {
	if err := key.validate(); err != nil {
		return nil, err
	}
	q, err := itemQuery(key, kSecReturnData, kCFBooleanTrue, kSecMatchLimit, kSecMatchLimitOne)
	if err != nil {
		return nil, err
	}
	defer cfRelease(q)
	var out uintptr
	if err := keychainErr("read", secItemCopyMatching(q, &out)); err != nil {
		if errors.Is(err, ErrCredentialNotFound) {
			return nil, ErrCredentialNotFound
		}
		return nil, err
	}
	if out == 0 {
		return nil, errors.New("datasource: keychain returned no data")
	}
	defer cfRelease(out)
	if cfGetTypeID(out) != cfDataGetTypeID() {
		return nil, errors.New("datasource: keychain returned a non-data value")
	}
	n := cfDataGetLength(out)
	buf := make([]byte, n)
	if n > 0 {
		copy(buf, unsafe.Slice(cfDataGetBytePtr(out), n))
	}
	return buf, nil
}

func (k *keychainStore) Set(key CredentialKey, secret []byte) error {
	if err := key.validate(); err != nil {
		return err
	}
	if err := checkSecret(secret); err != nil {
		return err
	}
	k.mu.Lock()
	defer k.mu.Unlock()

	data, err := cfData(secret)
	if err != nil {
		return err
	}
	defer cfRelease(data)
	q, err := itemQuery(key)
	if err != nil {
		return err
	}
	defer cfRelease(q)
	upd, err := cfDict(kSecValueData, data)
	if err != nil {
		return err
	}
	defer cfRelease(upd)

	status := secItemUpdate(q, upd) // atomic in-place replacement
	if status == errSecItemNotFound {
		label, err := cfString("Iris · " + key.Service)
		if err != nil {
			return err
		}
		defer cfRelease(label)
		add, err := itemQuery(key, kSecAttrLabel, label, kSecValueData, data)
		if err != nil {
			return err
		}
		defer cfRelease(add)
		status = secItemAdd(add, 0)
		if status == errSecDuplicateItem { // created concurrently by another process
			status = secItemUpdate(q, upd)
		}
	}
	return keychainErr("write", status)
}

func (k *keychainStore) Delete(key CredentialKey) error {
	if err := key.validate(); err != nil {
		return err
	}
	q, err := itemQuery(key)
	if err != nil {
		return err
	}
	defer cfRelease(q)
	status := secItemDelete(q)
	if status == errSecItemNotFound {
		return nil
	}
	return keychainErr("delete", status)
}
