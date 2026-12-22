package datasource

import (
	"context"
	"errors"
	"testing"
)

type baseProvider struct {
	id   string
	caps Capabilities
}

func (b baseProvider) ID() string                 { return b.id }
func (b baseProvider) DisplayName() string        { return b.id }
func (b baseProvider) Capabilities() Capabilities { return b.caps }
func (b baseProvider) AuthStatus(context.Context) (AuthInfo, error) {
	return AuthInfo{Provider: b.id, State: AuthDisconnected}, nil
}
func (b baseProvider) Connect(context.Context, ConnectOptions) (AuthInfo, error) {
	return AuthInfo{Provider: b.id, State: AuthConnected}, nil
}
func (b baseProvider) Disconnect(context.Context) (DisconnectResult, error) {
	return DisconnectResult{LocalCleared: true}, nil
}

// notionLike: search, tree, write pages, upload assets (M1–M3).
type notionLike struct{ baseProvider }

func (notionLike) Search(context.Context, SearchRequest) ([]RemoteItem, error) { return nil, nil }
func (notionLike) InspectTree(context.Context, string, TreeOptions) (RemoteTree, error) {
	return RemoteTree{}, nil
}
func (notionLike) FetchPage(context.Context, string) (RemotePage, error) { return RemotePage{}, nil }
func (notionLike) CreatePage(context.Context, PageWrite) (RemotePageMeta, error) {
	return RemotePageMeta{}, nil
}
func (notionLike) UpdatePage(context.Context, string, PageWrite) (RemotePageMeta, error) {
	return RemotePageMeta{}, nil
}
func (notionLike) UploadAsset(context.Context, AssetUpload) (UploadedAsset, error) {
	return UploadedAsset{}, nil
}

// notebookLike: append-only Gemini Notebook (M4) — no page-writing stubs needed.
type notebookLike struct{ baseProvider }

func (notebookLike) Search(context.Context, SearchRequest) ([]RemoteItem, error) { return nil, nil }
func (notebookLike) InspectTree(context.Context, string, TreeOptions) (RemoteTree, error) {
	return RemoteTree{}, nil
}
func (notebookLike) FetchPage(context.Context, string) (RemotePage, error) { return RemotePage{}, nil }
func (notebookLike) AppendSource(context.Context, SourceAppend) (RemoteItem, error) {
	return RemoteItem{}, nil
}

func TestProvidersFitCapabilityModel(t *testing.T) {
	notion := notionLike{baseProvider{"notion", Capabilities{Search: true, ReadTree: true, WritePages: true, UploadAssets: true, UpdateInPlace: true, DeleteRemote: true}}}
	notebook := notebookLike{baseProvider{"gemini-notebook", Capabilities{Search: true, ReadTree: true, AppendSources: true}}}

	r := NewRegistry()
	for _, p := range []Provider{notion, notebook} {
		if err := r.Register(p); err != nil {
			t.Fatalf("register %s: %v", p.ID(), err)
		}
	}
	if err := r.Register(notion); err == nil {
		t.Fatal("duplicate registration accepted")
	}
	if ids := r.IDs(); len(ids) != 2 || ids[0] != "gemini-notebook" || ids[1] != "notion" {
		t.Fatalf("ids %v", ids)
	}

	p, _ := r.Get("gemini-notebook")
	if _, err := Capability[PageWriter](p); !errors.Is(err, ErrUnsupported) {
		t.Fatalf("notebook PageWriter = %v", err)
	}
	if _, err := Capability[SourceAppender](p); err != nil {
		t.Fatal(err)
	}
	p, _ = r.Get("notion")
	if _, err := Capability[PageWriter](p); err != nil {
		t.Fatal(err)
	}
	if _, err := Capability[SourceAppender](p); !errors.Is(err, ErrUnsupported) {
		t.Fatal("notion should not append sources")
	}
}

func TestValidateProviderRejectsInconsistentDeclarations(t *testing.T) {
	cases := map[string]Provider{
		"declares unimplemented write": notebookLike{baseProvider{"nb", Capabilities{Search: true, ReadTree: true, AppendSources: true, WritePages: true}}},
		"hides implemented search":     notebookLike{baseProvider{"nb", Capabilities{ReadTree: true, AppendSources: true}}},
		"update without write":         baseProvider{"x", Capabilities{UpdateInPlace: true}},
		"bad id":                       baseProvider{"Notion!", Capabilities{}},
		"empty id":                     baseProvider{"", Capabilities{}},
	}
	for name, p := range cases {
		if err := ValidateProvider(p); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	if err := ValidateProvider(nil); err == nil {
		t.Error("nil accepted")
	}
}

func TestTreeOptionsNormalized(t *testing.T) {
	o := TreeOptions{}.Normalized()
	if o.MaxDepth != DefaultTreeMaxDepth || o.MaxNodes != DefaultTreeMaxNodes {
		t.Fatalf("%+v", o)
	}
	o = TreeOptions{MaxDepth: 3, MaxNodes: 10}.Normalized()
	if o.MaxDepth != 3 || o.MaxNodes != 10 {
		t.Fatalf("%+v", o)
	}
	if o := (TreeOptions{MaxDepth: 1000, MaxNodes: 1 << 20}).Normalized(); o.MaxDepth != DefaultTreeMaxDepth || o.MaxNodes != DefaultTreeMaxNodes {
		t.Fatalf("%+v", o)
	}
}
