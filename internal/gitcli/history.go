package gitcli

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"

	"iris/internal/i18n"
)

// Commit is one entry of the repository, file or line history.
type Commit struct {
	SHA      string   `json:"sha"`
	ShortSHA string   `json:"shortSha"`
	Author   string   `json:"author"`
	Date     string   `json:"date"` // author date, RFC 3339
	Subject  string   `json:"subject"`
	Body     string   `json:"body"`
	IsMerge  bool     `json:"isMerge"`
	Tags     []string `json:"tags"`
	// Unshared marks commits the base branch (drafts) or the upstream (main) does not have yet.
	Unshared bool `json:"unshared"`
	// Path, OldPath and Status describe the followed file in this commit (file history only).
	Path    string `json:"path,omitempty"`
	OldPath string `json:"oldPath,omitempty"`
	Status  string `json:"status,omitempty"`
}

// CommitPage is the newest part of a history; HasMore tells whether a larger limit returns more.
type CommitPage struct {
	Commits []Commit `json:"commits"`
	HasMore bool     `json:"hasMore"`
	// Uncommitted reports working tree changes to the file (file history only).
	Uncommitted bool `json:"uncommitted"`
}

// CommitFile is one file changed by a commit.
type CommitFile struct {
	Path      string `json:"path"`
	OldPath   string `json:"oldPath,omitempty"`
	Status    string `json:"status"` // added, modified, deleted, renamed
	Additions int    `json:"additions"`
	Deletions int    `json:"deletions"`
	Binary    bool   `json:"binary"`
}

// CommitDetail is a commit with the files it changed. Merges are compared with their first parent.
type CommitDetail struct {
	Commit Commit       `json:"commit"`
	Files  []CommitFile `json:"files"`
}

// CommitDiff is the unified diff of one file in a commit, cut at maxHistoryDiffBytes.
type CommitDiff struct {
	Diff      string `json:"diff"`
	Truncated bool   `json:"truncated"`
}

// LineCommit is a commit that changed the followed lines, with the diff of just those lines.
type LineCommit struct {
	Commit Commit `json:"commit"`
	Diff   string `json:"diff"`
}

// LineHistory is the history of a line range of the working tree file.
type LineHistory struct {
	Commits []LineCommit `json:"commits"`
	HasMore bool         `json:"hasMore"`
	// Uncommitted reports that the range contains changes HEAD does not have.
	Uncommitted bool `json:"uncommitted"`
	// Tracked is false when HEAD does not have the file.
	Tracked bool `json:"tracked"`
}

const (
	maxHistoryLimit     = 2000
	maxUnsharedCommits  = 2000
	maxHistoryDiffBytes = 200 << 10

	// One record per commit: RS, unit-separated fields, GS, then whatever git appends (names or a patch).
	commitFormat = "--format=%x1e%H%x1f%h%x1f%P%x1f%aN%x1f%aI%x1f%D%x1f%s%x1f%b%x1d"
)

