# 配置与安全

> `config/` 文件 schema、环境变量、鉴权与封禁策略、通知通道。架构见 [ARCHITECTURE.md](./ARCHITECTURE.md)，运行时见 [RUNTIME.md](./RUNTIME.md)，契约见 [PROTOCOL.md](./PROTOCOL.md)。

## config/ 文件清单

`config/` 是**本地可变状态**，不是源码真相源：

| 文件 | 用途 |
|---|---|
| `auth.json` | 密码哈希（scrypt + salt）、`mustChange` 标志、schema 版本 |
| `tokens.json` | 活跃 token 指纹（**只存 sha256 digest**），服务重启后保留登录 |
| `notify.json` | 推送通道配置 + AI 摘要设置 |
| `model.json` | Claude 模型模板 + 当前活动模板 |
| `codex.json` | Codex profiles（API key、模型、自定义 CODEX_HOME） |
| `dev.json` | GitHub token/repos + SSH hosts + Cloudflare API token/zones（供 `/github`、`/ssh`、`/cf` 使用） |
| `llmproxy-usage.json` | llmproxy 个人用量统计：`endUser`、`monthlyQuotaUsd`、`timezone`、`historyStart`、`monthlyStart`；`baseUrl` 仅作未设置 `LLMPROXY_BASE_URL` 时的兼容回退。`monthlyStart` 用于对齐网关高阶额度看板的起算量，可写单个时间字符串（对所有模型生效），或 `{ "模型通配符": "时间" }` 映射（按 provider 前缀去掉后的模型名匹配，先匹配先生效）；时间按 `timezone` 解释，起算点之前的消费仍计入今日和历史，但不计入本月。凭据只读取 `LLMPROXY_API_KEY`；不会下发前端 |
| `apirouter-usage.json` | APIRouter 模型 key 用量统计：`enabled`、`timezone`；`baseUrl` 仅作未设置 `APIROUTER_BASE_URL` 时的兼容回退。仅调用模型 key 可访问的 `/api/usage/token/` 与 `/api/log/token`，不依赖控制台 access token；不会下发前端 |

`dev.json` schema（cloudflare 块，token 下发前端时经 `maskSecret` 掩码，保存时 `****` 值保留旧 token；zones 整体替换、`name` 必填、`id` 自动生成 `z_` + 8 位 hex）：

```json
{
  "cloudflare": {
    "apiToken": "<明文 API Token，仅 /cf 注入 CLI prompt 时使用>",
    "zones": [{ "id": "z_1a2b3c4d", "name": "example.com", "notes": "" }]
  }
}
```
| `banned_ips.json` | 被封 IP + 过期时间戳 |

## 环境变量

