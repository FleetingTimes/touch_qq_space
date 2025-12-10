# QQ 空间批量访问自动化（touch_qq_space）

本项目使用 Playwright 驱动浏览器，实现：登录一个 QQ 账号后，按轮次循环访问 `access_qq.txt` 中列出的多个 QQ 空间，并支持会话持久化、自动重登与无头服务器的二维码登录。

## 功能概述
- 读取 `access_qq.txt`（每行一个 QQ 号，支持空行和 `#` 注释）。
- 使用持久化浏览器上下文保存登录状态（`--userData`），后续免扫码运行。
- 访问策略为按轮次循环（Round-Robin）：每一轮遍历列表内的所有 QQ，累计执行 `repeat` 轮。
- 支持访问间隔与随机抖动，降低触发风控的概率。
- 无头服务器可开启“二维码截图服务”，通过 Cloudflared 暴露到公网安全入口，远程扫码登录。
- 会话失效自动重登，可在运行过程中再次展示二维码以人工扫码恢复。
- 访问异常自动截图到 `./screenshots/` 便于排查。

## 快速开始（本地）
- 安装依赖：
  - `npm i`
  - `npx playwright install chromium`
- 准备 QQ 列表：编辑 `access_qq.txt`
- 干运行（不启动浏览器，仅打印访问计划）：
  - `node visit_qzone.js --file access_qq.txt --repeat 2 --dry-run true`
- 本地登录并访问（可视化浏览器）：
  - `node visit_qzone.js --file access_qq.txt --repeat 14000 --interval 2 --jitter 1 --headless false --channel chrome`

## 云服务器部署（Ubuntu 22.04）
- 推荐目录：`/var/apps/qzone-visit`（避免影响主站 `/var/www/app`）
- 创建服务账户（无登录权限）：
  - `sudo mkdir -p /var/apps/qzone-visit`
  - `sudo useradd -r -s /usr/sbin/nologin -d /var/apps/qzone-visit -M qzone`
  - `sudo chown -R qzone:qzone /var/apps/qzone-visit`
  - `sudo passwd -l qzone`
- 安装 Node.js（系统级）：
  - `curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -`
  - `sudo apt-get install -y nodejs`
- 安装 Playwright 及依赖：
  - `sudo -u qzone -H npm ci`
  - `sudo -u qzone -H npx playwright install chromium`
  - `sudo -u qzone -H npx playwright install-deps`
- Cloudflared Tunnel 暴露二维码页（示例）：
  - 在 `/root/.cloudflared/config.yml` 的 `ingress` 中添加：
    ```
    - hostname: qr.shiyan.online
      service: http://localhost:8088
    ```
  - 二维码服务仅监听 `127.0.0.1:8088`，外部通过 Cloudflared 转发（代码绑定位置见下文）。

### 首次服务器登录（扫码）
- 启动无头登录并开启二维码服务：
  - `sudo -u qzone -H node /var/apps/qzone-visit/visit_qzone.js --file /var/apps/qzone-visit/access_qq.txt --repeat 3 --interval 8 --jitter 4 --headless true --qrServer true --qrPort 8088 --loginTimeoutSec 180 --userData /var/apps/qzone-visit/.auth/qzone-user-data`
- 打开浏览器访问：`https://qr.shiyan.online/`，完成扫码登录。
- 登录成功后，脚本自动关闭二维码服务并进入访问流程。

### 长期运行（免扫码）
- 直接运行（会话仍有效时）：
  - `sudo -u qzone -H node /var/apps/qzone-visit/visit_qzone.js --file /var/apps/qzone-visit/access_qq.txt --repeat 5 --interval 8 --jitter 4 --headless true --userData /var/apps/qzone-visit/.auth/qzone-user-data --loginOnStart false --autoRelogin true`
- 若会话失效，希望运行过程中也能远程扫码恢复：
  - `sudo -u qzone -H node /var/apps/qzone-visit/visit_qzone.js --file /var/apps/qzone-visit/access_qq.txt --repeat 5 --interval 8 --jitter 4 --headless true --userData /var/apps/qzone-visit/.auth/qzone-user-data --loginOnStart false --autoRelogin true --qrDuringRun true --loginTimeoutSec 180`

