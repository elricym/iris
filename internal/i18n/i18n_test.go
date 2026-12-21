package i18n

import (
	"go/ast"
	"go/parser"
	"go/token"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
)

func TestCatalog(t *testing.T) {
	SetLocale("en")
	t.Cleanup(func() { SetLocale("zh-CN") })
	format := regexp.MustCompile(`%[a-zA-Z%]`)
	for source, text := range en {
		if strings.TrimSpace(text) == "" || !slices.Equal(format.FindAllString(source, -1), format.FindAllString(text, -1)) {
			t.Errorf("invalid translation for %q: %q", source, text)
		}
	}
	if T("untranslated") != "untranslated" || T("检查更新…") != "Check for updates…" {
		t.Fatal("English lookup or fallback failed")
	}
	SetLocale("zh-CN")
	if T("检查更新…") != "检查更新…" {
		t.Fatal("source locale was not restored")
	}
}

// Go's message keys are string literals. Check them even in platform-specific files.
func TestEveryCallHasTranslation(t *testing.T) {
	paths, err := filepath.Glob("../*/*.go")
	if err != nil {
		t.Fatal(err)
	}
	for _, path := range append(paths, "../../main.go") {
		if strings.HasSuffix(path, "_test.go") {
			continue
		}
		f, err := parser.ParseFile(token.NewFileSet(), path, nil, 0)
		if err != nil {
			t.Fatal(err)
		}
		ast.Inspect(f, func(n ast.Node) bool {
			call, ok := n.(*ast.CallExpr)
			if !ok {
				return true
			}
			sel, ok := call.Fun.(*ast.SelectorExpr)
			if !ok || sel.Sel.Name != "T" {
				return true
			}
			ident, ok := sel.X.(*ast.Ident)
			if !ok || ident.Name != "i18n" {
				return true
			}
			lit, ok := call.Args[0].(*ast.BasicLit)
			if !ok {
				t.Errorf("%s: use a literal message", path)
				return false
			}
			key, err := strconv.Unquote(lit.Value)
			if err != nil || en[key] == "" {
				t.Errorf("%s: missing English message %q", path, key)
			}
			return false
		})
	}
}
