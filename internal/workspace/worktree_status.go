package workspace

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"iris/internal/gitcli"
)

// Lifecycle stage constants (ordered along the Worktree progress pipeline).
const (
	StageCreated   = "created"
	StageEdited    = "edited"
	StagePROpen    = "pr_open"
	StageMerged    = "merged"
	StageCleanable = "cleanable"
)

// LifecycleStep represents one visual node on a Worktree's progress bar.
type LifecycleStep struct {
	Key    string `json:"key"`    // created, edited, pr, committed, merged, cleanable
	Label  string `json:"label"`  // 已创建, 已编辑, 已提 PR, 已提交, 已合并, 可清理
	State  string `json:"state"`  // done, active, pending, warning, skipped, closed
	Detail string `json:"detail,omitempty"`
}

// WorktreeStatus is the complete lifecycle snapshot for a single Git worktree (user draft or external).
type WorktreeStatus struct {
	ID                 string               `json:"id"`
	Title              string               `json:"title"`
	Note               string               `json:"note"`
	Owner              string               `json:"owner"` // "user" or "external"
	WorktreePath       string               `json:"worktreePath"`
	Branch             string               `json:"branch"`
	BaseBranch         string               `json:"baseBranch"`
	IsManaged          bool                 `json:"isManaged"`
	IsDirty            bool                 `json:"isDirty"`
	IsDetached         bool                 `json:"isDetached"`
	IsLocked           bool                 `json:"isLocked"`
	IsPrunable         bool                 `json:"isPrunable"`
	UncommittedCount   int                  `json:"uncommittedCount"`
	CommittedFileCount int                  `json:"committedFileCount"`
	ChangedFiles       []gitcli.ChangedFile `json:"changedFiles"`
	CommitsAhead       int                  `json:"commitsAhead"`
	CommitsBehind      int                  `json:"commitsBehind"`
	HasRemoteBranch    bool                 `json:"hasRemoteBranch"`
	UnpushedCommits    int                  `json:"unpushedCommits"`
	IsMergedLocally    bool                 `json:"isMergedLocally"`
	LastCommitSHA      string               `json:"lastCommitSha,omitempty"`
	// HeadSHA is the full commit the worktree had checked out at scan time; deleting an
	// unmerged draft is refused if it moved since.
	HeadSHA string `json:"headSha,omitempty"`
	LastCommitMessage  string               `json:"lastCommitMessage,omitempty"`
	LastActivityAt     string               `json:"lastActivityAt,omitempty"`
	CreatedAt          string               `json:"createdAt,omitempty"`
	PR                 *gitcli.PRInfo       `json:"pr,omitempty"`

	// Computed progress pipeline state (single source of truth from ComputeWorktreeLifecycle)
	Stage            string          `json:"stage"`
	ProgressPercent  int             `json:"progressPercent"`
	StatusSummary    string          `json:"statusSummary"`
	Steps            []LifecycleStep `json:"steps"`
	CanCleanSafely   bool            `json:"canCleanSafely"`
	CleanReason      string          `json:"cleanReason,omitempty"`
	CleanBlockReason string          `json:"cleanBlockReason,omitempty"`
	Warnings         []string        `json:"warnings,omitempty"`
}

// WorktreeStatusReport summarizes all tracked worktrees for a repository.
type WorktreeStatusReport struct {
	RepoPath      string           `json:"repoPath"`
	DefaultBranch string           `json:"defaultBranch"`
	HasRemote     bool             `json:"hasRemote"`
	GHAvailable   bool             `json:"ghAvailable"`
	RemoteSynced  bool             `json:"remoteSynced"`
	RemoteError   string           `json:"remoteError,omitempty"`
	SyncedAt      string           `json:"syncedAt"`
	Items         []WorktreeStatus `json:"items"`
}

// CleanupItem describes a single worktree cleanup request in a batch operation.
type CleanupItem struct {
	WorktreePath  string `json:"worktreePath"`
	Branch        string `json:"branch"`
	AllowExternal bool   `json:"allowExternal"`
	DeleteBranch  bool   `json:"deleteBranch"`
	Force         bool   `json:"force"`
}

// CleanupItemResult reports the outcome for one item in a batch cleanup.
type CleanupItemResult struct {
	WorktreePath string `json:"worktreePath"`
	Branch       string `json:"branch"`
	Success      bool   `json:"success"`
	Error        string `json:"error,omitempty"`
}

// BatchCleanupResult summarizes a batch worktree cleanup run.
type BatchCleanupResult struct {
	CleanedCount int                 `json:"cleanedCount"`
	FailedCount  int                 `json:"failedCount"`
	Results      []CleanupItemResult `json:"results"`
}

// LifecycleInput carries all raw signals needed to compute a worktree's progress bar state.
type LifecycleInput struct {
	HasRemote          bool
	BaseBranch         string
	IsDirty            bool
	IsLocked           bool
	IsPrunable         bool
	UncommittedCount   int
	CommittedFileCount int
	CommitsAhead       int
	CommitsBehind      int
	HasRemoteBranch    bool
	UnpushedCommits    int
	IsMergedLocally    bool
	PR                 *gitcli.PRInfo
}

// LifecycleOutput is the computed pipeline state for a single worktree.
type LifecycleOutput struct {
	Stage            string
	ProgressPercent  int
	StatusSummary    string
	Steps            []LifecycleStep
	CanCleanSafely   bool
	CleanReason      string
	CleanBlockReason string
	Warnings         []string
}

