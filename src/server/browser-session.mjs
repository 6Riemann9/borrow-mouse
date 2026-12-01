import { spawn, execFile } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { VIEWPORT } from '../shared/protocol.mjs';
import { findBrowserExecutable } from './browser-finder.mjs';
import { CDPClient } from './cdp-client.mjs';
import { NetworkRecorder } from './network-recorder.mjs';

const execFileAsync = promisify(execFile);

const MOUSE_BUTTON_MASKS = {
  none: 0,
  left: 1,
  middle: 4,
  right: 2,
};

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function buildNewDocumentScript(initialStorage) {
  const storageJson = initialStorage ? JSON.stringify(initialStorage) : 'null';
  return `(() => {
  try {
    window.open = function (url) {
      if (url != null && String(url).trim() !== '') {
        try {
          window.location.assign(String(url));
        } catch {
          window.location.href = String(url);
        }
      }
      return window;
    };
    document.addEventListener('click', (e) => {
      const anchor = e.target && e.target.closest ? e.target.closest('a[target="_blank"]') : null;
      if (anchor) {
        anchor.setAttribute('target', '_self');
      }
    }, true);
    document.addEventListener('submit', (e) => {
      const form = e.target;
      if (form && form.tagName === 'FORM' && form.getAttribute('target') === '_blank') {
        form.setAttribute('target', '_self');
      }
    }, true);
  } catch {}

  try {
    const seed = ${storageJson};
    if (!seed || typeof seed !== 'object') return;
    if (window.location.origin === 'null') return;

    const applyPairs = (storage, pairs) => {
      if (!storage || !pairs || typeof pairs !== 'object') return;
      for (const [k, v] of Object.entries(pairs)) {
        try {
          storage.setItem(k, String(v));
        } catch {}
      }
    };

    if ('localStorage' in seed || 'sessionStorage' in seed) {
      if (!seed.origin || seed.origin === window.location.origin) {
        applyPairs(window.localStorage, seed.localStorage);
        applyPairs(window.sessionStorage, seed.sessionStorage);
      }
    } else if (seed[window.location.origin]) {
      const entry = seed[window.location.origin];
      applyPairs(window.localStorage, entry.localStorage);
      applyPairs(window.sessionStorage, entry.sessionStorage);
    }
  } catch {}
})();`;
}

function normalizeCookiesForCdp(cookies) {
  if (!Array.isArray(cookies)) return [];
  const allowedFields = [
    'name',
    'value',
    'url',
    'domain',
    'path',
    'secure',
    'httpOnly',
    'sameSite',
    'expires',
    'priority',
    'sameParty',
    'sourceScheme',
    'sourcePort',
  ];
  const result = [];
  for (const raw of cookies) {
    if (!raw || typeof raw !== 'object' || !raw.name) continue;
    const item = {};
    for (const key of allowedFields) {
      if (raw[key] !== undefined && raw[key] !== null) {
        item[key] = raw[key];
      }
    }
    if (item.value === undefined) item.value = '';
    if (!item.url && !item.domain) continue;
    result.push(item);
  }
  return result;
}

