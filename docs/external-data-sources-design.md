# Iris 外部数据源共创技术方案（Notion 优先，面向 Gemini Notebook 扩展）

> **状态**：设计草案（RFC）
> **分支**：`external_data_sources_notebook`
> **适用范围**：Iris 桌面端（纯 Go 零 CGO + MyGo + React 19 + TypeScript）

---

## 1. 背景与目标

越来越多团队和个人把知识库、产品方案、调研文档放进 Git 仓库，以便与本地 AI Agent（`claude` / `codex` / `agy` / `gemini`）深度协作。但对于已经长期在 **Notion**（以及 **Google Gemini Notebook**）中积累了大量知识的用户，迁移到「Git Repo + AI Agent」工作流存在两道明显门槛：

1. **历史资产割裂**：旧知识都在 Notion 里，一次性全库导出既臃肿又会失去上下文，用户真正需要的是**按当前项目需要，检索并把相关页面或整棵子树锁定进 Repo**，让本地 Agent 和 `[[双链]]` 立刻可用。
2. **输出与协作焦虑**：用户担心把文档迁进本地 Git 后，原本在 Notion 里看文档、发给同事、挂团队看板的习惯被打断。用户需要**把 Repo 的正式版（`main`）导出/同步回 Notion，让 Notion 成为一个可信赖的 Destination**。

### 设计目标

- **平滑共创闭环**：建立「**上游检索锁定进草稿 → Repo + AI Agent 迭代合入 `main` → `main` 终版增量发布到 Destination**」的统一工作流。
- **子树级一等支持**：支持将 Notion 一整棵页面子树递归锁定到 Repo 目录，也支持把 Repo `main` 中的目录子树增量同步到 Notion。
- **真正无服务器（Serverless / Local-first）**：延续 Iris「无自有后端、零数据中转、纯 Go 零 CGO」的架构原则，做到**一键浏览器登录 Notion**，同时保留 Token 兜底方案。
- **面向多数据源扩展**：首期聚焦 **Notion** 打磨完整闭环，底层抽象清晰承接下一阶段的 **Google Gemini Notebook** 等外部数据源。

### 非目标（Non-goals）

- **不做实时后台双向镜像同步**：不把 Git 仓库变成 Notion 的无脑双向镜像，避免冲突失控和 Git 历史被同步机器人污染。
- **不把草稿半成品推送到外部**：外部 Destination 只面向 `main`（正式版），隔离 Worktree 草稿绝不自动外泄。
- **v1 不支持 Notion Database 复杂属性双向写回**：避免破坏公式（Formula）、关联（Relation）与视图配置。

---

## 2. 核心共创模型（Mental Model）

本方案完全复用 Iris 现有的核心原语——**正式版（`main`）+ 独立草稿（Git Worktree）+ Diff 审阅 + AI 语义合并**：

```mermaid
flowchart LR
    subgraph Upstream["上游：既有知识库（Notion / 未来 Notebook）"]
        Search["🔍 在 Iris 内检索 & 子树预览"]
    end

    subgraph Core["中枢：Iris + 本地 Git Repo"]
        direction TB
        Pin["📌 锁定子树进草稿（Worktree）<br/>Markdown 落盘 + 图片本地化 + .iris/sources.json"]
        Collab["✏️ 草稿迭代 + AI Agent 共创<br/>Diff 审阅 / 语义合并"]
        Main["📖 正式版（main）<br/>版本化真相源"]
        Pin --> Collab --> Main
    end

    subgraph Downstream["下游：Destination（Notion / 未来 Notebook）"]
        PubNotion["🚀 从 main 增量发布/更新回 Notion 子树"]
        PubNotebook["🎧 后续：从 main 推送专题到 Gemini Notebook"]
    end

    Search -- "按需选中页面/子树" --> Pin
    Main -- "基于 git diff 显式同步" --> PubNotion
    Main -. "Phase 2" .-> PubNotebook
    PubNotion -. "检测到远端改动：拉入新草稿合并" .-> Collab
```

### 明确主从方向：两种绑定角色

每条外部绑定在 `.iris/sources.json` 中显式声明角色，避免“两边谁是真相源”的模糊状态：

