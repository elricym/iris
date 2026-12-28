import { cpSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { generate } from "../generate";

const baseline = "6aeabb51a14065025997399a0c43942fab23dbba";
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
const config = { count, out, small, large, files, baseline, mode, passes: count === 1 ? 1 : 4 };
const source = (name: string) => readFileSync(name, "utf8");
function command(cwd: string, ...cmd: string[]) {
  const proc = Bun.spawnSync(cmd, {
    cwd,
    stdout: "inherit",
    stderr: "inherit",
    env: {
      ...process.env,
      GOFLAGS: "-buildvcs=false",
      IRIS_UPDATE_PUBLIC_KEY: "",
      MACOS_SIGNING_IDENTITY: "",
      NOTARY_KEYCHAIN: "",
    },
  });
  if (proc.exitCode !== 0) throw Error(cmd[0] + " failed");
}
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
function driver(root: string) {
  writeFileSync(join(root, "experiment.json"), JSON.stringify(config));
  writeFileSync(
    join(root, "driver.ts"),
    source("benchmarks/nsh/driver.ts").replace("../../src/mygo", root.endsWith("/src") ? "./mygo" : "../src/mygo")
  );
}
const mygo = join(dir, "mygo");
mkdirSync(mygo);
command(".", "git", "archive", "-o", join(dir, "base.tar"), baseline);
command(mygo, "tar", "xf", join(dir, "base.tar"));
symlinkSync(resolve("node_modules"), join(mygo, "node_modules"));
driver(join(mygo, "src"));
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
const nsh = join(dir, "nsh");
mkdirSync(nsh);
cpSync("nsh", nsh, { recursive: true, filter: (path) => !path.includes("/.nsh") && !path.includes("/target") });
mkdirSync(join(nsh, ".nsh"));
cpSync("nsh/.nsh/icons.ts", join(nsh, ".nsh/icons.ts"));
cpSync("resources", join(dir, "resources"), { recursive: true });
cpSync("src", join(dir, "src"), { recursive: true });
symlinkSync(resolve("node_modules"), join(dir, "node_modules"));
driver(nsh);
patch(join(nsh, "nsh.json"), '"com.iris.nsh.experiment"', JSON.stringify("com.iris.test.nsh." + stamp));
const main = join(nsh, "main.tsx");
writeFileSync(
  main,
  'import { bench } from "./driver";\nimport { openExternal as openFixture, openFile, flush as flushBuffers } from "./workbench";\n' +
    source(main)
);
patch(
  main,
  "      await initialize();",
  `      await initialize();
      bench({
        open:dir=>openFixture(dir+"/00-alpha.md"), change:async path=>openFile(path), flush:flushBuffers,
        tree:dir=>call("listFiles",dir), read:(dir,path)=>call("readFile",dir,path),
        search:(dir,q)=>call("searchAll",dir,q),write:(dir,name,data)=>call("createFile",dir,name,data),
        frame:()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done()))),
      });`
);
for (const [file, needle, prop] of [
  ["reader.tsx", "markdown={p.part.text}", "p.page"],
  ["editor.tsx", 'testID="editor"', "page"],
]) {
  const path = join(nsh, file);
  writeFileSync(path, 'import { laidOut } from "./driver";\n' + source(path));
  patch(
    path,
    needle,
    needle + ` onLayout={e=>laidOut(${prop}.path,${prop}.buffer.text.slice(0,40),e.bounds.size.height)}`
  );
}
const editor = join(nsh, "editor.tsx");
writeFileSync(editor, 'import { editorReady,editorChanged } from "./driver";\n' + source(editor));
patch(editor, "editor = node;", 'editor = node;editorReady(()=>node.insert("X"));');
patch(editor, "onChange={(e) => edit(page, e.value)}", "onChange={e=>{edit(page,e.value);editorChanged(e.value.length);}}");
command(dir, process.env.NSH_BIN!, "package", "nsh", "--target", "macos", "--sign", "-", "-o", join(dir, "bundle"));
command(".", "python3", "benchmarks/nsh/measure.py", dir);
command(".", "python3", "benchmarks/nsh/report.py", dir);
