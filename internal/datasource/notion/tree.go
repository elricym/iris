package notion

import (
	"context"
	"errors"
	"sync"
	"time"

	"iris/internal/datasource"
)

const (
	kindPage     = "page"
	kindDatabase = "database"
)

// childRef is a child page or database a parent references.
type childRef struct {
	ID          string
	Kind        string
	Title       string
	URL         string
	EditedAt    time.Time
	EditedLabel string
}

// nodeData is what a driver learned by reading one node.
type nodeData struct {
	Item     datasource.RemoteItem
	Children []childRef
	// TruncatedBy is set when the driver could not see every child
	// (datasource.TruncatedRemote / TruncatedScanLimit).
	TruncatedBy string
}

// nodeReader reads one node of a subtree. root is true for the subtree root,
// whose metadata (title, kind) is not known from a parent. A node that does
// not exist or is not shared with the connection returns ErrInaccessible.
type nodeReader interface {
	readNode(ctx context.Context, ref childRef, root bool) (nodeData, error)
}

// exploreConcurrency bounds parallel reads; the connection's Limiter still
// enforces the request rate.
const exploreConcurrency = 3

type pendingNode struct {
	node  *datasource.TreeNode
	ref   childRef
	depth int
	data  nodeData
}

// explore walks the subtree breadth first so that, when MaxNodes cuts the
// tree, every branch keeps its upper levels. It guarantees:
//   - each id appears once (cycles and duplicate references are dropped);
//   - at most MaxNodes nodes, nodes deeper than MaxDepth are never listed, and
//     a node at MaxDepth that has children is marked TruncatedMaxDepth;
//   - databases are read-only leaves and are not read;
//   - a child that cannot be read is kept, marked Inaccessible;
//   - any other failure (auth, rate limit, network, cancel) aborts.
func explore(ctx context.Context, r nodeReader, rootID string, opts datasource.TreeOptions, method string) (datasource.RemoteTree, error) {
	opts = opts.Normalized()
	rootRef := childRef{ID: rootID}
	data, err := r.readNode(ctx, rootRef, true)
	if err != nil {
		return datasource.RemoteTree{}, err
	}
	data.Item.ID = rootID
	root := &datasource.TreeNode{Item: data.Item, ReadOnly: data.Item.Kind == kindDatabase}
	tree := datasource.RemoteTree{Root: root, NodeCount: 1, MaxDepth: opts.MaxDepth, MaxNodes: opts.MaxNodes, Method: method}
	visited := map[string]bool{rootID: true}

	level := []*pendingNode{{node: root, ref: rootRef, depth: 0, data: data}}
	for len(level) > 0 {
		var next []*pendingNode
		for _, p := range level {
			if p.data.TruncatedBy != "" {
				p.node.TruncatedBy = p.data.TruncatedBy
				tree.Truncated = true
			}
			for _, c := range p.data.Children {
				if c.ID == "" || visited[c.ID] {
					continue
				}
				if p.depth >= opts.MaxDepth {
					p.node.TruncatedBy = datasource.TruncatedMaxDepth
					tree.Truncated = true
					break
				}
				if tree.NodeCount >= opts.MaxNodes {
					p.node.TruncatedBy = datasource.TruncatedMaxNodes
					tree.Truncated = true
					break
				}
				visited[c.ID] = true
				tree.NodeCount++
				url := c.URL
				if url == "" {
					url = PageURL(c.ID)
				}
				child := &datasource.TreeNode{Item: datasource.RemoteItem{
					ID: c.ID, Kind: c.Kind, Title: c.Title, URL: url, ParentID: p.node.Item.ID,
					EditedAt: c.EditedAt, EditedLabel: c.EditedLabel,
				}}
				p.node.Children = append(p.node.Children, child)
				if c.Kind == kindDatabase {
					child.ReadOnly = true
					continue
				}
				next = append(next, &pendingNode{node: child, ref: c, depth: p.depth + 1})
			}
		}
		if err := readLevel(ctx, r, next); err != nil {
			return datasource.RemoteTree{}, err
		}
		level = level[:0]
		for _, p := range next {
			if p.node.Inaccessible {
				tree.InaccessibleCount++
				continue
			}
			mergeItem(&p.node.Item, p.data.Item)
			level = append(level, p)
		}
	}
	return tree, nil
}

// readLevel reads nodes concurrently. Inaccessible nodes are marked; the first
// other error cancels the rest and is returned.
func readLevel(ctx context.Context, r nodeReader, nodes []*pendingNode) error {
	if len(nodes) == 0 {
		return nil
	}
	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	sem := make(chan struct{}, exploreConcurrency)
	var wg sync.WaitGroup
	var once sync.Once
	var firstErr error
	for _, p := range nodes {
		wg.Add(1)
		go func() {
			defer wg.Done()
			select {
			case sem <- struct{}{}:
			case <-ctx.Done():
				return
			}
			defer func() { <-sem }()
			if ctx.Err() != nil {
				return
			}
			d, err := r.readNode(ctx, p.ref, false)
			switch {
			case err == nil:
				p.data = d
			case errors.Is(err, ErrInaccessible):
				p.node.Inaccessible = true
			default:
				once.Do(func() { firstErr = err; cancel(err) })
			}
		}()
	}
	wg.Wait()
	if firstErr != nil {
		return firstErr
	}
	return ctx.Err()
}

// mergeItem fills fields the parent's reference did not know.
func mergeItem(dst *datasource.RemoteItem, src datasource.RemoteItem) {
	if dst.Title == "" {
		dst.Title = src.Title
	}
	if src.URL != "" && (dst.URL == "" || dst.URL == PageURL(dst.ID)) {
		dst.URL = src.URL
	}
	if dst.EditedAt.IsZero() {
		dst.EditedAt = src.EditedAt
	}
	if dst.EditedLabel == "" && dst.EditedAt.IsZero() {
		dst.EditedLabel = src.EditedLabel
	}
}
