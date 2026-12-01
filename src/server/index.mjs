import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { DEFAULT_PORT, VIEWPORT } from '../shared/protocol.mjs';
import { BrowserSession } from './browser-session.mjs';
import { findBrowserExecutable } from './browser-finder.mjs';
import {
  initStore,
  listSessions,
  getSession,
  createSessionRecord,
  addBranchRecord,
  addReplayRecord,
  deleteSession,
  resolveAssetPath,
} from './store.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(__dirname, '../web');
const PROTOCOL_PATH = path.resolve(__dirname, '../shared/protocol.mjs');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
};

const DEMO_SPACES = [
  {
    id: 'sp-sh-01',
    name: '静安寺云端路演厅',
    city: '上海',
    district: '静安区 · 南京西路',
    capacity: 80,
    pricePerHour: 680,
    features: ['instant', 'projector', 'large'],
    description: '配备 4K 双通道激光投影与无线投屏，步行 3 分钟可达静安寺地铁站，支持即时确认下单。',
  },
  {
    id: 'sp-sh-02',
    name: '陆家嘴滨江创客大厅',
    city: '上海',
    district: '浦东新区 · 陆家嘴',
    capacity: 120,
    pricePerHour: 950,
    features: ['instant', 'projector', 'large'],
    description: '全景落地窗俯瞰黄浦江，含专业会议音响、高清投影仪及签到区，下单即刻锁定档期。',
  },
  {
    id: 'sp-sh-03',
    name: '徐家汇光影讨论室',
    city: '上海',
    district: '徐汇区 · 漕溪北路',
    capacity: 24,
    pricePerHour: 280,
    features: ['instant', 'projector'],
    description: '紧凑高效的多媒体会议室，配短焦投影仪与整面磁性白板，适合需求评审与工作坊。',
  },
  {
    id: 'sp-sh-04',
    name: '新天地梧桐大会场',
    city: '上海',
    district: '黄浦区 · 新天地',
    capacity: 65,
    pricePerHour: 560,
    features: ['instant', 'large'],
    description: '海派砖墙风格大平层空间，自带独立茶歇吧台与分桌座椅，下单后 10 秒内自动排期。',
  },
  {
    id: 'sp-sh-05',
    name: '虹桥枢纽报告厅',
    city: '上海',
    district: '闵行区 · 虹桥商务区',
    capacity: 90,
    pricePerHour: 620,
    features: ['projector', 'large'],
    description: '毗邻虹桥高铁与机场，配备 150 寸电动幕布投影与同传接口，需人工确认设备布置。',
  },
  {
    id: 'sp-sh-06',
    name: '张江科学城灵感舱',
    city: '上海',
    district: '浦东新区 · 张江',
    capacity: 16,
    pricePerHour: 180,
    features: ['instant'],
    description: '安静明亮的研发团队闭门会议空间，千兆双线网络，支持手机扫码即时预订。',
  },
  {
    id: 'sp-bj-01',
    name: '国贸 CBD 晨曦会议中心',
    city: '北京',
    district: '朝阳区 · 国贸',
    capacity: 75,
    pricePerHour: 640,
    features: ['instant', 'projector', 'large'],
    description: '位于东三环核心写字楼群，提供高亮激光投影与标准圆桌布局，适合行业沙龙。',
  },
  {
    id: 'sp-bj-02',
    name: '中关村极客路演厅',
    city: '北京',
    district: '海淀区 · 中关村',
    capacity: 55,
    pricePerHour: 490,
    features: ['projector', 'large'],
    description: '高校院所周边高性价比活动空间，配有高清投影幕布与立麦音响。',
  },
  {
    id: 'sp-hz-01',
    name: '钱江新城云栖空间',
    city: '杭州',
    district: '江干区 · 钱江新城',
    capacity: 40,
    pricePerHour: 360,
    features: ['instant', 'projector'],
    description: '采光充沛的现代培训教室，内置高清投影与分组白板墙，适合设计冲刺营。',
  },
  {
    id: 'sp-sz-01',
    name: '南山科技园湾区发布厅',
    city: '深圳',
    district: '南山区 · 科技园',
    capacity: 110,
    pricePerHour: 780,
    features: ['instant', 'projector', 'large'],
    description: '大型阶梯式技术分享场地，支持超清投影双屏联动，支持在线即时预订。',
  },
];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parsePort() {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--port' && args[i + 1]) {
      const n = Number(args[i + 1]);
      if (Number.isInteger(n) && n > 0 && n <= 65535) return n;
    } else if (args[i].startsWith('--port=')) {
      const n = Number(args[i].slice('--port='.length));
      if (Number.isInteger(n) && n > 0 && n <= 65535) return n;
    }
  }
  const envPort = Number(process.env.PORT);
  if (Number.isInteger(envPort) && envPort > 0 && envPort <= 65535) return envPort;
  return DEFAULT_PORT;
}

