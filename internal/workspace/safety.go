package workspace

// Data-safety operations. Every write into, deletion of, or copy out of a draft goes through
// one function here that takes the worktree's lock and checks the real on-disk / Git state at
// the moment it acts. When anything looks different from what the person agreed to, the
// draft is kept: these functions refuse instead of guessing.

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"iris/internal/gitcli"
)

// ---------------------------------------------------------------------------------------
// Per-worktree lock: saves, discards and cleanups of the same draft never interleave.

var worktreeLocks sync.Map // resolved worktree path -> *sync.Mutex

func lockWorktree(path string) func() {
	key := resolvePathAllowMissing(path)
	mu, _ := worktreeLocks.LoadOrStore(key, &sync.Mutex{})
	l := mu.(*sync.Mutex)
	l.Lock()
	return l.Unlock
}

// ---------------------------------------------------------------------------------------
// File versions and saves.

// FileVersion identifies file content: sha256 of the bytes, "" for a missing file.
func FileVersion(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func diskVersion(full string) (string, error) {
	data, err := os.ReadFile(full)
	if os.IsNotExist(err) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	return FileVersion(data), nil
}

// VersionedFile is file content together with the version it was read at.
type VersionedFile struct {
	Content string `json:"content"`
	Version string `json:"version"`
}

// ReadFileVersioned reads a file and the version of exactly those bytes.
func (m *Manager) ReadFileVersioned(rootDir, relPath string) (VersionedFile, error) {
	full, err := safeJoin(rootDir, relPath)
	if err != nil {
		return VersionedFile{}, err
	}
	data, err := os.ReadFile(full)
	if err != nil {
		return VersionedFile{}, err
	}
	return VersionedFile{Content: string(data), Version: FileVersion(data)}, nil
}

// SaveResult reports a save. Conflict means the file on disk is no longer the version the
// editor started from (another save, an agent, …): nothing was written.
type SaveResult struct {
	Saved       bool   `json:"saved"`
	Conflict    bool   `json:"conflict"`
	Version     string `json:"version"`     // version on disk after the call
	DiskChanged bool   `json:"diskChanged"` // true with Conflict: disk differs from the base
}

// SaveFile writes content only if the file on disk is still at baseVersion (or already
// holds exactly this content). Same-draft saves are serialized, and the draft must still
// exist: a save never recreates a deleted draft's folder.
func (m *Manager) SaveFile(worktreePath, relPath, content, baseVersion string) (SaveResult, error) {
	return m.writeDraftFile(worktreePath, relPath, content, baseVersion, true)
}

// errNotADraft is returned for writes into something that is not a live draft worktree.
var errNotADraft = errors.New("这份草稿已经不存在（可能已被删除或清理），没有保存")

// liveDraftWorktree checks that path is an existing Iris draft worktree (under
// ~/.iris/worktrees, with its .git marker file) and returns its resolved path.
func (m *Manager) liveDraftWorktree(worktreePath string) (string, error) {
	if strings.TrimSpace(worktreePath) == "" {
		return "", errNotADraft
	}
	resolved, err := filepath.EvalSymlinks(worktreePath)
	if err != nil {
		return "", errNotADraft
	}
	root := filepath.Join(m.dataDir, "worktrees")
	if r, err := filepath.EvalSymlinks(root); err == nil {
		root = r
	}
	if !strings.HasPrefix(resolved, root+string(filepath.Separator)) {
		return "", errors.New("安全保护：只能保存到 Iris 的草稿里")
	}
	if info, err := os.Lstat(filepath.Join(resolved, ".git")); err != nil || info.IsDir() {
		return "", errNotADraft
	}
	return resolved, nil
}

func (m *Manager) writeDraftFile(worktreePath, relPath, content, baseVersion string, checkVersion bool) (SaveResult, error) {
	wt, err := m.liveDraftWorktree(worktreePath)
	if err != nil {
		return SaveResult{}, err
	}
	unlock := lockWorktree(wt)
	defer unlock()
	// Re-check under the lock: the draft may have been deleted while we waited.
	if _, err := m.liveDraftWorktree(wt); err != nil {
		return SaveResult{}, err
	}
	full, err := safeJoin(wt, relPath)
	if err != nil {
		return SaveResult{}, err
	}
	if err := ensureNoSymlinkParents(wt, relPath); err != nil {
		return SaveResult{}, err
	}
	mode := os.FileMode(0o644)
	if info, err := os.Lstat(full); err == nil {
		if info.Mode()&os.ModeSymlink != 0 {
			return SaveResult{}, fmt.Errorf("「%s」是符号链接，Iris 不会通过它写到别处", relPath)
		}
		if info.IsDir() {
			return SaveResult{}, fmt.Errorf("「%s」是文件夹", relPath)
		}
		mode = info.Mode().Perm()
	} else if !os.IsNotExist(err) {
		return SaveResult{}, err
	}

	newVersion := FileVersion([]byte(content))
	current, err := diskVersion(full)
	if err != nil {
		return SaveResult{}, err
	}
	if current == newVersion {
		return SaveResult{Saved: true, Version: current}, nil
	}
	if checkVersion && current != baseVersion {
		return SaveResult{Conflict: true, DiskChanged: true, Version: current}, nil
	}

	// Subfolders inside the (verified, existing) draft may be created; the draft root never is.
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		return SaveResult{}, err
	}
	tmp, err := os.CreateTemp(filepath.Dir(full), ".iris-save-*")
	if err != nil {
		return SaveResult{}, err
	}
	tmpName := tmp.Name()
	if _, err := tmp.WriteString(content); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return SaveResult{}, err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return SaveResult{}, err
	}
	_ = os.Chmod(tmpName, mode)
	if err := os.Rename(tmpName, full); err != nil {
		_ = os.Remove(tmpName)
		return SaveResult{}, err
	}
	return SaveResult{Saved: true, Version: newVersion}, nil
}

