# Agent 回复文件链接单击预览可行性评估与实施方案

> 目标：在 `cc-web` 部署于开发服务器、源码与文档同在服务器、而用户通过个人工作电脑浏览器访问 `cc-web` 的跨机场景下，支持单击 Agent 回复中的文件链接（`.c`、`.cpp`、`.h`、`.md`、`.html`、`.py`、`.js`、`.log` 等常见文本文件），直接在页面内浏览文件内容并自动定位到目标行号。
> 基线版本：`my` 分支 `e2565fd`（2026-12-08）。

---

## 1. 执行摘要与可行性结论

**结论：完全可行，无需引入任何新增第三方依赖，且不需要改动现有 WebSocket 聊天主协议与子进程架构。**

### 1.1 为什么跨机场景完全跑得通

在「服务器运行 `cc-web` + 代码/文档位于服务器 + 工作电脑打开网页」的拓扑下，工作电脑浏览器本身没有权限直接读取服务器磁盘，但 **`cc-web` 的 Node.js 后端进程（`server.js`）本身就运行在代码所在的同一台服务器上，且拥有与 Claude / Codex / Antigravity 子进程相同的系统用户文件读取权限**。

只要前端拦截文件类链接的默认跳转，改为携带现有 `Bearer` 鉴权 token 请求 `server.js` 新增的只读文件预览接口，由服务端完成路径规范化、安全边界校验与定长文本读取，再交由前端已加载的 `highlight.js`、`marked`、`DOMPurify` 与沙箱 `iframe` 渲染，即可在工作电脑浏览器中直接查看服务器上的代码与文档。

### 1.2 现有代码底座复用度与改动规模

`cc-web` 已经具备该功能所需的绝大多数基础组件：

| 所需能力 | 现有可复用基础 | 代码位置 |
| --- | --- | --- |
| 保留被 `DOMPurify` 剥离前的原始链接 | `uponSanitizeElement` 钩子已将所有 `<a>` 的原始 `href` 存入 `data-cc-link-target` | `public/app.js:3549, 3572-3577` |
| HTTP 鉴权与 IP 封禁前置拦截 | `/api/*` 统一 `isBanned(ip)` + `extractBearerToken` + `isTokenValid` + 前端 `ensureAuthenticatedWs()` | `server.js:2206, 5467-5479`、`public/app.js:1381-1418` |
| C/C++/脚本语法高亮 | 页面已加载 `highlight.js 11.9.0` 与 `atom-one-dark.min.css` | `public/index.html:19, 331`、`public/app.js:3554-3567` |
| Markdown 安全渲染与嵌套代码块装饰 | `renderMarkdown()`（`marked` + `DOMPurify` fail-closed）+ `decorateCodeBlocks()` | `public/app.js:3636-3718, 5042-5056` |
| HTML / SVG 沙箱预览 | `<iframe sandbox="...">` + `srcdoc` 模式已跑通，CSP 已放行 `frame-src 'self'` | `public/app.js:3700-3707`、`server.js:5458` |
| 内网 HTTP 非安全上下文剪贴板复制 | `copyTextToClipboard()` 已实现 `navigator.clipboard` 到 `execCommand('copy')` 同步降级 | `public/app.js:3593-3622` |
| 分栏拖拽防卡顿遮罩 | `#drag-shield` 整页遮罩已就绪，避免大会话拖拽时全量重算样式 | `public/index.html:328`、`public/style.css:598-608` |

**预计一期（MVP）工程量**：新增 1 个独立后端模块 `lib/file-preview.js`，修改 `server.js`、`public/index.html`、`public/app.js`、`public/style.css` 及 `scripts/regression.js`，净增约 **500～650 行**代码。

---

## 2. 现状实测数据与跨机失效根因

扫描本机 `sessions/*.json` 全部 **345 个历史会话**（Codex 209 个、Claude 125 个、Antigravity 11 个）后，助手回复正文中共有 **5,979 条非 HTTP/HTTPS 的 Markdown 链接**。按实际格式统计如下：

