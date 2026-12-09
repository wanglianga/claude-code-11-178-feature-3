#!/usr/bin/env bash
# 一键本地启动双屏沟通板（使用容器预装 Python 3.12，仅标准库）。
set -euo pipefail
cd "$(dirname "$0")/.."

PY="${PYTHON_BIN:-}"
if [ -z "$PY" ]; then
  if [ -x /opt/python-3.12/bin/python3 ]; then
    PY=/opt/python-3.12/bin/python3
  else
    PY=python3
  fi
fi

HOST="${HOST:-127.0.0.1}"
PORT="${PORT:-8080}"

# 修改 src/ 后自动重建发布产物，避免运行时读到旧 dist/
"$PY" build.py

echo "启动双屏沟通板: http://${HOST}:${PORT}/"
echo "  表达者屏: http://${HOST}:${PORT}/"
echo "  搭档屏:   http://${HOST}:${PORT}/?peer"
exec "$PY" lab.py dist --host "$HOST" --port "$PORT" "$@"
