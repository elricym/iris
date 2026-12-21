package workspace

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"iris/internal/gitcli"
	"iris/internal/i18n"
)

// MainBranchStatus summarizes the current working-tree and unpushed state of the repository's main branch.
type MainBranchStatus struct {
	Branch        string               `json:"branch"`
	Dirty         bool                 `json:"dirty"`
	ChangedFiles  []gitcli.ChangedFile `json:"changedFiles"`
	UnpushedCount int                  `json:"unpushedCount"`
	HasRemote     bool                 `json:"hasRemote"`
}

// CommitMainResult reports the outcome of committing (and optionally pushing) direct edits on the main branch.
type CommitMainResult struct {
	Committed bool             `json:"committed"`
	Pushed    bool             `json:"pushed"`
	PushError string           `json:"pushError,omitempty"`
	Status    MainBranchStatus `json:"status"`
}

// GetMainBranchStatus inspects uncommitted changes and unpushed commits on the main repository working tree.
func (m *Manager) GetMainBranchStatus(ctx context.Context, repoPath string) (MainBranchStatus, error) {
	root, err := gitcli.RepoRoot(ctx, repoPath)
	if err != nil {
		return MainBranchStatus{ChangedFiles: []gitcli.ChangedFile{}}, nil
	}
	branch := firstNonEmpty(gitcli.CurrentBranch(ctx, root), gitcli.DefaultBranch(ctx, root))
	changed, _ := gitcli.WorktreeChangedFiles(ctx, root, "")
	if changed == nil {
		changed = []gitcli.ChangedFile{}
	}
	hasRemote := gitcli.RemoteURL(ctx, root) != ""
	unpushed := 0
	if hasRemote {
		unpushed = gitcli.UnpushedCount(ctx, root, branch)
	}
	return MainBranchStatus{
		Branch:        branch,
		Dirty:         len(changed) > 0,
		ChangedFiles:  changed,
		UnpushedCount: unpushed,
		HasRemote:     hasRemote,
	}, nil
}

// CommitMain commits uncommitted changes directly on the main branch and optionally pushes to origin.
func (m *Manager) CommitMain(ctx context.Context, repoPath, message string, push bool) (CommitMainResult, error) {
	root, err := gitcli.RepoRoot(ctx, repoPath)
	if err != nil {
		return CommitMainResult{}, err
	}
	branch := firstNonEmpty(gitcli.CurrentBranch(ctx, root), gitcli.DefaultBranch(ctx, root))
	isDirty := gitcli.IsDirty(ctx, root)
	msg := strings.TrimSpace(message)

	var res CommitMainResult
	if isDirty {
		if msg == "" {
			return CommitMainResult{}, errors.New(i18n.T("请输入提交说明"))
		}
		committed, commitErr := gitcli.CommitAll(ctx, root, msg)
		if commitErr != nil {
			return CommitMainResult{}, commitErr
		}
		res.Committed = committed
	} else if !push {
		return CommitMainResult{}, errors.New(i18n.T("主分支当前没有未提交改动"))
	}

	hasRemote := gitcli.RemoteURL(ctx, root) != ""
	if push && hasRemote {
		if pushErr := gitcli.PushBranch(ctx, root, branch); pushErr != nil {
			res.PushError = fmt.Sprintf(i18n.T("推送远端主分支失败（若远端开启了分支保护，可改用独立草稿提 PR）：%v"), pushErr)
		} else {
			res.Pushed = true
		}
	}

	st, _ := m.GetMainBranchStatus(ctx, root)
	res.Status = st
	return res, nil
}

// DiscardMainChanges reverts all uncommitted tracked and untracked changes in the main working tree
// without removing the repository directory or touching committed history.
func (m *Manager) DiscardMainChanges(ctx context.Context, repoPath string) (MainBranchStatus, error) {
	root, err := gitcli.RepoRoot(ctx, repoPath)
	if err != nil {
		return MainBranchStatus{}, err
	}
	if err := gitcli.DiscardWorkingTreeChanges(ctx, root); err != nil {
		return MainBranchStatus{}, err
	}
	return m.GetMainBranchStatus(ctx, root)
}

