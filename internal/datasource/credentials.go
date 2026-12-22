package datasource

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"unicode/utf8"
)

// Credential storage for external data sources.
//
// Secrets never travel through a command line. On macOS the login Keychain
// is driven in-process through Security.framework's SecItem API, loaded with
// purego (still zero CGO). Shelling out to /usr/bin/security was rejected:
// "add-generic-password -w <secret>" exposes the secret in argv (visible to
// every local process via ps), the interactive "security -i" mode truncates
// input at 4096 bytes (and hex-encoding doubles the payload), a trailing "-w"
// falls back to getpass() which is unreliable on a piped stdin, and
// "find-generic-password -w" prints unmarked hex for non-printable bytes, so
// binary or some Unicode payloads cannot be read back unambiguously.
//
// The plaintext file store is never chosen silently: it is used only when the
// caller opts in with AllowPlaintextFile, and Keychain failures such as a
// locked keychain, denied access or a cancelled prompt are reported as typed
// errors instead of falling back.

// Credential store errors. Keychain failures wrap one of the Keychain sentinels
// in a *KeychainError so callers can tell "nothing stored" from "could not ask".
var (
	ErrCredentialNotFound     = errors.New("datasource: credential not found")
	ErrKeychainUnavailable    = errors.New("datasource: keychain unavailable")
	ErrKeychainLocked         = errors.New("datasource: keychain is locked or user interaction is not allowed")
	ErrKeychainDenied         = errors.New("datasource: keychain access denied")
	ErrKeychainCancelled      = errors.New("datasource: keychain prompt cancelled")
	ErrPlaintextNotAllowed    = errors.New("datasource: plaintext credential file requires explicit opt-in")
	ErrNoSecureStore          = errors.New("datasource: no secure credential store on this platform; opt in to the plaintext file store explicitly")
	ErrInsecureCredentialPath = errors.New("datasource: credential path is not private")
	ErrSecretTooLarge         = errors.New("datasource: secret too large")
)

// MaxSecretBytes bounds a stored secret (OAuth grants are a few KB).
const MaxSecretBytes = 1 << 20

// Backend names a credential store implementation.
type Backend string

const (
	BackendAuto     Backend = ""
	BackendKeychain Backend = "keychain"
	BackendFile     Backend = "file"
)

// CredentialKey addresses one secret: Service is the Keychain service
// ("iris.datasource.<provider>") and Account the profile id.
type CredentialKey struct {
	Service string
	Account string
}

// ProviderCredentialKey returns the key used for a provider profile.
func ProviderCredentialKey(provider, profile string) CredentialKey {
	return CredentialKey{Service: "iris.datasource." + provider, Account: profile}
}

func (k CredentialKey) validate() error {
	for _, v := range []string{k.Service, k.Account} {
		if v == "" || len(v) > 255 || !utf8.ValidString(v) || strings.ContainsRune(v, 0) {
			return fmt.Errorf("datasource: invalid credential key %q/%q", k.Service, k.Account)
		}
	}
	return nil
}

// CredentialStore keeps secrets outside any Git repository.
type CredentialStore interface {
	// Get returns ErrCredentialNotFound when nothing is stored.
	Get(key CredentialKey) ([]byte, error)
	// Set atomically creates or replaces the secret.
	Set(key CredentialKey, secret []byte) error
	// Delete removes the secret; deleting a missing secret is not an error.
	Delete(key CredentialKey) error
	Backend() Backend
}

// StoreOptions selects a credential store.
type StoreOptions struct {
	// Backend: BackendAuto picks the Keychain where available.
	Backend Backend
	// AllowPlaintextFile opts in to the 0600 file store. Required for
	// BackendFile, and for BackendAuto on platforms without a Keychain.
	AllowPlaintextFile bool
	// FileDir overrides the file store directory (default ~/.iris/credentials).
	FileDir string
}