// ComputeWorktreeLifecycle deterministically maps Git + PR signals into the progress pipeline.
func ComputeWorktreeLifecycle(in LifecycleInput) LifecycleOutput {
	var out LifecycleOutput
	baseName := firstNonEmpty(in.BaseBranch, "main")

	prState := ""
	if in.PR != nil {
		prState = strings.ToUpper(strings.TrimSpace(in.PR.State))
	}

	if in.IsLocked {
		out.Warnings = append(out.Warnings, "Worktree 已锁定（git worktree lock）")
	}

	// 1. Prunable worktree (directory already gone on disk, stale Git metadata)
	if in.IsPrunable {
		out.Stage = StageCleanable
		out.ProgressPercent = 100
		if in.IsLocked {
			out.Stage = StageMerged
			out.ProgressPercent = 85
			out.CanCleanSafely = false
			out.CleanBlockReason = "Worktree 已锁定，需先解除锁定才能修剪"
			out.StatusSummary = "目录已丢失，但 Worktree 处于锁定状态"
		} else {
			out.CanCleanSafely = true
			out.CleanReason = "目录已不存在，可安全修剪 Git 残留记录"
			out.StatusSummary = "目录已失效 · 可一键修剪"
		}
		out.Steps = buildSteps(in.HasRemote, map[string]LifecycleStep{
			"created":   {State: "done", Detail: "已创建"},
			"edited":    {State: "skipped", Detail: "目录已丢失"},
			"pr":        prStepOrSkipped(in.PR, "无关联 PR"),
			"committed": {State: "skipped", Detail: "目录已丢失"},
			"merged":    mergedStepOrSkipped(prState == "MERGED", "已失效"),
			"cleanable": {State: ternary(out.CanCleanSafely, "active", "warning"), Detail: ternary(out.CanCleanSafely, "可修剪残影", "已锁定")},
		})
		return out
	}

	// 2. Merged (either remote PR MERGED or locally merged into base)
	isMerged := prState == "MERGED" || in.IsMergedLocally
	if isMerged {
		prStep := LifecycleStep{State: "skipped", Detail: "本地合并"}
		if in.PR != nil {
			prStep = LifecycleStep{State: "done", Detail: fmt.Sprintf("PR #%d", in.PR.Number)}
		}
		mergedDetail := "已合入 " + baseName
		if in.PR != nil && prState == "MERGED" {
			mergedDetail = fmt.Sprintf("PR #%d 已合并", in.PR.Number)
		}

		if !in.IsDirty && !in.IsLocked {
			out.Stage = StageCleanable
			out.ProgressPercent = 100
			out.CanCleanSafely = true
			if in.PR != nil && prState == "MERGED" {
				out.CleanReason = fmt.Sprintf("PR #%d 已合并且工作区干净，可安全清理", in.PR.Number)
				out.StatusSummary = fmt.Sprintf("PR #%d 已合并 · 工作区干净，可安全清理", in.PR.Number)
			} else {
				out.CleanReason = fmt.Sprintf("已合并回 %s 且工作区干净，可安全清理", baseName)
				out.StatusSummary = fmt.Sprintf("已合并回 %s · 工作区干净，可安全清理", baseName)
			}
			out.Steps = buildSteps(in.HasRemote, map[string]LifecycleStep{
				"created":   {State: "done", Detail: "已创建"},
				"edited":    {State: "done", Detail: "已完成编辑"},
				"pr":        prStep,
				"committed": {State: "done", Detail: "已提交"},
				"merged":    {State: "done", Detail: mergedDetail},
				"cleanable": {State: "active", Detail: "可安全清理"},
			})
			return out
		}

		// Merged, but blocked from safe cleanup (dirty working tree or locked)
		out.Stage = StageMerged
		out.ProgressPercent = 85
		out.CanCleanSafely = false
		if in.IsDirty {
			count := in.UncommittedCount
			if count <= 0 {
				count = 1
			}
			out.CleanBlockReason = fmt.Sprintf("工作区仍有 %d 个未提交改动，清理前请确认", count)
			out.Warnings = append(out.Warnings, out.CleanBlockReason)
			out.StatusSummary = fmt.Sprintf("%s · 但有 %d 个未提交改动", mergedDetail, count)
		} else {
			out.CleanBlockReason = "Worktree 已锁定，请先解除锁定后再清理"
			out.StatusSummary = mergedDetail + " · Worktree 已锁定"
		}
		out.Steps = buildSteps(in.HasRemote, map[string]LifecycleStep{
			"created":   {State: "done", Detail: "已创建"},
			"edited":    {State: "done", Detail: "已完成编辑"},
			"pr":        prStep,
			"committed": {State: "done", Detail: "已提交"},
			"merged":    {State: "done", Detail: mergedDetail},
			"cleanable": {State: "warning", Detail: ternary(in.IsDirty, "存在未提交改动", "已锁定")},
		})
		return out
	}

	// 3. Closed PR (unmerged)
	if prState == "CLOSED" && in.PR != nil {
		if !in.IsDirty && !in.IsLocked {
			out.Stage = StageCleanable
			out.ProgressPercent = 100
			out.CanCleanSafely = true
			out.CleanReason = fmt.Sprintf("PR #%d 已关闭且工作区干净，可安全清理", in.PR.Number)
			out.StatusSummary = fmt.Sprintf("PR #%d 已关闭 · 工作区干净，可安全清理", in.PR.Number)
			out.Steps = buildSteps(in.HasRemote, map[string]LifecycleStep{
				"created":   {State: "done", Detail: "已创建"},
				"edited":    {State: "done", Detail: "已编辑"},
				"pr":        {State: "closed", Detail: fmt.Sprintf("PR #%d 已关闭", in.PR.Number)},
				"committed": {State: "done", Detail: "已提交"},
				"merged":    {State: "skipped", Detail: "未合并"},
				"cleanable": {State: "active", Detail: "可安全清理"},
			})
			return out
		}

		out.Stage = StageEdited
		out.ProgressPercent = 55
		out.CanCleanSafely = false
		if in.IsDirty {
			count := maxInt(in.UncommittedCount, 1)
			out.CleanBlockReason = fmt.Sprintf("PR #%d 已关闭，但工作区仍有 %d 个未提交改动", in.PR.Number, count)
			out.Warnings = append(out.Warnings, out.CleanBlockReason)
			out.StatusSummary = out.CleanBlockReason
		} else {
			out.CleanBlockReason = "Worktree 已锁定，请先解除锁定后再清理"
			out.StatusSummary = fmt.Sprintf("PR #%d 已关闭 · Worktree 已锁定", in.PR.Number)
		}
		out.Steps = buildSteps(in.HasRemote, map[string]LifecycleStep{
			"created":   {State: "done", Detail: "已创建"},
			"edited":    {State: "warning", Detail: "仍有未提交改动"},
			"pr":        {State: "closed", Detail: fmt.Sprintf("PR #%d 已关闭", in.PR.Number)},
			"committed": {State: "done", Detail: "已提交"},
			"merged":    {State: "skipped", Detail: "未合并"},
			"cleanable": {State: "warning", Detail: "存在未提交改动"},
		})
		return out
	}

	// 4. Open PR (in review / draft / conflict)
	if prState == "OPEN" && in.PR != nil {
		out.Stage = StagePROpen
		out.ProgressPercent = 65
		out.CanCleanSafely = false
		out.CleanBlockReason = fmt.Sprintf("PR #%d 仍在审核中，尚未合并", in.PR.Number)

		prStepState := "active"
		prDetail := fmt.Sprintf("PR #%d 审核中", in.PR.Number)
		if in.PR.IsDraft {
			prDetail = fmt.Sprintf("PR #%d 草稿", in.PR.Number)
			out.ProgressPercent = 60
		} else if strings.EqualFold(in.PR.ReviewDecision, "APPROVED") {
			prDetail = fmt.Sprintf("PR #%d 已批准", in.PR.Number)
			out.ProgressPercent = 74
		} else if strings.EqualFold(in.PR.ReviewDecision, "CHANGES_REQUESTED") {
			prDetail = fmt.Sprintf("PR #%d 需修改", in.PR.Number)
			prStepState = "warning"
			out.Warnings = append(out.Warnings, "PR 审核要求修改")
		}

		if strings.EqualFold(in.PR.Mergeable, "CONFLICTING") {
			prStepState = "warning"
			prDetail = fmt.Sprintf("PR #%d 有冲突", in.PR.Number)
			out.Warnings = append(out.Warnings, "PR 存在合并冲突，需处理后再合并")
		}
		if in.IsDirty {
			count := maxInt(in.UncommittedCount, 1)
			out.Warnings = append(out.Warnings, fmt.Sprintf("本地还有 %d 个未提交改动尚未同步到 PR", count))
		}
		if in.UnpushedCommits > 0 {
			out.Warnings = append(out.Warnings, fmt.Sprintf("有 %d 次本地提交尚未推送到远端 PR", in.UnpushedCommits))
		}
		if in.CommitsBehind > 0 {
			out.Warnings = append(out.Warnings, fmt.Sprintf("落后 %s %d 次提交", baseName, in.CommitsBehind))
		}

		summaryParts := []string{prDetail}
		if strings.EqualFold(in.PR.Mergeable, "MERGEABLE") {
			summaryParts = append(summaryParts, "无冲突")
		}
		if in.IsDirty {
			summaryParts = append(summaryParts, fmt.Sprintf("本地另有 %d 处未提交改动", maxInt(in.UncommittedCount, 1)))
		} else if in.UnpushedCommits > 0 {
			summaryParts = append(summaryParts, fmt.Sprintf("%d 次提交待推送", in.UnpushedCommits))
		} else {
			summaryParts = append(summaryParts, "等待合并")
		}
		out.StatusSummary = strings.Join(summaryParts, " · ")

		out.Steps = buildSteps(in.HasRemote, map[string]LifecycleStep{
			"created":   {State: "done", Detail: "已创建"},
			"edited":    {State: "done", Detail: "已编辑"},
			"pr":        {State: prStepState, Detail: prDetail},
			"committed": {State: "done", Detail: "已提交"},
			"merged":    {State: "pending", Detail: "待合并"},
			"cleanable": {State: "pending", Detail: "合并后可清理"},
		})
		return out
	}

	// 5. Local edits / commits (not yet opened as PR)
	hasEdits := in.IsDirty || in.CommitsAhead > 0 || in.CommittedFileCount > 0 || in.HasRemoteBranch
	if hasEdits {
		out.Stage = StageEdited
		out.CanCleanSafely = false
		out.CleanBlockReason = "存在尚未合并的本地改动"
		if in.CommitsBehind > 0 {
			out.Warnings = append(out.Warnings, fmt.Sprintf("落后 %s %d 次提交", baseName, in.CommitsBehind))
		}

		var parts []string
		if in.IsDirty {
			parts = append(parts, fmt.Sprintf("%d 个文件未提交", maxInt(in.UncommittedCount, 1)))
		}
		if in.CommitsAhead > 0 {
			parts = append(parts, fmt.Sprintf("领先 %s %d 次提交", baseName, in.CommitsAhead))
		}
		if in.HasRemote {
			if in.HasRemoteBranch && in.UnpushedCommits == 0 && !in.IsDirty {
				out.ProgressPercent = 52
				parts = append(parts, "已推送到远端，待创建 PR")
			} else if in.HasRemoteBranch && in.UnpushedCommits > 0 {
				out.ProgressPercent = 46
				parts = append(parts, fmt.Sprintf("%d 次提交未推送", in.UnpushedCommits))
			} else {
				out.ProgressPercent = 40
				if !in.IsDirty && in.CommitsAhead > 0 {
					parts = append(parts, "未推送")
				}
			}
			out.StatusSummary = strings.Join(parts, " · ")
			out.Steps = buildSteps(true, map[string]LifecycleStep{
				"created":   {State: "done", Detail: "已创建"},
				"edited":    {State: "active", Detail: editedStepDetail(in)},
				"pr":        {State: "pending", Detail: ternary(in.HasRemoteBranch && !in.IsDirty, "待创建 PR", "待提交")},
				"merged":    {State: "pending", Detail: "待合并"},
				"cleanable": {State: "pending", Detail: "合并后可清理"},
			})
			return out
		}

		// Local-only repo (no origin remote): 4-step pipeline
		if in.CommitsAhead > 0 && !in.IsDirty {
			out.ProgressPercent = 60
			parts = append(parts, "待合并回 "+baseName)
			out.StatusSummary = strings.Join(parts, " · ")
			out.Steps = buildSteps(false, map[string]LifecycleStep{
				"created":   {State: "done", Detail: "已创建"},
				"edited":    {State: "done", Detail: "已编辑"},
				"committed": {State: "active", Detail: fmt.Sprintf("领先 %d 提交", in.CommitsAhead)},
				"cleanable": {State: "pending", Detail: "合并后可清理"},
			})
		} else {
			out.ProgressPercent = 40
			out.StatusSummary = strings.Join(parts, " · ")
			out.Steps = buildSteps(false, map[string]LifecycleStep{
				"created":   {State: "done", Detail: "已创建"},
				"edited":    {State: "active", Detail: editedStepDetail(in)},
				"committed": {State: "pending", Detail: "待提交"},
				"cleanable": {State: "pending", Detail: "合并后可清理"},
			})
		}
		return out
	}

	// 6. Newly created / clean idle worktree
	out.Stage = StageCreated
	out.ProgressPercent = 20
	out.CanCleanSafely = false
	out.CleanBlockReason = "暂无改动（干净副本，如不再需要可随时放弃）"
	if in.CommitsBehind > 0 {
		out.StatusSummary = fmt.Sprintf("暂无改动 · 落后 %s %d 次提交", baseName, in.CommitsBehind)
		out.Warnings = append(out.Warnings, fmt.Sprintf("落后 %s %d 次提交", baseName, in.CommitsBehind))
	} else {
		out.StatusSummary = "暂无改动 · 基于 " + baseName
	}
	out.Steps = buildSteps(in.HasRemote, map[string]LifecycleStep{
		"created":   {State: "active", Detail: "干净副本"},
		"edited":    {State: "pending", Detail: "待编辑"},
		"pr":        {State: "pending", Detail: "待提 PR"},
		"committed": {State: "pending", Detail: "待提交"},
		"merged":    {State: "pending", Detail: "待合并"},
		"cleanable": {State: "pending", Detail: "完成后可清理"},
	})
	return out
}