| 链接格式分类 | 样本数量 | 占比 | 主要产生 Agent | 真实样本形态 | 当前在工作电脑浏览器点击的实际表现 |
| --- | ---: | ---: | --- | --- | --- |
| `/abs/path:line(:col)` | 3,661 | 61.2% | Codex 为主，少量 Claude | `[server.js](/home/.../server.js:3922)` | **当前标签页直接跳走并报 `404 Not Found`** |
| `file:///abs/path#L...` | 1,132 | 18.9% | Claude、Antigravity、Codex | `[foo.c:475](file:///home/.../foo.c#L475-L634)` | **`href` 被剥离，单击无任何反应** |
| `file:///abs/path`（无行号） | 593 | 9.9% | Claude、Antigravity、Codex | `[part07.md](file:///home/.../part07.md)`（含少量目录与二进制文件） | **`href` 被剥离，单击无任何反应** |
| `/abs/path`（无行号或带 `#L`） | 544 | 9.1% | Codex、Claude | `[README.md](/home/.../README.md)` | **当前标签页直接跳走并报 `404 Not Found`** |
| `~/...` 或相对路径（含 `#L`） | 47 | 0.8% | Claude、Codex | `[note.md](~/doc/kb/.../note.md)`、`[a.c](msp/.../a.c#L13)` | **被当作同源相对 URL，当前页跳走并报 `404`** |
| 自定义协议 / 页内锚点 | 2 | <0.1% | Antigravity、Codex | `conversation://...`、`#case-1` | 非磁盘文件链接，不应按文件打开 |

### 现有两类核心失效机制

1. **以 `/` 或相对路径开头的文件链接（占 71.1%）**：
   `DOMPurify` 允许站内相对路径保留 `href`。工作电脑浏览器把 `/home/huxiaojie/.../server.js:3922` 解析为 `http://<服务器IP>:8002/home/huxiaojie/...`，又因 `<a>` 无 `target="_blank"`，单击会**直接卸载当前聊天页**，请求落入 `server.js:5562-5574`（`!filePath.startsWith(PUBLIC_DIR)` 或文件不存在），返回 `403` / `404`。
2. **以 `file://` 开头的文件链接（占 28.8%）**：
   - 第一层拦截：`DOMPurify` 默认白名单不含 `file:`，直接删除了 `href` 属性；目前 `public/app.js:5089-5095` 仅在鼠标悬停时于左下角显示 `.cc-link-target-preview` 文本提示，元素不可点击。
   - 第二层跨机死结：即便放行 `file:///home/...`，现代浏览器禁止 `http://` 页面跳转到 `file://`（`Not allowed to load local resource`）；更关键的是 `file://` 指向的是**工作电脑本地文件系统**（如 Windows 磁盘），而非远端 Linux 服务器磁盘。

> 补充观察：在 `<= 2MB` 的 Claude 历史会话中，还存在 **1,017 处**未写成 Markdown 链接、而是写成行内代码的路径引用（如 `` `trunk/AGENTS.md` ``、`` `src/foo.c:120` ``）。一期优先把体验明确、零误判的 Markdown `<a>` 文件链接彻底打通；行内代码路径识别作为二期可选增强，避免把普通命令片段或配置键误判成可点链接。

---

## 3. 架构设计与关键技术权衡

### 3.1 总体交互链路

```mermaid
sequenceDiagram
    participant Browser as 工作电脑浏览器 (public/app.js)
    participant Server as 服务器 cc-web (server.js)
    participant Guard as 安全与读取层 (lib/file-preview.js)
    participant FS as 服务器文件系统

    Browser->>Browser: 单击消息内 a[data-cc-file-link]，阻止默认跳转
    Browser->>Browser: 解析路径、sessionId 与目标行号 (startLine..endLine / #heading)
    Browser->>Server: GET /api/file-preview?path=...&sessionId=...&line=... (Bearer Token)
    Server->>Server: /api/* IP 封禁检查 + Token 校验
    Server->>Guard: resolveAndReadPreview(params)
    Guard->>FS: expandUserPath + 基于 session.cwd 解析 + realpath + fstat
    Guard->>Guard: 根目录白名单 + 敏感文件黑名单 + NUL 二进制嗅探
    Guard->>FS: 定长/行窗口分片读取文本 (FileHandle.read)
    Guard-->>Server: { ok: true, file, content, truncated, lineWindow }
    Server-->>Browser: 200 JSON (Cache-Control: no-store)
    Browser->>Browser: 打开右侧分栏预览抽屉，按扩展名渲染并滚动高亮目标行
```

### 3.2 关键选型对比

#### 选型一：HTTP 只读接口 vs WebSocket 消息

| 对比维度 | `GET /api/file-preview`（采用） | 新增 WebSocket 消息对 |
| --- | --- | --- |
| 对流式回复的影响 | **互不阻塞**：读取数百 KB 源码不会与高频 `text_delta` 争抢同一条 WS 帧队列 | 大文本 JSON 序列化与推送会阻塞同连接上的实时打字机流 |
| 请求取消与连点防抖 | 原生 `AbortController` 一键中断上一次未完成请求 | 需自行维护 `requestId` 与丢包状态表 |
| 协议复杂度 | 仅增 1 条只读 HTTP 路由，完全复用 `/api/attachments` 的 `Bearer` 鉴权范式 | 需同时扩张 `PROTOCOL.md` 的 C→S / S→C 双向 switch 契约 |
| Token 安全性 | 通过 `Authorization: Bearer <token>` 请求头传输，**严禁把 token 放进 URL query** | 走已认证连接 |

