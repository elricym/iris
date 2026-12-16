package workspace

import (
	"encoding/json"
	"os"
	"path/filepath"
)

// Annotation offsets are UTF-16 positions in the LF-normalized Markdown source.
type Annotation struct {
	ID        string `json:"id"`
	Quote     string `json:"quote"`
	Prefix    string `json:"prefix"`
	Suffix    string `json:"suffix"`
	From      int    `json:"from"`
	To        int    `json:"to"`
	Color     string `json:"color"`
	Comment   string `json:"comment"`
	CreatedAt string `json:"createdAt"`
}

func (m *Manager) annotationPath(root, path string) string {
	return filepath.Join(m.dataDir, "annotations", hashRepoPath(filepath.Clean(root)), hashRepoPath(filepath.Clean(path))+".json")
}

func (m *Manager) ReadAnnotations(root, path string) ([]Annotation, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	data, err := os.ReadFile(m.annotationPath(root, path))
	if os.IsNotExist(err) {
		return []Annotation{}, nil
	}
	if err != nil {
		return nil, err
	}
	var notes []Annotation
	err = json.Unmarshal(data, &notes)
	return notes, err
}

func (m *Manager) SaveAnnotations(root, path string, notes []Annotation) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	dst := m.annotationPath(root, path)
	if len(notes) == 0 {
		err := os.Remove(dst)
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	dir := filepath.Dir(dst)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	f, err := os.CreateTemp(dir, ".notes-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if err := json.NewEncoder(f).Encode(notes); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	return os.Rename(f.Name(), dst)
}