| 绑定模式 (`mode`) | 真相源（Source of Truth） | 核心场景 | 更新方式 |
| --- | --- | --- | --- |
| **`pin`（引用锁定）** | 外部（Notion） | 将历史知识库/团队规范子树锁进当前 Repo，供本地阅读与 AI Agent 引用 | 手动点「检查更新」→ 仅将远端变化拉入**独立草稿 Worktree** → 看 Diff / AI 合并 |
| **`publish`（发布目标）** | 本地 Repo `main` | 在 Iris 中与 AI 共创完成并合并至 `main` 后，把子树发布/更新到 Notion 展示与分享 | 基于 `git diff <lastSyncedCommit>..HEAD` 计算增量 → 冲突预检 → 显式推送 |

> **角色可显式切换**：用户可以先用 `pin` 把旧 Notion 子树拉进 Repo 试水，决定彻底把写作主战场迁入 Iris 后，一键将该绑定切换为 `publish`（保持原有 `pageId` 映射，直接回写原 Notion 页面树，不产生重复页面）。

---

## 3. 无服务器认证与传输层架构

### 3.1 为什么可以做到真正「零服务器 + 一键登录」？

传统的 Notion Public OAuth（`api.notion.com/v1/oauth/token`）属于机密客户端流程，强制要求携带 `client_secret`。由于 Iris 是开源本地桌面应用，不能将 `client_secret` 硬编码进二进制文件，走传统 Public OAuth 必须架设至少一个 OAuth Proxy 服务器。

而 **Notion 官方托管 MCP 服务（`https://mcp.notion.com/mcp`）** 原生支持 **OAuth 2.1 + PKCE (`S256`) + 动态客户端注册（DCR, RFC 7591）+ 本机 Loopback 回调**。实际探测其公开元数据端点已确认关键能力如下：

- `GET https://mcp.notion.com/.well-known/oauth-protected-resource`
  - `authorization_servers`: `["https://mcp.notion.com"]`
- `GET https://mcp.notion.com/.well-known/oauth-authorization-server`
  - `authorization_endpoint`: `https://mcp.notion.com/authorize`
  - `token_endpoint`: `https://mcp.notion.com/token`
  - `registration_endpoint`: `https://mcp.notion.com/register`
  - `revocation_endpoint`: `https://mcp.notion.com/token`
  - `token_endpoint_auth_methods_supported`: 包含 **`"none"`**（公开原生客户端，无需 `client_secret`）
  - `code_challenge_methods_supported`: `["S256"]`
  - `grant_types_supported`: `["authorization_code", "refresh_token", ...]`

**关键工程结论**：MCP 本质上是带标准化 OAuth 的 JSON-RPC 2.0 HTTP 协议，**并不需要经过 LLM**。Iris 的 Go 后端直接作为一个确定性的 MCP Client 调用 Notion 工具，即可同时获得：
1. **100% 零自有服务器**的一键浏览器登录（授权整个有权限的 Workspace，无需逐页手动添加 Connection）；
2. **秒级确定性响应、零 LLM Token 消耗**；
3. **语义 + 关键词搜索**（`notion-search` 能力显著强于传统 REST `/v1/search`）；
4. **原生 Notion-flavored Markdown 读写与文件上传**（`notion-fetch`、`notion-create-pages`、`notion-update-page`、`notion-create-file-upload`）。

### 3.2 认证流程时序

```mermaid
sequenceDiagram
    actor User as 用户
    participant UI as Iris 前端 (React)
    participant Go as Iris Go 后端 (mcpclient)
    participant Browser as 系统浏览器
    participant Notion as mcp.notion.com

    User->>UI: 点击「连接 Notion」
    UI->>Go: AppService.ConnectSource("notion", "mcp-oauth")
    Go->>Notion: GET /.well-known/oauth-protected-resource & authorization-server
    Go->>Go: 启动临时 loopback 监听 127.0.0.1:{port}/callback
    Go->>Notion: POST /register (DCR, token_endpoint_auth_method="none", redirect_uri)
    Notion-->>Go: 返回本机动态 client_id
    Go->>Go: 生成 PKCE code_verifier / code_challenge(S256) 与随机 state
    Go->>Browser: openExternalURL(authorize_url + PKCE + state)
    User->>Browser: 登录 Notion 并确认授权 Workspace
    Browser->>Go: 重定向至 http://127.0.0.1:{port}/callback?code=...&state=...
    Go->>Go: 校验 state，关闭临时监听并展示「已连接，可返回 Iris」页面
    Go->>Notion: POST /token (grant_type=authorization_code + code_verifier)
    Notion-->>Go: access_token + refresh_token + expires_in
    Go->>Go: 写入 macOS Keychain（零 CGO）
    Go-->>UI: 返回连接状态与 Workspace 信息
```