// ensureNoSymlinkParents refuses paths whose parent folders are symlinks: going through one
// would read or write outside the worktree.
func ensureNoSymlinkParents(root, rel string) error {
	dir := filepath.Dir(filepath.FromSlash(rel))
	if dir == "." {
		return nil
	}
	cur := root
	for _, part := range strings.Split(dir, string(filepath.Separator)) {
		cur = filepath.Join(cur, part)
		info, err := os.Lstat(cur)
		if os.IsNotExist(err) {
			return nil
		}
		if err != nil {
			return err
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("「%s」位于符号链接文件夹之下，出于安全不写入", filepath.ToSlash(rel))
		}
	}
	return nil
}

// ---------------------------------------------------------------------------------------
// Worktree snapshots: HEAD, the index and the working tree as Git trees.

// worktreeSnapshot pins a worktree's full state. Work is the tree of every tracked and
// untracked (non-ignored) file as it is on disk, built in a temporary index so the
// worktree's own index is never touched.
type worktreeSnapshot struct {
	Head  string
	Index string
	Work  string
}

func (s worktreeSnapshot) token() string { return s.Head + ":" + s.Index + ":" + s.Work }

func snapshotWorktree(ctx context.Context, wt string) (worktreeSnapshot, error) {
	head, _, err := gitcli.WorktreeHead(ctx, wt)
	if err != nil {
		return worktreeSnapshot{}, fmt.Errorf("读取当前提交失败：%w", err)
	}
	indexPath, err := gitcli.RunGit(ctx, wt, "rev-parse", "--path-format=absolute", "--git-path", "index")
	if err != nil {
		return worktreeSnapshot{}, err
	}
	tmp, err := os.MkdirTemp("", "iris-snapshot-")
	if err != nil {
		return worktreeSnapshot{}, err
	}
	defer os.RemoveAll(tmp)
	idxCopy := filepath.Join(tmp, "index-staged")
	workCopy := filepath.Join(tmp, "index-work")
	if data, err := os.ReadFile(indexPath); err == nil {
		if err := os.WriteFile(idxCopy, data, 0o600); err != nil {
			return worktreeSnapshot{}, err
		}
		if err := os.WriteFile(workCopy, data, 0o600); err != nil {
			return worktreeSnapshot{}, err
		}
	} else if !os.IsNotExist(err) {
		return worktreeSnapshot{}, err
	}
	var snap worktreeSnapshot
	snap.Head = head
	// write-tree fails on unmerged entries: a worktree mid-conflict has no safe snapshot.
	if snap.Index, err = gitcli.RunGitEnv(ctx, wt, []string{"GIT_INDEX_FILE=" + idxCopy}, "write-tree"); err != nil {
		return worktreeSnapshot{}, fmt.Errorf("暂存区里有未解决的冲突或无法读取：%w", err)
	}
	if _, err := gitcli.RunGitEnv(ctx, wt, []string{"GIT_INDEX_FILE=" + workCopy}, "add", "-A"); err != nil {
		return worktreeSnapshot{}, fmt.Errorf("读取工作区文件失败：%w", err)
	}
	if snap.Work, err = gitcli.RunGitEnv(ctx, wt, []string{"GIT_INDEX_FILE=" + workCopy}, "write-tree"); err != nil {
		return worktreeSnapshot{}, err
	}
	return snap, nil
}