func buildSteps(hasRemote bool, overrides map[string]LifecycleStep) []LifecycleStep {
	if hasRemote {
		keys := []struct {
			key   string
			label string
		}{
			{"created", "已创建"},
			{"edited", "已编辑"},
			{"pr", "已提 PR"},
			{"merged", "已合并"},
			{"cleanable", "可清理"},
		}
		steps := make([]LifecycleStep, 0, len(keys))
		for _, k := range keys {
			s := overrides[k.key]
			s.Key = k.key
			s.Label = k.label
			if s.State == "" {
				s.State = "pending"
			}
			steps = append(steps, s)
		}
		return steps
	}

	// Pure local Git repository: 4 steps without PR
	keys := []struct {
		key   string
		label string
	}{
		{"created", "已创建"},
		{"edited", "已编辑"},
		{"committed", "已提交"},
		{"cleanable", "已合并 / 可清理"},
	}
	steps := make([]LifecycleStep, 0, len(keys))
	for _, k := range keys {
		s := overrides[k.key]
		s.Key = k.key
		s.Label = k.label
		if s.State == "" {
			s.State = "pending"
		}
		steps = append(steps, s)
	}
	return steps
}

func prStepOrSkipped(pr *gitcli.PRInfo, fallback string) LifecycleStep {
	if pr == nil {
		return LifecycleStep{State: "skipped", Detail: fallback}
	}
	if strings.EqualFold(pr.State, "CLOSED") {
		return LifecycleStep{State: "closed", Detail: fmt.Sprintf("PR #%d 已关闭", pr.Number)}
	}
	return LifecycleStep{State: "done", Detail: fmt.Sprintf("PR #%d", pr.Number)}
}