### 3.3 双通道驱动与零 CGO 凭证存储

为兼顾普通用户的零门槛体验和企业受限环境（如 Notion Enterprise 管理员禁用了第三方 MCP），Notion Provider 内部采用**双 Driver 架构**，对外暴露同一套接口：

| 维度 | 主 Driver：`mcp-oauth`（默认） | 兜底 Driver：`rest-token`（高级设置） |
| --- | --- | --- |
| 端点 | `https://mcp.notion.com/mcp` (Streamable HTTP) | `https://api.notion.com/v1` (`Notion-Version: 2026-12-01` + `markdown_version: "v2"`) |
| 认证 | OAuth 2.1 + PKCE + DCR，无服务器一键登录 | 用户手动粘贴 Notion Internal Integration Token (`ntn_...`) |
| 权限范围 | 一次授权覆盖用户有权限的页面 | 需用户在 Notion 页面菜单中手动为根页面添加 Integration Connection |
| 适用场景 | 绝大多数个人 / 团队用户（推荐） | 企业禁用 MCP、或需要严格隔离只授权单个子树时 |

**零 CGO 凭证存储设计**（严格遵守 `go.mod` 纯 Go 零 CGO 约束）：
- **macOS 首选**：通过 `/usr/bin/security` CLI 读写登录钥匙串（`service: "iris.datasource.<provider>"`，`account: "<profile-id>"`），避免引入 CGO 依赖。
- **降级兜底 / 测试环境**：落盘至 `~/.iris/credentials.json`（目录权限 `0700`，文件权限 `0600`，原子写入），绝不写入任何 Git 仓库目录。
- **断开连接**：优先调用 `revocation_endpoint` 撤销远端 Token，再删除本地钥匙串条目。

---

## 4. 子树映射与内容保真规范

### 4.1 Notion 页面树 ↔ Repo 文件树映射规则

Notion 中任意页面既可以包含正文，也可以包含子页面；文件系统中目录无法直接存放正文。采用 Git / Markdown 生态最直观的约定：

```text
Notion 子树                           Repo 目标目录（示例：docs/product/）
──────────────────────────────       ─────────────────────────────────────────
📄 产品设计总纲（有正文 + 子页）    ↔  docs/product/index.md
  ├── 📄 背景调研（叶子页）         ↔  docs/product/背景调研.md
  └── 📄 需求规格（有正文 + 子页）  ↔  docs/product/需求规格/index.md
        └── 📄 交互细节（叶子页）   ↔  docs/product/需求规格/交互细节.md
                                      docs/product/_assets/<page-short-id>/img-01.png
```

关键约定：
1. **以 `pageId`（规范化 32 位无连字符 UUID）为唯一身份，而非文件路径**：
   - 文件重命名、标题修改、或叶子页新增子页（`foo.md` → `foo/index.md`）时，通过 `pageId` 关联已有节点，Git 视为移动/修改而非删除重建，Notion 端保持原页面 URL 与评论历史不丢失。
   - 若某已有 Repo 目录使用 `README.md` 作为目录首页，发布映射时优先识别 `index.md`，其次兼容 `README.md`，并在 Manifest 中固定记录，不做强制改名。
2. **文件名清洗与去重**：
   - 沿用 `internal/workspace/ingest.go` 中的 `sanitizeFileName` 与 `uniquePath` 策略：替换 `/ \ : * ? " < > |` 等非法字符、剔除前导点、长度截断（如 80 runes），同目录同名页面自动追加 ` (2)`（映射仍绑定各自 `pageId`）。
   - 严格校验所有落盘路径不越出 worktree 根目录，且禁止写入 `.git`、`.iris`、`.iris-inbox`。