// ---------------------------------------------------------------------------------------
// Discarding a draft (「放弃草稿」).

// DraftSnapshotToken pins a user draft's exact state (commit, index and every file) at the
// moment the person is asked to confirm discarding it.
func (m *Manager) DraftSnapshotToken(ctx context.Context, repoPath, taskID string) (string, error) {
	meta, err := m.userTaskMeta(ctx, repoPath, taskID)
	if err != nil {
		return "", err
	}
	unlock := lockWorktree(meta.WorktreePath)
	defer unlock()
	snap, err := snapshotWorktree(ctx, meta.WorktreePath)
	if err != nil {
		return "", err
	}
	return snap.token(), nil
}

// DiscardResult says whether a draft was deleted; when not, Reason explains why it was kept.
type DiscardResult struct {
	Deleted bool   `json:"deleted"`
	Reason  string `json:"reason,omitempty"`
}

// DiscardTaskIfUnchanged deletes a user draft only if it is still exactly in the state the
// person confirmed (same token). Saves to the draft are locked out while it checks and
// deletes; any change, or any doubt, keeps the draft. The branch is only deleted at the
// commit that was checked.
func (m *Manager) DiscardTaskIfUnchanged(ctx context.Context, repoPath, taskID, token string) (DiscardResult, error) {
	meta, err := m.userTaskMeta(ctx, repoPath, taskID)
	if err != nil {
		return DiscardResult{}, err
	}
	root, err := gitcli.RepoRoot(ctx, repoPath)
	if err != nil {
		return DiscardResult{}, err
	}
	unlock := lockWorktree(meta.WorktreePath)
	defer unlock()

	snap, err := snapshotWorktree(ctx, meta.WorktreePath)
	if err != nil {
		return DiscardResult{Reason: "无法确认这份草稿的状态，已保留：" + err.Error()}, nil
	}
	if token == "" || snap.token() != token {
		return DiscardResult{Reason: "这份草稿在确认之后又有了改动，已保留，没有删除"}, nil
	}
	_, branch, _ := gitcli.WorktreeHead(ctx, meta.WorktreePath)
	// The state equals what the person agreed to throw away, so forcing is what they asked for.
	if err := gitcli.RemoveWorktreeWithOptions(ctx, root, meta.WorktreePath, "", true, false); err != nil {
		return DiscardResult{}, err
	}
	if branch != "" {
		_, _ = gitcli.DeleteBranchAt(ctx, root, branch, snap.Head)
	}
	if branch != meta.Branch {
		_, _ = gitcli.DeleteBranchAt(ctx, root, meta.Branch, snap.Head)
	}
	m.forgetTask(meta)
	return DiscardResult{Deleted: true}, nil
}

func (m *Manager) userTaskMeta(ctx context.Context, repoPath, taskID string) (TaskMeta, error) {
	root, err := gitcli.RepoRoot(ctx, repoPath)
	if err != nil {
		return TaskMeta{}, err
	}
	m.mu.RLock()
	meta, ok := m.state.Tasks[taskID]
	m.mu.RUnlock()
	if !ok || meta.RepoHash != hashRepoPath(root) {
		return TaskMeta{}, errors.New("未找到这份草稿，可能已经删除或清理过了")
	}
	return meta, nil
}

func (m *Manager) forgetTask(meta TaskMeta) {
	m.mu.Lock()
	delete(m.state.Tasks, meta.ID)
	if m.state.CachedPRs != nil && meta.Branch != "" {
		delete(m.state.CachedPRs, prCacheKey(meta.RepoHash, meta.Branch))
	}
	_ = m.saveStateLocked()
	m.mu.Unlock()
}

// ---------------------------------------------------------------------------------------
// Cleaning up merged drafts: one safe entry point.

// headMergedInto reports whether the commit a worktree really has checked out has landed on
// base (or origin/base), squash merges included.
func headMergedInto(ctx context.Context, root, wt, base string) bool {
	head, _, err := gitcli.WorktreeHead(ctx, wt)
	if err != nil {
		return false
	}
	return commitMergedInto(ctx, root, head, base)
}

