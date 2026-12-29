import config from "../nsh/nsh.json";
import { chmodSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";

const [, , out, command] = process.argv;
let program = resolve("nsh/iris-service");
const { assets, icon, ...app } = config;

if (command === "test") {
  // Never invoke a user's installed providers in a UI test. Limit the test
  // executable to a disposable profile and fail if its fake CLI isn't first.
  program = resolve(out, "test-service");
  mkdirSync(resolve(out, "tools"), { recursive: true });
  const stub = resolve(out, "tools/codex");
  await Bun.write(
    stub,
    `#!/bin/sh
set -eu
case "$PWD/" in "$HOME/.iris-nsh/worktrees/"*) ;; *) exit 2 ;; esac
case "$*" in
  *iris-stop-test*) echo IRIS-TEST-STARTED; sleep 30 ;;
  *iris-edit-test*) printf '# AppKit draft from local test CLI\\n' > agent-proof.md; echo IRIS-TEST-FINISHED ;;
  *) echo IRIS-TEST-INBOX ;;
esac
`
  );
  chmodSync(stub, 0o755);
  await Bun.write(
    program,
    `#!/bin/sh
set -eu
dir=$(cd "$(dirname "$0")" && pwd)
[ "$HOME" = "$(cat "$dir/test-home")" ]
export GIT_CONFIG_NOSYSTEM=1 GIT_ALLOW_PROTOCOL=file GIT_CEILING_DIRECTORIES="$HOME"
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GH_TOKEN GITHUB_TOKEN
export PATH="$dir/tools:/usr/bin:/bin:/usr/sbin:/sbin"
export GIT_CONFIG_GLOBAL=/dev/null
export IRIS_CREDENTIAL_STORE=file
unset IRIS_GDRIVE_CLIENT_ID IRIS_GDRIVE_CLIENT_SECRET SSH_AUTH_SOCK
[ "$(command -v codex)" = "$dir/tools/codex" ]
exec "$dir/../../iris-service"
`
  );
  chmodSync(program, 0o755);
  await Bun.write(
    resolve(out, "editor.test.ts"),
    `import { open, test } from "nsh/test";
import { verifyEditor } from "../../editorSmoke";

test("Native Markdown editing and disk round trip", async () => {
  const app = await open(${JSON.stringify(resolve(out, "App.tsx"))});
  await verifyEditor(app);
}, 120000);
`
  );
  // CLI stdin steps impose a 30-second timeout on the entire workflow.
  // Keep short waits per assertion but budget for a slower hosted Mac.
  await Bun.write(
    resolve(out, "workspace.test.ts"),
    `import { open, test } from "nsh/test";
import { verifyWorkspace } from "../../smoke";

test("Iris workspace with the Go service", async () => {
  const app = await open(${JSON.stringify(resolve(out, "App.tsx"))});
  await verifyWorkspace(app);
}, 120000);
`
  );
}
const manifest = {
  ...app,
  theme: "../../theme.json",
  id: `${config.id}.${command}`,
  capabilities: { ...app.capabilities, process: { ...app.capabilities.process, execute: [program] } },
};
await Bun.write(`${out}/nsh.json`, JSON.stringify(manifest));
await Bun.write(`${out}/App.tsx`, `import { start } from "../../main"; start(${JSON.stringify(program)});\n`);
