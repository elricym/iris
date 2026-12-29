// Copied into a disposable Iris build by mygo-smoke.sh. Never linked into Iris.
package main

import (
	"encoding/json"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"time"

	"github.com/egoist/mygo"
)

func init() {
	time.AfterFunc(25*time.Second, func() { log.Fatal("timeout waiting for Iris WebView") })
	mygo.App.OnWindowCreated(func(win *mygo.Window) {
		win.Page().OnDidFinishLoad(func() {
			go smokeWebView(win)
		})
	})
}

func smokeWebView(win *mygo.Window) {
	root, err := os.MkdirTemp("", "iris-docs-")
	if err != nil {
		log.Fatal(err)
	}
	defer os.RemoveAll(root)
	dir, _ := json.Marshal(root)
	page := win.Page()
	waitFor := func(expr string) {
		for i := 0; i < 150; i++ {
			value, err := page.Eval(expr)
			if err != nil {
				log.Fatal(err)
			}
			if value == true {
				return
			}
			time.Sleep(50 * time.Millisecond)
		}
		log.Fatal("WebView did not satisfy ", expr)
	}
	waitFor(`!!document.querySelector(".welcome-panel")`)
	_, err = page.Eval(fmt.Sprintf(`
		const svc = window.irisSmokeService;
		const root = %s, file = "测试.md", content = "# IrisSmokeMarker\n\n中文正文";
		const missing = await svc.readFile(root, file).then(() => false, () => true);
		if (!missing) throw Error("missing file did not reject");
		await svc.writeFile(root, file, content);
		if (await svc.readFile(root, file) !== content) throw Error("read mismatch");
		if ((await svc.statFile(root, file)).kind !== "markdown") throw Error("stat mismatch");
		if ((await svc.listFiles(root))[0]?.path !== file) throw Error("tree mismatch");
		if ((await svc.searchFiles(root, "IrisSmokeMarker"))[0]?.path !== file) throw Error("search mismatch");
		return true;
	`, dir))
	if err != nil {
		log.Fatal(err)
	}
	if err := FileOpened.Emit(win, filepath.Join(root, "测试.md")); err != nil {
		log.Fatal(err)
	}
	waitFor(`document.querySelector(".file-preview-find-shell .markdown-prose h1")?.textContent === "IrisSmokeMarker"`)
	log.Print("PASS: WebView, file I/O, tree, search, file:opened, Markdown preview")
	mygo.App.Quit()
}
