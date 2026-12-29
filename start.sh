#!/bin/bash
# 一键启动：准备 Python 环境 → 安装依赖 → 下载模型 → 启动本地服务并打开网页
set -euo pipefail

cd "$(dirname "$0")"
ROOT="$(pwd)"
VENV="$ROOT/.venv"
PORT="${PORT:-8765}"
export PORT

info() { printf '\033[1;34m[启动]\033[0m %s\n' "$*"; }
fail() { printf '\033[1;31m[错误]\033[0m %s\n' "$*" >&2; exit 1; }

# ---------- 1. 选择 Python（3.9–3.15，Intel / Apple Silicon 均可） ----------
PY=""
for cand in python3.12 python3.13 python3.11 python3.10 python3.9 python3.14 python3.15 python3; do
  if command -v "$cand" >/dev/null 2>&1; then
    if "$cand" -c 'import sys; v=sys.version_info[:2]; raise SystemExit(0 if (3,9) <= v <= (3,15) else 1)' 2>/dev/null; then
      PY="$cand"
      break
    fi
  fi
done
[ -n "$PY" ] || fail "未找到 Python 3.9–3.15。请先安装（例如: brew install python@3.12）后重试。"
info "使用 $("$PY" --version 2>&1) ($PY)"

# ---------- 2. 创建虚拟环境 ----------
if [ ! -x "$VENV/bin/python" ]; then
  info "创建虚拟环境 .venv ..."
  "$PY" -m venv "$VENV" || fail "创建虚拟环境失败。"
fi
VPY="$VENV/bin/python"
info "虚拟环境 Python: $("$VPY" --version 2>&1)"

# ---------- 3. 安装依赖（requirements.txt 变化时才重装） ----------
REQ_HASH="$(shasum -a 256 requirements.txt | awk '{print $1}')"
if [ ! -f "$VENV/.deps-ok" ] || [ "$(cat "$VENV/.deps-ok" 2>/dev/null || true)" != "$REQ_HASH" ]; then
  info "安装 Python 依赖 ..."
  MIRROR="${PIP_INDEX_URL:-https://pypi.tuna.tsinghua.edu.cn/simple}"
  "$VPY" -m pip install -q --disable-pip-version-check -i "$MIRROR" -r requirements.txt \
    || "$VPY" -m pip install -q --disable-pip-version-check -r requirements.txt \
    || fail "依赖安装失败，请检查网络后重试。"
  echo "$REQ_HASH" > "$VENV/.deps-ok"
fi

# ---------- 4. 下载模型（已存在则自动跳过） ----------
info "检查语音识别模型（首次约 200MB，之后秒过）..."
"$VPY" download_models.py || fail "模型下载失败，请检查网络或设置 HF_ENDPOINT 后重试。"

# ---------- 5. 启动服务并打开浏览器 ----------
info "启动本地服务 http://127.0.0.1:$PORT （按 Ctrl+C 退出）"
"$VPY" server.py &
SERVER_PID=$!
cleanup() {
  kill "$SERVER_PID" 2>/dev/null || true
  wait "$SERVER_PID" 2>/dev/null || true
}
trap cleanup INT TERM EXIT

READY=0
for _ in $(seq 1 240); do
  if curl -fsS "http://127.0.0.1:$PORT/api/status" >/dev/null 2>&1; then
    READY=1
    break
  fi
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    fail "服务启动失败（端口 $PORT 可能被占用，可用 PORT=8766 ./start.sh 更换端口）。"
  fi
  sleep 0.5
done
[ "$READY" = "1" ] || fail "服务启动超时。"

if [ -z "${NO_OPEN:-}" ] && command -v open >/dev/null 2>&1; then
  open "http://127.0.0.1:$PORT"
fi
info "页面已打开。用 Chrome 访问，首次会请求麦克风/屏幕共享权限。"
wait "$SERVER_PID"
