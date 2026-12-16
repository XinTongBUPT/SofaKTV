#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

echo "=========================================="
echo "  SofaKTV 启动中..."
echo "=========================================="

# Ensure common Homebrew / user bin paths exist even when launched from Finder
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$PATH"

if ! command -v node >/dev/null 2>&1; then
  echo ""
  echo "[错误] 未检测到 Node.js（需要 Node >= 22）。"
  echo "请先安装 Node.js：https://nodejs.org/ 或 brew install node"
  exit 1
fi

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo ""
  echo "[错误] 当前 Node.js 版本过低（v$(node -v)），需要 Node >= 22。"
  echo "请升级后再双击启动。"
  exit 1
fi

if ! command -v yt-dlp >/dev/null 2>&1; then
  echo "[提示] 未检测到 yt-dlp，在线搜歌可能无法使用（macOS 可运行: brew install yt-dlp）"
fi

# Auto-update from GitHub when cloned via git
UPDATED_LOCK=0
UPDATED_WEB=0
if [ -d .git ] && command -v git >/dev/null 2>&1; then
  OLD_HEAD="$(git rev-parse HEAD 2>/dev/null || true)"
  echo "[更新] 正在检查 GitHub 最新版本..."
  if git pull --ff-only; then
    NEW_HEAD="$(git rev-parse HEAD 2>/dev/null || true)"
    if [ -n "$OLD_HEAD" ] && [ -n "$NEW_HEAD" ] && [ "$OLD_HEAD" != "$NEW_HEAD" ]; then
      echo "[更新] 已拉取最新代码！"
      if ! git diff --quiet "$OLD_HEAD" "$NEW_HEAD" -- package-lock.json package.json 2>/dev/null; then
        UPDATED_LOCK=1
      fi
      if ! git diff --quiet "$OLD_HEAD" "$NEW_HEAD" -- web/ 2>/dev/null; then
        UPDATED_WEB=1
      fi
    else
      echo "[更新] 当前已是最新版本。"
    fi
  else
    echo "[提示] 无法连接 GitHub 或本地有未提交修改，跳过更新继续启动。"
  fi
fi

if [ ! -d node_modules ] || [ "$UPDATED_LOCK" -eq 1 ]; then
  echo "[安装] 正在安装/更新后端依赖..."
  npm install
fi

if [ ! -d web/dist ] || [ "$UPDATED_WEB" -eq 1 ] || [ ! -d web/node_modules ]; then
  echo "[构建] 正在构建网页端界面..."
  npm run build:web
fi

HTTP_PORT="$(node -e '
try {
  const fs = require("fs");
  const p = fs.existsSync("config.json") ? JSON.parse(fs.readFileSync("config.json", "utf8")).http_port : 8080;
  console.log(Number.isInteger(p) && p > 0 ? p : 8080);
} catch { console.log(8080); }
')"

if [ "$HTTP_PORT" = "80" ]; then
  TV_URL="http://localhost/tv"
else
  TV_URL="http://localhost:${HTTP_PORT}/tv"
fi

echo ""
echo "=========================================="
echo "  大屏地址: $TV_URL"
echo "  提示: 关闭本窗口即可停止 KTV 服务"
echo "=========================================="
echo ""

# Open the TV screen in the default browser once the server starts listening
(
  for _ in $(seq 1 30); do
    if node -e "fetch('$TV_URL').then(()=>process.exit(0)).catch(()=>process.exit(1))" >/dev/null 2>&1; then
      if command -v open >/dev/null 2>&1; then
        open "$TV_URL"
      elif command -v xdg-open >/dev/null 2>&1; then
        xdg-open "$TV_URL" >/dev/null 2>&1 || true
      fi
      exit 0
    fi
    sleep 0.5
  done
) &

exec npm start
