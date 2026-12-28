import { mkdirSync, copyFileSync } from "node:fs";
import { resolve } from "node:path";
const out = resolve("benchmarks/out/webkit");
mkdirSync(out, { recursive: true });
const build = await Bun.build({
  entrypoints: ["benchmarks/webkit/reader.tsx"], outdir: out, format: "iife",
  target: "browser", minify: true, define: { "process.env.NODE_ENV": '"production"', "import.meta.env": "{}" },
});
if (!build.success) throw new AggregateError(build.logs);
copyFileSync("src/style.css", out + "/style.css");
await Bun.write(out + "/index.html", `<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'">
<link rel="stylesheet" href="style.css"><div id="root"></div><script src="reader.js"></script>`);
const [count = "20", ...files] = Bun.argv.slice(2);
const fixtures = files.length ? files : ["00-alpha.md", "mixed-100k.md", "mixed-500k.md", "mixed-1m.md"]
  .map(name => "benchmarks/out/fixtures/small/" + name);
for (const cmd of [["swiftc", "-parse-as-library", "-O", "benchmarks/webkit/Runner.swift", "-o", out + "/runner"],
                   [out + "/runner", out, count, ...fixtures]]) {
  const status = Bun.spawnSync(cmd, { stdout: "inherit", stderr: "inherit" });
  if (status.exitCode !== 0) process.exit(status.exitCode ?? 1);
}
