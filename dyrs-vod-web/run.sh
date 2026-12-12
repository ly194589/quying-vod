#!/bin/sh
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
PORT_VALUE="${PORT:-8000}"

while [ $# -gt 0 ]; do
  case "$1" in
    -p)
      PORT_VALUE="${2:-$PORT_VALUE}"
      shift 2
      ;;
    *)
      shift
      ;;
  esac
done

# 加载环境变量文件：自身目录或上一级（build.sh 产物在 dist/，env 文件留在项目根）。
# 已存在的环境变量优先，不被文件覆盖。
for env_file in "$SCRIPT_DIR/.env.local" "$SCRIPT_DIR/../.env.local"; do
  if [ -f "$env_file" ]; then
    while IFS= read -r line || [ -n "$line" ]; do
      case "$line" in
        ''|\#*) continue ;;
      esac
      key=${line%%=*}
      value=${line#*=}
      case "$key" in
        ''|*[!A-Za-z0-9_]*) continue ;;
      esac
      eval "current=\${$key-}"
      if [ -z "${current:-}" ]; then
        export "$key=$value"
      fi
    done < "$env_file"
    break
  fi
done

export PORT="$PORT_VALUE"
exec node "$SCRIPT_DIR/server.mjs"
