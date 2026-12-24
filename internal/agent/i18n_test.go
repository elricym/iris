package agent

import (
	"strings"
	"testing"

	"iris/internal/i18n"
)

func TestEnglishPrompts(t *testing.T) {
	i18n.SetLocale("en")
	t.Cleanup(func() { i18n.SetLocale("zh-CN") })
	edit := BuildEditPrompt(EditPromptInput{IsMainBranch: true, WorktreePath: "/tmp/草稿", Instruction: "保留中文"})
	merge := BuildMergePrompt(PromptInput{HasRemotePR: true, PRNumber: 42, BaseBranch: "main", WorktreePath: "/tmp/docs"})
	ingest := BuildIngestPrompt(IngestPromptInput{BatchDir: ".iris-inbox/a", PlanPath: ".iris-inbox/a/plan.json", FallbackDir: "inbox"})
	focused := BuildEditPrompt(EditPromptInput{WorktreePath: "/tmp/wt", Instruction: "x", FocusFiles: []string{"a.md", "b.md"}})
	follow := WithFocusFiles("go", []string{"a.md"})
	for prompt, fragments := range map[string][]string{
		focused: {"Focus documents** (2, read together", "  - `a.md`\n  - `b.md`\n"},
		follow:  {"reading together (1)", "  - `a.md`\n\ngo"},
		edit:    {"/tmp/草稿", "保留中文", "Never run git push, git commit", "English"},
		merge:   {"gh pr merge 42 --squash", "git -C /tmp/docs merge origin/main", "stop without overwriting", "English"},
		ingest:  {".iris-inbox/a/plan.json", `"moves"`, `"consumed"`, "Do not move, delete or rewrite", "inbox/"},
	} {
		for _, part := range fragments {
			if !strings.Contains(prompt, part) {
				t.Errorf("missing %q in %s", part, prompt)
			}
		}
	}
}