#### 选型二：各文件类型的渲染与安全策略

| 文件类型 | 典型扩展名 | 默认视图 | 可切换视图 | 渲染方式与安全要点 |
| --- | --- | --- | --- | --- |
| C/C++ 及各类代码、配置、日志 | `.c` `.cpp` `.cc` `.h` `.hpp` `.py` `.js` `.ts` `.sh` `.json` `.yaml` `.toml` `.ini` `.mk` `.cmake` `.dts` `.dtsi` `.diff` `.patch` `.log` `.txt` `Makefile` | 源码高亮视图（带行号列） | 自动换行开/关 | 按扩展名映射显式语言调 `hljs.highlight`；**超过 32 KB 禁止调 `hljs.highlightAuto`**；超过 256 KB 默认走纯文本带行号渲染（提供「启用高亮」按钮），防止如 `public/app.js`（501 KB）阻塞主线程 |
| Markdown 文档 | `.md` `.markdown` | 渲染视图 | 源码高亮视图 | 复用 `renderMarkdown()` + `decorateCodeBlocks()`；**渲染视图内的相对链接**（如 `./CONFIG.md#鉴权与安全`、`../server.js:120`）按当前 `.md` 所在目录继续解析并在抽屉内打开（支持前进/后退）；无行号但带 `#标题锚点` 时自动滚动到对应标题 |
| HTML / SVG 文件 | `.html` `.htm` `.svg` | 源码高亮视图（顶部显著提示可切预览）或渲染视图 | 源码视图 ⇄ 静态沙箱渲染视图 | 一期采用 `<iframe sandbox="">` + `srcdoc`：**不加 `allow-same-origin`**，彻底隔离主站 `localStorage` 中的 `cc-web-token`。注意 `server.js:5458` 主文档 `CSP_HEADER` 禁止 `unsafe-inline` 脚本，按浏览器规范 `srcdoc` 会继承父文档 CSP，因此一期支持 HTML 排版、内联 CSS、表格与 SVG 静态渲染，内联 `<script>` 默认不执行（二期见 §6.2） |

#### 选型三：UI 形态 —— 右侧可拖拽分栏抽屉 vs 居中遮罩弹窗

Agent 回复中经常在同一段分析里连续给出 3～8 个 `path:line` 证据链接。若采用居中遮罩弹窗（`.modal-overlay`），背景被遮挡后用户无法边看 Agent 的推理文字边核对源码。

因此采用**右侧分栏预览抽屉（`#file-preview-drawer`）**：
- **桌面端（`> 960px`）**：作为 `<div id="app" class="app">` 内与 `<main class="chat-main">` 并列的右侧栏展开，默认宽度 `min(52vw, 760px)`，左边缘提供 6px 拖拽手柄（直接复用 `#drag-shield`），并支持「加宽 / 还原」与 `Esc` 关闭；左侧聊天区保持可滚动、可继续连点下一个文件链接。
- **窄屏 / 移动端（`<= 960px`）**：自动切换为覆盖式全屏抽屉，顶部保留显式返回/关闭按钮。

---

## 4. 安全边界与异常防护设计

`cc-web` 是长期在线的服务，且 LLM 回复文本可能包含幻觉路径、目录路径、超大日志甚至受诱导生成的敏感文件路径。服务端 `lib/file-preview.js` 必须实施以下 **5 层硬校验**：

### 4.1 鉴权与前置封禁
- 沿用 `server.js:5467-5479` 既有红线：先过 `isBanned(resolveClientIP(req))`，再验 `isTokenValid(extractBearerToken(req))`；未登录一律 `401`，不暴露目标路径是否存在（防未授权路径探测）。
- 响应头统一加 `Cache-Control: no-store`，防止工作电脑浏览器磁盘缓存残留敏感源码。