function normalizeUrlInput(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return 'about:blank';
  if (/^(https?:|about:|data:|file:)/i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

/**
 * 封装单个独立 headless Chromium 实例及其 CDP 操控、录屏、事件回放与接手能力。
 */
export class BrowserSession extends EventEmitter {
  constructor(options = {}) {
    super();
    this.initialUrl = options.initialUrl || 'about:blank';
    this.networkMode = options.networkMode || 'off';
    this.viewport = options.viewport || { ...VIEWPORT };
    this._initialRecordedNetwork = Array.isArray(options.recordedNetwork)
      ? options.recordedNetwork
      : [];
    this._initialCookies = Array.isArray(options.initialCookies)
      ? [...options.initialCookies]
      : [];
    this._initialStorage = options.initialStorage || null;

    this._proc = null;
    this._userDataDir = null;
    this._cdp = null;
    this._targetId = null;
    this._sessionId = null;
    this._mainFrameId = null;
    this._networkRecorder = new NetworkRecorder();

    this._started = false;
    this._closed = false;
    this._cancelled = false;
    this._closePromise = null;
    this._startPromise = null;

    this._timelineStartAt = Date.now();
    this._baseOffsetMs = 0;
    this._lastRecordedT = 0;

    this._events = [];
    this._frames = [];
    this._lastCursor = {
      x: Math.round(this.viewport.width / 2),
      y: Math.round(this.viewport.height / 2),
    };
    this._mouseButtonsMask = 0;

    this._currentUrl = this.initialUrl;
    this._title = '';
    this._screencasting = false;
    this._suppressScreencastFrames = false;
    this._inputChain = Promise.resolve();
    this._sleepResolvers = new Set();
    this._browserInfo = null;

    this.on('newListener', (eventName, listener) => {
      if (!this._started || this._closed) return;
      if (eventName === 'frame' && this._frames.length > 0) {
        const latest = this._frames[this._frames.length - 1];
        queueMicrotask(() => {
          if (!this._closed && this.listeners('frame').includes(listener)) {
            listener(latest);
          }
        });
      } else if (eventName === 'url' && this._currentUrl) {
        const info = { url: this._currentUrl, title: this._title };
        queueMicrotask(() => {
          if (!this._closed && this.listeners('url').includes(listener)) {
            listener(info);
          }
        });
      }
    });
  }

  get lastCursor() {
    return { ...this._lastCursor };
  }

  get currentUrl() {
    return this._currentUrl;
  }

  get title() {
    return this._title;
  }

  get events() {
    return [...this._events];
  }

  get frames() {
    return [...this._frames];
  }

  _nowT() {
    const raw = this._baseOffsetMs + (Date.now() - this._timelineStartAt);
    const next = Math.max(this._lastRecordedT, Math.round(raw));
    this._lastRecordedT = next;
    return next;
  }

  _sleep(ms) {
    if (ms <= 0 || this._closed || this._cancelled) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this._sleepResolvers.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this._sleepResolvers.add(done);
    });
  }

  _abortSleeps() {
    for (const done of [...this._sleepResolvers]) {
      done();
    }
    this._sleepResolvers.clear();
  }

  /**
   * 启动独立 Chromium 实例、初始化 CDP 会话并打开 initialUrl。
   */
  async start() {
    if (this._closed) {
      throw new Error('BrowserSession 已关闭，无法启动');
    }
    if (this._started) return this;
    if (this._startPromise) return this._startPromise;

    this._startPromise = this._launchInternal();
    try {
      await this._startPromise;
      this._started = true;
      return this;
    } catch (err) {
      await this.close().catch(() => {});
      throw err;
    } finally {
      this._startPromise = null;
    }
  }

  async launch() {
    return this.start();
  }

  async _launchInternal() {
    const browser = findBrowserExecutable();
    this._browserInfo = browser;

    const dirName = `borrow-mouse-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    this._userDataDir = path.join(os.tmpdir(), dirName);
    await fs.mkdir(this._userDataDir, { recursive: true });

    const args = [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${this._userDataDir}`,
      `--window-size=${this.viewport.width},${this.viewport.height + 40}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--disable-features=Translate,OptimizationHints',
      'about:blank',
    ];

    const wsUrl = await this._spawnChromium(browser.executablePath, args);
    if (this._closed) throw new Error('BrowserSession 在启动过程中被关闭');

    this._cdp = new CDPClient(wsUrl);
    await this._cdp.connect(12000);
    if (this._closed) throw new Error('BrowserSession 在启动过程中被关闭');

    const { targetId } = await this._cdp.send('Target.createTarget', { url: 'about:blank' });
    this._targetId = targetId;

    const { sessionId } = await this._cdp.send('Target.attachToTarget', {
      targetId,
      flatten: true,
    });
    this._sessionId = sessionId;

    this._bindCdpEvents();

    await Promise.all([
      this._cdp.send('Page.enable', {}, sessionId),
      this._cdp.send('Runtime.enable', {}, sessionId),
      this._cdp.send('DOM.enable', {}, sessionId),
      this._cdp.send('Network.enable', {}, sessionId),
    ]);

    await this._cdp.send(
      'Emulation.setDeviceMetricsOverride',
      {
        width: this.viewport.width,
        height: this.viewport.height,
        deviceScaleFactor: 1,
        mobile: false,
      },
      sessionId,
    );

    await this._cdp.send(
      'Page.addScriptToEvaluateOnNewDocument',
      { source: buildNewDocumentScript(this._initialStorage) },
      sessionId,
    );

    const cookiesToSet = normalizeCookiesForCdp(this._initialCookies);
    if (cookiesToSet.length > 0) {
      await this._cdp.send('Network.setCookies', { cookies: cookiesToSet }, sessionId).catch(() => {});
    }

    await this._networkRecorder.attach(
      this._cdp,
      sessionId,
      this.networkMode,
      this._initialRecordedNetwork,
    );

    const targetUrl = normalizeUrlInput(this.initialUrl);
    await this._navigateAndWait(targetUrl);

    if (this._initialCookies.length === 0) {
      try {
        const cookieRes = await this._cdp.send('Network.getAllCookies', {}, sessionId);
        if (Array.isArray(cookieRes?.cookies)) {
          this._initialCookies = cookieRes.cookies;
        }
      } catch {
        // 忽略读取 cookie 失败
      }
    }
    if (!this._initialStorage) {
      this._initialStorage = await this._readCurrentStorage();
    }

    await this._syncUrlAndTitle();

    this._baseOffsetMs = 0;
    this._lastRecordedT = 0;
    this._timelineStartAt = Date.now();

    await this._captureAndPushFrame(0);
    await this._startScreencast();
  }

  _spawnChromium(executablePath, args) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let stderrBuffer = '';

      const proc = spawn(executablePath, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      this._proc = proc;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error(`启动 Chromium 超时 (15000ms)\nstderr:\n${stderrBuffer}`));
      }, 15000);

      const finishReject = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      };

      proc.on('error', (err) => {
        finishReject(new Error(`启动 Chromium 进程失败: ${err.message}`));
      });

      proc.on('exit', (code, signal) => {
        if (!settled) {
          finishReject(
            new Error(
              `Chromium 在监听 DevTools 前提前退出 (code=${code}, signal=${signal})\nstderr:\n${stderrBuffer}`,
            ),
          );
        }
        this._abortSleeps();
      });

      proc.stderr?.on('data', (chunk) => {
        if (settled) return;
        stderrBuffer += chunk.toString('utf8');
        if (stderrBuffer.length > 16384) {
          stderrBuffer = stderrBuffer.slice(-16384);
        }
        const match = /DevTools listening on (ws:\/\/\S+)/i.exec(stderrBuffer);
        if (match) {
          settled = true;
          clearTimeout(timer);
          resolve(match[1]);
        }
      });
    });
  }

  _bindCdpEvents() {
    this._cdp.on('Page.screencastFrame', ({ params, sessionId }) => {
      if (sessionId !== this._sessionId || this._closed) return;
      this._cdp
        .send('Page.screencastFrameAck', { sessionId: params.sessionId }, this._sessionId)
        .catch(() => {});

      if (this._suppressScreencastFrames) return;

      const t = this._nowT();
      const dataBase64 = params.data;
      if (!dataBase64) return;
      this._recordAndEmitFrame(t, dataBase64);
    });

    this._cdp.on('Page.frameNavigated', ({ params, sessionId }) => {
      if (sessionId !== this._sessionId || this._closed) return;
      const frame = params?.frame;
      if (frame && !frame.parentId) {
        this._mainFrameId = frame.id;
        this._currentUrl = frame.url || this._currentUrl;
        void this._syncUrlAndTitle();
      }
    });

    this._cdp.on('Page.navigatedWithinDocument', ({ params, sessionId }) => {
      if (sessionId !== this._sessionId || this._closed) return;
      if (!this._mainFrameId || params?.frameId === this._mainFrameId) {
        if (params?.url) this._currentUrl = params.url;
        void this._syncUrlAndTitle();
      }
    });

    this._cdp.on('Target.targetInfoChanged', ({ params }) => {
      const info = params?.targetInfo;
      if (!info || info.targetId !== this._targetId) return;
      const changed = info.url !== this._currentUrl || info.title !== this._title;
      if (info.url) this._currentUrl = info.url;
      if (typeof info.title === 'string') this._title = info.title;
      if (changed) {
        this.emit('url', { url: this._currentUrl, title: this._title });
      }
    });
  }

  async _navigateAndWait(url, timeoutMs = 12000) {
    if (!url || url === 'about:blank') {
      return;
    }

    let loadResolve;
    const loadPromise = new Promise((resolve) => {
      loadResolve = resolve;
    });

    const onLoad = ({ sessionId }) => {
      if (sessionId === this._sessionId) {
        loadResolve();
      }
    };
    this._cdp.on('Page.loadEventFired', onLoad);

    const timer = setTimeout(() => {
      loadResolve();
    }, timeoutMs);

    try {
      const navRes = await this._cdp.send('Page.navigate', { url }, this._sessionId);
      if (navRes?.frameId) {
        this._mainFrameId = navRes.frameId;
      }
      if (navRes?.errorText) {
        throw new Error(`页面导航失败 (${url}): ${navRes.errorText}`);
      }
      await loadPromise;
      await this._sleep(150);
    } finally {
      clearTimeout(timer);
      this._cdp.off('Page.loadEventFired', onLoad);
    }
  }

  async _syncUrlAndTitle() {
    if (!this._cdp || !this._sessionId || this._closed) return;
    try {
      const res = await this._cdp.send(
        'Runtime.evaluate',
        {
          expression: '({ url: location.href, title: document.title || "" })',
          returnByValue: true,
        },
        this._sessionId,
        3000,
      );
      const val = res?.result?.value;
      if (val && typeof val === 'object') {
        if (val.url) this._currentUrl = val.url;
        if (typeof val.title === 'string') this._title = val.title;
      }
    } catch {
      // 导航切换瞬间执行上下文销毁时忽略错误
    }
    this.emit('url', { url: this._currentUrl, title: this._title });
  }

  async _readCurrentStorage() {
    if (!this._cdp || !this._sessionId || this._closed) return null;
    try {
      const res = await this._cdp.send(
        'Runtime.evaluate',
        {
          expression: `(() => {
            try {
              if (location.origin === 'null') return null;
              const read = (s) => {
                const out = {};
                for (let i = 0; i < s.length; i++) {
                  const k = s.key(i);
                  if (k !== null) out[k] = s.getItem(k);
                }
                return out;
              };
              return {
                origin: location.origin,
                localStorage: read(window.localStorage),
                sessionStorage: read(window.sessionStorage),
              };
            } catch {
              return null;
            }
          })()`,
          returnByValue: true,
        },
        this._sessionId,
        3000,
      );
      return res?.result?.value || null;
    } catch {
      return null;
    }
  }

  _recordAndEmitFrame(t, dataBase64) {
    const frame = { t, dataBase64 };
    this._frames.push(frame);
    this.emit('frame', frame);
  }

  async _captureAndPushFrame(forcedT = undefined) {
    if (!this._cdp || !this._sessionId || this._closed) return null;
    try {
      const shot = await this._cdp.send(
        'Page.captureScreenshot',
        { format: 'jpeg', quality: 78 },
        this._sessionId,
        5000,
      );
      if (!shot?.data) return null;
      const t = forcedT !== undefined ? forcedT : this._nowT();
      this._lastRecordedT = Math.max(this._lastRecordedT, t);
      this._recordAndEmitFrame(t, shot.data);
      return { t, dataBase64: shot.data };
    } catch {
      return null;
    }
  }

  async _startScreencast() {
    if (!this._cdp || !this._sessionId || this._closed || this._screencasting) return;
    this._screencasting = true;
    await this._cdp.send(
      'Page.startScreencast',
      {
        format: 'jpeg',
        quality: 78,
        maxWidth: this.viewport.width,
        maxHeight: this.viewport.height,
        everyNthFrame: 1,
      },
      this._sessionId,
    );
  }

  async _stopScreencast() {
    if (!this._cdp || !this._sessionId || !this._screencasting) return;
    this._screencasting = false;
    await this._cdp.send('Page.stopScreencast', {}, this._sessionId).catch(() => {});
  }

  /**
   * 派发单个鼠标、键盘、文本或导航控制事件到真实 Chromium。
   */
  async dispatchInput(ev, { record = true } = {}) {
    if (!ev || typeof ev !== 'object' || this._closed) return;
    if (!this._cdp || !this._sessionId) {
      throw new Error('BrowserSession 尚未启动，请先调用 start()');
    }

    const run = async () => {
      if (this._closed) return;
      const t = record ? this._nowT() : Math.max(0, Math.round(Number(ev.t) || 0));
      const modifiers = Number(ev.modifiers) || 0;

      switch (ev.type) {
        case 'move': {
          const x = clamp(Number(ev.x) || 0, 0, this.viewport.width);
          const y = clamp(Number(ev.y) || 0, 0, this.viewport.height);
          this._lastCursor = { x, y };
          await this._cdp.send(
            'Input.dispatchMouseEvent',
            {
              type: 'mouseMoved',
              x,
              y,
              button: 'none',
              buttons: this._mouseButtonsMask,
              modifiers,
            },
            this._sessionId,
          );
          if (record) {
            this._events.push({ t, type: 'move', x, y, modifiers });
          }
          break;
        }

        case 'down': {
          const x = clamp(Number(ev.x ?? this._lastCursor.x) || 0, 0, this.viewport.width);
          const y = clamp(Number(ev.y ?? this._lastCursor.y) || 0, 0, this.viewport.height);
          const button = ev.button || 'left';
          const clickCount = Number(ev.clickCount) || 1;
          this._lastCursor = { x, y };
          this._mouseButtonsMask |= MOUSE_BUTTON_MASKS[button] ?? 1;
          await this._cdp.send(
            'Input.dispatchMouseEvent',
            {
              type: 'mousePressed',
              x,
              y,
              button,
              buttons: this._mouseButtonsMask,
              clickCount,
              modifiers,
            },
            this._sessionId,
          );
          if (record) {
            this._events.push({ t, type: 'down', x, y, button, clickCount, modifiers });
          }
          break;
        }

        case 'up': {
          const x = clamp(Number(ev.x ?? this._lastCursor.x) || 0, 0, this.viewport.width);
          const y = clamp(Number(ev.y ?? this._lastCursor.y) || 0, 0, this.viewport.height);
          const button = ev.button || 'left';
          const clickCount = Number(ev.clickCount) || 1;
          this._lastCursor = { x, y };
          this._mouseButtonsMask &= ~(MOUSE_BUTTON_MASKS[button] ?? 1);
          await this._cdp.send(
            'Input.dispatchMouseEvent',
            {
              type: 'mouseReleased',
              x,
              y,
              button,
              buttons: this._mouseButtonsMask,
              clickCount,
              modifiers,
            },
            this._sessionId,
          );
          if (record) {
            this._events.push({ t, type: 'up', x, y, button, clickCount, modifiers });
          }
          break;
        }

        case 'wheel': {
          const x = clamp(Number(ev.x ?? this._lastCursor.x) || 0, 0, this.viewport.width);
          const y = clamp(Number(ev.y ?? this._lastCursor.y) || 0, 0, this.viewport.height);
          const deltaX = Number(ev.deltaX) || 0;
          const deltaY = Number(ev.deltaY) || 0;
          this._lastCursor = { x, y };
          await this._cdp.send(
            'Input.dispatchMouseEvent',
            {
              type: 'mouseWheel',
              x,
              y,
              deltaX,
              deltaY,
              modifiers,
            },
            this._sessionId,
          );
          if (record) {
            this._events.push({ t, type: 'wheel', x, y, deltaX, deltaY, modifiers });
          }
          break;
        }

        case 'keydown':
        case 'keyup': {
          const cdpType = ev.type === 'keydown' ? 'keyDown' : 'keyUp';
          const key = ev.key || '';
          const code = ev.code || '';
          const windowsVirtualKeyCode = Number(ev.windowsVirtualKeyCode ?? ev.keyCode) || 0;
          const payload = {
            type: cdpType,
            key,
            code,
            windowsVirtualKeyCode,
            nativeVirtualKeyCode: windowsVirtualKeyCode,
            modifiers,
          };

          if (ev.type === 'keydown') {
            if (typeof ev.text === 'string' && ev.text.length > 0) {
              payload.text = ev.text;
              payload.unmodifiedText = ev.unmodifiedText ?? ev.text;
            } else if (key === 'Enter' && (modifiers & 7) === 0) {
              payload.text = '\r';
              payload.unmodifiedText = '\r';
            }
          }

          await this._cdp.send('Input.dispatchKeyEvent', payload, this._sessionId);
          if (record) {
            const recorded = {
              t,
              type: ev.type,
              key,
              code,
              windowsVirtualKeyCode,
              modifiers,
            };
            if (typeof ev.text === 'string' && ev.text.length > 0) {
              recorded.text = ev.text;
            }
            this._events.push(recorded);
          }
          break;
        }

        case 'insertText': {
          const text = typeof ev.text === 'string' ? ev.text : '';
          if (!text) break;
          await this._cdp.send('Input.insertText', { text }, this._sessionId);
          if (record) {
            this._events.push({ t, type: 'insertText', text });
          }
          break;
        }

        case 'navigate': {
          const url = normalizeUrlInput(ev.url);
          await this._cdp.send('Page.navigate', { url }, this._sessionId);
          if (record) {
            this._events.push({ t, type: 'navigate', url });
          }
          break;
        }

        case 'back': {
          const history = await this._cdp.send('Page.getNavigationHistory', {}, this._sessionId);
          if (history && Array.isArray(history.entries) && history.currentIndex > 0) {
            const entry = history.entries[history.currentIndex - 1];
            await this._cdp.send(
              'Page.navigateToHistoryEntry',
              { entryId: entry.id },
              this._sessionId,
            );
          }
          if (record) {
            this._events.push({ t, type: 'back' });
          }
          break;
        }

        case 'reload': {
          const ignoreCache = Boolean(ev.ignoreCache);
          await this._cdp.send('Page.reload', { ignoreCache }, this._sessionId);
          if (record) {
            this._events.push({ t, type: 'reload', ignoreCache });
          }
          break;
        }

        default:
          break;
      }
    };

    const next = this._inputChain.then(run);
    this._inputChain = next.catch(() => {});
    return next;
  }

  _computeReplayWait(prevT, nextT, targetMs, fast) {
    const rawGap = Math.max(0, nextT - prevT);
    if (!fast) return rawGap;

    const tailStart = Math.max(0, targetMs - 1000);
    if (prevT >= tailStart) {
      return rawGap;
    }
    if (nextT <= tailStart) {
      return rawGap > 900 ? 250 : rawGap;
    }
    const beforeTail = tailStart - prevT;
    const insideTail = nextT - tailStart;
    return (beforeTail > 900 ? 250 : beforeTail) + insideTail;
  }

  /**
   * 按指定目标时间点重放事件序列；fast=true 时压缩长空档并保留紧凑连点与最后 1000ms 原速。
   */
  async replayEvents(events = [], targetMs = 0, { fast = true } = {}) {
    if (this._closed || this._cancelled) return;
    const limitMs = Math.max(0, Number(targetMs) || 0);
    const list = (Array.isArray(events) ? events : [])
      .filter((e) => e && typeof e.t === 'number' && e.t <= limitMs)
      .sort((a, b) => a.t - b.t);

    this.emit('progress', {
      phase: 'replaying',
      message: list.length > 0 ? `正在重放操作 (0/${list.length})...` : '无需重放前置事件',
      percent: 0,
    });

    let prevT = 0;
    let lastProgressAt = 0;
    let lastPercent = 0;

    for (let i = 0; i < list.length; i += 1) {
      if (this._closed || this._cancelled) return;
      const ev = list[i];
      const waitMs = this._computeReplayWait(prevT, ev.t, limitMs, fast);
      if (waitMs > 0) {
        await this._sleep(waitMs);
      }
      if (this._closed || this._cancelled) return;

      await this.dispatchInput(ev, { record: false });
      prevT = ev.t;

      const percent = Math.min(99, Math.round(((i + 1) / list.length) * 100));
      const now = Date.now();
      if (percent - lastPercent >= 5 || now - lastProgressAt >= 120 || i === list.length - 1) {
        lastPercent = percent;
        lastProgressAt = now;
        this.emit('progress', {
          phase: 'replaying',
          message: `正在重放操作 (${i + 1}/${list.length})`,
          percent,
        });
      }
    }

    if (fast) {
      const tailWait = this._computeReplayWait(prevT, limitMs, limitMs, true);
      if (tailWait > 0 && !this._closed && !this._cancelled) {
        await this._sleep(tailWait);
      }
    }

    if (!this._closed && !this._cancelled) {
      await this._networkRecorder.waitForInFlight(3000);
      await this._sleep(120);
    }

    if (!this._closed && !this._cancelled) {
      this.emit('progress', {
        phase: 'replaying',
        message: '前置路径重放完成',
        percent: 100,
      });
    }
  }

  /**
   * 结束快进重放并切换为实时直连网络接手态，重置事件与帧增量起点为 forkMs。
   */
  async switchToLiveTakeover(forkMs = 0) {
    if (this._closed) {
      throw new Error('BrowserSession 已关闭，无法切换到接手态');
    }

    this._suppressScreencastFrames = true;
    try {
      await this._networkRecorder.waitForInFlight(3000);
      await this._sleep(120);
      await this._networkRecorder.disable();
      this.networkMode = 'off';

      const base = Math.max(0, Math.round(Number(forkMs) || 0));
      this._baseOffsetMs = base;
      this._lastRecordedT = base;
      this._timelineStartAt = Date.now();

      this._events = [];
      this._frames = [];

      await this._captureAndPushFrame(base);
    } finally {
      this._suppressScreencastFrames = false;
    }
  }

  /**
   * 收集当前会话完整快照，用于保存录制、分支或重放结果。
   */
  async collectSnapshot() {
    await this._inputChain.catch(() => {});
    await this._syncUrlAndTitle();

    const lastEventT = this._events.length > 0 ? this._events[this._events.length - 1].t : 0;
    const lastFrameT = this._frames.length > 0 ? this._frames[this._frames.length - 1].t : 0;
    let durationMs = Math.max(this._baseOffsetMs, this._nowT(), lastEventT, lastFrameT);

    if (!this._closed && (this._frames.length === 0 || durationMs - lastFrameT >= 40)) {
      const captured = await this._captureAndPushFrame(durationMs);
      if (captured) {
        durationMs = Math.max(durationMs, captured.t);
      }
    }

    return {
      title: this._title || '',
      currentUrl: this._currentUrl || this.initialUrl,
      initialCookies: [...this._initialCookies],
      initialStorage: this._initialStorage,
      events: [...this._events],
      frames: [...this._frames],
      recordedNetwork: this._networkRecorder.getRecordedEntries(),
      durationMs,
    };
  }

  /**
   * 停止 screencast、关闭 CDP、清理进程树与临时 user-data-dir。
   */
  async close() {
    if (this._closePromise) return this._closePromise;

    this._closePromise = (async () => {
      this._closed = true;
      this._cancelled = true;
      this._abortSleeps();
      this._networkRecorder.abort();

      await Promise.race([
        this._networkRecorder.disable(100),
        new Promise((resolve) => setTimeout(resolve, 400)),
      ]).catch(() => {});

      await Promise.race([
        this._stopScreencast(),
        new Promise((resolve) => setTimeout(resolve, 400)),
      ]).catch(() => {});

      if (this._cdp) {
        await Promise.race([
          this._cdp.send('Browser.close', {}).catch(() => {}),
          new Promise((resolve) => setTimeout(resolve, 500)),
        ]);
        this._cdp.close();
        this._cdp = null;
      }

      const proc = this._proc;
      this._proc = null;
      if (proc && proc.pid) {
        const exitedNormally = await new Promise((resolve) => {
          if (proc.exitCode !== null || proc.signalCode !== null) {
            resolve(true);
            return;
          }
          const timer = setTimeout(() => resolve(false), 600);
          proc.once('exit', () => {
            clearTimeout(timer);
            resolve(true);
          });
        });

        if (!exitedNormally) {
          if (process.platform === 'win32') {
            await execFileAsync('taskkill', ['/F', '/T', '/PID', String(proc.pid)]).catch(() => {});
          } else {
            try {
              proc.kill('SIGKILL');
            } catch {
              // 忽略进程已退出异常
            }
          }
          await new Promise((resolve) => {
            if (proc.exitCode !== null || proc.signalCode !== null) {
              resolve();
              return;
            }
            const timer = setTimeout(resolve, 1200);
            proc.once('exit', () => {
              clearTimeout(timer);
              resolve();
            });
          });
        }
      }

      const dir = this._userDataDir;
      this._userDataDir = null;
      if (dir) {
        await fs
          .rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 })
          .catch(() => {});
      }

      this.emit('close');
    })();

    return this._closePromise;
  }
}
