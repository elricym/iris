# Iris 桌面 A/B 实验

在 Apple Silicon Mac 上使用 `bun install --frozen-lockfile` 安装依赖。还需要 Go 1.27.3 或更新版本、Xcode 命令行工具、系统 git、Python 3.9+ 和本地存在的基线提交 `6aeabb51a14065025997399a0c43942fab23dbba`。浅克隆先取回此提交。应用和测试各自使用临时 HOME，测试只向生成的 Git 样本及结果目录写入数据。测试会短暂显示应用窗口。不要同时运行其他基准或启动新的 WebKit 应用。

```sh
# 各场景启动不同进程，做四轮，每轮各 5 个计时样本。
bun run bench:nsh
# 同一进程连续切换，做四轮，每轮各 10 个计时样本。
bun run bench:nsh 10 stress
# 每组只采集一个样本，检查流程。
bun run bench:nsh 1
```

结果在 `benchmarks/out/nsh-*/`，入口是 `report.html`。同一目录的 `machine.json`、`experiment.json` 记录环境和参数，`results.jsonl` 和 `summary.csv` 记录原始样本和分位数。用 `python3 benchmarks/nsh/report.py <结果目录>` 可离线重建报告。结果目录还含本次构建的副本、启动日志和临时工作区，应保留到验收结束。没有发送文档、统计量或截图的代码。

## 测量方法

- `prepare.ts` 用 `git archive` 提取 MyGo 基线，复制当前分支 NSH 前端和 Go 可执行文件，分别构建本机签名的发布模式应用。两侧只在这些临时目录注入驱动和计时回调，普通应用不含测试入口。插桩位置匹配不到时构建会失败。
- 文件取自同一份 [Iris 样本生成器](../generate.ts)。小目录有 100 个文件加 10 个交替样本和 2 个编辑副本。大目录有 10,000 个文件。Markdown 的两份副本只改变首行标记。文本每行由重复单词组成，1 MiB 约有 28,340 行。Git 样本没有远端。
- 每组先交替打开 A、B、A、B 预热，再计时。每次首次布局后留出 240 ms。默认每个文档场景一个进程，另起进程测 RPC。连续模式在同一进程里按文本、Markdown、RPC 的顺序执行。两种顺序轮换测试，每次进程都用新的配置目录。系统文件缓存保留。
- `launch.ready` 从外部启动进程到 UI 初始化、Go 服务能写入就绪标记，包含约 1 ms 的轮询误差。覆盖首个启动和重复启动。欢迎页内存在就绪后约 500 ms 采样。
- `switch.layout` 从调用实际单文件切换函数开始。MyGo 在 DOM 中确认目标标题或首行和非零高度，使用 MutationObserver 覆盖延后挂载的 CodeMirror。NSH 在目标 Editor / 首屏 TextView 的 onLayout 检查源文标记和非零高度。两个回调所处的平台阶段不同，适合比较应用响应，不宜把差值归给某个框架内部函数。MyGo 超过 256 KiB 的 Markdown 先处理前 64 KiB，NSH 的长文档按块进入虚拟列表。这项不等待全部文档、语法高亮完成、屏幕合成或显示器刷新。
- `switch.twoFrames` 是两次动画帧回调的补充观测。回调可能因遮挡或锁屏而暂停。缺项只留在原始数据，报告仅比较成对完整组。实际正文可见时间另需屏幕录制权限和解锁屏幕。
- `editor.change` 使用 CodeMirror dispatch 和 NSH EditorRef.insert 在文本开头插入字符，终点为收到变更且已提交给应用缓冲。它不含键盘事件、输入法和重绘。每次等待 55 ms 后强制保存，`editor.flush` 计到写操作返回。每次另行读取磁盘文件，核对内容，校验时间不计入。WebKit 计时精度可低至 1 ms，毫秒内的差异不宜排名。
- `rpc.*` 测双方相同的服务方法 ListFiles、ReadFile 和 SearchAll。正常 NSH 打开文件走组合方法 ReadDocument，保存会检查文件版本并执行同目录替换。
- `measure.py` 用 Darwin proc_pid_rusage 读取物理内存、RSS 和用户态加内核态 CPU 时间。MyGo 统计应用与新增的 WebContent、Networking、GPU 服务进程，NSH 统计应用及其唯一的 iris-service 子进程。WebKit 进程数不唯一或中途切换会中止。未计短命 Git 进程。物理占用反映该场景结束约 500 ms 后的快照，不能代表峰值。RSS 求和会重复计算共享页。CPU 时间从预热后到这一批计时切换结束，包含等待期间的异步工作，除以次数得到每次切换的平均 CPU 时间。
- 分位数使用最近秩。少于 20 个样本时 HTML 只显示 P50。连续场景会计入上一个文档的延后工作，适合定位卡顿和资源积累。独立场景更适合判断单项成本。