### 4.2 路径解析与根目录白名单
1. **路径归一化**：
   - `file://localhost/...` 或 `file:///...` 剥除协议头并执行安全 `decodeURIComponent`（兼容中文目录名与 `%20` 空格）；
   - `~/...` 通过 `expandUserPath` 展开为服务器当前用户 `$HOME`；
   - 非 `/`、非 `~/` 开头的相对路径：构建有序去重的候选基准目录列表 `baseDirs`：
     1. **主目录（最高优先级）**：`session.cwd`（展开 `~` 后为绝对路径），无有效 `cwd` 时为 `$HOME`；
     2. 仅当未开启 `CC_WEB_PREVIEW_STRICT_CWD=1` 时追加回退目录：
        - 可选环境变量 `CC_WEB_PREVIEW_FALLBACK_BASES`（`:` 分隔）依次展开并加入；
        - 若相对路径（归一化前导 `./` 后）以 `knowledge/` 或 `inbox/` 开头：加入 `$HOME/doc/kb`（兼容历史会话中相对知识库链接）；
        - 若相对路径包含 `/` 且 `$HOME` 尚未在列表中：加入 `$HOME`（兼容漏写 `~/` 的 `doc/kb/...`、`work_dir/tmp/...` 等）。
     按 `baseDirs` 顺序逐个尝试解析与 `:line` / `#fragment` 消歧：任意候选命中敏感黑名单立即返回 `403 FORBIDDEN_PATH`；工作区同名文件永远优先于回退目录；全部候选 `ENOENT` 时返回 `404 NOT_FOUND` 并附带 `meta.attemptedPaths`（最多 4 条）。
   - 拒绝包含空字节 `\0` 的非法路径。
2. **`realpath` 消解软链与根目录白名单**：
   - 调用 `fs.promises.realpath(candidatePath)` 获取真实物理路径。
   - 默认允许读取的真实根目录集合（取实际存在的目录并 `realpath`）：
     - 服务器当前用户主目录 `os.homedir()`（覆盖 `~/project`、`~/Tools`、`~/doc/kb`、`~/work_dir/tmp` 等）；
     - 当前会话显式配置的 `session.cwd`（经 `realpath`）；
     - 常用共享代码/工具盘：`/data/<当前用户名>`（若不存在则按需支持 `CC_WEB_PREVIEW_ROOTS` 显式放开 `/data`）与 `/opt`（只读工具链文档/头文件，如 `/opt/antigravity`）。
   - 支持环境变量 `CC_WEB_PREVIEW_ROOTS`（冒号分隔绝对路径列表）自定义收敛或扩展白名单；支持 `CC_WEB_PREVIEW_STRICT_CWD=1` 强制仅允许读取当前 `session.cwd` 子树。

### 4.3 敏感文件与虚拟文件系统黑名单（输入路径与 `realpath` 双重校验）

以下路径即使位于 `$HOME` 或 `session.cwd` 内也**一律返回 `403 FORBIDDEN_PATH`**（对原始解析路径与 `realpath` 结果各检查一次，防止在工作区内建软链绕过）：

| 黑名单类别 | 拦截规则 | 原因 |
| --- | --- | --- |
| `cc-web` 自身凭据与状态 | `CONFIG_DIR` 全目录（`auth.json`、`tokens.json`、`codex.json`、`dev.json`、`notify.json`、`model.json` 等）、`cc-web` 根目录 `.env` | 防止读取 token 指纹、网关 API Key、SSH 密码与通知密钥 |
| 系统虚拟/设备文件系统 | `/proc/*`、`/sys/*`、`/dev/*` | `/proc/self/environ` 会泄漏进程密钥，且 `/proc` 文件 `stat.size` 为 `0`；`/dev/urandom`、`/dev/zero` 会无限阻塞读取 |
| 用户密钥与凭据目录 | `~/.ssh/*`、`~/.gnupg/*`、`~/.aws/*`、`~/.kube/*`、`~/.docker/config.json`、`~/.netrc`、`~/.git-credentials`、`~/.agents/*.env` | 遵守全局安全红线，禁止主动读取私钥、证书与凭据文件 |
| 通用密钥文件名模式 | 任意目录下的 `.env`、`.env.*`（**显式放行** `.env.example`、`.env.sample`、`.env.template`）；私钥后缀 `*.pem`、`*.key`、`*.p12`、`*.pfx`、`id_rsa*`、`id_ed25519*`、`id_ecdsa*` | 防止误点泄漏项目环境密钥 |

### 4.4 特殊文件类型与二进制嗅探
- **仅允许常规文件（`stat.isFile() === true`）**：
  - 若 `stat.isDirectory()`（历史会话中 Claude 常对工作区目录生成 `file:///.../isp_infra` 链接）：返回 `400`（`code: 'IS_DIRECTORY'`，附带规范化目录路径），前端展示友好提示卡与「复制目录路径」按钮，不当作系统错误。
  - 若为 FIFO 命名管道、Socket、字符/块设备：直接拒绝（`415 UNSUPPORTED_FILE_TYPE`），**严禁打开句柄读取**，防止 worker 线程挂死。
