# cc-web 功能图解（wiki 发布包）

`wiki.md` 是发到个人 wiki 的正文，`shots/` 是正文引用的截图（橙色框 + 编号），
`fixtures/` 是截图用的演示会话与用量快照，`scripts/` 是生成与打包工具。

`shots/` 是可复现产物，已加入 `.gitignore` 不入库：clone 后需要跑一遍截图脚本，
或从 wiki 页面附件下载现成图片。

新增功能后需要补帖子时，按下面四步走。

## 1. 起隔离实例

密码只从环境变量读，不写进任何文件。

```bash
export CC_WEB_PASSWORD='...'
bash scripts/start-isolated.sh
```

脚本把 `fixtures/` 里的演示会话、`groups.json` 和用量快照复制到独立 runtime 目录
（默认 `~/work_dir/tmp/cc-web-wiki-runtime`），在 `127.0.0.1:18002` 起一个实例，
同时在 `127.0.0.1:18099` 起用量 mock。它不会碰常驻实例的 `config/`、`sessions/`、`logs/`。

## 2. 截图

依赖：`python3` + `playwright`（Chromium）、`pillow`，无头环境用 `xvfb-run`；
`shots-tab.py`（真实浏览器标签页）还需要 ImageMagick 的 `import`。

```bash
cd scripts
export CC_WEB_PASSWORD='...'
xvfb-run -a python3 shots-chat.py     # 一次跑一个脚本，输出到 ../shots
```

- `shotlib.capture()` 读取页面内注入的 `#shot-anno`，按橙色框并集裁剪，再把说明条画进图底。
- 每张图只需要覆盖改动区域；编号默认贴框左上，必要时用 `dx` / `dy` 挪开遮挡。
- 脚本里的 `CC_WEB_BASE`、`CC_WEB_SHOTS_DIR` 可覆盖默认地址与输出目录。
- 成对的同类截图用 `compose-pairs.py` 拼成一张竖排对比图，控制 wiki 附件数量。

## 3. 更新正文

在 `wiki.md` 对应章节加一节，引用新图，并在开头说明段保持「继承上游 `v1.5.1`」的表述。
只收录界面上能看到或能操作的新增功能；纯后端、修复、优化不配图。

校验引用：

```bash
cd <repo 根目录>
rg -o '\(shots/[^)]+\)' wiki/wiki.md | sed -e 's#(shots/##' -e 's#)##' \
  | while read -r f; do [ -f "wiki/shots/$f" ] || echo "MISSING $f"; done
```

## 4. 发布

目标页面固定在个人 wiki 个人空间的「工具」页下，
标题格式固定为 `cc-web魔改版（最后更新 YYYY-MM-DD）`。每次发布新建一个同级页，
旧页保留不动，正文开头链接到上一版。

用 wiki MCP（`wiki-confluence_*`），不用浏览器或 curl：

1. `wiki-confluence_get_playbook` 读一遍发布规则。
2. `publish_prepare` 提交 `wiki.md` 正文，上传 `shots/` 下的截图作为附件。
   - 单批附件上限 32 个（含正文），超出报 `attachment_batch_limit_exceeded`，
     所以成对截图先合并。
   - 每个附件的 `source_ref` 必须与 Markdown 里的链接目标逐字一致（含 `shots/` 前缀），
     否则会被判为未绑定而拒绝；zip 也要在正文里写成
     `[文件名](attachments/文件名)` 才能带上。
3. 源码副本用 `bash scripts/make-source-copy.sh` 生成：只取 Git 已跟踪文件，
   自动排除 `.env`、`config/`、`logs/`、`sessions/`、`node_modules/`、`.git/`，
   并替换本机路径、内网 IP 与个人用户名。组织名从 `CC_WEB_SANITIZE_ORG` 读取，
   未设置时会告警。把它作为附件一并上传。
4. `publish_commit` 落库；`next_action=DONE` 且 `validator_verdict=PASS` 即完成，
   不必再 `get_page` 复核。

只改标题时同样走 update：`publish_prepare` 传 `page_id`、`expected_current_version`、
新 `title` 和原 Markdown / assets，正文哈希不变也会改标题；`move_page` 只改父页，不改标题。
