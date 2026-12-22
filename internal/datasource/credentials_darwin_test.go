//go:build darwin && !ios

package datasource

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"os"
	"testing"
)

// TestKeychainSmoke round-trips realistic secrets through the real login
// Keychain. It is opt-in because it writes to the user's Keychain:
//
//	IRIS_KEYCHAIN_SMOKE=1 go test ./internal/datasource -run TestKeychainSmoke -v
//
// It uses a disposable random service/account and deletes it afterwards.
func TestKeychainSmoke(t *testing.T) {
	if os.Getenv("IRIS_KEYCHAIN_SMOKE") != "1" {
		t.Skip("set IRIS_KEYCHAIN_SMOKE=1 to exercise the real macOS Keychain")
	}
	s, err := OpenCredentialStore(StoreOptions{Backend: BackendKeychain})
	if err != nil {
		t.Fatal(err)
	}
	nonce := make([]byte, 6)
	_, _ = rand.Read(nonce)
	service := "iris.test.smoke." + hex.EncodeToString(nonce)

	for name, secret := range realisticSecrets(t) {
		k := CredentialKey{Service: service, Account: "acct-" + name + "-帐户"}
		t.Cleanup(func() { _ = s.Delete(k) })
		if _, err := s.Get(k); !errors.Is(err, ErrCredentialNotFound) {
			t.Fatalf("%s: fresh item Get = %v, want ErrCredentialNotFound", name, err)
		}
		if err := s.Set(k, secret); err != nil { // add path
			t.Fatalf("%s: Set: %v", name, err)
		}
		if got, err := s.Get(k); err != nil || !bytes.Equal(got, secret) {
			t.Fatalf("%s: round trip mismatch (%d vs %d bytes): %v", name, len(got), len(secret), err)
		}
		rotated := append([]byte("rotated:"), secret...)
		if err := s.Set(k, rotated); err != nil { // update path
			t.Fatalf("%s: update: %v", name, err)
		}
		if got, err := s.Get(k); err != nil || !bytes.Equal(got, rotated) {
			t.Fatalf("%s: update mismatch: %v", name, err)
		}
		if err := s.Delete(k); err != nil {
			t.Fatalf("%s: Delete: %v", name, err)
		}
		if err := s.Delete(k); err != nil {
			t.Fatalf("%s: second Delete: %v", name, err)
		}
		if _, err := s.Get(k); !errors.Is(err, ErrCredentialNotFound) {
			t.Fatalf("%s: Get after delete = %v", name, err)
		}
	}
}

func TestKeychainFrameworkLoads(t *testing.T) {
	// Loading Security.framework touches no Keychain item and needs no prompt.
	if err := keychainAvailable(); err != nil {
		t.Fatalf("Security.framework did not load via purego: %v", err)
	}
	if kSecClass == 0 || kSecValueData == 0 || kCFTypeDictionaryKeyCallBacks == 0 {
		t.Fatal("Security constants not resolved")
	}
	// Exercise the CF helpers end to end without the Keychain.
	payload := []byte("令牌\x00binary\xff")
	d, err := cfData(payload)
	if err != nil {
		t.Fatal(err)
	}
	defer cfRelease(d)
	if n := cfDataGetLength(d); n != len(payload) {
		t.Fatalf("CFData length %d", n)
	}
	q, err := itemQuery(CredentialKey{Service: "iris.test.dict", Account: "帐户"}, kSecValueData, d)
	if err != nil || q == 0 {
		t.Fatalf("itemQuery: %v", err)
	}
	cfRelease(q)
	if msg := keychainErr("read", errSecAuthFailed); !errors.Is(msg, ErrKeychainDenied) || msg.Error() == "" {
		t.Fatalf("keychainErr = %v", msg)
	}
}