- **二进制文件拦截**：
  - 先检查已知纯二进制扩展名黑名单（`.o` `.so` `.a` `.ko` `.elf` `.bin` `.png` `.jpg` `.jpeg` `.gif` `.webp` `.ico` `.pdf` `.zip` `.gz` `.xz` `.tar` `.7z` `.xlsx` `.xls` `.docx` `.pptx` `.sqlite` `.db` `.pyc` `.wasm`）；
  - 再对读取到的首 `8192` 字节做 `\x00`（NUL 字节）嗅探：命中即判定为二进制文件（如无后缀的可执行程序），返回 `415`（`code: 'BINARY_FILE'`，附带文件大小与修改时间），前端展示元信息卡片而非乱码。

### 4.5 大文件定长读取与目标行窗口截取

严禁对未知大小文件调用 `fs.readFile` 全量读入内存，统一使用 `fs.promises.open(realPath, 'r')` + 定长 `Buffer` 读取：

| 文件体积区间 | 请求是否带目标行号 `line` | 服务端读取策略 | 前端表现 |
| --- | --- | --- | --- |
| `<= 1 MB`（默认 `CC_WEB_PREVIEW_MAX_BYTES=1048576`） | 任意 | 单次完整读取（覆盖 99% 的 `.c`/`.cpp`/`.md`/`.html`，包括 `501 KB` 的 `public/app.js` 与 `393 KB` 的 `server.js`） | 完整展示，精确滚到 `startLine..endLine` |
| `1 MB < size <= 20 MB` | **带目标行号**（如 `app.log:12500`） | 流式按 `\n` 扫描定位，仅截取目标行前后各 `400` 行（且窗口总字节不超过 `512 KB`），返回 `windowStartLine` 与 `windowEndLine` | 行号列从 `windowStartLine` 真实编号并高亮目标行，顶部横幅提示「大文件局部窗口预览」 |
| `1 MB < size <= 20 MB`（无行号）或 `> 20 MB` | 无目标行号 / 超大文件 | 仅读取头部 `256 KB` 并在最后一个完整 UTF-8 换行处截断，标记 `truncated: true` | 展示头部内容，顶部横幅提示文件总大小及截断说明 |

### 4.6 远程 SSH 任务（`session.taskMode === 'remote'`）边界说明

需区分两种容易混淆的「远程」：
1. **用户目标场景（`taskMode === 'local'`）**：`cc-web` 部署在开发服务器上，代码和 `.md` 也在该开发服务器上，工作电脑用浏览器连服务器 —— 文件对 `server.js` 而言是**本机文件**，100% 支持直接预览。
2. **`cc-web` 的 SSH 跳板远程模式（`taskMode === 'remote'`，`server.js:6898-6928`）**：`server.js` 在服务器上再通过 `ssh` 去操作**第三台机器**。当目标路径在 `cc-web` 所在服务器上不存在且当前会话 `taskMode === 'remote'` 时，一期直接返回明确业务码 `REMOTE_SESSION_UNSUPPORTED`（「当前会话为 SSH 远程主机模式，文件位于远端主机 `<host>`，暂不支持跨 SSH 预览」），不在 HTTP 请求内同步拉起 `ssh cat` 子进程，避免网络抖动拖死 Web 服务。

---

## 5. 分模块详细实施方案

### 5.1 新增服务端模块：`lib/file-preview.js`

保持 `server.js` 主文件不再无序膨胀，将路径消歧、白名单/黑名单校验、NUL 嗅探与行窗口读取封装为无状态工厂 `createFilePreviewReader(options)`。

1. **`path:line` 尾部行号消歧算法**：
   - 前端已先剥离大多数 `:line(:col)`，但若传入路径本身带 `:3922` 或 `:475-634`：
   - 服务端先对原路径尝试 `lstat`；若原文件真实存在（兼容极少数名字含冒号的文件），直接读取原文件；
   - 若报 `ENOENT` 且匹配 `/^(.*?):(\d+)(?:(?::(\d+))|(?:-(\d+)))?$/`，剥离行号作为 `lineStart` / `lineEnd` 后再次解析。
2. **核心接口契约（数据结构定义）**：