3. **标题来源约定**：
   - 拉取时默认把 Notion 页面标题写入文档首个 `# <Title>`（或 YAML frontmatter `title` 字段，若正文首行已是同级 H1 则不重复插入）。
   - 发布时优先取 YAML frontmatter 的 `title`，其次取首个一级标题 `# ...`，最后退回文件名（去 `.md`）。

### 4.2 图片与附件处理

- **拉取（Notion → Repo）**：
  - Notion 返回的文件/图片 URL 为短期有效的签名链接（通常几分钟至 1 小时过期）。
  - 拉取页面时，解析 Markdown 中的 Notion 托管图片/文件链接，并发下载（限并发 4，单文件上限 20 MiB）至当前绑定根目录下的 `_assets/<page-short-id>/<sha256-prefix8>.<ext>`，并将 Markdown 内引用重写为相对路径。
  - 外链图片（非 Notion 临时签名域名的稳定 HTTPS URL）保持原样，不重复下载。
- **发布（Repo `main` → Notion）**：
  - 解析待发布 Markdown 中的本地相对路径图片（校验路径不越出仓库根目录）。
  - 计算本地文件 SHA256，与 Manifest 中 `assetHashes` 比对：未改动且远端仍有效的跳过重复上传；新增或变更的图片通过 `notion-create-file-upload`（MCP）或 `/v1/file_uploads`（REST）上传并替换为 Notion 返回的 Markdown 引用。

### 4.3 子树内部链接双向重写

- 拉取完整个子树并建立 `pageId → localPath` 索引后，执行一次二次遍历：将正文里指向子树内其他页面的 Notion URL（`https://www.notion.so/...-<pageId>` 或 `<mention-page url="...">`）重写为本地相对路径 Markdown 链接（如 `[需求规格](./需求规格/index.md)`），使其在 Iris 阅读器与编辑器中直接可点击跳转。
- 发布回 Notion 时执行逆向重写：识别指向同子树内已映射 `.md` 的相对路径链接和 `[[双链]]`，还原为目标 `pageId` 对应的 Notion 页面链接。

### 4.4 Database 与特殊语法的 v1 边界

- **Notion-flavored Markdown 规范化**：保留标准 CommonMark + GFM 表格 + 任务列表 + LaTeX 公式（Iris 现有 `MarkdownReader` 与 `MarkdownEditor` 均支持）；对 Notion 独有扩展标签（如 `<callout>`、`<columns>`、`<span>` 颜色标记）在拉取时按需降级为可读 Markdown（如 Callout → GitHub Alert `> [!NOTE]`），并在元数据备注提示，避免原始 XML 污染阅读体验。
- **子树中的 Database（`child_database`）**：
  - 拉取时默认生成一个只读 Markdown 索引文件（`<db-title>.md`，顶部标注来源链接 + 表格列出条目），用户可在子树预览弹窗中显式勾选「展开拉取数据库条目页面（只读）」。
  - 发布时跳过标记为 `readonly: true` 的数据库快照节点，防止误覆盖 Notion 端数据库结构。

---

## 5. 数据模型与持久化

### 5.1 仓库内清单：`.iris/sources.json`

绑定关系随 Git 仓库一起版本化，使得团队成员共享同一份外部映射，且本地 AI Agent 也能直接读取 `.iris/sources.json` 了解文档来源与归属。**该文件严禁包含任何 Token、Cookie 或账号密钥。**

```json
{
  "version": 1,
  "bindings": [
    {
      "id": "src_01jfn8k2x9",
      "provider": "notion",
      "mode": "pin",
      "workspaceName": "Acme Product",
      "rootLocalPath": "docs/product",
      "rootRemoteId": "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d",
      "rootRemoteUrl": "https://www.notion.so/1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d",
      "rootTitle": "产品设计总纲",
      "includeSubtree": true,
      "maxDepth": 6,
      "excludedRemoteIds": [],
      "lastSyncedAt": "2026-12-21T01:40:00Z",
      "lastSyncedCommit": "0cfc83a91c2b...",
      "nodes": {
        "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d": {
          "localPath": "docs/product/index.md",
          "parentRemoteId": "",
          "title": "产品设计总纲",
          "kind": "page",
          "isFolder": true,
          "readonly": false,
          "remoteEditedAt": "2026-12-20T16:12:00Z",
          "localHash": "sha256:...",
          "remoteHash": "sha256:...",
          "assetHashes": {
            "docs/product/_assets/1a2b3c4d/a1b2c3d4.png": "sha256:..."
          }
        }
      }
    }
  ]
}
```