var (
	commitStart = regexp.MustCompile("\x1e[0-9a-f]{40,64}\x1f")
	commitSHA   = regexp.MustCompile(`^[0-9a-f]{7,64}$`)
	hunkHeader  = regexp.MustCompile(`(?m)^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@`)
	// patchArgs keep patches parseable whatever the user's diff settings are.
	patchArgs = []string{"--no-color", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/"}
)

// historyGit runs a read-only git command with literal paths and unquoted (e.g. Chinese) file names.
func historyGit(ctx context.Context, dir string, args ...string) (string, error) {
	base := []string{"--no-optional-locks", "--literal-pathspecs", "-c", "core.quotepath=false", "-c", "log.showSignature=false"}
	return runCmdRaw(ctx, dir, "git", append(base, args...)...)
}

func checkHistoryPath(relPath string) error {
	if !filepath.IsLocal(filepath.FromSlash(relPath)) {
		return errors.New(i18n.T("文件路径无效"))
	}
	return nil
}

func clampHistoryLimit(limit int) int {
	return min(max(limit, 1), maxHistoryLimit)
}

type commitRecord struct {
	commit Commit
	tail   string
}

// parseCommitRecords splits the output of a git log run with commitFormat.
func parseCommitRecords(out string) []commitRecord {
	starts := commitStart.FindAllStringIndex(out, -1)
	records := make([]commitRecord, 0, len(starts))
	for i, loc := range starts {
		end := len(out)
		if i+1 < len(starts) {
			end = starts[i+1][0]
		}
		header, tail, _ := strings.Cut(out[loc[0]+1:end], "\x1d")
		f := strings.SplitN(header, "\x1f", 8)
		if len(f) < 8 {
			continue
		}
		tags := []string{}
		for _, ref := range strings.Split(f[5], ", ") {
			if tag, ok := strings.CutPrefix(ref, "tag: refs/tags/"); ok {
				tags = append(tags, tag)
			}
		}
		records = append(records, commitRecord{
			commit: Commit{
				SHA:      f[0],
				ShortSHA: f[1],
				IsMerge:  len(strings.Fields(f[2])) > 1,
				Author:   f[3],
				Date:     f[4],
				Tags:     tags,
				Subject:  f[6],
				Body:     strings.TrimSpace(f[7]),
			},
			tail: tail,
		})
	}
	return records
}

// unsharedCommits lists the commits of HEAD that baseBranch (local or on origin) does not have.
// An empty baseBranch compares with the upstream of the current branch instead. Without
// anything to compare with, no commit is marked.
func unsharedCommits(ctx context.Context, dir, baseBranch string) map[string]bool {
	var refs []string
	addRef := func(ref string) {
		if _, err := RunGit(ctx, dir, "show-ref", "--verify", "--quiet", ref); err == nil {
			refs = append(refs, ref)
		}
	}
	if baseBranch != "" {
		addRef("refs/heads/" + baseBranch)
		addRef("refs/remotes/origin/" + baseBranch)
	} else if upstream, err := RunGit(ctx, dir, "rev-parse", "--verify", "--quiet", "@{upstream}"); err == nil && upstream != "" {
		refs = append(refs, upstream)
	} else if branch := CurrentBranch(ctx, dir); branch != "" {
		addRef("refs/remotes/origin/" + branch)
	}
	if len(refs) == 0 {
		return nil
	}
	args := append([]string{"rev-list", "-n", strconv.Itoa(maxUnsharedCommits), "HEAD", "--not"}, refs...)
	out, err := RunGit(ctx, dir, args...)
	if err != nil {
		return nil
	}
	set := make(map[string]bool)
	for _, sha := range strings.Fields(out) {
		set[sha] = true
	}
	return set
}

// RepoHistory lists the newest commits reachable from HEAD in dir.
func RepoHistory(ctx context.Context, dir, baseBranch string, limit int) (CommitPage, error) {
	page := CommitPage{Commits: []Commit{}}
	if !HasCommits(ctx, dir) {
		return page, nil
	}
	limit = clampHistoryLimit(limit)
	out, err := historyGit(ctx, dir, "log", "-n", strconv.Itoa(limit+1), "--no-patch", "--decorate=full", commitFormat, "HEAD", "--")
	if err != nil {
		return page, err
	}
	unshared := unsharedCommits(ctx, dir, baseBranch)
	for _, r := range parseCommitRecords(out) {
		if len(page.Commits) == limit {
			page.HasMore = true
			break
		}
		r.commit.Unshared = unshared[r.commit.SHA]
		page.Commits = append(page.Commits, r.commit)
	}
	return page, nil
}

// FileHistory lists the newest commits that changed relPath, following renames. Each commit
// carries the path the file had in it.
//
// It takes a growing limit rather than an offset: git applies --skip before --follow filters.
func FileHistory(ctx context.Context, dir, relPath, baseBranch string, limit int) (CommitPage, error) {
	page := CommitPage{Commits: []Commit{}}
	if err := checkHistoryPath(relPath); err != nil {
		return page, err
	}
	status, err := historyGit(ctx, dir, "status", "--porcelain", "--", relPath)
	if err != nil {
		return page, err
	}
	page.Uncommitted = status != ""
	if !HasCommits(ctx, dir) {
		return page, nil
	}
	limit = clampHistoryLimit(limit)
	out, err := historyGit(ctx, dir, "log", "-z", "--follow", "--name-status", "-n", strconv.Itoa(limit+1),
		"--decorate=full", commitFormat, "HEAD", "--", relPath)
	if err != nil {
		return page, err
	}
	unshared := unsharedCommits(ctx, dir, baseBranch)
	path := filepath.ToSlash(relPath)
	for _, r := range parseCommitRecords(out) {
		if len(page.Commits) == limit {
			page.HasMore = true
			break
		}
		c := r.commit
		c.Unshared = unshared[c.SHA]
		c.Path = path
		c.Status = "modified"
		// "M\0path\0", or "R100\0old\0new\0" for a rename.
		if names := strings.Split(strings.Trim(r.tail, "\x00\n"), "\x00"); len(names) >= 2 {
			c.Status = mapStatusCode(names[0])
			c.Path = names[len(names)-1]
			path = c.Path
			if len(names) == 3 {
				c.OldPath = names[1]
				path = c.OldPath
			}
		}
		page.Commits = append(page.Commits, c)
	}
	return page, nil
}

// diffTreeArgs compares a commit with its first parent, or with the empty tree for a root commit.
func diffTreeArgs(ctx context.Context, dir, sha string, extra ...string) []string {
	args := append([]string{"diff-tree", "-r", "-M"}, extra...)
	if parent, err := RunGit(ctx, dir, "rev-parse", "--verify", "--quiet", sha+"^1"); err == nil && parent != "" {
		return append(args, parent, sha)
	}
	return append(args, "--root", "--no-commit-id", sha)
}

// GetCommitDetail returns a commit's message and the files it changed.
func GetCommitDetail(ctx context.Context, dir, sha string) (CommitDetail, error) {
	detail := CommitDetail{Files: []CommitFile{}}
	if !commitSHA.MatchString(sha) {
		return detail, errors.New(i18n.T("提交编号无效"))
	}
	out, err := historyGit(ctx, dir, "log", "-1", "--no-patch", "--decorate=full", commitFormat, sha, "--")
	if err != nil {
		return detail, err
	}
	records := parseCommitRecords(out)
	if len(records) == 0 {
		return detail, errors.New(i18n.T("提交编号无效"))
	}
	detail.Commit = records[0].commit
	out, err = historyGit(ctx, dir, diffTreeArgs(ctx, dir, sha, "-z", "--raw", "--numstat")...)
	if err != nil {
		return detail, err
	}
	detail.Files = parseCommitFiles(out)
	return detail, nil
}

// parseCommitFiles reads `diff-tree -z --raw --numstat`: every raw entry, then every count.
func parseCommitFiles(out string) []CommitFile {
	files := []CommitFile{}
	index := make(map[string]int)
	tokens := strings.Split(out, "\x00")
	next := func(i *int) string {
		*i++
		if *i < len(tokens) {
			return tokens[*i]
		}
		return ""
	}
	for i := 0; i < len(tokens); i++ {
		if strings.HasPrefix(tokens[i], ":") {
			fields := strings.Fields(tokens[i])
			code := fields[len(fields)-1]
			f := CommitFile{Status: mapStatusCode(code), Path: next(&i)}
			if strings.HasPrefix(code, "R") || strings.HasPrefix(code, "C") {
				f.OldPath, f.Path = f.Path, next(&i)
			}
			index[f.Path] = len(files)
			files = append(files, f)
			continue
		}
		counts := strings.SplitN(tokens[i], "\t", 3)
		if len(counts) != 3 {
			continue
		}
		path := counts[2]
		if path == "" { // rename: the old and new path follow as their own tokens
			next(&i)
			path = next(&i)
		}
		at, ok := index[path]
		if !ok {
			continue
		}
		files[at].Binary = counts[0] == "-"
		files[at].Additions, _ = strconv.Atoi(counts[0])
		files[at].Deletions, _ = strconv.Atoi(counts[1])
	}
	return files
}

// GetCommitDiff returns the diff of one file in a commit; oldPath is its previous path if renamed.
// An empty sha stands for the uncommitted changes.
func GetCommitDiff(ctx context.Context, dir, sha, relPath, oldPath string) (CommitDiff, error) {
	if err := checkHistoryPath(relPath); err != nil {
		return CommitDiff{}, err
	}
	if sha == "" {
		out, err := WorktreeDiff(ctx, dir, "HEAD", relPath)
		if err != nil {
			return CommitDiff{}, err
		}
		diff, truncated := cutDiff(out)
		return CommitDiff{Diff: diff, Truncated: truncated}, nil
	}
	if !commitSHA.MatchString(sha) {
		return CommitDiff{}, errors.New(i18n.T("提交编号无效"))
	}
	args := append(diffTreeArgs(ctx, dir, sha, append([]string{"-p"}, patchArgs...)...), "--", relPath)
	if oldPath != "" {
		if err := checkHistoryPath(oldPath); err != nil {
			return CommitDiff{}, err
		}
		args = append(args, oldPath)
	}
	out, err := historyGit(ctx, dir, args...)
	if err != nil {
		return CommitDiff{}, err
	}
	diff, truncated := cutDiff(out)
	return CommitDiff{Diff: diff, Truncated: truncated}, nil
}

// cutDiff limits a diff to maxHistoryDiffBytes, ending on a whole line.
func cutDiff(diff string) (string, bool) {
	if len(diff) <= maxHistoryDiffBytes {
		return diff, false
	}
	cut := diff[:maxHistoryDiffBytes]
	if nl := strings.LastIndexByte(cut, '\n'); nl > 0 {
		cut = cut[:nl]
	}
	return strings.ToValidUTF8(cut, ""), true
}

// GetLineHistory lists the commits that changed lines start..end (1-based, inclusive) of the
// working tree file, following the lines back through edits and renames.
func GetLineHistory(ctx context.Context, dir, relPath string, start, end, limit int) (LineHistory, error) {
	history := LineHistory{Commits: []LineCommit{}}
	if err := checkHistoryPath(relPath); err != nil {
		return history, err
	}
	relPath = filepath.ToSlash(relPath)
	if _, err := RunGit(ctx, dir, "cat-file", "-e", "HEAD:./"+relPath); err != nil {
		history.Uncommitted = true
		return history, nil
	}
	history.Tracked = true

	data, err := os.ReadFile(filepath.Join(dir, filepath.FromSlash(relPath)))
	if err != nil {
		return history, err
	}
	// Editors show an empty line after the final newline; git does not count it.
	lines := strings.Count(string(data), "\n")
	if len(data) > 0 && data[len(data)-1] != '\n' {
		lines++
	}
	if lines == 0 {
		return history, nil
	}
	start = min(max(start, 1), lines)
	end = min(max(end, start), lines)

	// Line numbers are the working tree's; git log -L wants HEAD's.
	pending, err := historyGit(ctx, dir, append(append([]string{"diff", "-U0", "--no-renames"}, patchArgs...), "HEAD", "--", relPath)...)
	if err != nil {
		return history, err
	}
	from, to, changed := mapLinesToHead(parseLineHunks(pending), start, end)
	history.Uncommitted = changed
	if from > to {
		return history, nil
	}

	limit = clampHistoryLimit(limit)
	args := append([]string{"log", "-n", strconv.Itoa(limit + 1), "--decorate=full", commitFormat}, patchArgs...)
	args = append(args, fmt.Sprintf("-L%d,%d:%s", from, to, relPath), "HEAD")
	out, err := historyGit(ctx, dir, args...)
	if err != nil {
		return history, err
	}
	for _, r := range parseCommitRecords(out) {
		if len(history.Commits) == limit {
			history.HasMore = true
			break
		}
		diff, _ := cutDiff(strings.Trim(r.tail, "\n"))
		history.Commits = append(history.Commits, LineCommit{Commit: r.commit, Diff: diff})
	}
	return history, nil
}

type lineHunk struct{ oldStart, oldCount, newStart, newCount int }

// parseLineHunks reads the hunk headers of a diff made with -U0.
func parseLineHunks(diff string) []lineHunk {
	var hunks []lineHunk
	count := func(s string) int {
		if s == "" {
			return 1
		}
		n, _ := strconv.Atoi(s)
		return n
	}
	for _, m := range hunkHeader.FindAllStringSubmatch(diff, -1) {
		hunks = append(hunks, lineHunk{count(m[1]), count(m[2]), count(m[3]), count(m[4])})
	}
	return hunks
}

// mapLinesToHead translates a working tree line range into HEAD's line numbers, given the
// -U0 hunks from HEAD to the working tree. changed reports uncommitted edits in the range;
// from > to means that every line in it is new.
func mapLinesToHead(hunks []lineHunk, start, end int) (from, to int, changed bool) {
	mapLine := func(n int, isStart bool) int {
		delta := 0
		for _, h := range hunks {
			if n >= h.newStart+max(h.newCount, 1) {
				delta += h.oldCount - h.newCount
				continue
			}
			if h.newCount == 0 || n < h.newStart {
				break
			}
			switch {
			case h.oldCount == h.newCount:
				return h.oldStart + n - h.newStart
			case h.oldCount == 0 && isStart: // inserted after oldStart
				return h.oldStart + 1
			case h.oldCount == 0 || isStart:
				return h.oldStart
			default:
				return h.oldStart + h.oldCount - 1
			}
		}
		return n + delta
	}
	for _, h := range hunks {
		if h.newCount == 0 {
			changed = changed || (h.newStart >= start && h.newStart < end)
		} else {
			changed = changed || (h.newStart <= end && h.newStart+h.newCount > start)
		}
	}
	return mapLine(start, true), mapLine(end, false), changed
}
