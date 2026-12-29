# macOS 桌面性能采集

从仓库根目录运行。需要 macOS 14+、Swift 工具链、Python 3 和屏幕录制权限。先运行 `bun run bench:desktop --check`。系统设置中的「屏幕与系统音频录制」控制取帧，「辅助功能」控制模拟输入。两种测试都不保存截图。

## 自动对比系统打开文件到正文可见

```bash
bun run build:mygo:app
bash benchmarks/desktop/reopen.sh "$PWD/build/darwin-arm64/Iris.app" /Applications/Zed.app
# 使用上一步最后打印的 JSONL 路径
bun run bench:compare benchmarks/out/reopen.XXXXXXXX/open.jsonl
```

传入两个本地发行包的绝对路径。运行期间会反复激活测试窗口，约需 2 分钟。请保持屏幕解锁，主屏可用区域足够放下 1280×820 窗口，勿同时运行第二组。只需屏幕录制权限。

脚本在 `benchmarks/out/reopen.*` 中复制两个应用，修改副本的 bundle ID 并本机临时签名。每个副本有独立 HOME。Zed 使用 `ZED_STATELESS=1` 及独立 `--user-data-dir` 避免复用已有进程。这个临时配置启用 Markdown 预览和自动信任测试项目，关闭语言服务、自动更新和遥测。**仅在这些窗口中打开脚本生成的文件**。退出时脚本按可执行文件路径关闭测试副本、清空临时 Zed 设置。测试目录保留应用副本、生成的 Git 仓库和结果，可在退出后删除。

每个应用分别交替打开两份 10 KiB 文本、两份 1 MiB 文本、两份 100 KiB Markdown。每组预热 A→B→A 后再交替 20 次。可在命令前加 `IRIS_BENCH_RUNS=1` 快速验证流程。Markdown 开头的 `[ALPHA](#local) [ALPHA](#local)` 在预览中才会呈现为连续的 ALPHA ALPHA。另一份使用 BRAVO。后续内容包含大量标题、强调和行内代码。

- 起点为 `NSWorkspace.open` 调用前的主机时钟，包含 macOS 文件分发、应用处理及渲染。两个应用都已运行，文档已访问过。缓存策略会影响结果。
- ScreenCaptureKit 仅订阅独立测试窗口，以最高 120 Hz 请求帧。Vision 在采集后识别帧左上部的连续目标词，使用首张命中帧的 WindowServer `displayTime`。前一帧基线必须仅含旧标记。未命中则中止，本次残缺 JSONL 不参与比较。
- 结果反映正文出现在窗口画面的时间。它不能代表冷启动、物理显示延迟、可交互时间或全文渲染完成。实际帧间隔和 OCR 漏检可能抬高结果。检查原始 JSONL 的 `window` 字段，确保尺寸一致。

## 手动定位点击、输入、滚动

这组还需要模拟输入权限。`bun run bench:desktop --self-test` 可在没有权限时检查像素和计时逻辑。先在常规版 Iris 或 Zed 中打开**可丢弃的副本**，用主屏左上角为原点的逻辑点确定坐标。以下坐标仅作示例。

```bash
bun run bench:desktop --app iris --action switch --fixture pair-10k \
  --at 105,145 --back 105,172 --roi 355,110,350,80 --count 20 > benchmarks/out/switch-iris.jsonl
bun run bench:zed --action type --fixture scratch \
  --roi 120,140,140,36 --pixels 25 --count 10 > benchmarks/out/type-zed.jsonl
```

5 秒内切回目标窗口。每次输入前检查前台 bundle ID 和区域是否在同一无遮挡窗口。切换到其他应用可中止。输入仅发送至该进程。

| 操作 | 准备 |
| --- | --- |
| open | `--at x,y` 指向文件树行。单次运行 |
| switch | `--at` 与 `--back` 指向两行，初始选中后者 |
| type | 先聚焦空白可编辑行。每次输入 W，可能自动保存 |
| scroll | `--at` 指向滚动区，预留足够下滚空间。每次下滚 360 像素 |

`--roi x,y,width,height` 只框住会变化的正文，避开光标、按钮、动画、加载提示。只在主屏上使用。每个逻辑点采样一个像素。任一 RGB 通道变化至少 32 即算变化，达到 `--pixels` 个像素时记录该帧时间，默认输入 40，其他 150。超时 3 秒中止。两端尽量保持区域大小和阈值一致。该场景只验证首个视觉变化，和自动对比的 OCR 正文可见时间分列。