### 守护运行（可选）
- `nohup`：`nohup node visit_qzone.js … > /var/apps/qzone-visit/run.log 2>&1 &`
- `pm2`：`pm2 start visit_qzone.js --name qzone-visit -- --file /var/apps/qzone-visit/access_qq.txt --repeat 5 --interval 8 --jitter 4 --headless true --userData /var/apps/qzone-visit/.auth/qzone-user-data`
- `systemd` 示例（`/etc/systemd/system/qzone-visit.service`）：
  ```
  [Unit]
  Description=QZone Visit Automation
  After=network.target

  [Service]
  User=qzone
  WorkingDirectory=/var/apps/qzone-visit
  ExecStart=/usr/bin/node /var/apps/qzone-visit/visit_qzone.js --file /var/apps/qzone-visit/access_qq.txt --repeat 5 --interval 8 --jitter 4 --headless true --userData /var/apps/qzone-visit/.auth/qzone-user-data
  Restart=always
  Environment=NODE_ENV=production

  [Install]
  WantedBy=multi-user.target
  ```

## 参数详解
- `--file` QQ 号文件路径，默认 `./access_qq.txt`
- `--repeat` 轮次，总共访问多少轮，默认 `3`
- `--interval` 两次访问间隔（秒），默认 `5`
- `--jitter` 随机抖动最大值（秒），默认 `3`
- `--headless` 是否无头模式，默认 `false`
- `--channel` 浏览器通道，默认 `chrome`（失败回退到 `msedge` 或内置 Chromium）
- `--userData` 会话持久化目录，默认 `./.auth/qzone-user-data`
- `--dry-run` 仅打印访问计划，不启动浏览器
- `--userAgent` 指定 UA（提升跨环境会话复用的成功率）
- `--qrServer` 启动二维码截图服务（仅登录阶段使用），默认 `false`
- `--qrDir` 二维码截图目录，默认 `./.auth/qr`
- `--qrPort` 二维码服务端口，默认 `8088`（仅监听 `127.0.0.1`）
- `--loginTimeoutSec` 登录等待超时秒数，默认 `120`
- `--autoRelogin` 会话失效时自动重登，默认 `true`
- `--qrDuringRun` 在运行过程中也启用二维码服务（配合自动重登），默认 `false`
- `--loginOnStart` 程序启动时是否强制登录，默认 `true`

## 访问策略与行为
- 轮次循环（Round-Robin）：每轮遍历列表内所有 QQ，共执行 `repeat` 轮。
- 访问失败会截图到 `./screenshots/` 并继续后续任务。
- 登录检测：访问后若检测到登录页或 `#login_frame`，在 `--autoRelogin true` 时会自动触发登录流程；若 `--qrDuringRun true`，则在运行中启动二维码服务以人工扫码恢复。

## 安全与风控建议
- 二维码服务仅监听 `127.0.0.1`，对外仅通过 Cloudflared 转发；建议为 `qr.shiyan.online` 配置 Cloudflare Access 访问策略。
- 会话目录与权限：
  - `chmod 700 -R /var/apps/qzone-visit/.auth`
  - `chmod 600 /var/apps/qzone-visit/access_qq.txt`
- 访问节奏建议：从 `--interval 8 --jitter 4` 起步，避免过快触发风控。
- 浏览器品牌与 UA 保持一致性，提升会话复用成功率（例如统一使用 Chrome 通道与 Linux Chrome UA）。

## 故障排查
- “登录超时”：
  - 原因：启动时强制登录（`--loginOnStart true`）但未扫码或二维码服务未开启；
  - 解决：首次登录使用 `--qrServer true` 并扫码；或设置 `--loginOnStart false`，并在运行中启用 `--qrDuringRun true`。
- “npm: command not found”：
  - 原因：未安装系统级 Node.js/npm；
  - 解决：按上文安装 Node.js 20，并以服务账户运行。
- 频繁失效：
  - 解决：适度提高间隔与抖动；统一 UA 与浏览器通道；必要时开启运行期二维码以便随时扫码。

## 项目结构
- `visit_qzone.js` 主脚本
- `access_qq.txt` QQ 号列表文件
- `package.json` 依赖与脚本配置
- `package-lock.json` 依赖锁定（建议使用 `npm ci`）
- 运行时：`.auth/qzone-user-data`（会话数据）、`.auth/qr/qr.png`（二维码截图）、`screenshots/`（访问异常截图）

## 关键代码位置
- 启动持久化上下文（含 UA 与通道回退）：`visit_qzone.js:130`
- 二维码服务（仅监听本机回环）：`visit_qzone.js:177`、`visit_qzone.js:203`
- 登录等待与二维码轮询：`visit_qzone.js:218`
- 启动时登录策略：`visit_qzone.js:297`
- 自动重登检测与重试：`visit_qzone.js:304`、`visit_qzone.js:309`
- 轮次循环访问：`visit_qzone.js:305`

## 许可证
- `ISC`（见 `package.json`）

---
如需：
- 增加代理池支持、访问顺序随机化（`--shuffle true`）、或系统日志/告警通知，请提出需求，我可继续扩展脚本并完善文档。
