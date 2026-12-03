//go:build !unix

package agent

import (
	"os/exec"
	"time"
)

func configureCmdProcessGroup(cmd *exec.Cmd) {
	cmd.WaitDelay = 500 * time.Millisecond
}
