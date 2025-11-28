#!/usr/bin/env node
/**
 * 功能说明：
 * - 使用本机浏览器（优先 Chrome，其次 Edge）打开 QQ 空间首页并登录一次（建议扫码登录）；
 * - 从指定文件（默认 ./access_qq.txt）读取多个 QQ 号；
 * - 使用已登录的会话，依次访问每个 QQ 号的 QQ 空间页面；
 * - 支持对每个目标进行多次访问，可设置间隔与随机抖动，避免过快触发风控；
 * - 自动创建本地会话目录，持久化登录状态，后续可免登录直接访问；
 * - 针对无桌面服务器，提供“二维码截图服务”，无头模式下也可扫码登录；
 *
 * 使用示例：
 *   node visit_qzone.js --file access_qq.txt --repeat 3 --interval 5 --headless false
 *   node visit_qzone.js --file access_qq.txt --repeat 3 --interval 8 --jitter 4 --headless true --qrServer true --qrPort 8088
 *
 * 参数说明：
 *   --file       读取 QQ 号的文本文件路径（每行一个 QQ，允许空行和注释）
 *   --repeat     每个 QQ 空间访问的重复次数（默认 3）
 *   --interval   两次访问之间的基础间隔秒数（默认 5）
 *   --jitter     额外随机抖动秒数的最大值（默认 3）
 *   --headless   是否无头模式（默认 false；登录需要可视化，建议 false）
 *   --channel    浏览器通道（默认 chrome；可选 msedge）
 *   --userData   持久化用户数据目录（默认 ./.auth/qzone-user-data）
 *   --dry-run    只打印将要访问的链接，不实际启动浏览器
 *   --userAgent  访问时使用的 UA 字符串（提升会话复用兼容性）
 *   --qrServer   是否开启二维码截图服务（无头服务器扫码登录时设为 true）
 *   --qrDir      二维码截图目录（默认 ./.auth/qr）
 *   --qrPort     二维码服务端口（默认 8088）
 *   --loginTimeoutSec 登录等待最长秒数（默认 120）
 *
 * 重要提示：
 * - QQ 空间的登录页通常是嵌套 iframe 的二维码登录组件，建议使用扫码登录；
 * - 初次登录后，会话数据保存在 --userData 指定的目录，后续运行脚本可直接复用；
 * - 为了降低风控风险，脚本默认加入了访问间隔与随机抖动，请勿设置过小；
 * - 在无头服务器上，如果启用 --qrServer，可通过浏览器访问服务器的 /index 页面查看二维码截图并扫码登录。
 */

const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const http = require('http');

/**
 * 解析命令行参数为键值对
 * 说明：
 * - 支持形如 `--key value` 或仅 `--flag`（布尔 true）两种形式；
 * - 未提供的键保持 undefined，由后续使用处决定默认值；
 * 返回示例：
 *   { file: 'access_qq.txt', repeat: '3', headless: 'true', ... }
 */
function parseArgs() {
  const args = process.argv.slice(2);
  const config = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith('--')) {
      const key = arg.replace(/^--/, '');
      const next = args[i + 1];
      if (next && !next.startsWith('--')) {
        config[key] = next;
        i++;
      } else {
        config[key] = true;
      }
    }
  }
  return config;
}

/**
 * 读取 QQ 号文件，过滤无效行与非数字字符，去重后返回数组
 * 规则：
 * - 支持空行与以 `#` 开头的注释行（跳过处理）；
 * - 对每行进行非数字字符清洗，仅保留 0-9；
 * - 简单长度校验（>=5）以剔除明显异常内容；
 * - 使用 Set 去重，返回唯一 QQ 号数组。
 */
function readQQNumbers(filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`找不到文件：${filePath}。请确保在项目根目录提供 access_qq.txt`);
  }
  const raw = fs.readFileSync(filePath, 'utf-8');
  const lines = raw.split(/\r?\n/);
  const set = new Set();
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue; // 跳过空行与注释
    const digits = trimmed.replace(/[^0-9]/g, ''); // 仅保留数字
    if (digits.length >= 5) set.add(digits);
  }
  return Array.from(set);
}

/**
 * 简单的同步延时
 * 用于：
 * - 登录状态轮询；
 * - 两次访问之间的停留以降低风控风险。
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 确保目录存在
 * - 若不存在则递归创建；
 * - 用于用户数据目录、截图目录等。
 */
function ensureDir(dir) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

/**
 * 构造 QQ 空间个人主页的访问 URL
 * - 附带时间戳查询参数以规避部分缓存；
 */
function buildQzoneUrl(qq) {
  const ts = Date.now();
  return `https://user.qzone.qq.com/${qq}?ts=${ts}`;
}

/**
 * 启动持久化浏览器上下文
 * 说明：
 * - 使用 `launchPersistentContext` 以指定 `userDataDir`，持久化 cookie、存储等；
 * - 优先尝试系统浏览器通道（chrome/msedge），失败则回退到内置 Chromium；
 * - 可选传入 `userAgent`，用于在不同环境下提升登录态复用成功率；
 */
