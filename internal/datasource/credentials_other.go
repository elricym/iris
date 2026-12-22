//go:build !darwin || ios

package datasource

import "fmt"

func keychainAvailable() error {
	return fmt.Errorf("%w: no supported OS keychain on this platform", ErrKeychainUnavailable)
}

func newKeychainStore() (CredentialStore, error) {
	return nil, keychainAvailable()
}
