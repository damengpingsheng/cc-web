#!/usr/bin/env bash
# 启动用于截图与演示的隔离 cc-web 实例（默认 18002）和用量 mock（默认 18099）。
# 演示会话与用量快照来自 fixtures/，与真实会话、真实配置完全隔离。
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
RUNTIME="${CC_WEB_RUNTIME_DIR:-$HOME/work_dir/tmp/cc-web-wiki-runtime}"
PORT="${CC_WEB_DEMO_PORT:-18002}"
MOCK_PORT="${CC_WEB_MOCK_PORT:-18099}"

: "${CC_WEB_PASSWORD:?请先导出 CC_WEB_PASSWORD（密码不写入任何文件）}"

mkdir -p -- "$RUNTIME/config" "$RUNTIME/sessions" "$RUNTIME/logs"
cp -n -- "$HERE/../fixtures/demo-sessions/"*.json "$RUNTIME/sessions/"
cp -n -- "$HERE/../fixtures/demo-config/"*.json "$RUNTIME/config/"

node "$HERE/mock-usage.js" "$MOCK_PORT" > "$RUNTIME/logs/mock.log" 2>&1 &
MOCK_PID=$!
trap 'kill "$MOCK_PID" 2>/dev/null || true' EXIT
echo "mock-usage pid $MOCK_PID on 127.0.0.1:$MOCK_PORT"
echo "runtime: $RUNTIME"

cd "$ROOT"
PORT="$PORT" HOST=127.0.0.1 \
CC_WEB_CONFIG_DIR="$RUNTIME/config" \
CC_WEB_SESSIONS_DIR="$RUNTIME/sessions" \
CC_WEB_LOGS_DIR="$RUNTIME/logs" \
CC_WEB_PASSWORD="$CC_WEB_PASSWORD" \
node server.js