### 5.2 与现有 Iris 仓库机制的兼容调整

结合现有代码检查结果，需要做两处极小且干净的适配：
1. `internal/workspace/search.go`（L74）和 `internal/workspace/workspace.go`（L1378）已默认跳过 `.` 开头的目录，因此 `.iris/sources.json` 不会污染 `⌘K` 全文搜索和双链索引。
2. `internal/workspace/ingest.go` 的 `cleanRel`（L364）目前保护了 `.git` 和 `.iris-inbox`，需补上 `.iris` 目录保护，防止收件整理 Agent 意外覆盖绑定清单。

---

## 6. 端到端核心工作流

### 6.1 流程 A：检索 Notion → 子树预览 → 锁定进草稿

1. **检索**：用户在 Iris 打开「外部数据源（Notion）」弹窗，输入关键词调用 `SourceSearch("notion", query)`，实时展示匹配页面列表（标题、所属路径/摘要、最后更新时间）。
2. **子树预览**：点击任一页面，调用 `SourceInspectTree("notion", pageId, maxDepth)`：
   - 递归发现其下所有子页面（默认上限：`maxDepth = 6`、`maxNodes = 150`，超出时截断提示并允许局部勾选）。
   - 前端展示可勾选的树形预览清单（默认全选，用户可取消不需要的分支或数据库）。
   - 用户确认落盘目录（默认 `sources/<sanitized-root-title>`，支持选择任意仓库子目录）。
3. **落盘进独立草稿**：点击「锁定到 Repo」调用 `SourcePinSubtree(...)`：
   - 复用 `wm.CreateTask(ctx, repoPath, "Notion 锁定："+rootTitle)` 创建隔离 Git Worktree（确保主分支零污染）。
   - 后台协程按令牌桶限流（Notion 约 `3 req/s`）拉取选中节点 Markdown、本地化图片、重写内部链接、写入 `.iris/sources.json`，同时通过 `source:progress` 事件流式推送进度（`已完成 12/28 页`、可取消）。
   - 完成后自动切换到该草稿，用户可在熟悉的 Diff / 文件树视图中检查结果，直接合入 `main` 或召唤右侧 AI Agent 补充索引/提炼摘要。

### 6.2 流程 B：锁定子树的增量更新（Notion → 草稿）

1. 用户在绑定管理面板或目录右键菜单点击「检查 Notion 更新」。
2. `SourceCheckUpdates(repoPath, bindingId)` 枚举远端当前子树结构与每个页面的 `last_edited_time`：
   - 对比 `.iris/sources.json` 计算出：`远端新增`、`远端修改`、`远端移动/改名`、`远端已归档/删除`。
3. 若存在差异，点击「拉取更新到草稿」：
   - 新建独立草稿 Worktree，仅拉取变化节点（远端归档/删除的页面默认在草稿中仅标记提示或按用户勾选移除，不静默丢弃本地已补充的笔记）。
   - 合并回 `main` 时，若本地与远端修改了同一段落，直接复用 Iris 现有的 **AI 结构化合并**（机械冲突自动处理，语义冲突给出两版对比等待确认）。

### 6.3 流程 C：从 `main` 发布 / 增量同步子树到 Notion（Destination）

1. **入口与前置检查**：
   - 仅允许在 `main` 上发起发布（在草稿视图中提示“请先合并到正式版后再同步到 Notion”）。
   - 若 `main` 存在未提交改动（`MainBranchStatus.Dirty`），明确提示用户先提交（复用 `CommitMain`），确保发布版本与 Git Commit 严格一一对应，便于追溯。
2. **精准变更计划（Publish Plan）**：
   - **首次发布**：扫描目标目录下所有 `.md` 文件及子目录，构建树形创建计划；用户通过 Notion 搜索器选定目标父页面（或挂载到已有绑定）。
   - **增量同步**：调用 `git diff --name-status -M <lastSyncedCommit>..HEAD -- <rootLocalPath>`，精确计算 `新增 / 修改 / 重命名 / 删除` 文件集合。
   - **远端冲突预检**：对所有即将被修改的 `pageId` 检查远端最新 `last_edited_time`；若晚于 Manifest 中记录的 `remoteEditedAt`，该条目在发布预览中标黄为 **「远端有未合入修改」**。