function normalizeUrl(rawUrl) {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) {
    throw new Error('请输入有效的网页地址');
  }
  let candidate = trimmed;
  if (!/^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(candidate)) {
    const isLocal = /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|192\.168\.|10\.)/i.test(candidate);
    candidate = `${isLocal ? 'http' : 'https'}://${candidate}`;
  }
  const parsed = new URL(candidate);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`不支持的协议: ${parsed.protocol}`);
  }
  return parsed.toString();
}

function toDataUrl(dataBase64OrUrl) {
  if (!dataBase64OrUrl || typeof dataBase64OrUrl !== 'string') return '';
  return dataBase64OrUrl.startsWith('data:')
    ? dataBase64OrUrl
    : `data:image/jpeg;base64,${dataBase64OrUrl}`;
}

function computeGhostCursor(events, forkTimeMs) {
  if (!Array.isArray(events)) return null;
  let last = null;
  for (const ev of events) {
    if (!ev || (Number(ev.t) || 0) > forkTimeMs) break;
    if (typeof ev.x === 'number' && typeof ev.y === 'number') {
      last = { x: Math.round(ev.x), y: Math.round(ev.y) };
    }
  }
  return last;
}

function sendJson(res, statusCode, data) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendText(res, statusCode, text) {
  res.writeHead(statusCode, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(text);
}

function resolveWebStaticPath(pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  if (!rel || rel.includes('\0')) return null;
  const segments = rel.split('/');
  if (segments.some((s) => !s || s === '.' || s === '..')) return null;
  const resolved = path.resolve(WEB_DIR, ...segments);
  const prefix = (WEB_DIR.endsWith(path.sep) ? WEB_DIR : WEB_DIR + path.sep).toLowerCase();
  if (!resolved.toLowerCase().startsWith(prefix)) return null;
  return resolved;
}

async function serveFile(res, filePath, fallbackMime = 'application/octet-stream') {
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) {
      sendText(res, 404, 'Not Found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || fallbackMime;
    const data = await fs.readFile(filePath);
    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': 'no-store',
    });
    res.end(data);
  } catch (err) {
    if (err.code === 'ENOENT') {
      sendText(res, 404, 'Not Found');
      return;
    }
    sendText(res, 500, `Internal Server Error: ${err.message}`);
  }
}

async function handleDemoSpaces(reqUrl, res) {
  const rawQ = (reqUrl.searchParams.get('q') || '').trim();
  const q = rawQ.toLowerCase();
  const filterParams = reqUrl.searchParams.getAll('filters');
  const filterSet = new Set();
  for (const chunk of filterParams) {
    for (const part of chunk.split(',')) {
      const trimmed = part.trim();
      if (trimmed) filterSet.add(trimmed);
    }
  }
  const activeFilters = Array.from(filterSet);

  // 关键竞态特性：同时选中 2 个筛选项故意慢返回 (650ms)，3 个筛选项快返回 (160ms)
  let delayMs = 30;
  if (activeFilters.length === 2) {
    delayMs = 650;
  } else if (activeFilters.length === 3) {
    delayMs = 160;
  } else if (activeFilters.length === 1) {
    delayMs = 45;
  }

  await sleep(delayMs);

  const items = DEMO_SPACES.filter((space) => {
    if (q) {
      const haystack = `${space.name} ${space.city} ${space.district} ${space.description}`.toLowerCase();
      if (!haystack.includes(q)) return false;
    }
    for (const f of activeFilters) {
      if (!space.features.includes(f)) return false;
    }
    return true;
  });

  sendJson(res, 200, {
    items,
    total: items.length,
    q: rawQ,
    filters: activeFilters,
    elapsedMs: delayMs,
  });
}