```js
// GET /api/file-preview?path=<encoded>&sessionId=<optional>&lineStart=<optional>&lineEnd=<optional>
// 成功响应 (200 OK)
{
  ok: true,
  file: {
    requestedPath: '/home/huxiaojie/Tools/cc-web-my/server.js',
    resolvedPath: '/home/huxiaojie/Tools/cc-web-my/server.js',
    displayPath: '~/Tools/cc-web-my/server.js', // 供窄顶栏友好展示，完整路径挂 title 与复制按钮
    dirPath: '/home/huxiaojie/Tools/cc-web-my',  // 供 .md 内部相对链接继续解析
    name: 'server.js',
    ext: '.js',
    language: 'javascript',                      // 显式映射给 highlight.js
    renderKind: 'code',                          // 'code' | 'markdown' | 'html'
    totalBytes: 393831,
    mtime: '2026-12-06T09:50:00.000Z',
  },
  content: '...',
  truncated: false,
  truncationReason: null,                        // null | 'head_cap' | 'line_window'
  windowStartLine: 1,
  windowEndLine: 9402,
  targetLineStart: 3922,
  targetLineEnd: 3922,
}

// 失败/特殊状态响应 (400 / 401 / 403 / 404 / 415)
{
  ok: false,
  code: 'IS_DIRECTORY' | 'FORBIDDEN_PATH' | 'NOT_FOUND' | 'BINARY_FILE' | 'REMOTE_SESSION_UNSUPPORTED' | 'INVALID_PATH',
  message: '可读中文说明',
  meta: { resolvedPath: '...', totalBytes: 1048576 } // 仅对已通过权限校验的目录/二进制文件返回
}
```

### 5.2 `server.js` 路由接入与配置项

在 `server.js:5475`（`/api/attachments` 分支旁）新增只读路由：

- **路由**：`GET /api/file-preview`
- **前置流程**：自动经过 `server.js:5467` 的 `/api/*` IP 封禁检查 → `extractBearerToken(req)` + `isTokenValid(token)` 校验 → 根据 `url.searchParams.get('sessionId')` 读取内存/磁盘会话的 `cwd` 与 `taskMode` → 调用 `filePreviewReader.read(...)` 返回 JSON。
- **新增可选环境变量**（同步记录到 `docs/CONFIG.md` 与 `docs/PROTOCOL.md`）：

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `CC_WEB_PREVIEW_ROOTS` | `$HOME` + `session.cwd` + `/data/<user>` + `/opt` | 额外允许预览的根目录列表（`:` 分隔） |
| `CC_WEB_PREVIEW_FALLBACK_BASES` | 空（仅内置 `knowledge/`、`inbox/`→`$HOME/doc/kb` 与含 `/`→`$HOME`） | 非严格模式下相对路径额外回退解析的基准目录列表（`:` 分隔） |
| `CC_WEB_PREVIEW_STRICT_CWD` | `0` | 设为 `1` 时仅允许预览当前会话 `session.cwd` 下的文件（并禁用相对路径回退） |
| `CC_WEB_PREVIEW_MAX_BYTES` | `1048576`（1 MB） | 单次全量读取字节上限（收敛范围 `64 KB`～`2 MB`） |

### 5.3 前端链接识别与无损 DOM 装饰（`public/app.js`）

严格遵守 `docs/ARCHITECTURE.md` 的 **XSS 纵深防御不变量**：**绝不放宽 `DOMPurify.sanitize` 的协议白名单，也不向 DOM 回写 `href="file://..."`**。

1. **统一文件链接解析器 `parsePreviewableFileLink(rawTarget, options)`**：
   输入取自 `a.getAttribute('data-cc-link-target') || a.getAttribute('href')`：

   | 输入形态 | 是否拦截为文件预览 | 解析出的 `path` | 解析出的定位信息 |
   | --- | --- | --- | --- |
   | `http://...` `https://...` `mailto:...` `tel:...` | **否**（走浏览器常规外链，建议补 `target="_blank" rel="noopener"` 防顶掉聊天页） | — | — |
   | `conversation://...` `vscode://...` `javascript:...` `data:...` | **否** | — | — |
   | `#section-slug`（无路径纯锚点） | 聊天消息内：**否**；Markdown 预览抽屉内：**抽屉内滚动至对应标题** | — | `headingSlug` |
   | `file:///abs/path/foo.c#L475-L634` | **是** | `/abs/path/foo.c` | `lineStart=475, lineEnd=634` |
   | `file:///abs/path/doc.md#架构设计` | **是** | `/abs/path/doc.md` | `headingSlug='架构设计'` |
   | `/abs/path/server.js:3922:15` | **是** | `/abs/path/server.js` | `lineStart=3922, lineEnd=3922` |
   | `~/doc/kb/note.md` | **是** | `~/doc/kb/note.md` | — |
   | `./CONFIG.md#鉴权与安全` 或 `msp/a.c#L12` | **是**（需带路径分隔符 `/` 或已知文本扩展名，避免误伤残缺普通词） | 相对 `baseDir` 或交由服务端按 `session.cwd` 解析 | `lineStart` 或 `headingSlug` |