func mergedStepOrSkipped(merged bool, fallback string) LifecycleStep {
	if merged {
		return LifecycleStep{State: "done", Detail: "已合并"}
	}
	return LifecycleStep{State: "skipped", Detail: fallback}
}

func editedStepDetail(in LifecycleInput) string {
	if in.IsDirty {
		return fmt.Sprintf("%d 未提交", maxInt(in.UncommittedCount, 1))
	}
	if in.CommitsAhead > 0 {
		return fmt.Sprintf("领先 %d 提交", in.CommitsAhead)
	}
	return "已编辑"
}

func prCacheKey(repoHash, branch string) string {
	return repoHash + "::" + branch
}

// GetWorktreeStatuses inspects all worktrees (user drafts + external + prunable) for repoPath,
// computes their progress bar lifecycle states, and optionally refreshes GitHub PR statuses in a single batch.
func (m *Manager) GetWorktreeStatuses(ctx context.Context, repoPath string, refreshRemote bool) (WorktreeStatusReport, error) {
	now := time.Now().Format(time.RFC3339)
	root, err := gitcli.RepoRoot(ctx, repoPath)
	if err != nil {
		return WorktreeStatusReport{
			RepoPath: repoPath,
			SyncedAt: now,
			Items:    []WorktreeStatus{},
		}, nil
	}

	repoHash := hashRepoPath(root)
	defBranch := gitcli.DefaultBranch(ctx, root)
	hasRemote := gitcli.RemoteURL(ctx, root) != ""
	ghAvailable := gitcli.LookBinary("gh") != ""

	report := WorktreeStatusReport{
		RepoPath:      root,
		DefaultBranch: defBranch,
		HasRemote:     hasRemote,
		GHAvailable:   ghAvailable,
		SyncedAt:      now,
		Items:         []WorktreeStatus{},
	}

	wtRootPrefix := m.worktreesRoot(repoHash)
	if resolved, err := filepath.EvalSymlinks(wtRootPrefix); err == nil {
		wtRootPrefix = resolved
	}

	raws, err := gitcli.ListWorktrees(ctx, root)
	if err != nil {
		return report, err
	}

	candidates := make([]gitcli.RawWorktree, 0, len(raws))
	for _, rw := range raws {
		if rw.Path == root || rw.IsBare {
			continue
		}
		candidates = append(candidates, rw)
	}

	// Snapshot persisted task metadata and cached PRs
	m.mu.RLock()
	metaByPath := make(map[string]TaskMeta)
	cachedPRByBranch := make(map[string]*gitcli.PRInfo)
	for _, tm := range m.state.Tasks {
		if tm.RepoHash == repoHash {
			metaByPath[tm.WorktreePath] = tm
			if tm.Branch != "" && tm.PR != nil {
				cp := *tm.PR
				cachedPRByBranch[tm.Branch] = &cp
			}
		}
	}
	prefix := repoHash + "::"
	for k, pr := range m.state.CachedPRs {
		if strings.HasPrefix(k, prefix) {
			branch := strings.TrimPrefix(k, prefix)
			if _, exists := cachedPRByBranch[branch]; !exists {
				cp := pr
				cachedPRByBranch[branch] = &cp
			}
		}
	}
	m.mu.RUnlock()

	// Optionally sync remote PR statuses in one batch `gh pr list` call
	livePRByBranch := make(map[string]*gitcli.PRInfo)
	if refreshRemote && hasRemote {
		if !ghAvailable {
			report.RemoteError = "未检测到 GitHub CLI (gh)，仅显示本地 Git 状态"
		} else {
			// Best-effort lightweight fetch so ahead/behind and ancestor checks reflect remote merges
			fetchCtx, fetchCancel := context.WithTimeout(ctx, 8*time.Second)
			_, _ = gitcli.RunGit(fetchCtx, root, "fetch", "--prune", "origin")
			fetchCancel()

			prCtx, prCancel := context.WithTimeout(ctx, 12*time.Second)
			batchPRs, batchErr := gitcli.ListPRsByBranch(prCtx, root)
			prCancel()
			if batchErr != nil {
				report.RemoteError = fmt.Sprintf("同步 GitHub PR 状态失败（已保留缓存与本地状态）: %v", batchErr)
			} else {
				report.RemoteSynced = true
				for br, pr := range batchPRs {
					livePRByBranch[br] = pr
				}
				// Targeted fallback for active branches not returned in the top 100 list
				var missingBranches []string
				seenMissing := make(map[string]bool)
				for _, rw := range candidates {
					br := rw.Branch
					if br == "" {
						if meta, ok := metaByPath[rw.Path]; ok {
							br = meta.Branch
						}
					}
					if br != "" && br != defBranch && !seenMissing[br] {
						if _, ok := livePRByBranch[br]; !ok {
							seenMissing[br] = true
							missingBranches = append(missingBranches, br)
						}
					}
				}
				if len(missingBranches) > 0 && len(missingBranches) <= 8 {
					var prMu sync.Mutex
					var prWg sync.WaitGroup
					prSem := make(chan struct{}, 4)
					for _, br := range missingBranches {
						prWg.Add(1)
						go func(branch string) {
							defer prWg.Done()
							prSem <- struct{}{}
							defer func() { <-prSem }()
							qCtx, qCancel := context.WithTimeout(ctx, 5*time.Second)
							defer qCancel()
							if pr, qErr := gitcli.GetPRStatus(qCtx, root, branch); qErr == nil && pr != nil {
								prMu.Lock()
								livePRByBranch[branch] = pr
								prMu.Unlock()
							}
						}(br)
					}
					prWg.Wait()
				}

				// Persist refreshed PR states back into state.json
				m.mu.Lock()
				if m.state.CachedPRs == nil {
					m.state.CachedPRs = make(map[string]gitcli.PRInfo)
				}
				stateDirty := false
				for br, pr := range livePRByBranch {
					if pr == nil {
						continue
					}
					m.state.CachedPRs[prCacheKey(repoHash, br)] = *pr
					stateDirty = true
				}
				for id, tm := range m.state.Tasks {
					if tm.RepoHash != repoHash || tm.Branch == "" {
						continue
					}
					if pr, ok := livePRByBranch[tm.Branch]; ok && pr != nil {
						cp := *pr
						tm.PR = &cp
						switch strings.ToUpper(pr.State) {
						case "MERGED":
							tm.Status = "merged"
						case "CLOSED":
							tm.Status = "closed"
						case "OPEN":
							if tm.Status == "draft" {
								tm.Status = "submitted"
							}
						}
						tm.UpdatedAt = now
						m.state.Tasks[id] = tm
						metaByPath[tm.WorktreePath] = tm
						stateDirty = true
					}
				}
				if stateDirty {
					_ = m.saveStateLocked()
				}
				m.mu.Unlock()
			}
		}
	}

	mergedTipSHAs := gitcli.RecentMergedTipSHAs(ctx, root, defBranch)

	// Inspect all worktrees concurrently (bounded semaphore = 6)
	type inspected struct {
		changed []gitcli.ChangedFile
		stats   gitcli.WorktreeGitStats
		dirtyAt string
		subject string // first commit subject, only for worktrees an agent created outside Iris
	}
	inspectedByIdx := make([]inspected, len(candidates))
	var wg sync.WaitGroup
	sem := make(chan struct{}, 6)
	for i, rw := range candidates {
		if rw.IsPrunable {
			continue
		}
		meta, hasMeta := metaByPath[rw.Path]
		branch := rw.Branch
		baseBranch := defBranch
		if hasMeta {
			branch = firstNonEmpty(rw.Branch, meta.Branch)
			baseBranch = firstNonEmpty(meta.BaseBranch, defBranch)
		}
		external := !hasMeta && !strings.HasPrefix(rw.Path, wtRootPrefix)
		wg.Add(1)
		go func(idx int, wtPath, br, base string, external bool) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()

			compareRef := gitcli.ResolveStartPoint(ctx, root, base)
			changed, _ := gitcli.WorktreeChangedFiles(ctx, wtPath, compareRef)
			if changed == nil {
				changed = []gitcli.ChangedFile{}
			}
			stats := gitcli.InspectWorktreeGitStatus(ctx, root, wtPath, br, base)
			dirtyAt := newestUncommittedTime(wtPath, changed)
			inspectedByIdx[idx] = inspected{
				changed: changed,
				stats:   stats,
				dirtyAt: dirtyAt,
			}
			if external {
				inspectedByIdx[idx].subject = gitcli.FirstCommitSubject(ctx, wtPath, compareRef)
			}
		}(i, rw.Path, branch, baseBranch, external)
	}
	wg.Wait()

	items := make([]WorktreeStatus, 0, len(candidates))
	for i, rw := range candidates {
		insp := inspectedByIdx[i]
		changed := insp.changed
		if changed == nil {
			changed = []gitcli.ChangedFile{}
		}
		stats := insp.stats

		meta, hasMeta := metaByPath[rw.Path]
		isManaged := hasMeta || strings.HasPrefix(rw.Path, wtRootPrefix)
		owner := "external"
		if isManaged {
			owner = "user"
		}

		id := "wt-" + hashRepoPath(rw.Path)
		branch := rw.Branch
		baseBranch := defBranch
		title := rw.Branch
		note := ""
		createdAt := ""
		metaUpdatedAt := ""

		if hasMeta {
			id = meta.ID
			branch = firstNonEmpty(rw.Branch, meta.Branch)
			baseBranch = firstNonEmpty(meta.BaseBranch, defBranch)
			title = firstNonEmpty(meta.Title, branch)
			note = meta.Note
			createdAt = meta.CreatedAt
			metaUpdatedAt = meta.UpdatedAt
		}
		if !isManaged {
			title = agentDraftTitle(insp.subject, branch, rw.Path)
		}
		if title == "" {
			title = filepath.Base(rw.Path)
		}

		var pr *gitcli.PRInfo
		if branch != "" {
			if live, ok := livePRByBranch[branch]; ok && live != nil {
				cp := *live
				pr = &cp
			} else if hasMeta && meta.PR != nil {
				cp := *meta.PR
				pr = &cp
			} else if cached, ok := cachedPRByBranch[branch]; ok && cached != nil {
				cp := *cached
				pr = &cp
			}
		}

		uncommittedCount := 0
		committedFileCount := 0
		for _, f := range changed {
			if f.Committed {
				committedFileCount++
			} else {
				uncommittedCount++
			}
		}
		isDirty := uncommittedCount > 0

		isMergedLocally := false
		if !rw.IsPrunable && stats.HeadSHA != "" {
			if mergedTipSHAs[stats.HeadSHA] {
				isMergedLocally = true
			} else if stats.IsAncestorOfBase && stats.CommitsAhead == 0 {
				if hasMeta && meta.Status == "merged" {
					isMergedLocally = true
				} else if hasMeta && meta.BaseHead != "" && stats.HeadSHA != meta.BaseHead {
					isMergedLocally = true
				} else if hasMeta && meta.Status == "submitted" {
					isMergedLocally = true
				}
			}
		}

		lastActivity := latestTimestamp(metaUpdatedAt, stats.LastCommitAt, insp.dirtyAt, prUpdatedAt(pr))

		lifecycle := ComputeWorktreeLifecycle(LifecycleInput{
			HasRemote:          hasRemote,
			BaseBranch:         baseBranch,
			IsDirty:            isDirty,
			IsLocked:           rw.IsLocked,
			IsPrunable:         rw.IsPrunable,
			UncommittedCount:   uncommittedCount,
			CommittedFileCount: committedFileCount,
			CommitsAhead:       stats.CommitsAhead,
			CommitsBehind:      stats.CommitsBehind,
			HasRemoteBranch:    stats.HasRemoteBranch,
			UnpushedCommits:    stats.UnpushedCommits,
			IsMergedLocally:    isMergedLocally,
			PR:                 pr,
		})

		items = append(items, WorktreeStatus{
			ID:                 id,
			Title:              title,
			Note:               note,
			Owner:              owner,
			WorktreePath:       rw.Path,
			Branch:             branch,
			BaseBranch:         baseBranch,
			IsManaged:          isManaged,
			IsDirty:            isDirty,
			IsDetached:         rw.IsDetached,
			IsLocked:           rw.IsLocked,
			IsPrunable:         rw.IsPrunable,
			UncommittedCount:   uncommittedCount,
			CommittedFileCount: committedFileCount,
			ChangedFiles:       changed,
			CommitsAhead:       stats.CommitsAhead,
			CommitsBehind:      stats.CommitsBehind,
			HasRemoteBranch:    stats.HasRemoteBranch,
			UnpushedCommits:    stats.UnpushedCommits,
			IsMergedLocally:    isMergedLocally,
			LastCommitSHA:      stats.LastCommitSHA,
			HeadSHA:            stats.HeadSHA,
			LastCommitMessage:  stats.LastCommitMessage,
			LastActivityAt:     lastActivity,
			CreatedAt:          createdAt,
			PR:                 pr,
			Stage:              lifecycle.Stage,
			ProgressPercent:    lifecycle.ProgressPercent,
			StatusSummary:      lifecycle.StatusSummary,
			Steps:              lifecycle.Steps,
			CanCleanSafely:     lifecycle.CanCleanSafely,
			CleanReason:        lifecycle.CleanReason,
			CleanBlockReason:   lifecycle.CleanBlockReason,
			Warnings:           lifecycle.Warnings,
		})
	}

	// Default sort: cleanable first, then higher progress stage, then most recent activity
	sort.Slice(items, func(i, j int) bool {
		if items[i].CanCleanSafely != items[j].CanCleanSafely {
			return items[i].CanCleanSafely
		}
		if items[i].LastActivityAt != items[j].LastActivityAt {
			return items[i].LastActivityAt > items[j].LastActivityAt
		}
		return items[i].Title < items[j].Title
	})

	report.Items = items
	return report, nil
}

