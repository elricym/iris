# Iris 的 Rust 后端与 NSH 桌面实验

目标是隔离后端变化对读写、搜索和实际阅读延迟的影响。换掉编辑器和阅读器会同时改变排版成本，因此第一版原生界面实验的数字已作废。当前分支基于 `6aeabb5`，保留 React、CodeMirror、CSS、资源和前端调用契约。前端的两个文件只调整下述加载时序。

## 实现

[Native Shell](https://github.com/longbridge/nsh) 提供 Rust 宿主和原生控件。这里选择 [AppSource::Rust](https://github.com/longbridge/nsh/blob/9b9260cd8ce04e797729e424c6188f79715bce85/crates/nsh-platform-macos/src/app.rs#L125-L134)，锁定 `nsh-core`、`nsh-platform-macos`、`nsh-updater` 0.11.1，在一个 WKWebView 中运行既有界面。打包和运行都不需要 Go。原始 `src/mygo.ts` 与 `mygo-runtime` 仅用作 JS 调用端。

| 范围 | Rust 实现 |
| --- | --- |
| 窗口、菜单、文件打开、拖放、剪贴板、文件夹选择器 | [desktop.rs](../backend/src/desktop.rs) 与 [menu.rs](../backend/src/menu.rs) |
| 91 个服务方法、取消、事件 | [build.rs](../backend/build.rs) 从原客户端生成枚举和参数检查，[service.rs](../backend/src/service.rs) 穷举分派，[bridge.js](../backend/src/bridge.js) 提供兼容接口 |
| 文件、批注、工作区链接、搜索、媒体预览 | [document.rs](../backend/src/document.rs)、[search.rs](../backend/src/search.rs)、[assets.rs](../backend/src/assets.rs) |
| Git、工作树、历史、提交与 PR | [git.rs](../backend/src/git.rs)、[revisions.rs](../backend/src/revisions.rs)、[history.rs](../backend/src/history.rs) |
| Agent、会话、收件箱 | [agents.rs](../backend/src/agents.rs)、[sessions.rs](../backend/src/sessions.rs)、[inbox.rs](../backend/src/inbox.rs) |
| Notion、Drive、授权、挂载、增量同步与导入 | [sources.rs](../backend/src/sources.rs) 和 [sources/](../backend/src/sources/) |
| 默认 Markdown 应用与签名更新 | [system.rs](../backend/src/system.rs) 和 [更新清单生成器](../backend/examples/update_feed.rs) |

应用只带一个 Iris 可执行文件。NSH 的主框架脚本用每个窗口独有的随机值验证消息。大于 64 KiB 的响应通过一次性资源地址传输，60 秒后过期。回环 HTTP 服务仅提供带会话令牌的媒体和文档预览。临时测试探针只编译进 `probe` 构建。

实验包使用独立的 `com.iris.nsh.rust` 和 `~/.iris-rust/`。旧版最近项目、批注、草稿元数据、登录凭据和浏览器本地状态不会自动迁入。选择原有仓库后仍可修改真实文件、建立工作树和执行推送。可先使用欢迎页的示例库，示例仓库必须独立且无远端。停用实验版时先检查其草稿中有无未提交内容。原版应用和配置可以继续使用。

## 切换文档时的闪烁

原版在收到目标路径后立即卸载正文，直至文件信息和内容都返回才移除 `Loading file…`。Markdown 随后还会从透明淡入 160 ms。等待磁盘期间页面会先露出底色。

[DocumentPane.tsx](../src/components/DocumentPane.tsx) 现在仅在同一窗格、同一工作区内保留上一份正文，读完目标文件后一次替换。过渡期间原正文不可操作，迟到的编辑器事件不能保存到新文件。首次打开没有旧内容时，等 180 ms 再显示加载状态。取消了阅读器切换时从透明开始的动画。布局、工具栏、侧栏和样式文件未改。

[MarkdownReader.tsx](../src/components/MarkdownReader.tsx) 仍先渲染大 Markdown 的开头部分。单篇本地文件先等 350 ms 再调度全文排版，快速跳过时会取消排版，减少上一份文档阻塞下一份的情况。连续阅读和外部来源沿用既有时序。

在 NSH 的真实 WKWebView 内，通过文件树交替点击两份示例文档 20 次。修复前 20 次均插入读取占位，持续 7–20 ms。修复后没有插入过占位，未出现空正文或重新淡入。测试通过 DOM 变更与布局验证，未采集屏幕像素。对比实验给两端使用相同的阅读器和计时逻辑，以免把阅读器变化计为后端收益。

## M4 Pro 实测

macOS 27.2.1，Apple M4 Pro，48 GB，arm64，Rust 1.100.1，Bun 1.4.4。以下为 P50 / P95，单位毫秒。启动每版 24 次，表中其他延迟每场景每版 20 次。

| 场景 | MyGo + Go | NSH + Rust |
| --- | ---: | ---: |
| 启动到前后端就绪 | 442.7 / 466.3 | 785.2 / 799.6 |
| 10 KiB 文本切换 | 27 / 30 | 27 / 30 |
| 1 MiB 文本切换 | 32 / 34 | 30 / 35 |
| 10 KiB Markdown 切换 | 43 / 45 | 41 / 44 |
| 100 KiB Markdown 切换 | 183 / 192 | 185 / 192 |
| 1 MiB Markdown 切换 | 145 / 3953 | 151 / 2054 |
| 1 MiB 编辑保存返回 | 5 / 7 | 3 / 3 |
| 1 万文件列目录 | 13 / 13 | 11 / 12 |
| 1 万文件搜索 | 25 / 26 | 22 / 23 |
| 1 MiB Markdown 读取 | 4 / 5 | 2 / 3 |

**读取省下的 2 ms 没有带来同等的切换收益。** 1 MiB Markdown 连续切换的中位数增加 6 ms，P95 降低 1899 ms。每批首个样本前额外等待 200 ms 采集 CPU 基线，这使得旧文档可能开始全文排版。两端 4 批中的最慢切换都出现在该位置，其他快速切换可以取消排版。等全文展开后再切换的独立测量中，Go 和 Rust 的中位数分别为 1664 ms 和 1728 ms，每端仅 4 个样本。这个场景仍有明显停顿。

取宿主和三个 WebKit 服务的物理内存总和，欢迎页中位数由 347.8 增至 360.1 MiB。1 MiB Markdown 切换后由 688.0 增至 1145.3 MiB，每次切换的 CPU 时间中位数由 702.8 增至 946.8 ms。后两项只有 4 批，快照时的排版进度会影响结果。插桩测试包文件总量由 21.2 增至 25.9 MiB。详见[复现方法](../benchmarks/nsh/README.md)和[全部数据](../benchmarks/nsh/apple-m4-pro.csv)。

最终测试在锁屏时运行，启动到前后端就绪的中位数增加 342.5 ms。锁屏会暂停 WebKit 的动画帧，因此只报告有效 DOM 布局，不推算上屏延迟。作为参照，另一次使用[完全原版前端](../benchmarks/nsh/original-frontend.csv)的独立实验测得启动 461.7 / 532.0 ms，1 MiB 读取同样为 4 / 2 ms。两次运行的显示状态与系统负载不同，不能直接相减推算加载修复的影响。

建议保留实验分支。性能收益集中在后端读写、列目录和搜索，启动和大文档资源消耗仍需优化。两版同时涉及宿主、桥接、资源加载和业务实现变化，无法把差异单独归因于语言。

## 验证与限制

```sh
bun install --frozen-lockfile
git diff --exit-code 6aeabb5 -- src public index.html ':(exclude)src/components/DocumentPane.tsx' ':(exclude)src/components/MarkdownReader.tsx'
cargo fmt --all --check
cargo clippy --locked --workspace --all-targets --all-features -- -D warnings
cargo test --locked --workspace
bun run test
bun run typecheck
bun run test:desktop
bun run build
python3 scripts/open_files.py "build/darwin-arm64/Iris Rust.app"
```

- 桌面测试使用真实 WKWebView、React、CodeMirror、磁盘和本地 Git，覆盖编辑、切换、回读、草稿提交、历史、批注、搜索、大文本、Agent 日志与中断、收件箱、沙箱 HTML、SVG、取消请求、向本地裸仓库推送及模拟 gh 状态。打开文件测试在应用副本上分别验证命令行启动和运行中的 Launch Services 事件。
- 接口枚举与参数检查覆盖 91 项，不能证明所有返回数据与旧实现逐字段等价。旧 Go 测试可通过 `bun scripts/reference.ts test` 在隔离的历史源码上运行。搜索排序、导入文本转换、错误文案和 Agent 提示词有独立实现。
- 外部提供方使用固定响应验证 REST、MCP、Drive、缓存和导入。Agent 用本地替身。CI 在 Intel 运行器以关闭优化的构建做功能和打包验证，实测和交付使用优化的 arm64 构建。未用真实账号授权、调用模型、发起产品内的远端合并或更改系统默认应用。
- 默认本地 ad hoc 签名。配置独立的 `IRIS_NSH_UPDATE_URL` 和 `IRIS_NSH_UPDATE_PUBLIC_KEY` 后启用更新检查。可选发布流程使用 `IRIS_NSH_UPDATE_PRIVATE_KEY` 签署完整包清单。已用临时密钥在本机验证签名、校验和解包暂存，未做线上升级、Developer ID 公证或发布。旧版 MyGo 增量更新源不复用。
- 本分支面向 macOS 桌面。前端开发热更新仍用 `bun run dev:web`，桌面 `bun run dev` 会重新构建。原 MyGo 的移动端开发命令不在本实验中提供。
