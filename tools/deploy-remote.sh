#!/usr/bin/env bash
# 在服务器上以 root 执行：安装或更新 rfid-vehicle-lookup。由 tools/deploy.sh 上传并调用，不单独运行。
# 用法: bash deploy-remote.sh <stamp> <端口> <对外地址> <是否带新配置文件 yes|no>
set -euo pipefail

stamp="$1"
port="$2"
public_base_url="$3"
has_env="$4"

app=/opt/rfid-vehicle-lookup
data_dir=/var/lib/rfid-vehicle-lookup
data_file="$data_dir/vehicles.json"
etc_dir=/etc/rfid-vehicle-lookup
env_path="$etc_dir/env"
unit=/etc/systemd/system/rfid-vehicle-lookup.service
archive="/tmp/rfid-vehicle-lookup-$stamp.tgz"

# 1. 专用账号和目录：服务用这个账号跑，只能写数据目录
if ! id -u rfid-lookup >/dev/null 2>&1; then
  useradd --system --user-group --home-dir "$data_dir" --shell /usr/sbin/nologin rfid-lookup
fi
install -d -m 750 -o rfid-lookup -g rfid-lookup "$data_dir"

# 2. 代码：先解到新目录装依赖，装成功再整体切换；上一版留在 .prev 供回滚
rm -rf "$app.new"
install -d -m 755 "$app.new"
tar -xzf "$archive" -C "$app.new" --no-same-owner
(cd "$app.new" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error)
chown -R root:root "$app.new"
rm -rf "$app.prev"
if [[ -d "$app" ]]; then mv "$app" "$app.prev"; fi
mv "$app.new" "$app"

# 3. 数据和配置：数据文件只在第一次部署时用示例数据起一个，之后一直沿用
if [[ ! -e "$data_file" ]]; then
  install -m 600 -o rfid-lookup -g rfid-lookup "$app/data/vehicles.json" "$data_file"
  echo "已用示例数据创建 $data_file"
fi
if [[ "$has_env" == yes ]]; then
  install -d -m 750 "$etc_dir"
  install -m 600 -o root -g root "/tmp/rfid-vehicle-lookup-$stamp.env" "$env_path"
fi
rm -f "/tmp/rfid-vehicle-lookup-$stamp.env"

# 4. 开机自启的服务：文件系统只读，只放开数据目录
cat > "$unit" <<'UNIT'
[Unit]
Description=RFID vehicle lookup (query page + admin)
After=network.target

[Service]
Type=simple
User=rfid-lookup
Group=rfid-lookup
WorkingDirectory=/opt/rfid-vehicle-lookup
EnvironmentFile=/etc/rfid-vehicle-lookup/env
ExecStart=/usr/bin/node /opt/rfid-vehicle-lookup/server.mjs
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=/var/lib/rfid-vehicle-lookup
ProtectHome=true
PrivateTmp=true
PrivateDevices=true
ProtectKernelTunables=true
ProtectControlGroups=true
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_NETLINK
MemoryMax=256M

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable rfid-vehicle-lookup >/dev/null 2>&1
systemctl restart rfid-vehicle-lookup

# 5. 防火墙放行端口
if ! ufw status | grep -q "^${port}/tcp "; then
  ufw allow "${port}/tcp" >/dev/null
  echo "防火墙已放行 ${port}/tcp"
fi

# 6. 健康检查：本机直连，不走代理
code=""
for _ in $(seq 1 30); do
  code="$(curl --noproxy '*' -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:${port}/" || true)"
  [[ "$code" == 200 ]] && break
  sleep 0.5
done
rm -f "$archive" "/tmp/rfid-vehicle-lookup-$stamp.sh"

if [[ "$code" != 200 ]]; then
  echo "健康检查失败：HTTP $code" >&2
  journalctl -u rfid-vehicle-lookup -n 30 --no-pager >&2 || true
  exit 1
fi

echo "部署完成"
echo "  查询页    $public_base_url/?t=<标识>"
echo "  管理页面  $public_base_url/admin"
echo "  数据文件  $data_file（旧版的数据文件，只在新版第一次启动时搬进数据库）"
echo "  数据库    $data_dir/vehicles.db"
echo "  配置文件  $env_path"
echo "  服务状态  $(systemctl is-active rfid-vehicle-lookup)"