async function handleHttpRequest(req, res) {
  const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
  let pathname;
  try {
    pathname = decodeURIComponent(reqUrl.pathname);
  } catch {
    sendJson(res, 400, { error: 'Invalid URL encoding' });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/health') {
    try {
      const browser = findBrowserExecutable();
      sendJson(res, 200, { ok: true, browser, viewport: VIEWPORT });
    } catch (err) {
      sendJson(res, 200, { ok: false, browser: null, error: err.message, viewport: VIEWPORT });
    }
    return;
  }

  if (req.method === 'GET' && pathname === '/api/demo/spaces') {
    await handleDemoSpaces(reqUrl, res);
    return;
  }

  if (req.method === 'GET' && pathname === '/api/sessions') {
    const sessions = await listSessions();
    sendJson(res, 200, { sessions });
    return;
  }

  const assetMatch = /^\/api\/sessions\/([^/]+)\/asset\/(.+)$/.exec(pathname);
  if (req.method === 'GET' && assetMatch) {
    try {
      const assetPath = resolveAssetPath(assetMatch[1], assetMatch[2]);
      await serveFile(res, assetPath, 'image/jpeg');
    } catch (err) {
      sendJson(res, err.statusCode || 400, { error: err.message });
    }
    return;
  }

  const sessionMatch = /^\/api\/sessions\/([^/]+)$/.exec(pathname);
  if (sessionMatch) {
    const sessionId = sessionMatch[1];
    if (req.method === 'GET') {
      try {
        const session = await getSession(sessionId);
        if (!session) {
          sendJson(res, 404, { error: '会话不存在' });
          return;
        }
        sendJson(res, 200, session);
      } catch (err) {
        sendJson(res, err.statusCode || 400, { error: err.message });
      }
      return;
    }
    if (req.method === 'DELETE') {
      try {
        const deleted = await deleteSession(sessionId);
        if (!deleted) {
          sendJson(res, 404, { error: '会话不存在' });
          return;
        }
        sendJson(res, 200, { ok: true, id: sessionId });
      } catch (err) {
        sendJson(res, err.statusCode || 400, { error: err.message });
      }
      return;
    }
  }

  if (req.method === 'GET' && pathname === '/shared/protocol.mjs') {
    await serveFile(res, PROTOCOL_PATH, 'application/javascript; charset=utf-8');
    return;
  }

  if (req.method === 'GET' || req.method === 'HEAD') {
    const staticPath = resolveWebStaticPath(pathname);
    if (!staticPath) {
      sendText(res, 403, 'Forbidden');
      return;
    }
    await serveFile(res, staticPath);
    return;
  }

  sendJson(res, 404, { error: 'Not Found' });
}

const activeSessions = new Set();

function sendWs(ws, payload) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

async function closeContextBrowser(ctx) {
  const browser = ctx.activeBrowser;
  ctx.activeBrowser = null;
  ctx.mode = 'idle';
  ctx.meta = null;
  if (!browser) return;
  activeSessions.delete(browser);
  await browser.close().catch(() => {});
}