3. **预览确认与执行**：
   - 前端展示发布清单弹窗（如：`新增 2 页 · 更新 3 页 · 冲突 1 页 · 本地已删 1 页`）：
     - **冲突项**默认不自动覆盖，提供两个明确动作：「拉回草稿与 AI 合并」或「显式勾选以 `main` 覆盖」。
     - **本地已删项**默认「保留 Notion 原页（解除映射）」，需显式勾选才归档 Notion 页面，保护同事评论。
   - 确认后流式执行上传图片、创建/更新页面、重写内部链接，完成后更新 `.iris/sources.json` 中的 `lastSyncedCommit` 与各节点 `remoteEditedAt`（并提示或自动提交 Manifest 更新）。

---

## 7. 代码模块划分与接口设计

### 7.1 Go 后端包结构

保持与现有 `internal/gitcli`、`internal/workspace`、`internal/agent` 一致的简洁分层：

```text
internal/
├── mcpclient/                 # 通用零依赖 MCP Streamable HTTP + OAuth 2.1 客户端
│   ├── oauth.go               # Well-known 发现、DCR (RFC 7591)、PKCE (S256)、Loopback 回调、Token 刷新与撤销
│   ├── client.go              # Streamable HTTP (JSON-RPC 2.0) initialize / tools/list / tools/call + SSE 响应解析
│   └── client_test.go         # 基于 httptest 的全流程单测
└── datasource/                # 外部数据源领域层
    ├── provider.go            # Provider 统一接口、SearchResult / TreeNode / PageContent / PublishOps 类型
    ├── credentials.go         # 零 CGO 凭证存储（macOS security CLI + ~/.iris/credentials.json 0600 兜底）
    ├── manifest.go            # .iris/sources.json 读写、迁移校验、路径安全检查
    ├── subtree.go             # 子树映射规划（叶子↔目录升级、重命名追踪）、git diff 增量计算、冲突预检
    ├── assets.go              # 图片并发本地化下载、SHA256 去重上传缓存、Markdown 内部链接双向重写
    ├── manager.go             # 编排 Pin / CheckUpdate / Publish、限流与任务取消、流式进度回调
    └── notion/                # Notion Provider 实现
        ├── provider.go        # 统一封装 MCP Driver 与 REST Fallback Driver
        ├── mcp_driver.go      # 对接 mcp.notion.com/mcp 工具调用与结果解析
        ├── rest_driver.go     # 兜底对接 api.notion.com/v1（Markdown v2 + File Uploads）
        ├── markdown.go        # Notion-flavored Markdown 规范化与标题/链接提取
        └── notion_test.go     # 子树拉取、改名、冲突检测、图片缓存等单元测试
```

### 7.2 `Provider` 核心接口（同时面向 Notion 与未来 Gemini Notebook）

```go
type Provider interface {
    ID() string // "notion", "gemini-notebook", ...
    AuthStatus(ctx context.Context) (AuthInfo, error)
    Connect(ctx context.Context, opts ConnectOptions) (AuthInfo, error)
    Disconnect(ctx context.Context) error

    // 上游：检索、子树探测与内容拉取
    Search(ctx context.Context, query string, limit int) ([]RemoteItem, error)
    InspectTree(ctx context.Context, rootID string, opts TreeOptions) (RemoteTree, error)
    FetchPage(ctx context.Context, remoteID string) (RemotePage, error)

    // 下游：创建、更新与附件上传（对于只支持追加 Source 的 Provider 如 Notebook，可按能力声明 Capabilities）
    Capabilities() ProviderCapabilities
    CreatePage(ctx context.Context, parentID, title, markdown string) (RemotePageMeta, error)
    UpdatePage(ctx context.Context, remoteID, title, markdown string) (RemotePageMeta, error)
    UploadAsset(ctx context.Context, filename, mimeType string, data []byte) (UploadedAsset, error)
}
```