2. **后置 DOM 装饰器 `decorateFileLinks(container)`**：
   - 与 `decorateCodeBlocks(container)`（`public/app.js:3636`）并列调用（覆盖历史消息渲染、流式 `flushRender` 已提交段与尾段、思考折叠块以及 Markdown 预览抽屉正文）。
   - 对命中 `parsePreviewableFileLink` 的 `<a>`：
     - 标记 `a.dataset.ccFileLink = '1'`；
     - 若已被 `DOMPurify` 剥掉 `href`（即 `file://` 链接）：补 `tabindex="0"` 与 `role="link"`，使键盘可聚焦、样式呈标准可点链接（`cursor: pointer`）；
     - 同步扩展 `public/app.js:5089-5095` 的悬停预览条件，使带 `data-cc-file-link="1"` 的链接悬停时都能在左下角 `.cc-link-target-preview` 看到清晰的目标路径与行号。
3. **事件委托拦截单击**：
   - 在 `#messages`（及 `#file-preview-body`）上用单一委托监听器处理 `click`（以及无 `href` 链接上的 `Enter` 键）：
   - 仅拦截**无修饰键的主键单击**（`e.button === 0 && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey`），且若用户正在拖拽划选链接文字（`window.getSelection()` 非空且落在当前链接内）则不误触打开；
   - 调用 `e.preventDefault()` 阻止 `/abs/path` 触发浏览器 `404` 页面跳转，随即唤起 `openFilePreview(...)`。

### 5.4 右侧文件预览抽屉与四处既有逻辑防冲突（`public/index.html`、`public/app.js`、`public/style.css`）

1. **DOM 结构（挂载于 `public/index.html` 的 `<div id="app" class="app">` 内，`<main class="chat-main">` 之后）**：
   - 顶栏：后退/前进按钮（用于 `.md` 内链连续跳转）+ 文件名与可点击复制的路径面包屑 + 行号徽标（如 `L475–L634`）+ 视图切换胶囊（`.md` 与 `.html` 显示 `渲染 / 源码`）+ `换行` 开关 + `:行号` 快速跳转小输入框 + `复制全文` + `加宽/还原` + `关闭 (Esc)`。
   - 状态条（按需显示）：加载进度条、大文件局部窗口/截断提示横幅、或目录/二进制/权限受限的清晰提示卡片。
   - 内容区：
     - **代码视图**：采用 `<table class="fp-code-table">` 或 CSS Grid 双列结构（左列 `user-select: none` 显示真实行号 `windowStartLine + i`，避免用户复制代码时把行号一起拷进去；右列显示高亮后的单行代码）。对 `targetLineStart..targetLineEnd` 施加高亮底色（复用主题高亮变量）并 `scrollIntoView({ block: 'center' })`；点击行号支持在抽屉内重新高亮单行并复制 `path:line` 引用。
     - **Markdown 渲染视图**：容器复用 `.msg-bubble` 排版体系，调用 `renderMarkdown(content)` + `decorateCodeBlocks(body)` + `decorateFileLinks(body, { baseDir: file.dirPath })`。
     - **HTML / SVG 静态沙箱视图**：`<iframe class="fp-html-iframe" sandbox="">`，赋值 `iframe.srcdoc = content`。

2. **必须处理的 4 个既有前端兼容性细节**：
   - **防冲突 1 —— 全局 `Ctrl+F` 搜索快捷键（`public/app.js:6519-6525`）**：
     现有代码在 `document` 上全局拦截 `Ctrl+F` 并强制打开聊天消息搜索栏 `#msg-search`。需在 `6522` 行增加判断：当 `#file-preview-drawer` 处于打开状态，且当前焦点或指针位于 `#file-preview-drawer` 内时，不抢焦点到聊天 `#msg-search`（放行浏览器原生页内查找，或在抽屉顶栏打开抽屉内搜索框），保证用户能在数千行 `.c` 文件内正常查找符号。
   - **防冲突 2 —— `Escape` 键分层关闭顺序**：
     当顶层模态框（设置面板、会话总台 `#session-overview`、标题体检、`#option-picker`、Claude 恢复弹窗）或聊天 `#msg-search` 打开时，按 `Esc` 优先关闭顶层组件；仅在无顶层遮罩组件时，`Esc` 关闭 `#file-preview-drawer`。
   - **防冲突 3 —— 内网 HTTP 非安全上下文（`window.isSecureContext === false`）**：
     服务器常以 `http://<内网IP>:8002` 访问，`navigator.clipboard` 为 `undefined`。抽屉内「复制路径」「复制 `path:line`」「复制文件内容」按钮**必须全部调用现有 `copyTextToClipboard()`**（`public/app.js:3617`），并在按钮文案上给出 `已复制 / 失败` 可见反馈。
   - **防冲突 4 —— 会话切换与多主题适配**：
     在 `applySessionSnapshot` 切换到另一个 `sessionId` 时默认收起预览抽屉并清空当前会话历史栈，避免把 A 项目的同名文件留在 B 项目会话旁造成误读；抽屉宽度持久化到 `localStorage`（`cc-web-file-preview-width`）；样式全部引用 `:root` 及 `coolvibe` / `editorial` 既有 CSS 变量（`--bg-secondary`、`--surface-strong`、`--border-color`、`--accent`、`--search-hit-bg`）。