func commitMergedInto(ctx context.Context, root, sha, base string) bool {
	if sha == "" || base == "" {
		return false
	}
	targets := []string{base}
	if gitcli.RemoteURL(ctx, root) != "" {
		targets = append(targets, "origin/"+base)
	}
	for _, t := range targets {
		if merged, _ := gitcli.BranchMergedInto(ctx, root, sha, t); merged {
			return true
		}
	}
	return false
}

// DraftCleanupCheck says whether a draft can be cleaned up without losing work, computed
// from the worktree's actual HEAD and files, never from a remembered status or branch name.
type DraftCleanupCheck struct {
	Safe             bool   `json:"safe"`
	Merged           bool   `json:"merged"`
	UncommittedCount int    `json:"uncommittedCount"`
	Reason           string `json:"reason"`
}

func inspectCleanup(ctx context.Context, root, wt, base string) (DraftCleanupCheck, string, string) {
	var res DraftCleanupCheck
	head, branch, err := gitcli.WorktreeHead(ctx, wt)
	if err != nil {
		res.Reason = "读取这份草稿当前的提交失败，已保留。"
		return res, "", ""
	}
	if changed, err := gitcli.WorktreeChangedFiles(ctx, wt, ""); err == nil {
		for _, f := range changed {
			if !f.Committed {
				res.UncommittedCount++
			}
		}
	}
	res.Merged = commitMergedInto(ctx, root, head, base)
	switch {
	case !res.Merged:
		res.Reason = "这份草稿里还有没进入正式版的提交（可能是合并之后又改过），清理会丢掉它们。"
	case res.UncommittedCount > 0:
		res.Reason = fmt.Sprintf("合并之后这份草稿里又有 %d 个文件的改动还没提交，清理会丢掉它们。", res.UncommittedCount)
	default:
		res.Safe = true
	}
	return res, head, branch
}

// CheckDraftCleanup re-checks, right now, whether a user draft can be cleaned up safely.
func (m *Manager) CheckDraftCleanup(ctx context.Context, repoPath, taskID string) (DraftCleanupCheck, error) {
	meta, err := m.userTaskMeta(ctx, repoPath, taskID)
	if err != nil {
		return DraftCleanupCheck{}, err
	}
	root, err := gitcli.RepoRoot(ctx, repoPath)
	if err != nil {
		return DraftCleanupCheck{}, err
	}
	res, _, _ := inspectCleanup(ctx, root, meta.WorktreePath, firstNonEmpty(meta.BaseBranch, gitcli.DefaultBranch(ctx, root)))
	return res, nil
}

// CleanupMergedDraft is CleanupWorktreeSafely for a user draft.
func (m *Manager) CleanupMergedDraft(ctx context.Context, repoPath, taskID string) error {
	meta, err := m.userTaskMeta(ctx, repoPath, taskID)
	if err != nil {
		return err
	}
	return m.CleanupWorktreeSafely(ctx, repoPath, meta.WorktreePath, meta.Branch, false)
}