// CleanupWorktree removes a worktree (and optionally its local branch) with safety checks for main repo and external paths.
// CleanupWorktree deletes a draft the person explicitly chose to delete even though it is not
// merged (merged drafts go through CleanupWorktreeSafely). It refuses if the worktree's HEAD
// moved since the scan the person saw (expectedHead), only discards uncommitted files when
// force is set, and deletes the branch only at the commit that was checked.
func (m *Manager) CleanupWorktree(ctx context.Context, repoPath, worktreePath, branchName, expectedHead string, allowExternal, deleteBranch, force bool) error {
	root, err := gitcli.RepoRoot(ctx, repoPath)
	if err != nil {
		return err
	}
	if strings.TrimSpace(worktreePath) == "" {
		return errors.New("缺少 Worktree 目录路径")
	}
	// Fail closed: without the commit the person saw, there's nothing to compare against.
	if strings.TrimSpace(expectedHead) == "" {
		return errors.New("缺少这份草稿扫描时的提交信息，没有删除。请刷新后再试")
	}

	normWT := resolvePathAllowMissing(worktreePath)
	if normWT == root {
		return errors.New("安全保护：不能删除主仓库根目录")
	}

	repoHash := hashRepoPath(root)
	wtRootPrefix := m.worktreesRoot(repoHash)
	if resolved, err := filepath.EvalSymlinks(wtRootPrefix); err == nil {
		wtRootPrefix = resolved
	}

	raws, err := gitcli.ListWorktrees(ctx, root)
	if err != nil {
		return err
	}

	var matched *gitcli.RawWorktree
	for i := range raws {
		if raws[i].Path == normWT || raws[i].Path == worktreePath || resolvePathAllowMissing(raws[i].Path) == normWT {
			matched = &raws[i]
			break
		}
	}

	m.mu.RLock()
	var matchedTaskID string
	for id, tm := range m.state.Tasks {
		if tm.RepoHash == repoHash && (tm.WorktreePath == normWT || tm.WorktreePath == worktreePath || (matched != nil && tm.WorktreePath == matched.Path)) {
			matchedTaskID = id
			break
		}
	}
	m.mu.RUnlock()

	if matched == nil {
		// If the worktree was already pruned by an earlier cleanup in the same batch and the directory is gone,
		// finish cleaning up its branch and metadata idempotently.
		if _, statErr := os.Stat(normWT); os.IsNotExist(statErr) {
			isManagedMissing := matchedTaskID != "" || strings.HasPrefix(normWT, wtRootPrefix)
			if isManagedMissing || allowExternal {
				if deleteBranch && branchName != "" {
					_, _ = gitcli.DeleteBranchAt(ctx, root, branchName, expectedHead)
				}
				if matchedTaskID != "" || branchName != "" {
					m.mu.Lock()
					if matchedTaskID != "" {
						delete(m.state.Tasks, matchedTaskID)
					}
					if branchName != "" && m.state.CachedPRs != nil {
						delete(m.state.CachedPRs, prCacheKey(repoHash, branchName))
					}
					_ = m.saveStateLocked()
					m.mu.Unlock()
				}
				return nil
			}
		}
		return errors.New("未找到指定的 Worktree（可能已清理）")
	}
	if matched.IsLocked {
		return errors.New("该 Worktree 已被锁定（git worktree lock），请先解除锁定后再清理")
	}

	isManaged := matchedTaskID != "" || strings.HasPrefix(matched.Path, wtRootPrefix)
	if !isManaged && !allowExternal {
		return errors.New("安全保护：该 Worktree 由外部工具创建，需明确确认后才能清理")
	}

	effectiveBranch := firstNonEmpty(branchName, matched.Branch)
	unlock := lockWorktree(matched.Path)
	defer unlock()
	if matched.IsPrunable {
		if err := gitcli.PruneWorktrees(ctx, root); err != nil {
			return err
		}
		if deleteBranch && effectiveBranch != "" && expectedHead != "" {
			_, _ = gitcli.DeleteBranchAt(ctx, root, effectiveBranch, expectedHead)
		}
	} else {
		head, _, err := gitcli.WorktreeHead(ctx, matched.Path)
		if err != nil {
			return err
		}
		if expectedHead != "" && head != expectedHead {
			return errors.New("这份草稿在你查看之后又有了新的提交，没有删除。请刷新后再确认")
		}
		if !force && gitcli.IsDirty(ctx, matched.Path) {
			return errors.New("该 Worktree 存在未提交改动，如需丢弃未提交内容请勾选强制清理")
		}
		if err := gitcli.RemoveWorktreeWithOptions(ctx, root, matched.Path, "", force, false); err != nil {
			return err
		}
		if deleteBranch && effectiveBranch != "" {
			_, _ = gitcli.DeleteBranchAt(ctx, root, effectiveBranch, head)
		}
	}

	if matchedTaskID != "" || effectiveBranch != "" {
		m.mu.Lock()
		if matchedTaskID != "" {
			delete(m.state.Tasks, matchedTaskID)
		}
		if effectiveBranch != "" && m.state.CachedPRs != nil {
			delete(m.state.CachedPRs, prCacheKey(repoHash, effectiveBranch))
		}
		_ = m.saveStateLocked()
		m.mu.Unlock()
	}

	return nil
}

