#!/bin/sh
# macOS / Linux 启动脚本：./start.sh（关掉终端或 Ctrl+C 停止）
cd "$(dirname "$0")" || exit 1
for py in python3 python; do
  if command -v "$py" >/dev/null 2>&1 && "$py" -c 'import sys; sys.exit(sys.version_info < (3, 8))' 2>/dev/null; then
    exec "$py" app/server.py "$@"
  fi
done
echo "Python 3.8+ was not found. Install it from https://www.python.org/downloads/ (macOS: brew install python)," >&2
echo "or download a ready-to-run build from the GitHub Releases page." >&2
exit 1
