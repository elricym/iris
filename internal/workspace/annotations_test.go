package workspace

import (
	"os"
	"reflect"
	"testing"
)

func TestAnnotationsLocalAndIsolated(t *testing.T) {
	base, root, draft := t.TempDir(), t.TempDir(), t.TempDir()
	m, _ := NewManager(base)
	want := []Annotation{{ID: "one", From: 1, To: 3, Quote: "😀", Color: "yellow", Comment: "重点"}}
	if err := m.SaveAnnotations(root, "notes.md", want); err != nil {
		t.Fatal(err)
	}
	files, err := os.ReadDir(root)
	if err != nil || len(files) != 0 {
		t.Fatal("unexpected checkout changes", files, err)
	}
	m, _ = NewManager(base)
	got, err := m.ReadAnnotations(root, "notes.md")
	if err != nil || !reflect.DeepEqual(got, want) {
		t.Fatal(got, err)
	}
	for _, pair := range [][2]string{{draft, "notes.md"}, {root, "different.md"}} {
		got, err = m.ReadAnnotations(pair[0], pair[1])
		if err != nil || len(got) != 0 {
			t.Fatal(got, err)
		}
	}
	if err = m.SaveAnnotations(root, "notes.md", nil); err != nil {
		t.Fatal(err)
	}
	got, err = m.ReadAnnotations(root, "notes.md")
	if err != nil || len(got) != 0 {
		t.Fatal(got, err)
	}
}
