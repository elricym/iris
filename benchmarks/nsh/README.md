# 保持原界面的后端实验

在 Apple Silicon Mac 上安装 Xcode Command Line Tools、Rust 1.97+、Python 3.9+、Bun 和 Go 1.27.3+。只有对照组使用 Go。需要有历史提交 `6aeabb51a14065025997399a0c43942fab23dbba` 的 Git 检出。

```sh
bun install --frozen-lockfile
bun run bench:nsh 5 isolated
```

运行前关闭可能同时新建 WebKit 进程的任务。脚本会启动和退出临时应用，避免在采样时交互。每次输出到独立的 `benchmarks/out/nsh-*/`。用 `bun run bench:nsh 1` 可以快速检查流程。加上 `original` 参数，如 `bun run bench:nsh 5 isolated original`，可给两端使用完全相同的旧版加载时序。重算报告用 `python3 benchmarks/nsh/report.py <结果目录>`。

1. `prepare.ts` 先检查原版与当前 `src/`、`index.html`、`public/` 的 Git 差异，仅允许 `DocumentPane.tsx` 与 `MarkdownReader.tsx` 的加载时序修复。用 Git 归档导出原版，在临时目录中给两版使用相同的加载修复和计时逻辑。两版使用同一份插桩后的 React、CodeMirror 和样本，Vite 资源前缀适配各自宿主。
2. `measure.py` 交替运行两个已签名的应用。每轮每个文档和 RPC 组各开新进程，共 4 轮，每版 24 次启动。独立 HOME、禁用真实 gh 和外部 Git 传输，未清空系统缓存。样本目录包含一个自建 Git 仓库和一个一万文件目录。
3. `driver.ts` 用真实切换逻辑在 ALPHA、BRAVO 两个文档间交替。每轮先预热 4 次再记 5 次，直到新文档的首行或标题标记正确且 DOM 高度大于零。保存计时结束后读回核对。目录、搜索和读取都经过跨语言调用。小目录额外包含编辑与切换样本。连续切换间隔约 240 ms，可能取消全文排版。对 1 MiB Markdown 每批再等全文展开后切换一次，单列为 `switch.expanded`，共 4 次。
4. 启动从创建进程到应用完成初始化并经后端写出标记。CPU 是每批切换前后各进程 CPU 时间差除以次数，含后台工作。物理内存取切换后快照。两边都包含宿主、WebContent、Networking 和 GPU 服务，进程归属不明时丢弃整次启动的全部数据并重新采样，每次启动最多重试两次。RSS 相加会重复计算共享页。
5. `report.py` 校验配对，按最近秩法生成 `summary.csv` 和 `report.html`。原始 `results.jsonl` 含分进程明细。网页计时为整毫秒，0 表示未跨过计时刻度。正文场景只有 4 批 CPU、内存样本，其 P95 等于最大值，解读以 P50 和波动为主。两次动画帧回调不完整时整行省略。

[本机汇总](apple-m4-pro.csv) · [解读和边界](../../docs/nsh-experiment.md)