// OpenCredentialStore returns the store selected by opts. It never downgrades
// to plaintext unless opts.AllowPlaintextFile is set.
func OpenCredentialStore(opts StoreOptions) (CredentialStore, error) {
	switch opts.Backend {
	case BackendAuto:
		if err := keychainAvailable(); err == nil {
			return newKeychainStore()
		}
		if !opts.AllowPlaintextFile {
			return nil, ErrNoSecureStore
		}
		return NewFileCredentialStore(opts.FileDir)
	case BackendKeychain:
		if err := keychainAvailable(); err != nil {
			return nil, err
		}
		return newKeychainStore()
	case BackendFile:
		if !opts.AllowPlaintextFile {
			return nil, ErrPlaintextNotAllowed
		}
		return NewFileCredentialStore(opts.FileDir)
	default:
		return nil, fmt.Errorf("datasource: unknown credential backend %q", opts.Backend)
	}
}

// KeychainError is a Security.framework failure with its OSStatus.
type KeychainError struct {
	Op      string
	Status  int32
	Message string
	kind    error
}

func (e *KeychainError) Error() string {
	msg := fmt.Sprintf("keychain %s failed (OSStatus %d)", e.Op, e.Status)
	if e.Message != "" {
		msg += ": " + e.Message
	}
	return msg
}

func (e *KeychainError) Unwrap() error { return e.kind }

// Security.framework OSStatus codes (SecBase.h / MacErrors.h).
const (
	errSecSuccess               int32 = 0
	errSecUserCanceled          int32 = -128
	errSecNotAvailable          int32 = -25291
	errSecReadOnly              int32 = -25292
	errSecAuthFailed            int32 = -25293
	errSecNoSuchKeychain        int32 = -25294
	errSecInvalidKeychain       int32 = -25295
	errSecDuplicateItem         int32 = -25299
	errSecItemNotFound          int32 = -25300
	errSecInteractionNotAllowed int32 = -25308
	errSecMissingEntitlement    int32 = -34018
)

// classifyKeychainStatus maps an OSStatus to a sentinel error (nil on success).
func classifyKeychainStatus(status int32) error {
	switch status {
	case errSecSuccess:
		return nil
	case errSecItemNotFound:
		return ErrCredentialNotFound
	case errSecUserCanceled:
		return ErrKeychainCancelled
	case errSecInteractionNotAllowed:
		return ErrKeychainLocked
	case errSecAuthFailed:
		return ErrKeychainDenied
	case errSecNotAvailable, errSecNoSuchKeychain, errSecInvalidKeychain, errSecReadOnly, errSecMissingEntitlement:
		return ErrKeychainUnavailable
	default:
		return errors.New("datasource: unexpected keychain error")
	}
}

func checkSecret(secret []byte) error {
	if len(secret) > MaxSecretBytes {
		return fmt.Errorf("%w: %d bytes", ErrSecretTooLarge, len(secret))
	}
	return nil
}

// fileStore keeps each secret in its own 0600 file inside a 0700 directory
// owned by the current user, outside any Git work tree. Writes go through a
// temp file + rename so a reader never sees a half-written secret.
type fileStore struct {
	dir string
	mu  sync.Mutex
}

type fileRecord struct {
	Version int    `json:"version"`
	Service string `json:"service"`
	Account string `json:"account"`
	Secret  []byte `json:"secret"`
}

// DefaultCredentialDir is ~/.iris/credentials. ~/.iris itself is created 0755
// by the workspace manager, so secrets live in this dedicated 0700 subdirectory.
func DefaultCredentialDir() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".iris", "credentials"), nil
}

// NewFileCredentialStore opens (creating if needed) the plaintext file store.
// Callers must have the user's explicit opt-in; prefer OpenCredentialStore.
func NewFileCredentialStore(dir string) (CredentialStore, error) {
	if dir == "" {
		d, err := DefaultCredentialDir()
		if err != nil {
			return nil, err
		}
		dir = d
	}
	abs, err := filepath.Abs(dir)
	if err != nil {
		return nil, err
	}
	if repo := enclosingGitRepo(abs); repo != "" {
		return nil, fmt.Errorf("%w: %s is inside the Git work tree %s", ErrInsecureCredentialPath, abs, repo)
	}
	if err := ensurePrivateDir(abs); err != nil {
		return nil, err
	}
	return &fileStore{dir: abs}, nil
}

func (s *fileStore) Backend() Backend { return BackendFile }

// enclosingGitRepo returns the first directory at or above dir containing a
// .git entry (directory or worktree file), or "".
func enclosingGitRepo(dir string) string {
	for p := dir; ; {
		if _, err := os.Lstat(filepath.Join(p, ".git")); err == nil {
			return p
		}
		parent := filepath.Dir(p)
		if parent == p {
			return ""
		}
		p = parent
	}
}

