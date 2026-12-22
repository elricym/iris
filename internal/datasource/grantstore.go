package datasource

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"

	"iris/internal/mcpclient"
)

// GrantStore adapts a CredentialStore to mcpclient.TokenStore. The whole
// grant (access + refresh token, DCR client_id, endpoints) is one secret, so
// a rotated pair always replaces the previous one atomically.
//
// It also provides the per-profile cross-process lock (mcpclient.LockerProvider)
// that TokenManager holds around reload, refresh rotation, persistence and
// disconnect: a file lock in LockDir (default ~/.iris/credentials/locks).
type GrantStore struct {
	Store   CredentialStore
	Key     CredentialKey
	LockDir string
}

var (
	_ mcpclient.TokenStore     = GrantStore{}
	_ mcpclient.LockerProvider = GrantStore{}
)

// Locker returns the profile's interprocess lock. Lock files hold no secrets.
func (g GrantStore) Locker() mcpclient.Locker { return CredentialLocker(g.LockDir, g.Key) }

// CredentialLocker returns the interprocess file lock for key, in lockDir
// (default ~/.iris/credentials/locks). Different keys never share a lock.
func CredentialLocker(lockDir string, key CredentialKey) mcpclient.Locker {
	dir := lockDir
	if dir == "" {
		base, err := DefaultCredentialDir()
		if err != nil {
			return errLocker{err}
		}
		dir = filepath.Join(base, "locks")
	}
	sum := sha256.Sum256([]byte(key.Service + "\x00" + key.Account))
	l, err := mcpclient.NewFileLocker(filepath.Join(dir, hex.EncodeToString(sum[:16])+".lock"))
	if err != nil {
		return errLocker{err}
	}
	return l
}

type errLocker struct{ err error }

func (e errLocker) Lock(context.Context) (func(), error) { return nil, e.err }

func (g GrantStore) Load(context.Context) (*mcpclient.Grant, error) {
	data, err := g.Store.Get(g.Key)
	if errors.Is(err, ErrCredentialNotFound) {
		return nil, mcpclient.ErrNoGrant
	}
	if err != nil {
		return nil, err
	}
	var grant mcpclient.Grant
	if err := json.Unmarshal(data, &grant); err != nil {
		return nil, fmt.Errorf("datasource: decode stored grant: %w", err)
	}
	return &grant, nil
}

func (g GrantStore) Save(_ context.Context, grant *mcpclient.Grant) error {
	data, err := json.Marshal(grant)
	if err != nil {
		return err
	}
	return g.Store.Set(g.Key, data)
}

func (g GrantStore) Delete(context.Context) error {
	return g.Store.Delete(g.Key)
}