// CleanupWorktreeSafely removes a merged worktree. Under the worktree lock it verifies the
// worktree's actual HEAD has landed on the main version and that nothing is uncommitted,
// removes it without --force (Git refuses if a file changed meanwhile), and deletes the
// branch only while it still points at the verified commit.
//
// branchHint is the branch the person saw; it only matters when the worktree record is
// already gone, and is then deleted only if its tip is merged.
func (m *Manager) CleanupWorktreeSafely(ctx context.Context, repoPath, worktreePath, branchHint string, allowExternal bool) error {
	root, err := gitcli.RepoRoot(ctx, repoPath)
	if err != nil {
		return err
	}
	repoHash := hashRepoPath(root)
	normWT := resolvePathAllowMissing(worktreePath)
	if normWT == root {
		return errors.New("安全保护：不能删除主仓库根目录")
	}
	raws, err := gitcli.ListWorktrees(ctx, root)
	if err != nil {
		return err
	}
	var matched *gitcli.RawWorktree
	for i := range raws {
		if samePath(raws[i].Path, worktreePath) {
			matched = &raws[i]
			break
		}
	}
	var meta TaskMeta
	hasMeta := false
	m.mu.RLock()
	for _, tm := range m.state.Tasks {
		if tm.RepoHash == repoHash && (samePath(tm.WorktreePath, worktreePath) || (matched != nil && tm.WorktreePath == matched.Path)) {
			meta, hasMeta = tm, true
			break
		}
	}
	m.mu.RUnlock()
	wtRoot := m.worktreesRoot(repoHash)
	if r, err := filepath.EvalSymlinks(wtRoot); err == nil {
		wtRoot = r
	}
	base := gitcli.DefaultBranch(ctx, root)
	if hasMeta && meta.BaseBranch != "" {
		base = meta.BaseBranch
	}
	deleteBranchIfMerged := func(b string) {
		if b == "" {
			return
		}
		if tip := gitcli.ResolveRefSHA(ctx, root, "refs/heads/"+b); commitMergedInto(ctx, root, tip, base) {
			_, _ = gitcli.DeleteBranchAt(ctx, root, b, tip)
		}
	}

	if matched == nil {
		// Already pruned (e.g. by an earlier item in the same batch) and the folder is gone:
		// finish idempotently. If the folder still exists, something is off: keep it.
		if _, err := os.Stat(worktreePath); !os.IsNotExist(err) {
			return errors.New("未找到这份草稿的工作区记录，请刷新")
		}
		isManagedMissing := hasMeta || strings.HasPrefix(normWT, wtRoot)
		if !isManagedMissing && !allowExternal {
			return errors.New("安全保护：该草稿由外部工具创建，需明确确认后才能清理")
		}
		deleteBranchIfMerged(firstNonEmpty(branchHint, meta.Branch))
		if hasMeta {
			m.forgetTask(meta)
		}
		return nil
	}
	if matched.IsLocked {
		return errors.New("该草稿目录已被锁定（git worktree lock），请先解除锁定")
	}
	isManaged := hasMeta || strings.HasPrefix(matched.Path, wtRoot)
	if !isManaged && !allowExternal {
		return errors.New("安全保护：该草稿由外部工具创建，需明确确认后才能清理")
	}

	unlock := lockWorktree(matched.Path)
	defer unlock()

	if matched.IsPrunable {
		// The folder is already gone: drop Git's record, and the branch only if it's merged.
		if err := gitcli.PruneWorktrees(ctx, root); err != nil {
			return err
		}
		deleteBranchIfMerged(firstNonEmpty(matched.Branch, firstNonEmpty(branchHint, meta.Branch)))
		if hasMeta {
			m.forgetTask(meta)
		}
		return nil
	}

	check, head, branch := inspectCleanup(ctx, root, matched.Path, base)
	if !check.Safe {
		return errors.New(check.Reason)
	}
	if clean, err := gitcli.IsWorktreeClean(ctx, matched.Path); err != nil || !clean {
		return errors.New("这份草稿里有未提交或未跟踪的文件，没有清理")
	}
	if err := gitcli.RemoveWorktreeWithOptions(ctx, root, matched.Path, "", false, false); err != nil {
		return fmt.Errorf("没有清理：%w", err)
	}
	if branch != "" {
		_, _ = gitcli.DeleteBranchAt(ctx, root, branch, head)
	}
	if hasMeta && meta.Branch != "" && meta.Branch != branch {
		// A detached or switched worktree: the recorded branch goes only if it is that same commit.
		_, _ = gitcli.DeleteBranchAt(ctx, root, meta.Branch, head)
	}
	if hasMeta {
		m.forgetTask(meta)
	}
	return nil
}

// samePath compares two paths even when one no longer exists (e.g. a pruned worktree whose
// folder is gone, where /var vs /private/var can't be resolved on the path itself).
func samePath(a, b string) bool {
	if a == b {
		return true
	}
	norm := func(p string) string {
		if r, err := filepath.EvalSymlinks(p); err == nil {
			return r
		}
		if dir, err := filepath.EvalSymlinks(filepath.Dir(p)); err == nil {
			return filepath.Join(dir, filepath.Base(p))
		}
		return filepath.Clean(p)
	}
	return norm(a) == norm(b)
}

// ---------------------------------------------------------------------------------------
// Adopting an agent's draft.

// Test seams: adoptHookBetweenSnapshots runs between the two snapshot passes (to simulate an
// agent working meanwhile); adoptHookBeforePublish can fail the copy just before publishing.
var (
	adoptHookBetweenSnapshots func()
	adoptHookBeforePublish    func() error
)