// CleanupWorktreesBatch cleans multiple worktrees sequentially and returns per-item results.
func (m *Manager) CleanupWorktreesBatch(ctx context.Context, repoPath string, items []CleanupItem) (BatchCleanupResult, error) {
	res := BatchCleanupResult{
		Results: make([]CleanupItemResult, 0, len(items)),
	}
	for _, it := range items {
		// Batch cleanup only handles merged / stale drafts: each is re-verified on the spot.
		err := m.CleanupWorktreeSafely(ctx, repoPath, it.WorktreePath, it.Branch, it.AllowExternal)
		if err != nil {
			res.FailedCount++
			res.Results = append(res.Results, CleanupItemResult{
				WorktreePath: it.WorktreePath,
				Branch:       it.Branch,
				Success:      false,
				Error:        err.Error(),
			})
		} else {
			res.CleanedCount++
			res.Results = append(res.Results, CleanupItemResult{
				WorktreePath: it.WorktreePath,
				Branch:       it.Branch,
				Success:      true,
			})
		}
	}
	return res, nil
}

func newestUncommittedTime(worktreePath string, changed []gitcli.ChangedFile) string {
	var newest time.Time
	checked := 0
	for _, f := range changed {
		if f.Committed {
			continue
		}
		checked++
		if checked > 12 {
			break
		}
		if info, err := os.Stat(filepath.Join(worktreePath, filepath.FromSlash(f.Path))); err == nil {
			if info.ModTime().After(newest) {
				newest = info.ModTime()
			}
		}
	}
	if newest.IsZero() {
		return ""
	}
	return newest.Format(time.RFC3339)
}