---

## 6. 分阶段落地计划与回归验证清单

### 6.1 一期（MVP，推荐直接实施）

1. **Step 1 — 后端安全读取层**：实现 `lib/file-preview.js` 并在 `server.js` 挂载 `GET /api/file-preview`，覆盖路径展开、`realpath` 白名单、敏感文件黑名单、目录/二进制拦截、1 MB 全量与 20 MB 行窗口读取。
2. **Step 2 — 前端链接识别与分栏抽屉**：在 `public/index.html`、`public/style.css`、`public/app.js` 中完成 `parsePreviewableFileLink`、`decorateFileLinks`、右侧可拖拽抽屉，打通 `.c`/`.cpp` 代码行号高亮跳转、`.md` 渲染/源码双视图（含文档内相对链接跳转）、`.html`/`.svg` 源码与 `srcdoc` 静态沙箱双视图，以及普通 `https://` 外链新标签页打开保护（避免误点外链顶掉当前会话页），并同步递增 `public/index.html` 中 `style.css?v=...` 与 `app.js?v=...` 静态资源缓存版本号。
3. **Step 3 — 自动化回归与文档同步**：在 `scripts/regression.js` 补充端到端断言，并同步更新 `UPDATES.md`（界面可见新增功能清单）、`docs/PROTOCOL.md`、`docs/CONFIG.md`、`docs/ARCHITECTURE.md`。

### 6.2 二期（按需演进，不在一期过度设计）

1. **Claude 行内代码路径可选可点化**：对满足严格路径特征的 `` `path/to/file.c:123` ``（至少含 `/` 或明确源码后缀 + 行号，排除 URL、命令参数与宏名）增加轻量点击预览支持。
2. **交互式单文件 HTML 报告沙箱（含内联 `<script>` 的 ECharts / D3 图表）**：新增「30 秒一次性、绑定单文件路径的只读 ticket」端点，响应头下发独立 `Content-Security-Policy: sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' https://cdnjs.cloudflare.com; style-src 'unsafe-inline'; img-src data: blob:; connect-src 'none'` —— 既允许自包含图表脚本执行，又保持 opaque origin（拿不到 `cc-web` 的 `localStorage` token）且禁止向外网发请求外带数据。
3. **大文件上下翻窗**：在局部行窗口视图顶部/底部提供「向上/向下继续加载 400 行」按钮。

### 6.3 验收与回归测试矩阵（`scripts/regression.js` + 手工核验）

- **语法与既有回归红线**：
  - `node --check server.js && node --check public/app.js && node --check lib/file-preview.js` 零报错；
  - `npm run regression` 既有全部断言（鉴权、XSS、重连、IP 封禁、会话操作）100% 通过。
- **新增接口安全与功能断言（写入 `scripts/regression.js`）**：
  1. 未带 token 访问 `/api/file-preview` 返回 `401`；被封禁 IP 访问返回 `403`；
  2. 正常读取测试工作区内的 `.c`、`.cpp`、`.md`、`.html` 文件（含中文文件名与 URL 编码路径），验证 `:line` 与 `#Lstart-Lend` 行号解析一致；
  3. 请求 `config/auth.json`、`config/tokens.json`、`.env`、`~/.ssh/id_rsa`（及指向它们的软链接）均稳定返回 `403 FORBIDDEN_PATH`，而 `.env.example` 正常返回 `200`；
  4. 请求目录路径返回 `400 IS_DIRECTORY`；请求含 `\x00` 字节的二进制文件返回 `415 BINARY_FILE`；
  5. 构造含 `<img src=x onerror=alert(1)>` 与 `<script>` 的恶意 `.md` / `.html` 文件预览，确认主文档零脚本执行、DOMPurify 与沙箱隔离不被绕过。