// stableSnapshot takes two snapshots and only accepts them if they agree, retrying a few
// times; an agent that keeps changing its draft makes the copy give up instead of copying a
// mix of states.
func stableSnapshot(ctx context.Context, wt string) (worktreeSnapshot, error) {
	for attempt := 0; attempt < 3; attempt++ {
		first, err := snapshotWorktree(ctx, wt)
		if err != nil {
			return worktreeSnapshot{}, err
		}
		if adoptHookBetweenSnapshots != nil {
			adoptHookBetweenSnapshots()
		}
		second, err := snapshotWorktree(ctx, wt)
		if err != nil {
			return worktreeSnapshot{}, err
		}
		if first == second {
			return first, nil
		}
		time.Sleep(time.Duration(200*(attempt+1)) * time.Millisecond)
	}
	return worktreeSnapshot{}, errors.New("Agent 还在修改这份草稿，复制已取消，请等它停下后再试")
}

// AdoptAgentDraft copies a draft an external agent created into a new user draft, so it can
// be edited and merged in Iris without touching the agent's own worktree.
//
// It copies one consistent snapshot: the agent's commit, plus its working tree as a Git tree
// (Git writes symlinks as symlinks, keeps exec bits and never writes through links). A draft
// whose staged changes differ from its working files is refused rather than losing the staged
// version. The new draft is only published once the copy is complete and verified.
func (m *Manager) AdoptAgentDraft(ctx context.Context, repoPath, taskID, title string) (TaskInfo, error) {
	root, err := gitcli.RepoRoot(ctx, repoPath)
	if err != nil {
		return TaskInfo{}, err
	}
	tasks, err := m.ListTasks(ctx, root)
	if err != nil {
		return TaskInfo{}, err
	}
	var src *TaskInfo
	for i := range tasks {
		if tasks[i].ID == taskID {
			src = &tasks[i]
			break
		}
	}
	if src == nil {
		return TaskInfo{}, errors.New("没有找到这份 Agent 草稿，可能已被清理")
	}
	if src.Owner == "user" {
		return TaskInfo{}, errors.New("这已经是你的草稿，可以直接编辑和合并")
	}

	snap, err := stableSnapshot(ctx, src.WorktreePath)
	if err != nil {
		return TaskInfo{}, err
	}
	headTree, err := gitcli.RunGit(ctx, root, "rev-parse", snap.Head+"^{tree}")
	if err != nil {
		return TaskInfo{}, err
	}
	if snap.Index != headTree && snap.Index != snap.Work {
		return TaskInfo{}, errors.New("这份 Agent 草稿里有已暂存、又在工作区被改过的文件，自动复制会丢掉其中一版。请让 Agent 先提交或取消暂存后再试")
	}

	title = strings.TrimSpace(title)
	if title == "" {
		title = "继续 " + src.Title
	}
	meta, err := m.prepareTask(ctx, root, title, snap.Head)
	if err != nil {
		return TaskInfo{}, err
	}
	rollback := func(cause error) (TaskInfo, error) {
		// The draft was never published and holds nothing but the copy, so it is removed
		// outright — on a fresh context, since the caller's may already have expired.
		rbCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		rmErr := gitcli.RemoveWorktreeWithOptions(rbCtx, root, meta.WorktreePath, "", true, false)
		_, brErr := gitcli.DeleteBranchAt(rbCtx, root, meta.Branch, snap.Head)
		if rmErr != nil || brErr != nil {
			return TaskInfo{}, fmt.Errorf("%w（清理未完成的副本 %s 也失败了：%v %v）", cause, meta.WorktreePath, rmErr, brErr)
		}
		return TaskInfo{}, cause
	}
	// Working tree = the agent's files; index = its commit, so the copied changes show as
	// ordinary unsaved edits in the new draft.
	if _, err := gitcli.RunGit(ctx, meta.WorktreePath, "read-tree", "--reset", "-u", snap.Work); err != nil {
		return rollback(fmt.Errorf("复制 Agent 草稿的文件失败：%w", err))
	}
	if _, err := gitcli.RunGit(ctx, meta.WorktreePath, "reset", "-q", snap.Head); err != nil {
		return rollback(fmt.Errorf("复制 Agent 草稿失败：%w", err))
	}
	if adoptHookBeforePublish != nil {
		if err := adoptHookBeforePublish(); err != nil {
			return rollback(err)
		}
	}
	copied, err := snapshotWorktree(ctx, meta.WorktreePath)
	if err != nil || copied.Work != snap.Work || copied.Head != snap.Head {
		return rollback(errors.New("复制后的内容和 Agent 草稿不一致，已取消"))
	}

	created := m.publishTask(meta)
	changed, _ := gitcli.WorktreeChangedFiles(ctx, created.WorktreePath, created.BaseBranch)
	if changed == nil {
		changed = []gitcli.ChangedFile{}
	}
	created.ChangedFiles = changed
	return created, nil
}