func prUpdatedAt(pr *gitcli.PRInfo) string {
	if pr == nil {
		return ""
	}
	return firstNonEmpty(pr.MergedAt, firstNonEmpty(pr.UpdatedAt, pr.ClosedAt))
}

func latestTimestamp(values ...string) string {
	var bestTime time.Time
	var bestRaw string
	for _, v := range values {
		v = strings.TrimSpace(v)
		if v == "" {
			continue
		}
		t, err := time.Parse(time.RFC3339, v)
		if err != nil {
			t, err = time.Parse(time.RFC3339Nano, v)
		}
		if err != nil {
			if bestRaw == "" {
				bestRaw = v
			}
			continue
		}
		if bestTime.IsZero() || t.After(bestTime) {
			bestTime = t
			bestRaw = t.Format(time.RFC3339)
		}
	}
	return bestRaw
}

func ternary(cond bool, a, b string) string {
	if cond {
		return a
	}
	return b
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}

func resolvePathAllowMissing(p string) string {
	if p == "" {
		return ""
	}
	if resolved, err := filepath.EvalSymlinks(p); err == nil {
		return resolved
	}
	dir := filepath.Dir(p)
	base := filepath.Base(p)
	if resolvedDir, err := filepath.EvalSymlinks(dir); err == nil {
		return filepath.Join(resolvedDir, base)
	}
	if abs, err := filepath.Abs(p); err == nil {
		return abs
	}
	return p
}
