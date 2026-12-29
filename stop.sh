#!/bin/bash
# 停止由 start.sh 启动的本地识别服务
set -euo pipefail

cd "$(dirname "$0")"
ROOT="$(pwd)"
PORT="${PORT:-8765}"

info() { printf '\033[1;34m[停止]\033[0m %s\n' "$*"; }

PIDS="$(lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t 2>/dev/null || true)"
if [ -z "$PIDS" ]; then
  info "没有发现运行中的服务（端口 $PORT）。"
  exit 0
fi

STOPPED=0
for pid in $PIDS; do
  CMD="$(ps -p "$pid" -o command= 2>/dev/null || true)"
  CWD="$(lsof -a -p "$pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -1 || true)"
  if [[ "$CMD" == *"server.py"* ]] && { [ "$CWD" = "$ROOT" ] || [[ "$CMD" == *"$ROOT/server.py"* ]]; }; then
    kill "$pid" 2>/dev/null || true
    info "已发送停止信号 (PID $pid)"
    STOPPED=1
  else
    info "端口 $PORT 被其他进程占用，未处理 (PID $pid: $CMD)"
  fi
done

if [ "$STOPPED" = "1" ]; then
  for _ in $(seq 1 30); do
    lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t >/dev/null 2>&1 || break
    sleep 0.1
  done
  LEFT="$(lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t 2>/dev/null || true)"
  if [ -n "$LEFT" ]; then
    kill -9 $LEFT 2>/dev/null || true
    sleep 0.3
  fi
  if lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t >/dev/null 2>&1; then
    info "端口 $PORT 仍被占用，请手动检查。"
    exit 1
  fi
  info "服务已停止。"
fi
