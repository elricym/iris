import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { generate } from "../generate";

import {baseline, command, reference} from "../../scripts/reference";
const count = Number(Bun.argv[2] ?? "5");
const mode = Bun.argv[3] ?? "isolated";
if (!["isolated", "stress"].includes(mode)) throw Error("Expected isolated or stress");
if (!Number.isInteger(count) || count < 1 || count > 100) throw Error("Expected 1..100 samples per pass");
mkdirSync("benchmarks/out", { recursive: true });
const dir = mkdtempSync(resolve("benchmarks/out/nsh-"));
const out = join(dir, "staging"),
  small = join(dir, "small"),
  large = join(dir, "large");
console.log(dir);
const files = ["text-10k.txt", "text-1m.txt", "mixed-10k.md", "mixed-100k.md", "mixed-1m.md"];
const config = { count, out, small, large, files, baseline, mode, frontend: Bun.argv[4] === "original" ? "original" : "current", passes: count === 1 ? 1 : 4 };
const source = (name: string) => readFileSync(name, "utf8");
function patch(path: string, needle: string, insert: string) {
  const text = source(path);
  if (text.split(needle).length !== 2) throw Error("Expected exactly one insertion point in " + path + ": " + needle);
  writeFileSync(
    path,
    text.replace(needle, () => insert)
  );
}
mkdirSync(out);
generate("small", small);
generate("large", large);
for (const [prefix, label] of [
  ["a", "ALPHA"],
  ["b", "BRAVO"],
]) {
  for (const file of files) {
    const bytes = file.includes("1m") ? 1048576 : file.includes("100k") ? 102400 : 10240;
    const input = file === "mixed-10k.md" ? "00-alpha.md" : file;
    const line = (label + " ").repeat(6) + "\n";
    const text = file.endsWith(".txt")
      ? line.repeat(Math.ceil(bytes / line.length)).slice(0, bytes)
      : source(join(small, input)).replace(/^# [^\n]+/, (heading) => "# " + label + heading.slice(7));
    if (Buffer.byteLength(text) !== bytes) throw Error("wrong fixture size " + file);
    writeFileSync(join(small, prefix + "-" + file), text);
    if (prefix === "a" && file.endsWith(".txt")) writeFileSync(join(small, "a-edit-" + file), text);
  }
}
command(small, "git", "init", "-q", "-b", "main");
command(small, "git", "add", "-A");
command(
  small,
  "git",
  "-c",
  "user.name=Iris Benchmark",
  "-c",
  "user.email=test@example.invalid",
  "-c",
  "commit.gpgSign=false",
  "commit",
  "-qm",
  "Fixtures"
);
writeFileSync(join(dir, "experiment.json"), JSON.stringify(config));
const mygo = reference(dir);
// Both builds use the exact same tree, including the layout and editor probes.
command(".", "git", "diff", "--exit-code", baseline, "--", "src", "index.html", "public",
  ":(exclude)src/components/DocumentPane.tsx", ":(exclude)src/components/MarkdownReader.tsx");
const src = join(mygo,"src");
writeFileSync(join(src,"experiment.json"),JSON.stringify(config));
writeFileSync(join(src,"driver.ts"),source("benchmarks/nsh/driver.ts").replace("../../src/mygo","./mygo"));
const stamp = dir.split("-").at(-1)!;
patch(join(mygo, "mygo.config.ts"), '"com.iris.app"', JSON.stringify("com.iris.test.mygo." + stamp));
patch(join(mygo, "src/App.tsx"), "import { timings }", 'import { bench } from "./driver";\nimport { timings }');
patch(
  join(mygo, "src/App.tsx"),
  "  // Persist active file",
  `  useEffect(()=>{
    if (!bootstrapping) bench({
      open:dir=>handleOpenRepoPath(dir,{initialFile:"00-alpha.md"}),
      change:path=>switchFile(path), flush:()=>flushSave(),
      tree:AppService.listFiles, read:AppService.readFile, search:AppService.searchAll, write:AppService.createFile,
      frame:()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done()))),
    });
  },[bootstrapping]);

  // Persist active file`
);
const pane = join(mygo, "src/components/DocumentPane.tsx");
// Apply the loading-only fix to both hosts. Otherwise the baseline measures
// a blank/loading frame and the candidate measures an atomic content swap.
if (Bun.argv[4] !== "original") {
  writeFileSync(pane, source("src/components/DocumentPane.tsx"));
  writeFileSync(join(mygo, "src/components/MarkdownReader.tsx"), source("src/components/MarkdownReader.tsx"));
}
writeFileSync(pane, 'import { laidOut } from "../driver";\n' + source(pane));
patch(
  pane,
  "    const start = switchStart.current;",
  `    const host=contentRef.current;
    if (readingKey && visible && host) {
      const inspect=()=>{
        const node=host.querySelector(".markdown-prose h1, .cm-line");
        if (node && laidOut(filePath, node.textContent ?? "", node.getBoundingClientRect().height)) observer.disconnect();
      };
      const observer=new MutationObserver(inspect);
      observer.observe(host,{childList:true,subtree:true,characterData:true});
      inspect();
      return ()=>observer.disconnect();
    }
  },[readingKey,visible]);
  useLayoutEffect(()=>{
    const start = switchStart.current;`
);
const code = join(mygo, "src/components/CodeViewer.tsx");
writeFileSync(code, 'import { editorReady, editorChanged } from "../driver";\n' + source(code));
patch(
  code,
  "    viewRef.current = view;",
  `    viewRef.current = view;
    editorReady(()=>view.dispatch({changes:{from:0,insert:"X"}}));`
);
patch(
  code,
  "            onChangeRef.current?.(update.state.doc.toString());",
  `            onChangeRef.current?.(update.state.doc.toString());
            editorChanged(update.state.doc.length);`
);
command(mygo, "bun", "run", "build:app");
// The baseline embeds its Vite output. Rebuild the *same* instrumented
// source with only the asset prefix switched to the NSH resource scheme.
command(mygo,"bun","run","build:web","--base","iris://app/");
command(".","python3","scripts/bundle.py",process.env.IRIS_NATIVE_EXE!,join(mygo,"dist"),join(dir,"bundle","Iris Rust.app"));
command(".","python3","benchmarks/nsh/measure.py",dir);
command(".","python3","benchmarks/nsh/report.py",dir);