| 变量 | 默认 | 用途 |
|---|---|---|
| `PORT` | `8002` | 监听端口 |
| `CLAUDE_PATH` | `claude` | Claude CLI 路径 |
| `CODEX_PATH` | `codex` | Codex CLI 路径 |
| `CC_WEB_CONFIG_DIR` | `./config` | 配置目录覆盖（隔离测试用） |
| `CC_WEB_SESSIONS_DIR` | `./sessions` | 会话目录覆盖 |
| `CC_WEB_PUBLIC_DIR` | `./public` | 静态目录覆盖 |
| `CC_WEB_LOGS_DIR` | `./logs` | 日志目录覆盖 |
| `CODEX_PROXY_PORT` | `8787` | CC-Web 代理的首选端口；端口被旧版代理占用时，自托管实例自动使用附近空闲端口 |
| `CC_WEB_CODEX_PROXY_PATH` | `~/Tools/codex-api-proxy/codex_api_proxy.py` | 自托管代理脚本路径 |
| `CC_WEB_PYTHON_PATH` | `python3` | 启动代理使用的 Python 解释器 |
| `CC_WEB_CODEX_PROXY_DISABLED` | — | 设为 `1` 时禁用自动代理托管（隔离测试或改用外部兼容实例） |
| `CC_WEB_WS_PING_INTERVAL_MS` | `25000` | WebSocket 心跳间隔（毫秒）。每轮 ping 全部客户端，连续两轮无 pong terminate 死连接 |
| `CC_WEB_AUTOCOMPACT_PCT` | `80` | Claude 预防性水位压缩阈值（%，收敛到 10-99）。resume 前读 transcript jsonl 水位，达到 窗口（`[1m]` 模型 1M / 其他 200K）× 该比例 时先自动 `/compact` 再重放原消息。详见 [RUNTIME.md "自动 compact 重试"](./RUNTIME.md#自动-compact-重试) |
| `CC_WEB_CLAUDE_AUTOCOMPACT_WINDOW` | 自动（常规 `200000` / `1m` 模型 `800000`） | 传给 Claude CLI 的 `CLAUDE_CODE_AUTO_COMPACT_WINDOW`，激活工具循环内原生自动压缩门控；设为 `0` 关闭第 1 层注入。外部已设 `CLAUDE_CODE_AUTO_COMPACT_WINDOW` 或 `DISABLE_AUTO_COMPACT` 时不覆盖 |
| `CC_WEB_MIDRUN_GUARD` | `1` | 设为 `0` 关闭第 2 层运行中双指标主动熔断续跑 |
| `CC_WEB_MIDRUN_CLAUDE_LIVE_LIMIT` | `170000`（普通模型）/ `820000`（`1m` 模型） | Claude 单次 API 上报触发保护的上限；兼容旧变量 `CC_WEB_MIDRUN_LIVE_LIMIT` |
| `CC_WEB_MIDRUN_CODEX_LIVE_LIMIT` | `800000` | Codex 单次 API 上报触发保护的上限 |
| `CC_WEB_MIDRUN_PERSISTED_LIMIT` | `170000`（普通模型）/ `800000`（`1m` 模型） | 自上次压缩起未压缩对话段（`baseSegmentBytes + deltaSegmentBytes` 按 `3.0 B/tok` 估算）触发熔断的上限 |
| `CC_WEB_MIDRUN_EMERGENCY_LIMIT` | `180000`（普通模型）/ `900000`（`1m` 模型） | 紧急硬线：突破后不再等待在途工具宽限期，立即触发信号阶梯终止以保住会话可压缩性 |
| `CC_WEB_MIDRUN_GRACE_MS` | `15000` | 达到常规熔断线但仍有在途工具未返回时，等待最后一个工具自然收尾的最大宽限毫秒数 |
| `CC_WEB_MIDRUN_MAX_CONTINUATIONS` | `3` | 单次用户请求连续触发「运行中熔断 → `/compact` → 自动续跑」的最大次数（防异常死循环） |
| `AI_SESSION_TRACE_ROOT` | `~/.ai-session-trace` | Claude transcript 过期后，用于查找 hook 保存的 `transcript.jsonl` / `transcript.sha256` 快照；只有摘要与 session ID 均校验通过才允许恢复 |
| `CC_WEB_IP_WHITELIST` | — | 暴力破解豁免 IP 列表 |
| `CC_WEB_TRUSTED_PROXIES` | — | 可信反向代理 CIDR/IP 列表（仅这些来源的 X-Forwarded-For 才被信任），默认空 = 最严格 |
| `CC_WEB_PREVIEW_ROOTS` | `$HOME` + `session.cwd` + `/data/<user>` + `/opt` | `GET /api/file-preview` 额外允许预览的根目录列表（`:` 分隔） |
| `CC_WEB_PREVIEW_FALLBACK_BASES` | — | 非严格模式下 `GET /api/file-preview` 相对路径额外回退解析的基准目录列表（`:` 分隔；内置已有 `knowledge/`/`inbox/`→`$HOME/doc/kb` 与含 `/`→`$HOME`） |
| `CC_WEB_PREVIEW_STRICT_CWD` | `0` | 设为 `1` 时 `GET /api/file-preview` 仅允许预览当前会话 `session.cwd` 子树内的文件（无有效 `cwd` 时拒绝，且禁用相对路径回退） |
| `CC_WEB_PREVIEW_MAX_BYTES` | `1048576`（1 MB） | `GET /api/file-preview` 单次全量读取字节上限（收敛范围 `64 KB`～`2 MB`） |
| `APIROUTER_BASE_URL` | — | APIRouter 网关地址；Codex 请求保留 `/v1`，用量接口自动剥掉。优先于 `apirouter-usage.json` 的 `baseUrl` |
| `APIROUTER_API_KEY` | — | APIRouter 模型 key，用于 APIRouter 请求与用量查询；不会回退到 `OPENAI_API_KEY` 或 llmproxy key |
| `LLMPROXY_BASE_URL` | — | llmproxy 网关地址；Codex 请求保留 `/v1`，用量接口自动剥掉。优先于 `llmproxy-usage.json` 的 `baseUrl` |
| `LLMPROXY_API_KEY` | — | llmproxy key，用于 llmproxy 请求与用量查询；不会回退到 `OPENAI_API_KEY` 或 APIRouter key |
| `MM_MAGPIE_BASE_URL` | — | MM 内部网关地址；Codex 请求保留 `/v1`。MM 的模型名按 `/v1/models` 返回，例如 `codex/gpt-6.2-sol` |
| `MM_MAGPIE_API_KEY` | — | MM 内部网关 key；不会回退到 `OPENAI_API_KEY`、`APIROUTER_API_KEY` 或 `LLMPROXY_API_KEY` |
| `PUSHPLUS_TOKEN` | — | 遗留：首次运行迁移到 `config/notify.json` |
| `CC_WEB_PASSWORD` | — | 遗留：首次运行迁移到 `config/auth.json` |

消息字节按 `3.0 B/tok` 只是启发式估算，不是 token 上界；图片和 PDF 的 base64 不按文本计数，实际多模态 token 无法由该估算确定。自动压缩也不保证保留所有附件细节。

上述变量既可在进程环境设置，也可写入 `~/.agents/codex.env` 或 `~/.agents/claude.env`。Claude 的 APIRouter 凭据不会借用通用 `ANTHROPIC_*`；llmproxy 才允许用通用 `ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN` 作为兼容回退。

## CC-Web 代理托管

网关选项有五个：`proxy-apirouter`、`proxy-llmproxy`、`direct-apirouter`、`direct-llmproxy`、`direct-mm_magpie`。代理选项首次使用时由 CC-Web 启动 `codex_api_proxy.py`，日志写 `logs/codex-api-proxy.log`。代理退出后按 1/2/5/10/30 秒退避重启；CC-Web 退出时只停止自己启动的进程。MM 内部网关当前只提供直连路由。

启动时先检查 `127.0.0.1:<CODEX_PROXY_PORT>/health`。只有 `version >= 2` 且具备两条 Responses/Messages 路由的实例会复用；旧实例不兼容时，CC-Web 自己在后续空闲端口启动新实例，不修改外部进程。直连选项不以代理健康状态作为前置条件。

## 环境假设

- 服务绑定 `127.0.0.1`；外部访问**必须**通过反向代理、隧道或 LAN 暴露
- 原生 Claude 导入读 `~/.claude/projects`
- 原生 Codex 导入/删除读 `~/.codex/sessions` 与 `~/.codex/` 下 SQLite；依赖宿主机 `sqlite3` 命令
- `npm run regression` 也依赖 `sqlite3`

## 鉴权与安全

### 密码策略

- 密码哈希存 `config/auth.json`（scrypt，`N=16384 r=8 p=1 keylen=64` + 16 字节随机 salt），首次运行从 `CC_WEB_PASSWORD` 迁移
- **绝不落盘明文密码**；启动时检测旧 schema（含 `password` 字段）自动派生为 scrypt 哈希
- `auth.json` schema：`{ alg:'scrypt', salt:<hex>, hash:<hex>, params:{N,r,p,keylen}, mustChange, version:2 }`
- 无密码配置时：生成随机 12 字符密码，打印到控制台，置 `mustChange: true`
- 密码要求：≥8 字符，至少包含 (大写 / 小写 / 数字 / 特殊) 中**两类**
- 密码比较用 `crypto.timingSafeEqual`（常量时间，防时序侧信道）
- 改密**立即失效所有活跃会话**：`revokeAllTokens` 原子封装，严格顺序：先写空 `tokens.json`（旧 token 立即失效）→ 再写新 hash → 签新 token 跟随 `tokens.json` 落盘。任意点崩溃都不会出现"密码已改但旧 token 仍可用"

### Token 与会话持久化

- 活跃 token 落盘 `config/tokens.json`，**只存 sha256 指纹**（`digest`），不存原始 token
- `tokens.json` schema：`{ tokens:[{ digest:<sha256 hex>, issuedAt:<iso>, expiresAt:<iso>, absoluteExpiresAt:<iso> }] }`
  - `expiresAt` 滑动过期：每次活跃续期 24h（活跃用户不被踢）
  - `absoluteExpiresAt` 绝对过期：签发后 7 天硬上限（防止被盗 token 无限续期）
- 验证流程：内存命中优先（digest 比对 + expiresAt 滑动续期），否则算请求 token 的 sha256 比对磁盘（服务重启后兜底）
- token 有效期 24 小时滑动 + 7 天绝对过期；过期项在加载与定时清理时移除
- 文件权限 `0600`；写入用 tmp + fsync + rename 原子操作

### 登录失败原因（auth_result.reason）

服务端 `auth_result` 失败时返回三种对外收敛的 reason：

| reason | 含义 |
|---|---|
| `invalid_password` | 密码登录失败（触发暴力破解计数） |
| `session_expired` | token 失效（过期 / 改密 / 服务重启清空，统一不细分；不触发暴力破解计数） |
| `auth_failed` | 兜底（兼容旧版前端） |

### 暴力破解防护

- 5 分钟内 3 次失败 → IP 封禁 7 天（存 `config/banned_ips.json`）
- **永不封禁**：
  - Tailscale IP（`100.x.x.x`）
  - loopback
  - `CC_WEB_IP_WHITELIST` 中的 IP

### 客户端 IP 解析（防 X-Forwarded-For 伪造）

服务默认**完全不信任** `X-Forwarded-For` 头，直接使用 socket 真实远端地址。这可防止攻击者伪造 XFF 让封禁记到受害者头上（定向 DoS）或分散到不同 IP（爆破绕过）。

- 配置可信反向代理 CIDR/IP 列表：`CC_WEB_TRUSTED_PROXIES="127.0.0.1,10.0.0.0/8,::1,2001:db8::/32"`
- 配置后，仅当 socket 远端地址在可信列表内时，才取 XFF 链中"从右往左第一个不可信 IP"作为真实客户端
- **反向代理必须主动清洗客户端伪造的 XFF**，否则即使 server 信任代理，攻击者仍可向 XFF 链注入伪造项
  - Nginx：`proxy_set_header X-Forwarded-For $remote_addr;`
  - Caddy：`header_up X-Forwarded-For {remote_host}`
- 任何非法 IP token（如 `NOT_AN_IP`）会污染整个 XFF 链，server 直接丢弃 XFF 回退到 socket 地址
- HTTP `/api/*` 路径前置 `isBanned` 检查：被封 IP 调用任何 API 直接返回 403

实现与单测见 `lib/client-ip.js`。

## 通知通道

5 个推送通道，配置在 `config/notify.json`：

| 通道 | 配置键 | 内容长度上限 |
|---|---|---|
| PushPlus | `pushplus.token` | 18000 字符 |
| Telegram | `telegram.botToken` + `telegram.chatId` | 3800 字符 |
| Server酱 | `serverchan.sendKey` | 30000 字符 |
| 飞书 | `feishu.webhook` | 18000 字符 |
| QQ（Qmsg） | `qqbot.qmsgKey` + `qqbot.qqList` | 3800 字符 |

### AI 摘要

可选生成完成摘要（用 Claude / Codex / 自定义 API）。配置：

```json
{
  "summary": {
    "enabled": true,
    "trigger": "background",
    "apiSource": "claude",
    "apiBase": "...",
    "apiKey": "...",
    "model": "...",
    "autoTitle": false
  }
}
```

- `trigger`: `'background'`（仅后台完成触发）或 `'always'`
- `apiSource`: `'claude'` / `'codex'` / `'custom'`
- `autoTitle`: 每轮最终回复完成后自动整理会话标题。只更新首问派生或此前自动生成的标题；`titleSource: 'manual'` 的用户命名不会被覆盖，可复用上述摘要 API。标题请求默认附带 `reasoning_effort: "none"` 与 `thinking: { type: "disabled" }` 避免思考模型耗尽输出 token（遇 400/422 时自动去掉这两个字段重试并缓存；遇输出截断无文本时单次重试）；已有合法自动标题的会话对“继续 / 好的 / 提交推送”等极短确认轮次直接跳过重算，模型判断无需改动时原样保留旧标题；API 失败或输出超长/含末尾省略号时不覆盖原标题（超长或含省略号时先单次精简重试，禁止硬截断）。
- Jira 标题增强：只从用户请求提取 Jira ID（过滤长会话中后期多工单列表样例里的零散 ID）并附带 `firstTurn`/`turns` 供模型判断主次；命令、日志、代码示例、验证样例或助手回复中顺带出现的 ID 不触发工单查询。只有工单本身构成主要事务时才要求写入标题；仅在模型明确输出某个 Jira ID 且漏掉对应工单主题时，针对该 ID 补齐工单摘要（不做省略号硬截断），API 失败时不再回退覆盖原标题。认证优先使用 `JIRA_API_TOKEN`，否则读取 `~/.jira-cli/token`；地址可用 `JIRA_BASE_URL` 覆盖。

标题来源保存在会话 JSON 的 `titleSource`：`'prompt'`（首问派生）/ `'auto'`（自动生成）/ `'manual'`（用户命名）。旧会话没有该字段时，仅当标题仍是首问前缀才视为可自动整理。

### PUSHPLUS_TOKEN 迁移

`PUSHPLUS_TOKEN` 环境变量是遗留迁移路径——首次运行时自动移入 `config/notify.json`。

## 敏感目录声明

下列目录为**本地运行时状态**，不是源码真相源：

- `config/`
- `sessions/`（含会话 JSON、`*-run/` 运行时输出、`_attachments/` 附件存储）
- `logs/`
- `.env`

不要依赖仓内示例内容；这些文件在本地创建并被反复改写。

注意：附件实际落盘到 `sessions/_attachments/`（数据文件 + 元数据 JSON），不是项目根的 `attachments/`。`.gitignore` 中的 `attachments/` 条目保留是为兼容历史路径，实际运行时不写入该目录。
