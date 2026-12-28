import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const sizes = new Map([["small", 100], ["medium", 1_000], ["large", 10_000], ["xl", 100_000]]);
const KiB = 1024;
const MiB = 1024 * KiB;
const paragraph = "阅读、搜索与协作。 A document can contain lists, code and tables. Measure the visible response.\n\n";
const code = "```ts\nfunction square(n: number) {\n  return n * n;\n}\n```\n\n";
const table = "| Task | State |\n| --- | --- |\n| Open | Ready |\n| Edit | Pending |\n\n";
const mixed = "## Section\n\n" + paragraph.repeat(4) + "- [x] Read **notes**\n- [ ] Edit [draft](00-alpha.md)\n\n" + table + code;

// Repeat complete blocks so UTF-8 characters and fenced code are never truncated.
function document(title: string, bytes: number, block: string) {
  const heading = `# ${title}\n\n`;
  const space = bytes - Buffer.byteLength(heading) - 1;
  const width = Buffer.byteLength(block);
  return heading + block.repeat(Math.floor(space / width)) + "x".repeat(space % width) + "\n";
}

export function generate(size: string, root: string) {
  const total = sizes.get(size);
  if (!total) throw new Error("Expected small, medium, large or xl");
  mkdirSync(root, { recursive: true });
  if (readdirSync(root).length) throw new Error(`Refusing to write into non-empty directory: ${root}`);

  let count = 0;
  let lastDir = root;
  function write(name: string, content: string) {
    const path = join(root, name);
    const dir = dirname(path);
    if (dir !== lastDir) mkdirSync(dir, { recursive: true });
    lastDir = dir;
    writeFileSync(path, content, { flag: "wx" });
    count++;
  }

  write("00-alpha.md", document("ALPHA 0000", 10 * KiB, mixed));
  write("01-bravo.md", document("BRAVO 1111", 10 * KiB, mixed.replaceAll("Section", "Chapter")));
  for (const n of [100, 500]) write(`mixed-${n}k.md`, document(`Mixed ${n} KiB`, n * KiB, mixed));
  for (const n of [1, 3]) write(`mixed-${n}m.md`, document(`Mixed ${n} MiB`, n * MiB, mixed));
  for (const [name, block] of Object.entries({
    plain: paragraph,
    headings: "## Section\n\n### Detail\n\n" + paragraph,
    code,
    table,
    wiki: "See [[00-alpha|Alpha]] and [[01-bravo|Bravo]].\n\n",
    longline: "abcdefghij",
  })) write(`${name}-1m.md`, document(name, MiB, block));

  // Count assets towards the tree size. This tests layout of 100 images, with 10 unique resources.
  for (let i = 0; i < 10; i++) {
    write(`assets/${i}.svg`, `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180">
<rect width="320" height="180" fill="hsl(${i * 36},50%,60%)"/>
<text x="24" y="50" font-size="24">Fixture ${i}</text></svg>\n`);
  }
  write("images.md", "# Local images\n\n" + Array.from({ length: 100 }, (_, i) =>
    `![Image ${i}](assets/${i % 10}.svg)\n\n`).join(""));

  const notes = total - count;
  for (let i = 0; i < notes; i++) {
    const folder = String(Math.floor(i / 100)).padStart(3, "0");
    const id = String(i).padStart(5, "0");
    write(`notes/${folder}/note-${id}.md`, `# Note ${id}\n\n${paragraph}${i === notes - 1 ? "iris-search-needle\n" : ""}`);
  }
  return count;
}

if (import.meta.main) {
  const [size = "small", root = `benchmarks/out/fixtures/${size}`, ...extra] = Bun.argv.slice(2);
  if (extra.length) throw new Error("Usage: bun benchmarks/generate.ts [small|medium|large|xl] [outputDir]");
  console.log(`Generated ${generate(size, root)} files in ${root}`);
}
