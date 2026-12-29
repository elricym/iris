import { mkdtempSync, mkdirSync } from "node:fs";
import { generate } from "./generate";
import { readSamples, render } from "./report";

const [runs = "20", ...extra] = Bun.argv.slice(2);
if (!/^([1-9]\d?|100)$/.test(runs) || extra.length) throw Error("Usage: bun run bench:iris [1..100]");
mkdirSync("benchmarks/out", { recursive: true });
const dir = mkdtempSync("benchmarks/out/run-");
console.log("Benchmark output", dir);
const samples: ReturnType<typeof readSamples> = [];
async function collect(name: string, cmd: string[], groups: number) {
  console.log("Measuring", name);
  const result = Bun.spawnSync(cmd, { stderr: "inherit" });
  if (result.exitCode !== 0) throw Error(name + " failed");
  const text = result.stdout.toString();
  const rows = readSamples(text);
  if (rows.length !== Number(runs) * groups) throw Error(name + " incomplete");
  await Bun.write(dir + "/" + name + ".jsonl", text);
  samples.push(...rows);
}
for (const size of ["small", "large"]) {
  const root = dir + "/" + size;
  generate(size, root);
  await collect("go-" + size, ["go", "run", "./benchmarks/backend", root, runs], 6);
}
const files = ["00-alpha.md", "mixed-100k.md", "mixed-500k.md", "mixed-1m.md", "plain-1m.md"];
await collect("webkit", ["bun", "benchmarks/webkit/run.ts", runs, ...files.map(f => dir + "/small/" + f)], files.length * 6);
await Bun.write(dir + "/report.html", render(samples));
console.log("Report", dir + "/report.html");