function setupWsConnection(ws) {
  const ctx = {
    activeBrowser: null,
    mode: 'idle',
    meta: null,
    opToken: 0,
  };

  async function launchTrackedBrowser(options, token, onCreated) {
    const browser = new BrowserSession(options);
    activeSessions.add(browser);
    if (typeof onCreated === 'function') {
      onCreated(browser);
    }
    try {
      await browser.start();
    } catch (err) {
      activeSessions.delete(browser);
      await browser.close().catch(() => {});
      if (ctx.opToken === token && !ctx.activeBrowser) {
        ctx.mode = 'idle';
        ctx.meta = null;
      }
      throw err;
    }
    if (ctx.opToken !== token || ws.readyState !== WebSocket.OPEN) {
      activeSessions.delete(browser);
      await browser.close().catch(() => {});
      if (!ctx.activeBrowser) {
        ctx.mode = 'idle';
        ctx.meta = null;
      }
      return null;
    }
    ctx.activeBrowser = browser;
    return browser;
  }

  async function handleRecordStart(msg) {
    const token = ++ctx.opToken;
    await closeContextBrowser(ctx);
    if (ctx.opToken !== token) return;

    const initialUrl = normalizeUrl(msg.url);
    ctx.mode = 'record';
    ctx.meta = { initialUrl, author: msg.author || '原作者' };

    const browser = await launchTrackedBrowser(
      { initialUrl, networkMode: 'record' },
      token,
      (b) => {
        b.on('url', (info) => {
          if (ctx.opToken !== token || (ctx.activeBrowser && ctx.activeBrowser !== b)) return;
          sendWs(ws, { type: 'url', url: info.url, title: info.title || '' });
        });
      },
    );
    if (!browser) return;

    browser.on('frame', (frame) => {
      if (ctx.opToken !== token || ctx.activeBrowser !== browser) return;
      sendWs(ws, {
        type: 'frame',
        mode: 'record',
        t: frame.t,
        dataUrl: toDataUrl(frame.dataBase64 || frame.dataUrl),
      });
    });

    sendWs(ws, {
      type: 'live:ready',
      mode: 'record',
      url: browser.currentUrl || initialUrl,
      title: browser.title || '',
      viewport: VIEWPORT,
    });

    const initialFrame = browser.frames?.[browser.frames.length - 1];
    if (initialFrame) {
      sendWs(ws, {
        type: 'frame',
        mode: 'record',
        t: initialFrame.t,
        dataUrl: toDataUrl(initialFrame.dataBase64 || initialFrame.dataUrl),
      });
    }
  }

  async function handleRecordStop(msg) {
    const browser = ctx.activeBrowser;
    if (!browser || ctx.mode !== 'record') {
      throw new Error('当前没有进行中的录制会话');
    }
    const meta = ctx.meta || {};
    ctx.opToken += 1;
    ctx.activeBrowser = null;
    ctx.mode = 'idle';
    ctx.meta = null;

    try {
      const snap = await browser.collectSnapshot();
      const session = await createSessionRecord({
        title: msg.title || snap.title,
        author: meta.author || '原作者',
        initialUrl: meta.initialUrl || snap.currentUrl,
        finalUrl: snap.currentUrl || meta.initialUrl,
        viewport: VIEWPORT,
        durationMs: snap.durationMs,
        initialCookies: snap.initialCookies,
        initialStorage: snap.initialStorage,
        recordedNetwork: snap.recordedNetwork,
        events: snap.events,
        frames: snap.frames,
      });
      sendWs(ws, { type: 'record:saved', session });
    } finally {
      activeSessions.delete(browser);
      await browser.close().catch(() => {});
    }
  }

  async function handleTakeoverStart(msg) {
    const token = ++ctx.opToken;
    await closeContextBrowser(ctx);
    if (ctx.opToken !== token) return;

    const sessionId = msg.sessionId;
    const forkTimeMs = Math.max(0, Math.round(Number(msg.forkTimeMs) || 0));
    const fastReplay = msg.fastReplay !== false;

    const session = await getSession(sessionId);
    if (!session) {
      throw new Error(`会话不存在: ${sessionId}`);
    }
    if (ctx.opToken !== token) return;

    sendWs(ws, {
      type: 'takeover:progress',
      phase: 'launching',
      message: '正在启动独立 Chromium 实例...',
      percent: 15,
    });

    ctx.mode = 'takeover-replay';
    ctx.meta = { sessionId, forkTimeMs, session };

    const browser = await launchTrackedBrowser(
      {
        initialUrl: session.initialUrl,
        networkMode: 'replay',
        recordedNetwork: session.recordedNetwork || [],
        initialCookies: session.initialCookies || [],
        initialStorage: session.initialStorage || {},
      },
      token,
      (b) => {
        b.on('progress', (p) => {
          if (ctx.opToken !== token || (ctx.activeBrowser && ctx.activeBrowser !== b)) return;
          const scaled = Math.min(95, Math.max(35, Math.round(35 + (p.percent ?? 0) * 0.6)));
          sendWs(ws, {
            type: 'takeover:progress',
            phase: p.phase || 'replaying',
            message: p.message || '正在快进重放历史操作...',
            percent: scaled,
          });
        });

        b.on('url', (info) => {
          if (ctx.opToken !== token || (ctx.activeBrowser && ctx.activeBrowser !== b)) return;
          sendWs(ws, { type: 'url', url: info.url, title: info.title || '' });
        });
      },
    );
    if (!browser) return;

    sendWs(ws, {
      type: 'takeover:progress',
      phase: 'replaying',
      message: '实例已就绪，正在快进重放前置操作...',
      percent: 35,
    });

    browser.on('frame', (frame) => {
      if (ctx.opToken !== token || ctx.activeBrowser !== browser) return;
      const mode = ctx.mode === 'takeover-live' ? 'takeover-live' : 'takeover-replay';
      sendWs(ws, {
        type: 'frame',
        mode,
        t: frame.t,
        dataUrl: toDataUrl(frame.dataBase64 || frame.dataUrl),
      });
    });

    await browser.replayEvents(session.events || [], forkTimeMs, { fast: fastReplay });
    if (ctx.opToken !== token || ctx.activeBrowser !== browser) return;

    await browser.switchToLiveTakeover(forkTimeMs);
    if (ctx.opToken !== token || ctx.activeBrowser !== browser) return;

    ctx.mode = 'takeover-live';
    const ghostCursor = computeGhostCursor(session.events || [], forkTimeMs);
    sendWs(ws, {
      type: 'takeover:progress',
      phase: 'ready',
      message: '已切换至真实直连网络，接手就绪',
      percent: 100,
    });
    sendWs(ws, {
      type: 'takeover:ready',
      sessionId,
      forkTimeMs,
      ghostCursor,
    });

    const initialLiveFrame = browser.frames?.[browser.frames.length - 1];
    if (initialLiveFrame) {
      sendWs(ws, {
        type: 'frame',
        mode: 'takeover-live',
        t: initialLiveFrame.t,
        dataUrl: toDataUrl(initialLiveFrame.dataBase64 || initialLiveFrame.dataUrl),
      });
    }
  }

  async function handleTakeoverFinish(msg) {
    const browser = ctx.activeBrowser;
    const meta = ctx.meta;
    if (!browser || ctx.mode !== 'takeover-live' || !meta?.session) {
      throw new Error('当前没有可保存的接手会话');
    }

    ctx.opToken += 1;
    ctx.activeBrowser = null;
    ctx.mode = 'idle';
    ctx.meta = null;

    try {
      const snap = await browser.collectSnapshot();
      const origSession = meta.session;
      const forkTimeMs = meta.forkTimeMs;

      const prefixEvents = (origSession.events || []).filter((e) => (Number(e.t) || 0) <= forkTimeMs);
      const takeoverEvents = (snap.events || []).filter((e) => (Number(e.t) || 0) >= forkTimeMs);
      const mergedEvents = [...prefixEvents, ...takeoverEvents];

      const prefixFrames = (origSession.frames || [])
        .filter((f) => (Number(f.t) || 0) <= forkTimeMs && f.file)
        .map((f) => ({ t: f.t, file: f.file }));
      const takeoverFrames = snap.frames || [];
      const mergedFrames = [...prefixFrames, ...takeoverFrames];

      const { session, branch } = await addBranchRecord(origSession.id, {
        forkTimeMs,
        author: msg.author || '接手协作者',
        note: msg.note || '',
        durationMs: snap.durationMs,
        events: mergedEvents,
        frames: mergedFrames,
      });

      sendWs(ws, { type: 'takeover:saved', session, branch });
    } finally {
      activeSessions.delete(browser);
      await browser.close().catch(() => {});
    }
  }

  async function handleReplayStart(msg) {
    const token = ++ctx.opToken;
    await closeContextBrowser(ctx);
    if (ctx.opToken !== token) return;

    const session = await getSession(msg.sessionId);
    if (!session) {
      throw new Error(`会话不存在: ${msg.sessionId}`);
    }
    if (ctx.opToken !== token) return;
    const targetUrl = normalizeUrl(msg.targetUrl);

    sendWs(ws, {
      type: 'replay:progress',
      message: '正在启动对照浏览器...',
      percent: 10,
    });

    ctx.mode = 'replay';
    ctx.meta = { sessionId: session.id, targetUrl, label: msg.label };

    const browser = await launchTrackedBrowser(
      { initialUrl: targetUrl, networkMode: 'off' },
      token,
      (b) => {
        b.on('progress', (p) => {
          if (ctx.opToken !== token || (ctx.activeBrowser && ctx.activeBrowser !== b)) return;
          const scaled = Math.min(90, Math.max(15, Math.round(15 + (p.percent ?? 0) * 0.75)));
          sendWs(ws, {
            type: 'replay:progress',
            message: p.message || '正在忠实重放操作序列...',
            percent: scaled,
          });
        });
      },
    );
    if (!browser) return;

    try {
      const events = session.events || [];
      const lastEventT = events.reduce((maxT, e) => Math.max(maxT, Number(e.t) || 0), 0);
      const targetEndMs = Math.max(Number(session.durationMs) || 0, lastEventT);

      await browser.replayEvents(events, targetEndMs, { fast: false });
      if (ctx.opToken !== token || ctx.activeBrowser !== browser) return;

      sendWs(ws, {
        type: 'replay:progress',
        message: '等待异步请求落定并采集尾帧...',
        percent: 94,
      });
      await sleep(800);
      if (ctx.opToken !== token || ctx.activeBrowser !== browser) return;

      const snap = await browser.collectSnapshot();
      const { session: updatedSession, replay } = await addReplayRecord(session.id, {
        targetUrl,
        label: msg.label || targetUrl,
        durationMs: Math.max(targetEndMs + 800, Number(snap.durationMs) || 0),
        events,
        frames: snap.frames,
      });

      sendWs(ws, { type: 'replay:progress', message: '重放完成', percent: 100 });
      sendWs(ws, { type: 'replay:saved', session: updatedSession, replay });
    } finally {
      if (ctx.activeBrowser === browser) {
        ctx.activeBrowser = null;
        ctx.mode = 'idle';
        ctx.meta = null;
      }
      activeSessions.delete(browser);
      await browser.close().catch(() => {});
    }
  }

  ws.on('message', async (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString('utf8'));
    } catch {
      sendWs(ws, { type: 'error', message: '无效的 JSON 消息' });
      return;
    }

    try {
      switch (msg.type) {
        case 'record:start':
          await handleRecordStart(msg);
          break;
        case 'record:stop':
          await handleRecordStop(msg);
          break;
        case 'takeover:start':
          await handleTakeoverStart(msg);
          break;
        case 'takeover:finish':
          await handleTakeoverFinish(msg);
          break;
        case 'replay:start':
          await handleReplayStart(msg);
          break;
        case 'input':
          if (ctx.activeBrowser && msg.event) {
            const shouldRecord = ctx.mode === 'record' || ctx.mode === 'takeover-live';
            await ctx.activeBrowser.dispatchInput(msg.event, { record: shouldRecord });
          }
          break;
        case 'session:cancel':
          ctx.opToken += 1;
          await closeContextBrowser(ctx);
          sendWs(ws, { type: 'session:cancelled' });
          break;
        default:
          sendWs(ws, { type: 'error', message: `未知消息类型: ${msg.type}` });
      }
    } catch (err) {
      sendWs(ws, { type: 'error', message: err.message || String(err) });
    }
  });

  ws.on('close', () => {
    ctx.opToken += 1;
    void closeContextBrowser(ctx);
  });

  ws.on('error', () => {
    ctx.opToken += 1;
    void closeContextBrowser(ctx);
  });
}

async function startServer() {
  await initStore();
  const port = parsePort();

  const server = http.createServer((req, res) => {
    handleHttpRequest(req, res).catch((err) => {
      if (!res.headersSent) {
        sendJson(res, err.statusCode || 500, { error: err.message || 'Internal Server Error' });
      } else {
        res.end();
      }
    });
  });

  const wss = new WebSocketServer({ noServer: true });
  wss.on('connection', setupWsConnection);

  server.on('upgrade', (req, socket, head) => {
    try {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      if (reqUrl.pathname !== '/ws') {
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req);
      });
    } catch {
      socket.destroy();
    }
  });

  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[borrow-mouse] 收到 ${signal}，正在关闭服务器与活跃浏览器实例...`);
    const closers = Array.from(activeSessions).map((b) => b.close().catch(() => {}));
    activeSessions.clear();
    await Promise.allSettled(closers);
    wss.close();
    server.close(() => {
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 2000).unref();
  }

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  server.listen(port, '0.0.0.0', () => {
    console.log(`[borrow-mouse] 服务端已启动: http://127.0.0.1:${port}`);
  });
}

startServer().catch((err) => {
  console.error('[borrow-mouse] 启动失败:', err);
  process.exit(1);
});