### 7.3 `AppService` 绑定与前端事件（`main.go` → `src/mygo.ts`）

在 `main.go` 新增事件 `SourceProgress = mygo.NewEvent[datasource.ProgressEvent]("source:progress")`，并在 `AppService` 暴露以下绑定方法（随后运行 `bun run generate` 生成强类型 `src/mygo.ts`）：

- **连接管理**：`GetSourceAuthStatus(provider)`、`ConnectSource(provider, mode, token)`、`DisconnectSource(provider)`、`CancelSourceAuth(provider)`
- **检索与预览**：`SearchRemoteSource(provider, query)`、`InspectRemoteTree(provider, rootID, maxDepth)`
- **绑定与同步**：
  - `ListSourceBindings(repoPath)`
  - `PinRemoteSubtree(repoPath, req)` → 返回新创建的 `TaskInfo`（草稿）及 `jobId`
  - `CheckSourceUpdates(repoPath, bindingId)` → 返回远端差异摘要
  - `PullSourceUpdates(repoPath, bindingId, selectedIds)` → 拉入新草稿 Worktree
  - `PreviewPublishSubtree(repoPath, req)` → 基于 `git diff` + 远端预检返回变更与冲突清单
  - `PublishSubtree(repoPath, req)` → 执行发布并返回结果摘要
  - `CancelSourceJob(jobId)`、`SwitchBindingMode(repoPath, bindingId, mode)`

### 7.4 前端集成点（克制融入现有界面）

遵循 `AGENTS.md` 中的 UI 规范（零 outline / 无外发光焦点环、使用边框/背景变化标记 `:focus-visible`、非阻塞流式进度、高危操作二次确认）：

1. **顶部栏入口**：在现有「收件整理」按钮旁（或集成到知识库顶栏工具组）增加轻量的「外部数据源」入口按钮，显示已绑定数量与待同步状态提示点。
2. **文件树上下文与徽标（`src/components/FileTree.tsx`）**：
   - 已绑定目录在文件树中展示极简图标标记（区分 `已锁定` / `已发布` / `有待发布更新`）。
   - 右键菜单扩展：对任意目录增加「发布到 Notion…」，对已绑定目录增加「检查 Notion 更新」「同步 `main` 到 Notion」「在 Notion 中打开」。
3. **弹窗组件（复用 `NativeDialog.tsx`）**：
   - `SourceConnectDialog`：Notion 一键连接（MCP OAuth）+ 折叠的「使用 Internal Token（企业环境兜底）」。
   - `SourceBrowserDialog`：检索框 + 页面预览 + 递归子树勾选树 + 目标目录选择 + 「锁定到草稿」。
   - `SourcePublishDialog`：基于 Git Diff 的发布清单 + 冲突项逐条决策（「拉回草稿合并」/「覆盖」）+ 进度条。
4. **`src/previewBridge.ts` 开发态 Mock**：补充模拟的 Notion 搜索结果、三层示例子树、冲突发布清单和流式进度，支持 `bun run dev:web` 独立调优 UI。

---

## 8. 面向 Google Gemini Notebook 的扩展性（Phase 2 预留）

虽然首期专注 Notion，但上述 `Provider` + `Capabilities` + `.iris/sources.json` 模型可直接承接 **Google Gemini Notebook**（`notebook.googleapis.com/v1` / `notebook.googleapis.com/mcp`），仅需声明其能力边界差异：

- `Capabilities`: `CanSearchSources: true`, `CanPublishSources: true`, `CanUpdateInPlace: false`, `CanDeleteRemote: false`（反映当前公开预览期 API 不支持删除 Source 与读取对话/Studio 产物的现状）。
- **作为 Destination（`main` → Notebook）**：支持把 `main` 里的单个文档、目录或由本地 Agent 提炼的专题简报推送为 Notebook Sources；针对暂不支持删除旧 Source 的限制，采用带日期/短 commit 哈希的命名（如 `[2026-12-21 · 0cfc83a] 产品设计总纲.md`）并提示可在网页端清理历史版本。
- **作为 Source（Notebook → Repo）**：`InspectTree` 返回 Notebook 下的 Source 清单（URL / YouTube / 文档元数据），锁定进草稿后可一键衔接现有 `Inbox` Agent 顺着 URL 整理笔记；并在绑定面板提供针对该 Notebook 的「粘贴网页端洞察回流到草稿」快捷入口。

