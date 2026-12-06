#!/usr/bin/env bash
# 部署或更新远端 Linux 主机上的 rfid-vehicle-lookup：打包代码 → 上传 → 服务器安装并重启 → 健康检查
# 用法: DEPLOY_SSH=my-server PUBLIC_BASE_URL=https://example.com bash tools/deploy.sh [--password-out <本地文件>]
#   服务器上还没有配置文件时（首次部署）会生成随机管理密码；给了 --password-out 就把密码另存一份到该文件
# 可用环境变量覆盖: DEPLOY_SSH (目标 SSH 别名)、DEPLOY_KEY (可选私钥路径)、
#   DEPLOY_PORT (默认 18080)、PUBLIC_BASE_URL (对外地址前缀，仅首次生成配置文件时写入)
set -euo pipefail

DEPLOY_SSH="${DEPLOY_SSH:?请通过环境变量 DEPLOY_SSH 指定目标主机，例如 DEPLOY_SSH=my-server}"
PORT="${DEPLOY_PORT:-18080}"
PUBLIC_BASE_URL="${PUBLIC_BASE_URL:-https://example.com}"
PASSWORD_OUT=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --password-out) PASSWORD_OUT="$2"; shift 2 ;;
    *) echo "未知参数: $1" >&2; exit 1 ;;
  esac
done

cd "$(dirname "$0")/.."
SSH=(ssh -o BatchMode=yes -o ConnectTimeout=15)
SCP=(scp -q -o BatchMode=yes -o ConnectTimeout=15)
[[ -n "${DEPLOY_KEY:-}" ]] && { SSH+=(-i "$DEPLOY_KEY"); SCP+=(-i "$DEPLOY_KEY"); }
[[ -n "${DEPLOY_PROXY_CMD:-}" ]] && { SSH+=(-o "ProxyCommand=$DEPLOY_PROXY_CMD"); SCP+=(-o "ProxyCommand=$DEPLOY_PROXY_CMD"); }

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
stamp="$(date +%Y%m%d-%H%M%S)"
remote="/tmp/rfid-vehicle-lookup-$stamp"

# 只带运行需要的文件：数据目录里的示例数据只用于服务器上第一次起数据文件
tar -czf "$work/release.tgz" server.mjs src public tools/accounts.mjs package.json package-lock.json data/vehicles.json
"${SCP[@]}" "$work/release.tgz" "$DEPLOY_SSH:$remote.tgz"
"${SCP[@]}" tools/deploy-remote.sh "$DEPLOY_SSH:$remote.sh"

# 服务器上已有配置文件时不动它（重新部署不换密码）；没有时在本地生成，经文件传过去，不出现在命令行和输出里
has_env=no
if ! "${SSH[@]}" "$DEPLOY_SSH" "test -e /etc/rfid-vehicle-lookup/env"; then
  has_env=yes
  password="$(node -e "
    const { randomInt } = require('node:crypto');
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
    console.log(Array.from({ length: 24 }, () => alphabet[randomInt(alphabet.length)]).join(''));
  ")"
  printf 'PORT=%s\nHOST=0.0.0.0\nPUBLIC_BASE_URL=%s\nDATA_FILE=/var/lib/rfid-vehicle-lookup/vehicles.json\nADMIN_PASSWORD=%s\n' \
    "$PORT" "$PUBLIC_BASE_URL" "$password" > "$work/env"
  if [[ -n "$PASSWORD_OUT" ]]; then
    mkdir -p "$(dirname "$PASSWORD_OUT")"
    printf 'ADMIN_PASSWORD=%s\n' "$password" > "$PASSWORD_OUT"
    echo "管理密码已另存到 $PASSWORD_OUT"
  fi
  unset password
  "${SCP[@]}" "$work/env" "$DEPLOY_SSH:$remote.env"
  rm -f "$work/env"
fi

"${SSH[@]}" "$DEPLOY_SSH" "bash $remote.sh $stamp $PORT '$PUBLIC_BASE_URL' $has_env"
