# Iris 性能基准

从仓库根目录运行。需要 macOS、Swift 工具链、Go 和 Bun。先执行 `bun install --frozen-lockfile`。所有生成物都放在 Git 忽略的 `benchmarks/out/`。

## 本地基线

```sh
bun run bench:iris 20
```

每次创建独立的 `run-*` 目录，包含 100 和 10,000 个文件的两组样本、原始 JSONL 及可离线打开的 `report.html`。每组预热一轮后采样 20 次。传 1 可快速验证流程。此命令不需要桌面权限。

| 指标 | 计时范围 |
| --- | --- |
| go.tree.list / tree.json | 递归目录树和单独的 JSON 编码，未经过 MyGo |
| go.stat_read | StatFile 和 ReadFile，热文件缓存 |
| go.search | SearchFiles 搜索文件名，包含正常的内容匹配流程，核对第一条结果 |
| wk.segments | Markdown 分段、解析与 HTML 清洗 |
| wk.mountLayout | 从原文挂载实际 MarkdownArticle，React 同步提交后读取文章高度触发布局。包含分段，不能与上一项相加 |
| cm.decorations | 用真实 EditorState 和指定的 40 行可见范围执行 Live Preview 装饰计算。顶部、中部、底部各自独立，未模拟整个滚动事件 |

WebKit 使用 900 × 820 离屏视图、生产 React 和项目 CSS。每轮卸载后重新挂载。此处跳过外壳、异步语法高亮完成、媒体加载和屏幕合成。装饰计时用连续 10 次的均值，起始行小于 1000 时改为 200 次以减小计时器取整影响。视口内容不同也会影响结果。编辑器围栏状态使用每 256 行检查点缓存。阅读器将普通 Markdown token 分成 24 项一组，并让 WebKit 对视口外 HTML chunk 跳过布局。超过 256 KiB 的文档首帧只解析前 64 KiB，完整内容在 requestIdleCallback 中补齐。首屏计时因此只代表首屏可见内容，不代表全文已经加载。

可单独生成数据或测某个文件。目录必须为空，规模支持 small、medium、large、xl，分别含 100、1,000、10,000、100,000 个文件，计入 SVG。生成器只写样本，不初始化 Git。

```sh
bun run bench:generate medium
go run ./benchmarks/backend benchmarks/out/fixtures/medium 20 > benchmarks/out/medium.jsonl
bun benchmarks/webkit/run.ts 20 benchmarks/out/fixtures/medium/table-1m.md > benchmarks/out/table.jsonl
bun run bench:compare benchmarks/out/medium.jsonl benchmarks/out/table.jsonl
```

## MyGo 升级兼容性检查

在 macOS 图形会话中从仓库根目录执行。两条命令分别验证当前提交锁定的版本和指定版本，后者同时调整 Go 模块、CLI 和前端 runtime。

```sh
benchmarks/desktop/mygo-smoke.sh
benchmarks/desktop/mygo-smoke.sh v1.0.0-beta.18
```

脚本在临时目录构建 HEAD，使用单独的 HOME 和应用标识。签名校验后启动隐藏的 WKWebView，在欢迎页通过生成的客户端检查文件不存在时的错误、中文文件读写、文件树和正文搜索。随后由 Go 发出 `file:opened` 事件，检查预览中的 Markdown 标题。看到 `PASS: WebView` 且脚本正常退出即通过。该检查不需要屏幕录制权限，不测量上屏耗时，也不覆盖 Finder 分发。

## 桌面比较

见 [macOS 采集步骤](desktop/README.md)。两种方法分开汇报。

- `desktop.reopen.visibleText` 使用系统打开文件事件，在隔离窗口交替打开已访问的文本。通过 Vision 确认帧中已有目标正文。需要屏幕录制权限。
- `desktop.*.firstChange` 测试点击、切换、滚动、输入后指定区域首次达到像素差阈值的时间。还需辅助功能权限。光标、动画、占位符也会触发变化，须避开这些区域。只在可丢弃的测试文档中执行输入。

固定机器、电源模式、刷新率、窗口大小、字体、缩放和折行设置。记录版本和任何差异。用相同的文件和操作比较源码，用相同的预览模式比较富文本。冷启动、首次打开、热切换分别命名。每个场景建议至少 20 轮，交换两款应用的测试次序复测。确认超时和失败次数后再比较分位数。

```sh
bun run bench:desktop --check
bun run bench:desktop --self-test
bun run bench:compare --out benchmarks/out/report.html benchmarks/out/open.jsonl
```

报告只合并 scenario、fixture、unit 相同的样本。不要将不同机器、版本、模式的结果传给同一次汇总。差值为 Iris 减 Zed，倍数为 Iris 除 Zed。P50、P95 按最近秩法计算。缺项留空，不能据此推算另一款应用的耗时。

## 在 Iris 内定位

```sh
VITE_IRIS_BENCH=1 bun run build:app
```

打开新构建的应用，复现单一场景，按 Ctrl + Option + Shift + B 将本次 JSONL 复制到剪贴板，再执行 `pbpaste > benchmarks/out/internal.jsonl`。此快捷键会替换剪贴板。也可在调试环境中用 `window.irisBench.jsonl()` 导出、`window.irisBench.clear()` 重置。每个场景重启或清空一次，保留最近约一万条记录。采样不导出路径、文档内容或输入字符。普通构建关闭此功能。

`internal.tree.list`、`file.stat` 和 `file.read` 包含前后端往返。文件树切换的 `switch.flush`、`switch.commit`、`switch.frame` 从等待保存前累计到各阶段。最后一项和 `editor.input.frame` 用两次动画回调估算绘制机会。输入从 DOM input 事件开始，可能漏掉编辑器命令。判断实际上屏时间应使用桌面采集。
