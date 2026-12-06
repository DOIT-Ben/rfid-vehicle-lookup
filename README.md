# rfid-vehicle-lookup

轻量级非机动车车辆标签扫码查询页与管理后台（纯原生 Node.js + SQLite，零前端构建，单外部依赖）。

支持手机扫码核验车辆信息（车牌号、脱敏车主姓氏、入网时间、确定性防伪图与全屏水印），并提供多级权限后台、1200 DPI 防拆贴纸生成与 A4 拼版打印、批量导入导出及 30 天回收站恢复。

## 核心特性

- **扫码核验页（`/`、`/mobile/rfidInfo`）**
  - 兼容 `/#/mobile/rfidInfo?uuid=<编号>` 与 `/?t=<编号>` 两种链接格式，支持同页 `hashchange` 切换自动刷新。
  - 公开接口 `/api/vehicle` 强制脱敏车主姓名（仅保留姓氏），全名不出服务端；已禁用车牌直接按查无此车（404）静默拦截，重新启用后即刻恢复。
  - 基于编号确定性生成的 SVG 防伪图（白底、三排圆环、连续波纹、顶层叠印、长车牌自动缩放防截断）与全屏自适应倾斜水印。
  - 点击防伪图支持全屏预览（桌面滚轮缩放、手机双指捏合缩放、拖拽与双击复位）。
- **多级权限管理后台（`/admin`）**
  - 两级权限：**超级管理员**可管理全部车辆、转交录入人归属、查看/恢复回收站、自定义单位与系统名称、管理全部账号；**管理员**仅隔离管理自己录入的车辆与修改自身密码。
  - 内置 SQLite 持久化会话（仅存 SHA-256 哈希，服务重启不掉线，改密/改权/删号实时失效）、`scrypt` 密码哈希、登录延迟、IP 与全局限流、CSP 与同源 `Origin` 防护。
  - 支持车牌**禁用 / 启用**全流程管理：状态筛选胶囊（全部 / 正常 / 已禁用实时计数）、独立状态徽章与禁用行灰显提示、行内一键启停、多选批量启停（按角色范围隔离）、二维码弹窗禁用预警与快捷启用、CSV 导出含状态列。
  - 支持搜索防抖、录入人筛选、20 条分页、CSV 批量导入（单次最高 200 条）与带 BOM 导出、30 天误删回收站一键恢复。
- **高清二维码与防拆贴纸**
  - 单车二维码支持大图预览、一键打开核验页、复制链接与 1024×1024 PNG 下载。
  - 贴纸采用矢量徽标（`public/logo.svg`）按目标像素 1:1 渲染：弹窗预览 600 DPI，保存与打印输出 1200 DPI 无损 PNG；支持预设/自定义底色、打印宽高（mm）微调、方角满铺出血（防模切露白）及单车/多车 A4 拼版打印。
- **极简架构**
  - 仅依赖 Node.js `>= 22.16.0`（使用内置 `node:sqlite` 与 `node:http`）和 `qrcode-generator` 一个依赖包，无打包步骤、低内存占用。

## 快速开始

### 环境要求
- Node.js `>= 22.16.0`（内置 `node:sqlite`）

### 本地运行

```bash
npm install
```

Linux / macOS：
```bash
ADMIN_PASSWORD='change-me-to-a-strong-password' npm start
```

Windows PowerShell：
```powershell
$env:ADMIN_PASSWORD = 'change-me-to-a-strong-password'
npm start
```

启动后默认监听 `http://localhost:8787`：
- 扫码查询页：`http://localhost:8787/#/mobile/rfidInfo?uuid=7KQ2M4XA`
- 管理后台：`http://localhost:8787/admin`（首次启动会用 `ADMIN_PASSWORD` 创建超级管理员 `admin`，之后以 SQLite 数据库为准）

### 运行测试

```bash
npm test
```

## 环境变量配置

可参考 [.env.example](.env.example)：

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `8787` | HTTP 监听端口 |
| `HOST` | `0.0.0.0` | 监听网卡地址 |
| `PUBLIC_BASE_URL` | 空 | 二维码编码使用的外部基址（如 `https://example.com`）。以 `https://` 开头时，登录 Cookie 自动附加 `Secure`，管理后台仅接受本机反向代理转发的 HTTPS 请求 |
| `ADMIN_PASSWORD` | 空 | 仅当数据库中尚无任何管理员账号时，用于初始化超级管理员 `admin` |
| `DATA_FILE` | `data/vehicles.json` | 数据目录定位路径；SQLite 数据库自动创建在同目录下的 `vehicles.db` |
| `SESSION_TTL_HOURS` | `12` | 登录会话有效期（小时） |

## 生产部署与账号维护

### 1. 自定义徽标与名称
- 替换 `public/logo.svg` 即可更换后台顶栏与贴纸中的矢量徽标。
- 登录后进入「设置 → 系统名称」可随时修改「单位名称」与「系统名称」。

### 2. Linux systemd 部署
项目内置 [tools/deploy.sh](tools/deploy.sh) 与 [tools/deploy-remote.sh](tools/deploy-remote.sh)，支持一键部署到带 systemd 的 Linux 主机（最小权限专用系统账号 + 只读文件系统隔离 + `.prev` 回滚目录）：

```bash
DEPLOY_SSH=your-server PUBLIC_BASE_URL=https://example.com bash tools/deploy.sh
```

建议前置 Nginx 提供 HTTPS 并转发 `Host`、`X-Real-IP`、`X-Forwarded-For`、`X-Forwarded-Proto`。

### 3. 命令行管理账号（忘记密码重置）
无需重启服务，改密或改权后旧会话立即失效：

```bash
# 列出账号
node tools/accounts.mjs list

# 新建账号或重置密码/权限（密码通过标准输入传入）
printf '%s\n' 'your-new-strong-password' | node tools/accounts.mjs set admin superadmin

# 删除账号（其录入的车牌保留，归属置空）
node tools/accounts.mjs remove username
```

## 目录结构

```text
rfid-vehicle-lookup/
├── server.mjs            # 服务启动入口
├── src/
│   ├── app.mjs           # HTTP 路由、安全头、ETag、Origin 防护与 API
│   ├── auth.mjs          # scrypt 密码哈希与 SQLite 持久化会话
│   ├── accounts.mjs      # 多级管理员账号存取
│   ├── db.mjs            # SQLite 建表、版本迁移、启动快照与留底清理
│   ├── legacy.mjs        # 旧版 JSON 数据一次性迁移
│   ├── ratelimit.mjs     # 固定窗口限流
│   ├── settings.mjs      # 站点与单位名称配置
│   ├── store.mjs         # 车辆数据与回收站存取
│   └── validate.mjs      # 字段校验与 10 打头 8 位编号生成
├── public/               # 原生前端（查询页、管理后台、防伪图、贴纸画布、原创矢量素材）
├── tools/                # 账号管理 CLI、截图探针、systemd 部署脚本
├── test/                 # node:test 自动化测试套件
└── data/vehicles.json    # 虚构示例数据（仅首次初始化迁移用）
```

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。
