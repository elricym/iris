# Iris 的 NSH 桌面迁移实验

Iris 的阅读器会在切换长文档时做两轮工作。它先渲染首屏，随后在 WebKit 空闲时挂载剩余内容。连续切换时，这些工作可能与下一篇的读取、布局或搜索重叠。Git、搜索、附件和 Agent 已经有独立的 Go 实现，本次保留这些服务，验证改变桌面界面、文档渲染和进程通信后，用户等待的时间、CPU、内存和包体积怎样变化。

实验分支 `experiment/nsh-native-editor` 的默认桌面入口是 [nsh/App.tsx](../nsh/App.tsx)。基线为 [Iris 6aeabb5](https://github.com/elricym/iris/commit/6aeabb51a14065025997399a0c43942fab23dbba) 的 MyGo 0.10.0 版本。实验不发布版本、不替换现有安装，正式版发布流水线继续使用 MyGo。

## 当前版本

本分支继续开发原生编辑器。见[编辑器说明、快捷键和验证边界](native-editor.md)。下列性能表和早期截图是原生实验初版的记录，本次编辑器变更未重新测量整套性能。

## 初版结论与数据

建议先让经常阅读和切换长 Markdown 的用户试用。NSH 在这台机器上启动更快，长文档切换、CPU 和物理内存占用改善明显。普通大文本的切换差距小。万文件目录往返和单独的大文件读取仍慢一些，应用包也更大。建议保留独立试用分支，在真实账号、输入法和解锁屏幕的测试通过后再决定是否替换正式版。

在 Apple M4 Pro、48 GiB、macOS 27.2.1、接电环境下，于 2026-12-29 运行 `bun run bench:nsh 5 isolated`。两边各启动 24 次，分四轮交替测试。每种切换、修改、保存和服务往返各计时 20 次。表中时间单位为毫秒，使用最近秩法。详见[场景和口径](../benchmarks/nsh/README.md)与[汇总 CSV](../benchmarks/nsh/apple-m4-pro.csv)。

| 场景 | MyGo P50 / P95 | NSH P50 / P95 | P50 变化 |
| --- | ---: | ---: | ---: |
| 进程启动至前后端就绪 | 347.4 / 355.8 | 96.7 / 104.8 | −72% |
| 10 KiB Markdown 切换 | 41 / 43 | 11.9 / 12.7 | −71% |
| 100 KiB Markdown 切换 | 138 / 150 | 14.6 / 15.4 | −89% |
| 1 MiB Markdown 切换 | 598 / 617 | 54.9 / 56.5 | −91% |
| 10 KiB 纯文本切换 | 24 / 28 | 14.1 / 14.9 | −41% |
| 1 MiB 纯文本切换 | 29 / 32 | 26.9 / 31.8 | −7% |
| 1 MiB 纯文本插入一个字符后强制保存 | 5 / 6 | 2.3 / 2.6 | −55% |
| 10,000 个文件的目录树往返 | 11 / 12 | 16.3 / 17.4 | +49% |
| 同一目录的搜索往返 | 22 / 23 | 23.2 / 25.1 | +6% |
| 单独读取 1 MiB Markdown | 4 / 4 | 5.3 / 5.5 | +32% |

**切换的终点是目标正文首次有效布局。** MyGo 检测已挂载的首行 DOM 并读取高度，NSH 使用首个原生正文控件的布局通知。系统当时锁屏，ScreenCaptureKit 无法取帧，两次动画回调也没有完整配对，因此不报告物理上屏延时、滚动帧率或全文完成时间。两侧均采用各自的生产分段策略。测量反映整套实现的区别，其中也含协议、虚拟化和业务时序的影响。

- 启动包含创建新进程、加载界面和通过服务写入就绪标记。没有清空系统缓存。首次启动分别约 884 ms 和 665 ms，明显慢于后续启动。
- 1 MiB Markdown 场景的进程组物理占用快照中位数为 MyGo **1,600 MiB**、NSH **107 MiB**。按组计算的每次切换 CPU 时间中位数约为 1,497 ms 和 70 ms。两者各有四组，包含 MyGo 新增的三个 WebKit 进程，或 NSH 的 Go 子进程。快照取自一连串切换之后，不能据此推断单篇文档大小、内存峰值或长期使用的增长率。
- 输入使用编辑器命令，计到应用收到内容变更。1 MiB 文本两版中位数为 1 ms 和 1.25 ms。WebKit 计时约为毫秒级，不足以对这个差值下结论。保存另行计时，每轮都在计时结束后读回核对。
- 初版把完整文本写入管道，1 MiB 小改动的保存中位数约 7.3 ms。改为传递字节范围和替换文本后，Go 仍校验原文件并写入完整的新文件，复测约 2.3 ms。整行与分块接收的万文件列表试验都约 16 ms，保留能处理大响应的分块方案。
- 原版应用约 **21.2 MiB**。默认 NSH 包约 **49.4 MiB**，其中约 10.7 MiB 是 Go 服务。Cargo LTO 版本约 **42.3 MiB**，本机首次编译该运行时花费 167 秒。上表测量的是默认 NSH 构建。两份 NSH 包共用同一个实验版应用标识，选择一份运行即可。

## 原生界面

以下均为 NSH 的 macOS AppKit 测试宿主在示例仓库中的进程内截图。

![NSH 阅读、文件树和大纲](nsh/reading.png)

![NSH 独立草稿和并排实时预览](nsh/edit.png)

## 运行

在 Apple Silicon Mac 上使用 macOS 14 或更高版本、Go 1.27.3、系统 Git、Bun 和 Xcode 命令行工具。

```sh
bun install --frozen-lockfile
bun run build:app
open "build/nsh/Iris NSH.app"
```

首次运行会检查 [NSH 0.11.1](https://github.com/longbridge/nsh/releases/tag/v0.11.1)。如果本机没有对应 CLI，构建脚本将官方对应架构的发行包下载到 `build/tools`，按固定 SHA-256 校验。CLI 首次检查和打包可能额外下载 TypeScript 和链接器。构建结果为本机 ad hoc 签名，未经公证。双击打开时无需 Go、Bun、NSH 或本地开发服务器。进行版本控制和调用 Agent 时仍需相应命令行工具。

| 命令 | 用途 |
| --- | --- |
| `bun run dev` | 用 AppKit 开发宿主启动，TSX 热更新。改动 Go 代码后重启 |
| `bun run check:nsh` | 生成 NSH 类型并用 TypeScript 检查原生端 |
| `bun run test:nsh` | 使用临时 HOME、真实 AppKit 和 Go 服务运行本地测试 |
| `bun run build:nsh:arm64` | 在 Mac 上生成 `build/nsh-arm64/Iris NSH.app`，验证主程序和 Go 服务的 arm64 架构与应用签名。Intel 主机使用完整的预编译 arm64 运行时 |
| `bun run build:nsh:lto` | 让 Cargo 编译使用到的运行时代码，生成 `build/nsh-lto/Iris NSH.app`。需要 Rust 1.97+。若 CLI 输出回退到预编译运行时，请检查 Rust 构建日志 |
| `bun run build:mygo:app` | 生成原有 `build/darwin-arm64/Iris.app` |
| `bun run bench:nsh` | 在临时目录重新构建两版，输出 HTML、CSV 和原始 JSONL |

**第一次试用建议从「体验示例库」进入。** 主分支编辑会真实修改所选 Git 仓库的本地文件。草稿是独立的 Git 工作树，提交、推送、删除和 Agent 合并均由用户选择。直接让 AI 写主分支前会再次确认。非 Git 文件夹和外部工作树的普通文档保持只读。

## 技术选择

[上游 v0.11.1 的 macOS 说明](https://github.com/longbridge/nsh/blob/v0.11.1/website/docs/macos.md)描述了 AppKit、Core Animation 和 CoreText 渲染。NSH 的 TSX 在 QuickJS 中运行，使用 signal 和原生视图。React 的 DOM 节点、浏览器选择区、CSS 和 CodeMirror 插件都依赖 Web 环境。因此本分支重写窗口、阅读、编辑和交互层。文件树展开、多选、侧栏避让、字体偏好、书签、注释锚点、CSV 和大纲等纯 TypeScript 模型继续共用。

- **窗口和桌面事件**由 [NSH 入口](../nsh/main.tsx) 和 [菜单](../nsh/menu.ts) 管理。使用 Window、Application、FileDialog、Clipboard 和文件拖放。桌面包 ID 为 `com.iris.nsh.experiment`，以 Alternate 身份响应系统打开文件，不接管默认应用。实验版禁用正式版更新与重新启动安装，避免跨包替换。
- **正文**由 [TextView](https://github.com/longbridge/nsh/blob/v0.11.1/website/elements/text-view.md)、[Editor](https://github.com/longbridge/nsh/blob/v0.11.1/website/elements/editor.md)、List、DataTable、DiffView 和原生图片、视频组件处理。长 Markdown 按空行分段，只挂载视口附近的段落。围栏代码保持完整，带引用定义的文档交由同一解析器整体处理。双向链接走 Markdown 扩展，行内代码和围栏中的同形文字保留原样。HTML 和 PDF 文件预览单独使用禁用脚本的 WebView，限定到本次资源服务器的 origin。预览没有业务桥接。
- **业务服务**由 [host_nsh.go](../host_nsh.go) 提供。`CGO_ENABLED=0 go build -tags nsh` 生成包内 Go 可执行文件。应用通过 [NSH 的子进程 API](https://github.com/longbridge/nsh/blob/v0.11.1/website/modules/standard-modules.md#processes) 启动 `asset:/iris-service`。服务调用、取消、日志和同步事件走独占的标准输入输出管道。没有为业务 API 开设本地 HTTP 服务。原有按需启动的附件服务器和 OAuth 回调继续使用回环地址。
- **通信**按允许列表分派调用。请求 ID 匹配乱序响应，带 Go context 的查询支持取消。子进程提前结束时拒绝在途请求。避免 8 MiB 单行接收限制，按 UTF-8 数据块拼接响应，写入时处理 1 MiB 的待发送限额。开发宿主无法执行 HTTP 提供的二进制资源，因此仅在临时开发配置中增加本机 Go 服务的绝对路径。
- **写入**串行处理每份文档的保存。切换工作区、关闭窗口、提交、运行 Agent 和退出时先等待保存。对于大文件，前端找出不变的前后缀，只发送中间的替换文本和 UTF-8 字节范围。Go 比较磁盘版本和编辑基线，遇到冲突保留编辑内容供复制或另存。成功时通过同目录临时文件和 rename 替换，保留 POSIX 权限位。此保护不提供跨进程事务锁。
- **个人数据**方面，最近仓库、草稿目录、示例库和批注放在 `~/.iris-nsh`。书签、展开偏好、阅读位置和设置使用 NSH Storage。未自动迁移原版 WebView 的 localStorage。Notion、Google Drive 和 CLI 默认关闭，开启后沿用原有用户凭据及外部缓存。两个应用管理同一账号的挂载时，缓存变更和断开操作会同时影响正式版。

## 功能与验证边界

| 工作流 | 实现与已做的验证 |
| --- | --- |
| 打开与恢复 | 用两个不同的临时 Git 仓库测试了打包应用的命令行启动和运行中 macOS 打开事件，核对了最近项目记录。原生测试还覆盖文件拖入和示例库 |
| 阅读与编辑 | 实测读写后立刻切文档、分屏、双向链接、目录连贯阅读、长文查找、批注、选中行历史、文内图片、CSV 和静态 HTML。含中文、emoji、CRLF 的约 304 KB 样本在插入测试标记后逐字节校验 |
| 工作树和版本 | 实测新建和切换草稿、返回主分支、草稿总览、当前文件和仓库历史、工作区补丁。真实远程 PR、推送、合并和清理未在用户仓库上执行 |
| Agent 与收件箱 | 本地测试替身通过真实进程和管道写入隔离草稿、输出日志、被停止，收件箱在没有计划文件时保留原始材料。未将测试文档发送至模型 |
| 数据源 | 接入授权、挂载、同步、读取、搜索和导入。沿用 Go 提供方和导入器的单元测试。没有进行真实 Notion / Google Drive 账号授权 |
| 可用性 | 原生测试覆盖宽窄窗口、侧栏避让、标签切换、键盘搜索、浅色深色、中英文和弹窗退出。锁屏时 AppKit 截图来自进程内绘制，不能证明 WindowServer 已显示 |
| 差异 | 原生编辑器现有行内装饰、源码和可选并排预览，详见[编辑器说明](native-editor.md)。桌面拖放仍有差异。单文档文本上限 8 MiB，连续阅读每篇文本上限 1 MiB。媒体编解码器、完整输入法、辅助技术、带复杂 HTML 的预览仍需人工验证 |

性能对比和交付包面向 Apple Silicon。GitHub 的 arm64 队列连续三次在分配机器前取消，故 PR 改在 Intel Mac 上运行 AppKit 测试，同时交叉打包和验签 arm64 双可执行文件。本机另外通过 Rosetta 验证 x86_64 测试宿主，未将转译数据混入性能对比。iOS、Android、Windows、Linux 和 NSH 的 Web 目标未验证。
