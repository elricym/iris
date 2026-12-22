package datasource

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	"iris/internal/mcpclient"
)

// GrantStore adapts a CredentialStore to mcpclient.TokenStore. The whole
// grant (access + refresh token, DCR client_id, endpoints) is one secret, so
// a rotated pair always replaces the previous one atomically.
type GrantStore struct {
	Store CredentialStore
	Key   CredentialKey
}

var _ mcpclient.TokenStore = GrantStore{}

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