---

## 9. 风险、安全边界与测试策略

### 关键风险与缓解措施

| 风险 | 影响 | 缓解策略 |
| --- | --- | --- |
| **MCP 工具返回格式变动** | `mcp.notion.com` 仍处于 Beta，Markdown/XML 包装格式可能微调 | 将解析逻辑高度收敛在 `notion/mcp_driver.go` + Golden Fixtures 测试；保留 `rest_driver.go` 可无缝降级 |
| **Notion API 速率限制（~3 req/s）** | 大子树拉取或发布触发 `429 Too Many Requests` | 统一令牌桶限流 + 尊重 `Retry-After` 指数退避 + 默认子树节点上限（150 页）与可勾选裁剪 |
| **外部内容 Prompt Injection** | 从他人共享的 Notion 页面拉入恶意指令，被本地 Agent 误执行 | 所有拉取结果默认**先落独立草稿 Worktree，不自动触发 Agent 执行**，经用户审阅后再按需调用 AI |
| **误覆盖 Notion 端协作内容** | 同事刚在 Notion 修改了页面，本地 `main` 发布直接覆盖 | 发布前强制比对每个待更新节点的 `last_edited_time`，发现变化即暂停该节点并引导拉回草稿做 AI 语义合并 |
| **Token 泄露进 Git 仓库** | 误将 OAuth Token 提交到远端 Repo | 物理隔离：Repo 内 `.iris/sources.json` 仅存非敏感 ID 与哈希；Token 仅存 macOS Keychain / `~/.iris/credentials.json` |

### 验证与测试策略

- **Go 单元测试（`go test -v ./...`）**：
  - `internal/mcpclient`：使用 `httptest.NewServer` 模拟 Well-known 发现、DCR 注册、PKCE `S256` 校验、Loopback 回调、Token 过期自动 Refresh、Streamable HTTP JSON-RPC/SSE 响应。
  - `internal/datasource`：测试子树映射（叶子 ↔ 目录升级、重命名保持 `pageId`）、文件名清洗与路径穿越防护、`git diff` 增量发布计划、远端 `last_edited_time` 冲突检测、图片 SHA256 缓存与内部链接双向重写。
- **前端测试（`bun run test && bun run typecheck`）**：
  - 测试子树勾选状态派生、发布冲突决策表单校验、流式进度状态机。
- **端到端实机验证**：
  - 在真实 Notion Workspace 上验证：一键 MCP OAuth 登录 → 搜并锁定 3 层含图片子树到草稿 → 本地修改并合入 `main` → 增量同步回 Notion → 在 Notion 侧修改后触发冲突保护并拉回草稿合并。

---

## 10. 分阶段实施计划（Milestones）

每个里程碑独立交付、独立 PR、可端到端验证：

1. **M0 — Notion MCP 无服务器认证与工具实测 PoC**
   - 实现 `internal/mcpclient`（OAuth 2.1 + PKCE + DCR + Loopback + Streamable HTTP）和 `credentials.go`。
   - 实机打通 `mcp.notion.com/mcp`，采集 `notion-search` / `notion-fetch` / `notion-create-pages` / `notion-update-page` / `notion-create-file-upload` 的真实返回样本作为 Golden Test Fixtures。
2. **M1 — Notion 连接、检索与子树预览**
   - 落地 `notion` 双 Driver（MCP 主通道 + Internal Token 兜底）与前端「连接 + 检索 + 子树预览」UI。
3. **M2 — 子树锁定进草稿与增量更新**
   - 实现 `.iris/sources.json`、子树落盘、图片并发本地化、内部链接重写、草稿 Worktree 集成与「检查 Notion 更新 → 拉入草稿」。
4. **M3 — `main` 子树增量发布回写 Notion（Destination）**
   - 实现基于 `git diff` 的发布规划、远端冲突预检、图片去重上传、内部链接逆向重写与发布清单交互。
5. **M4 — 接入 Google Gemini Notebook Provider**
   - 复用同一套 `Provider` 与绑定面板，落地 `main` 专题投喂 Notebook 与 Source 清单锁定/洞察回流。
