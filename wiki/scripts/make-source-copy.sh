#!/usr/bin/env bash
# 生成脱敏源码副本 zip：只取 Git 已跟踪文件，替换本机路径、内网 IP 与个人用户名。
# 用法：bash scripts/make-source-copy.sh [输出 zip 路径]
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
OUT="${1:-$ROOT/cc-web-my-src-sanitized-$(date +%Y%m%d).zip}"
WORK="$(mktemp -d "$HOME/work_dir/tmp/$(date +%Y%m%d)-ccweb-src-copy.XXXX")"
trap 'rm -rf -- "$WORK"' EXIT

cd "$ROOT"
COMMIT="$(git rev-parse --short HEAD)"
DATE="$(date +%Y-%m-%d)"
COPY="$WORK/cc-web-my-copy"
mkdir -p -- "$COPY"
git archive --format=tar HEAD | tar -x -C "$COPY"
cp -- UPDATES.md "$COPY/UPDATES.md"

ME="$(id -un)"
[ -n "$ME" ] && [ -n "${HOME:-}" ] || { echo "无法确定用户名或 HOME" >&2; exit 1; }
SED_ARGS=(
  -e "s#${HOME}/Tools/cc-web-my#.#g"
  -e "s#${ME}#demo-user#g"
  -e 's#10\.[0-9]\{1,3\}\.[0-9]\{1,3\}\.[0-9]\{1,3\}#10.0.0.0#g'
)
if [ -n "${CC_WEB_SANITIZE_ORG:-}" ]; then
  SED_ARGS+=(-e "s#${CC_WEB_SANITIZE_ORG}#示例员工标准版#g")
else
  echo "警告：未设置 CC_WEB_SANITIZE_ORG，组织名不会被替换" >&2
fi

find "$COPY" -type f \( -name '*.md' -o -name '*.js' -o -name '*.json' \
  -o -name '*.html' -o -name '*.css' -o -name '*.bat' -o -name '*.example' \) -print0 \
 | xargs -0 sed -i "${SED_ARGS[@]}"

cat > "$COPY/代码副本说明.md" <<EOF
# 代码副本说明

本目录是 cc-web 个人分叉 \`my\` 分支的源码快照，随 wiki 图解一起发布，供对照功能实现使用。

- 上游：https://github.com/ZgDaniel/cc-web （基线 \`v1.5.1\`）
- 快照提交：\`$COMMIT\`（$DATE，\`my\` 分支）
- \`UPDATES.md\` 采用打包时工作区的版本。

## 已排除

- \`.env\` 与所有本地配置：\`config/\`（含 token、通知 webhook、用量缓存）
- 运行数据：\`logs/\`、\`sessions/\`（本机真实 CLI 会话记录）
- 依赖目录：\`node_modules/\`
- 版本库：\`.git/\`
- 与发布无关的本地未提交改动

## 已脱敏

- 本机绝对路径 \`/home/<user>/Tools/cc-web-my\` → 相对路径 \`.\`
- 内网地址 → \`10.0.0.0\`
- 个人用户名与默认用量账号 → \`demo-user\`（含 \`server.js\` 的 \`endUser\` 默认值与回归脚本中的测试夹具）
- 组织名 → \`示例员工标准版\`

代码中其余 \`sk-regression-model\`、\`test-token\`、\`Llmproxy!234\` 等均为回归脚本内的测试夹具，不是真实凭据。

## 运行

\`\`\`bash
npm install   # 副本未带 node_modules
npm start
\`\`\`
EOF

cd "$WORK"
rm -f -- "$OUT"
zip -qr "$OUT" cc-web-my-copy
echo "$OUT"