async function launchBrowserContext(opts) {
  const { headless, channel, userDataDir, userAgent } = opts;
  ensureDir(userDataDir);
  // 优先尝试指定通道
  try {
    return await chromium.launchPersistentContext(userDataDir, {
      headless: headless,
      channel: channel, // 'chrome' 或 'msedge'
      viewport: { width: 1280, height: 800 },
      userAgent: userAgent || undefined,
    });
  } catch (e) {
    console.warn(`使用 ${channel} 启动失败，尝试备用浏览器：`, e.message);
  }
  // 备用：改用 Edge
  try {
    return await chromium.launchPersistentContext(userDataDir, {
      headless: headless,
      channel: 'msedge',
      viewport: { width: 1280, height: 800 },
      userAgent: userAgent || undefined,
    });
  } catch (e) {
    console.warn(`使用 msedge 启动失败，尝试 Playwright 内置 Chromium：`, e.message);
  }
  // 最后：Playwright 内置（可能只有无头 shell）
  return await chromium.launchPersistentContext(userDataDir, {
    headless: headless,
    viewport: { width: 1280, height: 800 },
    userAgent: userAgent || undefined,
  });
}

/**
 * 等待用户完成 QQ 空间登录：
 * - 进入 qzone.qq.com 后，等待页面从“登录框”切换到“主页/动态”等元素
 * - 由于登录组件是 iframe，直接判断 URL 与关键元素的可见性
 */
/**
 * 启动极简二维码截图服务
 * 作用：
 * - 在无头服务器上展示登录框截图（二维码通常位于 `#login_frame`）；
 * - 通过周期刷新 `<img src="/qr.png">` 的方式，近实时查看二维码；
 * 说明：
 * - 仅用于登录阶段的临时查看，登录完成后自动关闭；
 * - 非生产 Web 服务，未做鉴权与复杂路由，请注意访问控制（安全组/防火墙）。
 */
