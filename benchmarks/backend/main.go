// Command backend measures warm local operations only, excluding the native bridge and WebView.
package main

import (
	"encoding/json"
	"log"
	"os"
	"path/filepath"
	"strconv"
	"time"

	"iris/internal/workspace"
)

func check(err error) {
	if err != nil {
		log.Fatal(err)
	}
}

func files(nodes []workspace.FileNode) int {
	n := 0
	for _, node := range nodes {
		if node.IsDir {
			n += files(node.Children)
		} else {
			n++
		}
	}
	return n
}

func main() {
	log.SetFlags(0)
	if len(os.Args) != 3 {
		log.Fatal("usage: go run ./benchmarks/backend FIXTURE_DIR REPETITIONS")
	}
	root, err := filepath.Abs(os.Args[1])
	check(err)
	runs, err := strconv.Atoi(os.Args[2])
	if err != nil || runs < 1 {
		log.Fatal("expected a positive repetition count")
	}
	// The measured methods are stateless. Avoid reading the user's ~/.iris.
	var m workspace.Manager
	out := json.NewEncoder(os.Stdout)
	expected := 0
	for i := 0; i <= runs; i++ {
		record := func(scenario string, elapsed time.Duration) {
			if i > 0 { // Exclude the first complete round.
				check(out.Encode(map[string]any{
					"app": "iris", "scenario": "go." + scenario, "fixture": filepath.Base(root),
					"ms": float64(elapsed) / float64(time.Millisecond),
				}))
			}
		}
		start := time.Now()
		tree, err := m.ListFiles(root)
		elapsed := time.Since(start)
		check(err)
		count := files(tree)
		if count == 0 || (i > 0 && count != expected) {
			log.Fatal("empty or changing fixture tree")
		}
		expected = count
		record("tree.list", elapsed)

		start = time.Now()
		_, err = json.Marshal(tree)
		elapsed = time.Since(start)
		check(err)
		record("tree.json", elapsed)

		for _, target := range []struct {
			path  string
			bytes int64
		}{{"00-alpha.md", 10 << 10}, {"mixed-1m.md", 1 << 20}, {"mixed-3m.md", 3 << 20}} {
			start = time.Now()
			stat, err := m.StatFile(root, target.path)
			check(err)
			body, err := m.ReadFile(root, target.path)
			elapsed = time.Since(start)
			check(err)
			if stat.Size != target.bytes || int64(len(body)) != target.bytes {
				log.Fatalf("unexpected fixture size: %s", target.path)
			}
			record("stat_read."+target.path, elapsed)
		}

		// SearchFiles also performs its normal secondary content matching.
		const query = "mixed-1m.md"
		start = time.Now()
		hits, err := m.SearchFiles(root, query)
		elapsed = time.Since(start)
		check(err)
		if len(hits) == 0 || hits[0].Path != query {
			log.Fatal("expected exact filename as first search result")
		}
		record("search."+query, elapsed)
	}
}