// MoveMainChangesToDraft creates a fresh isolated draft worktree, copies all uncommitted changes
// from the main working tree into it, and restores the main working tree to a clean state.
func (m *Manager) MoveMainChangesToDraft(ctx context.Context, repoPath, title string) (TaskInfo, error) {
	root, err := gitcli.RepoRoot(ctx, repoPath)
	if err != nil {
		return TaskInfo{}, err
	}
	changed, err := gitcli.WorktreeChangedFiles(ctx, root, "")
	if err != nil {
		return TaskInfo{}, err
	}
	if len(changed) == 0 {
		return TaskInfo{}, errors.New(i18n.T("主分支当前没有未提交改动"))
	}

	draftTitle := strings.TrimSpace(title)
	if draftTitle == "" {
		draftTitle = i18n.T("从主分支转出的草稿")
	}
	task, err := m.CreateTask(ctx, root, draftTitle)
	if err != nil {
		return TaskInfo{}, err
	}

	rollback := func(cause error) (TaskInfo, error) {
		_ = m.DiscardTask(ctx, root, task.ID)
		return TaskInfo{}, cause
	}

	// Copy modified/added/untracked files and mirror deletions into the new worktree.
	for _, f := range changed {
		rel := filepath.FromSlash(f.Path)
		srcPath := filepath.Join(root, rel)
		dstPath := filepath.Join(task.WorktreePath, rel)

		if f.Status == "deleted" {
			if rmErr := os.Remove(dstPath); rmErr != nil && !os.IsNotExist(rmErr) {
				return rollback(fmt.Errorf(i18n.T("同步删除文件 %s 失败: %w"), f.Path, rmErr))
			}
			continue
		}

		info, statErr := os.Stat(srcPath)
		if statErr != nil {
			if os.IsNotExist(statErr) {
				_ = os.Remove(dstPath)
				continue
			}
			return rollback(fmt.Errorf(i18n.T("读取主分支文件 %s 失败: %w"), f.Path, statErr))
		}
		if info.IsDir() {
			continue
		}
		if err := copyFileExact(srcPath, dstPath, info.Mode()); err != nil {
			return rollback(fmt.Errorf(i18n.T("复制文件 %s 到草稿失败: %w"), f.Path, err))
		}
	}

	// Also clean up any source paths from staged renames (`R  old -> new`) in the new worktree.
	if porcelain, err := gitcli.RunGit(ctx, root, "status", "--porcelain", "-uall"); err == nil && porcelain != "" {
		for _, line := range strings.Split(porcelain, "\n") {
			if len(line) < 4 {
				continue
			}
			rest := strings.TrimSpace(line[3:])
			if idx := strings.Index(rest, " -> "); idx >= 0 {
				oldPath := strings.Trim(rest[:idx], `"`)
				if oldPath != "" {
					_ = os.Remove(filepath.Join(task.WorktreePath, filepath.FromSlash(oldPath)))
				}
			}
		}
	}

	// All changes are safely in the draft worktree; restore main to clean HEAD.
	if err := gitcli.DiscardWorkingTreeChanges(ctx, root); err != nil {
		return TaskInfo{}, fmt.Errorf(i18n.T("改动已复制到草稿「%s」，但清理主分支未提交改动失败: %w"), task.Title, err)
	}

	updatedChanged, _ := gitcli.WorktreeChangedFiles(ctx, task.WorktreePath, task.BaseBranch)
	if updatedChanged != nil {
		task.ChangedFiles = updatedChanged
	}
	return task, nil
}

func copyFileExact(src, dst string, mode os.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()

	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode.Perm())
	if err != nil {
		return err
	}
	defer out.Close()

	if _, err := io.Copy(out, in); err != nil {
		return err
	}
	return out.Close()
}
