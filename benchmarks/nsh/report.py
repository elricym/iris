"""Render the paired JSONL offline. No telemetry or third-party resources."""
import collections
import csv
import html
import json
import math
import sys
from pathlib import Path

LABELS = {
    "launch.ready": "启动至前后端就绪",
    "switch.layout": "切换至目标正文首次布局",
    "switch.expanded": "从已展开的大文档切换至新正文首次布局",
    "switch.twoFrames": "切换至两次帧回调",
    "editor.change": "插入一个字符至内容变更回调",
    "editor.flush": "保存至写入返回",
    "memory.footprint": "进程组物理内存占用",
    "memory.rss": "进程组 RSS 之和",
    "cpu.switch": "每次切换平均进程组 CPU 时间",
    "rpc.list": "目录树往返",
    "rpc.search": "搜索往返",
    "rpc.read": "文件读取往返",
}
FIXTURES = {
    "welcome": "欢迎页", "text-10k.txt": "文本 10 KiB", "text-1m.txt": "文本 1 MiB",
    "mixed-10k.md": "Markdown 10 KiB", "mixed-100k.md": "Markdown 100 KiB",
    "mixed-1m.md": "Markdown 1 MiB", "00-alpha.md": "Markdown 10 KiB",
    "small": "小目录", "large": "10,000 个文件",
}


def percentile(data, fraction):
    return sorted(data)[math.ceil(len(data) * fraction) - 1]


def rows(directory):
    groups = collections.defaultdict(lambda: {"mygo": [], "nsh": []})
    for line in (directory / "results.jsonl").read_text().splitlines():
        row = json.loads(line)
        value = row["value"]
        if value < 0 or not math.isfinite(value):
            raise ValueError("invalid sample")
        groups[row["scenario"], row["fixture"], row["unit"]][row["app"]].append(value)
    config = json.loads((directory / "experiment.json").read_text())
    for (scenario, fixture, unit), group in sorted(groups.items(), key=lambda row: list(LABELS).index(row[0][0])):
        left, right = group["mygo"], group["nsh"]
        if scenario == "switch.twoFrames" and len(left) != config.get("passes", 4) * config["count"]:
            continue
        if not left or len(left) != len(right):
            if scenario == "switch.twoFrames":
                continue
            raise ValueError(f"Unpaired samples {scenario} {fixture}")
        yield {
            "scenario": scenario, "fixture": fixture, "unit": unit, "n": len(left),
            **{app + "_" + key: round(percentile(values, quantile), 1)
               for app, values in group.items() for key, quantile in [("p50", .5), ("p95", .95), ("max", 1)]},
        }


def report(directory):
    results = list(rows(directory))
    machine = json.loads((directory / "machine.json").read_text())
    config = json.loads((directory / "experiment.json").read_text())
    expected = config.get("passes", 4) * config["count"]
    if len([r for r in results if r["scenario"] == "switch.layout" and r["n"] == expected]) != 5:
        raise ValueError("Incomplete switching measurements")
    with (directory / "summary.csv").open("w") as output:
        writer = csv.DictWriter(output, fieldnames=results[0].keys(),lineterminator="\n")
        writer.writeheader()
        writer.writerows(results)
    body = []
    for name, label in LABELS.items():
        group = [row for row in results if row["scenario"] == name]
        if not group:
            continue
        body.append(f'<tr><th colspan="6">{label} <small>{group[0]["unit"]}</small></th></tr>')
        for row in group:
            n = row["n"]
            l, r = row["mygo_p50"], row["nsh_p50"]
            change = f"{(r/l - 1)*100:+.1f}%" if min(l, r) >= 2 else "–"
            def pair(app):
                p95 = f'{row[app + "_p95"]:.1f}' if n >= 20 else "–"
                return f'{row[app + "_p50"]:.1f} <small> / {p95}</small>'
            top = max(l, r, .001)
            body.append(f"""<tr><td>{html.escape(FIXTURES.get(row["fixture"],row["fixture"]))}</td>
<td>{n}</td><td>{pair('mygo')}</td><td>{pair('nsh')}</td>
<td class="bars"><i style="width:{l/top*100:.1f}%"></i><b style="width:{r/top*100:.1f}%"></b></td>
<td class="{'saving' if r<l else 'cost'}">{change}</td></tr>""")
    mode = "连续场景" if config.get("mode", "stress") == "stress" else "每组独立进程"
    markup = f"""<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Iris · NSH 性能实验</title>
<style>
body{{font:15px/1.65 -apple-system,sans-serif;background:#faf8fc;color:#292236;margin:42px auto;max-width:1060px;padding:0 22px}}
h1{{font-size:32px;letter-spacing:-1px;margin-bottom:0}}p,small{{color:#635873}}em{{font-style:normal;color:#6744ad}}
div{{overflow-x:auto}}table{{table-layout:auto;width:100%;min-width:770px;border-collapse:collapse;background:#fff;font-variant-numeric:tabular-nums}}
td,th{{padding:8px 12px;text-align:right;border-bottom:1px solid #eeeaf5}}th{{text-align:left;background:#ebe6f3;padding:14px 12px}}
td:first-child{{text-align:left}}.bars{{width:19%}}.bars i,.bars b{{display:block;background:#a99fbf;height:6px;margin:3px 0;border-radius:2px}}.bars b{{background:#7651b4}}
.saving{{color:#206850}}.cost{{color:#a44928}}.meta{{display:flex;gap:24px;flex-wrap:wrap;margin:16px 0 28px}}
</style><main><h1>Iris 桌面性能实验</h1>
<p>MyGo / Go 与 NSH / Rust · 同一 React + CodeMirror 前端 · {html.escape(machine['cpu'])} · macOS {machine['os']} · {mode}</p>
<div class="meta"><span>MyGo 基线 <strong>{config['baseline'][:7]}</strong></span>
<span>MyGo 测试包 {machine['mygo']/1048576:.1f} MiB</span><em>NSH 测试包 {machine['nsh']/1048576:.1f} MiB</em>
<span>每个文档场景 {expected} 次 / 版本</span></div>
<p>数值为 P50 / P95，按最近秩计算。每行条形分别为 MyGo 和 NSH 的 P50。负值代表 NSH 降低了该项成本。
样本不足 20 个时只显示 P50。网页计时分辨率为 1 ms，0 表示未跨过计时刻度。原始样本含各进程内存和 CPU 明细。</p>
<div><table><thead><tr><td>场景</td><td>样本 / 版</td><td>MyGo</td><td><em>NSH</em></td><td>组内对比</td><td>P50 变化</td></tr></thead>
<tbody>{''.join(body)}</tbody></table></div>
<p>切换从调用真实文件切换函数起算。两版均在 WKWebView 中检查同一首行 DOM 的内容和非零高度。
此处无法推断物理上屏、整篇排版完成或真实键盘延迟。两版均对大文档分段。连续切换可能取消后续排版，另测等待全文展开后再切换的情况。</p>
<p>启动包括创建新进程、初始化和写入小型就绪标记。每次使用全新配置目录，系统文件缓存未清空。
编辑使用编辑器命令插入一个字符，保存后另行读回。CPU 取一组操作前后的消耗差除以操作次数，含后台工作。
内存是场景后快照，两边均含主进程和 WebKit 的三个新服务进程。RSS 相加可能重复计算共享页。</p>
<p><a href="summary.csv">下载汇总 CSV</a> · <a href="results.jsonl">原始 JSONL</a></p></main></html>"""
    (directory / "report.html").write_text(markup)
    print(directory / "report.html")


if __name__ == "__main__":
    report(Path(sys.argv[1]))