function startQrServer(staticDir, port) {
  ensureDir(staticDir);
  const indexPath = path.join(staticDir, 'index.html');
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="refresh" content="2"><title>QQ扫码</title><style>body{margin:0;background:#111;display:flex;align-items:center;justify-content:center;height:100vh}img{max-height:80vh}</style></head><body><img src="/qr.png?ts=${Date.now()}" /></body></html>`;
  fs.writeFileSync(indexPath, html, 'utf-8');
  const server = http.createServer((req, res) => {
    if (req.url && req.url.startsWith('/qr.png')) {
      const p = path.join(staticDir, 'qr.png');
      if (fs.existsSync(p)) {
        res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-cache' });
        fs.createReadStream(p).pipe(res);
      } else {
        res.writeHead(404);
        res.end('no qr');
      }
      return;
    }
    if (!req.url || req.url === '/' || req.url.startsWith('/index')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(fs.readFileSync(indexPath, 'utf-8'));
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  // 仅绑定到本机回环地址，避免对外网直接暴露端口；与 cloudflared 的 `service: http://localhost:<port>` 配置配合使用
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

/**
 * 等待并确保已登录
 * 流程：
 * - 打开 `https://qzone.qq.com/`；
 * - 轮询检测是否还存在 `#login_frame`（登录 iframe）；
 * - 若存在且开启 `qrServer`，对登录框截图保存为 `qr.png` 并供 HTTP 服务展示；
 * - 检测到 URL 包含 `user.qzone.qq.com` 或不再出现登录框则认为登录成功；
 * 参数：
 * - timeoutMs：最长等待毫秒数；
 * - qrDir：二维码截图目录；
 * - enableQrServer/qrPort：是否开启二维码服务及端口。
 */
async function ensureLoggedIn(page, opts = {}) {
  const timeoutMs = Number(opts.timeoutMs || 120000);
  const qrDir = opts.qrDir ? String(opts.qrDir) : null;
  const enableQrServer = Boolean(opts.enableQrServer || false);
  const qrPort = Number(opts.qrPort || 8088);
  let server = null;
  if (enableQrServer && qrDir) {
    server = await startQrServer(qrDir, qrPort);
  }
  await page.goto('https://qzone.qq.com/', { waitUntil: 'domcontentloaded' });
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const url = page.url();
    const frameEl = page.locator('#login_frame');
    const hasFrame = await frameEl.count();
    if (!hasFrame || url.includes('user.qzone.qq.com')) {
      await sleep(2000);
      if (server) server.close();
      return true;
    }
    if (qrDir) {
      try {
        ensureDir(qrDir);
        const qrPath = path.join(qrDir, 'qr.png');
        await frameEl.screenshot({ path: qrPath });
      } catch (_) {}
    }
    await sleep(1000);
  }
  if (server) server.close();
  throw new Error('登录超时');
}

/**
 * 主流程：读取文件、登录、依次访问
 * 步骤：
 * 1) 解析参数与默认值；
 * 2) 读取 QQ 列表并做基本校验；
 * 3) dry-run 时打印计划退出；
 * 4) 启动持久化浏览器上下文并确保登录；
 * 5) 依次访问各 QQ 空间，按设定节奏停留；
 * 6) 发生异常时保存截图以便排查。
 */
async function main() {
  const args = parseArgs();
  const filePath = path.resolve(process.cwd(), args.file || 'access_qq.txt');
  const repeat = Number(args.repeat || 3);
  const intervalSec = Number(args.interval || 5);
  const jitterSec = Number(args.jitter || 3);
  const headless = String(args.headless || 'false') === 'true';
  const channel = String(args.channel || 'chrome');
  const userDataDir = path.resolve(process.cwd(), args.userData || path.join('.auth', 'qzone-user-data'));
  const dryRun = Boolean(args['dry-run'] || false);
  const userAgent = args.userAgent ? String(args.userAgent) : null;
  const qrServer = String(args.qrServer || 'false') === 'true';
  const qrDir = path.resolve(process.cwd(), args.qrDir || path.join('.auth', 'qr'));
  const qrPort = Number(args.qrPort || 8088);
  const loginTimeoutSec = Number(args.loginTimeoutSec || 120);
  const autoRelogin = String(args.autoRelogin || 'true') === 'true';
  const qrDuringRun = String(args.qrDuringRun || 'false') === 'false' ? false : true; // 默认为 false，需显式开启
  const loginOnStart = String(args.loginOnStart || 'true') === 'true';

  // 读取 QQ 列表
  const qqList = readQQNumbers(filePath);
  if (qqList.length === 0) {
    console.log('在文件中没有有效的 QQ 号。请确保每行一个纯数字 QQ 号。');
    return;
  }

  // dry-run 模式：按轮次输出顺序并退出
  if (dryRun) {
    console.log(`[DRY-RUN] 按轮次循环访问（共 ${repeat} 轮，每轮遍历列表顺序）`);
    for (let round = 1; round <= repeat; round++) {
      console.log(`-- 轮次 ${round} --`);
      for (const qq of qqList) {
        const url = buildQzoneUrl(qq);
        console.log(`${qq}\t${url}`);
      }
    }
    return;
  }

  // 启动持久化浏览器上下文
  const context = await launchBrowserContext({ headless, channel, userDataDir, userAgent });
  const page = await context.newPage();

  // 启动时登录策略：
  // - loginOnStart=true：强制确保登录（首次运行或会话失效时建议开启 qrServer）
  // - loginOnStart=false：跳过启动登录，依赖循环中的 autoRelogin + qrDuringRun
  if (loginOnStart) {
    await ensureLoggedIn(page, { timeoutMs: loginTimeoutSec * 1000, qrDir, enableQrServer: qrServer, qrPort });
  }

  // 逐轮循环访问（Round-Robin）：每一轮依次访问列表中的 QQ，一共 repeat 轮
  // 辅助：判断当前页面是否处于“需登录”状态
  async function needsLogin(p) {
    const urlNow = p.url();
    const hasFrame = await p.locator('#login_frame').count();
    if (hasFrame) return true;
    if (urlNow.includes('ptlogin') || urlNow.includes('xui.ptlogin2.qq.com')) return true;
    return false;
  }

  for (let round = 1; round <= repeat; round++) {
    console.log(`[访问轮次] 第${round}/${repeat}`);
    for (const qq of qqList) {
      const url = buildQzoneUrl(qq);
      console.log(`[访问] 轮次=${round} QQ=${qq} -> ${url}`);
      try {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
        // 若访问后发现会话已失效，则按需自动重登并重试一次
        if (autoRelogin && await needsLogin(page)) {
          console.log('[会话失效] 触发自动重登...');
          await ensureLoggedIn(page, { timeoutMs: loginTimeoutSec * 1000, qrDir, enableQrServer: qrDuringRun, qrPort });
          console.log('[会话恢复] 重新访问目标空间');
          await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
        }
        // 简单等待一段时间，模拟真实停留，避免被认为是异常访问
        const baseMs = intervalSec * 1000;
        const jitterMs = Math.floor(Math.random() * (jitterSec * 1000));
        await sleep(baseMs + jitterMs);
      } catch (err) {
        console.error(`[错误] 访问 QQ=${qq} 时出错：`, err.message);
        // 保存截图以便排查（例如空间权限、风控提示）
        const shotsDir = path.resolve(process.cwd(), 'screenshots');
        ensureDir(shotsDir);
        const fileName = `qq_${qq}_round_${round}_${Date.now()}.png`;
        const shotPath = path.join(shotsDir, fileName);
        try { await page.screenshot({ path: shotPath, fullPage: true }); } catch (_) {}
      }
    }
  }

  console.log('全部访问完成。即将关闭浏览器。');
  await context.close();
}

// 入口
main().catch((e) => {
  console.error('程序异常退出：', e);
  process.exit(1);
});
