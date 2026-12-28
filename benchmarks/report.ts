import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

type Sample = { app: "iris" | "zed"; scenario: string; fixture: string; ms: number; unit?: string; window?: string };

export function readSamples(text: string, source = "stdin"): Sample[] {
  const result: Sample[] = [];
  for (const [i, line] of text.split("\n").entries()) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      const app = row.app.toLowerCase();
      if ((app !== "iris" && app !== "zed") || !Number.isFinite(row.ms) || row.ms < 0 ||
          ![row.fixture, row.scenario, row.unit === undefined ? "ms" : row.unit].every(s => typeof s === "string" && s.trim())) {
        throw new Error();
      }
      result.push({ ...row, app });
    } catch {
      throw new Error(`${source}:${i + 1} expected {app: iris|zed, scenario, fixture, ms: nonnegative number, unit?: string}`);
    }
  }
  return result;
}

export function summarize(samples: Sample[]) {
  if (!samples.length) throw new Error("No benchmark samples");
  const groups = new Map<string, { scenario: string; fixture: string; unit: string; iris: number[]; zed: number[] }>();
  for (const { app, scenario, fixture, unit = "ms", ms } of samples) {
    const key = JSON.stringify([scenario, fixture, unit]);
    const group = groups.get(key) ?? { scenario, fixture, unit, iris: [], zed: [] };
    group[app].push(ms);
    groups.set(key, group);
  }
  function stats(values: number[]) {
    if (!values.length) return undefined;
    values.sort((a, b) => a - b);
    const percentile = (q: number) => values[Math.ceil(q * values.length) - 1]!;
    return { count: values.length, p50: percentile(.5), p95: percentile(.95) };
  }
  return Array.from(groups.values(), ({ scenario, fixture, unit, iris, zed }) =>
    ({ scenario, fixture, unit, iris: stats(iris), zed: stats(zed) }));
}

function escape(text: string) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function render(samples: Sample[]) {
  const groups = summarize(samples);
  const fmt = (value: number) => Number(value.toPrecision(4)).toString();
  const windows = new Set(samples.flatMap(row => typeof row.window === "string" ? [row.app + " " + row.window] : []));
  const context = windows.size ? `<p>桌面窗口尺寸为 ${[...windows].map(escape).join("，")}。visibleText 从系统发出重新打开请求计至首个识别到目标正文的窗口帧。此项包含系统分发时间。</p>` : "";
  const paired = groups.filter(g => g.iris && g.zed && g.unit === "ms");
  const compare = paired.map(({ scenario, fixture, iris, zed }) => {
    const scale = Math.max(1, iris!.p50, zed!.p50);
    const bar = (label: string, value: number) => `<div class="bar"><span>${label}</span>
      <i class="${label.toLowerCase()}" style="width:${100 * value / scale}%"></i><b>${fmt(value)} ms</b></div>`;
    return `<section><h2>${escape(fixture)} · ${escape(scenario)} · P50</h2>
      ${bar("Iris", iris!.p50)}${bar("Zed", zed!.p50)}</section>`;
  }).join("");
  const layout = groups.filter(g => g.scenario === "wk.mountLayout" && g.iris && g.unit === "ms")
    .sort((a,b) => a.iris!.p50 - b.iris!.p50);
  const max = Math.max(1, ...layout.map(g => g.iris!.p50));
  const chart = layout.length ? `<section><h2>Iris 阅读器 · 挂载与布局 P50</h2>
    <p>离屏 WebKit 中从 Markdown 原文到同步布局，已包含解析。未计入读盘、异步高亮和实际显示。</p>
    ${layout.map(g => `<div class="bar"><span>${escape(g.fixture)}</span>
      <i style="width:${100 * g.iris!.p50 / max}%"></i><b>${fmt(g.iris!.p50)} ms</b></div>`).join("")}</section>` : "";
  const rows = groups.map(({ scenario, fixture, unit, iris, zed }) => {
    const cells = [iris, zed].map(s => s
      ? `<td>${s.count}</td><td>${fmt(s.p50)}</td><td>${fmt(s.p95)}</td>`
      : '<td colspan="3">—</td>').join("");
    const comparison = (["p50", "p95"] as const).map(key => iris && zed
      ? `<td>${fmt(iris[key] - zed[key])}</td><td>${zed[key] ? fmt(iris[key] / zed[key]) + "×" : "—"}</td>`
      : '<td colspan="2">—</td>').join("");
    return `<tr><th>${escape(scenario)}</th><td>${escape(fixture)}</td><td>${escape(unit)}</td>${cells}${comparison}</tr>`;
  }).join("\n");
  return `<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Iris × Zed · 性能基准</title>
<style>
body{font:15px/1.6 system-ui,sans-serif;margin:4vw;color:#1c303d;background:#f6f8fa}
section{margin:25px 0;padding:12px 22px 24px;background:white}
h2{font-size:18px}.bar{display:grid;grid-template-columns:minmax(115px,180px) 1fr 90px;gap:12px;align-items:center;margin:8px 0;font-variant-numeric:tabular-nums}
.bar i{background:#238279;height:14px;min-width:1px}.bar b{text-align:right}.bar i.zed{background:#536995}
h1{font-size:26px}p{color:#465d6b}div{overflow:auto}
table{border-collapse:collapse;width:100%;white-space:nowrap;font-variant-numeric:tabular-nums;background:white}
th,td{padding:9px 12px;text-align:right;border-bottom:1px solid #dae3ea}
thead{background:#214552;color:white}thead th{text-align:center}
tbody tr:hover{background:#edf6fa}tbody th,tbody td:nth-child(2){text-align:left}
</style>
<h1>Iris × Zed · 性能基准</h1>
<p>${groups.length} 组场景，共 ${samples.length} 个样本。差值为 Iris 减去 Zed，倍数为 Iris 除以 Zed。耗时越低越好。</p>
${context}
${compare}
${chart}
<p>go 为后端耗时，cm 为固定窗口装饰计算，wk 为离屏组件耗时。desktop 的 firstChange 只表示指定区域首次变化。</p>
<div><table>
<thead><tr><th rowspan="2">场景</th><th rowspan="2">样本文件</th><th rowspan="2">单位</th>
<th colspan="3">Iris</th><th colspan="3">Zed</th><th colspan="2">P50 对比</th><th colspan="2">P95 对比</th></tr>
<tr><th>次数</th><th>P50</th><th>P95</th><th>次数</th><th>P50</th><th>P95</th>
<th>差值</th><th>倍数</th><th>差值</th><th>倍数</th></tr></thead>
<tbody>${rows}</tbody></table></div>
<p>分位数按最近秩法计算，少于 20 次时 P95 等于最大值。缺失数据与分母为零的倍数显示为 —。</p>
</html>\n`;
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  const output = args[0] === "--out" ? args.splice(0, 2)[1] : "benchmarks/out/report.html";
  if (!output || !args.length || args.includes("--out")) {
    throw new Error("Usage: bun benchmarks/report.ts [--out report.html] results.jsonl [...]");
  }
  const samples: Sample[] = [];
  for (const path of args) {
    if (resolve(path) === resolve(output)) throw new Error("Output would overwrite samples");
    samples.push(...readSamples(await (path === "-" ? Bun.stdin : Bun.file(path)).text(), path));
  }
  const html = render(samples);
  mkdirSync(dirname(output), { recursive: true });
  await Bun.write(output, html);
  console.log(`Wrote ${samples.length} samples to ${output}`);
}