// ensurePrivateDir creates dir as 0700 or verifies an existing one: it must be
// a real directory (not a symlink) owned by the current user; group/other
// permission bits are removed.
func ensurePrivateDir(dir string) error {
	fi, err := os.Lstat(dir)
	if errors.Is(err, os.ErrNotExist) {
		if err := os.MkdirAll(filepath.Dir(dir), 0o700); err != nil {
			return err
		}
		if err := os.Mkdir(dir, 0o700); err != nil && !errors.Is(err, os.ErrExist) {
			return err
		}
		fi, err = os.Lstat(dir)
	}
	if err != nil {
		return err
	}
	if fi.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("%w: %s is a symlink", ErrInsecureCredentialPath, dir)
	}
	if !fi.IsDir() {
		return fmt.Errorf("%w: %s is not a directory", ErrInsecureCredentialPath, dir)
	}
	if !ownedByCurrentUser(fi) {
		return fmt.Errorf("%w: %s is not owned by the current user", ErrInsecureCredentialPath, dir)
	}
	if fi.Mode().Perm()&0o077 != 0 {
		if err := os.Chmod(dir, 0o700); err != nil {
			return fmt.Errorf("%w: tighten %s: %v", ErrInsecureCredentialPath, dir, err)
		}
		if fi, err = os.Lstat(dir); err != nil || fi.Mode().Perm()&0o077 != 0 {
			return fmt.Errorf("%w: %s is accessible by other users", ErrInsecureCredentialPath, dir)
		}
	}
	return nil
}

func (s *fileStore) path(key CredentialKey) string {
	sum := sha256.Sum256([]byte(key.Service + "\x00" + key.Account))
	return filepath.Join(s.dir, hex.EncodeToString(sum[:16])+".cred")
}

func (s *fileStore) Get(key CredentialKey) ([]byte, error) {
	if err := key.validate(); err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := ensurePrivateDir(s.dir); err != nil {
		return nil, err
	}
	f, err := openNoFollow(s.path(key))
	if errors.Is(err, os.ErrNotExist) {
		return nil, ErrCredentialNotFound
	}
	if err != nil {
		if isSymlinkLoop(err) {
			return nil, fmt.Errorf("%w: credential file is a symlink", ErrInsecureCredentialPath)
		}
		return nil, err
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !fi.Mode().IsRegular() || !ownedByCurrentUser(fi) || fi.Mode().Perm()&0o077 != 0 {
		return nil, fmt.Errorf("%w: credential file must be a 0600 regular file owned by the current user", ErrInsecureCredentialPath)
	}
	data, err := io.ReadAll(io.LimitReader(f, 4*MaxSecretBytes))
	if err != nil {
		return nil, err
	}
	var rec fileRecord
	if err := json.Unmarshal(data, &rec); err != nil {
		return nil, fmt.Errorf("datasource: corrupt credential file: %w", err)
	}
	if rec.Version != 1 || rec.Service != key.Service || rec.Account != key.Account {
		return nil, errors.New("datasource: credential file does not match its key")
	}
	return rec.Secret, nil
}

func (s *fileStore) Set(key CredentialKey, secret []byte) error {
	if err := key.validate(); err != nil {
		return err
	}
	if err := checkSecret(secret); err != nil {
		return err
	}
	data, err := json.Marshal(fileRecord{Version: 1, Service: key.Service, Account: key.Account, Secret: secret})
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := ensurePrivateDir(s.dir); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(s.dir, ".cred-*.tmp") // created 0600
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	committed := false
	defer func() {
		if !committed {
			_ = os.Remove(tmpName)
		}
	}()
	if err := tmp.Chmod(0o600); err != nil {
		tmp.Close()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	// rename(2) replaces a symlink at the destination rather than following it.
	if err := os.Rename(tmpName, s.path(key)); err != nil {
		return err
	}
	committed = true
	syncDir(s.dir)
	return nil
}

func (s *fileStore) Delete(key CredentialKey) error {
	if err := key.validate(); err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	err := os.Remove(s.path(key))
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	syncDir(s.dir)
	return nil
}

func syncDir(dir string) {
	if d, err := os.Open(dir); err == nil {
		_ = d.Sync()
		d.Close()
	}
}
