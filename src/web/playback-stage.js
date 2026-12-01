export const VIEWPORT = Object.freeze({
  width: 1024,
  height: 640,
});

const MAX_CACHE_ENTRIES = 1200;
const MAX_CONCURRENT_PRELOAD = 6;

/**
 * 全局帧图片缓存（按完整资产 URL 索引），跨单/双/三栏切换无缝命中
 */
const frameImageCache = new Map();
const pendingLoadQueue = [];
const queuedUrls = new Set();
let activeLoads = 0;

function trimCacheIfNeeded() {
  while (frameImageCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = frameImageCache.keys().next().value;
    if (!oldestKey) break;
    frameImageCache.delete(oldestKey);
  }
}

export function buildFrameAssetUrl(sessionId, filePath) {
  const cleanFile = String(filePath || '').replace(/^\/+/, '');
  return `/api/sessions/${encodeURIComponent(sessionId)}/asset/${cleanFile}`;
}

function pumpPreloadQueue() {
  while (activeLoads < MAX_CONCURRENT_PRELOAD && pendingLoadQueue.length > 0) {
    const task = pendingLoadQueue.shift();
    if (!task) continue;
    queuedUrls.delete(task.url);

    const existing = frameImageCache.get(task.url);
    if (existing && (existing.status === 'loaded' || existing.status === 'loading')) {
      if (existing.status === 'loaded') {
        task.onReady?.(task.url);
      }
      continue;
    }

    const img = new Image();
    img.decoding = 'async';
    const entry = {
      url: task.url,
      status: 'loading',
      img,
      listeners: new Set(),
    };
    if (task.onReady) {
      entry.listeners.add(task.onReady);
    }

    frameImageCache.set(task.url, entry);
    trimCacheIfNeeded();
    activeLoads += 1;

    img.onload = () => {
      entry.status = 'loaded';
      activeLoads = Math.max(0, activeLoads - 1);
      for (const cb of entry.listeners) {
        cb(task.url);
      }
      entry.listeners.clear();
      pumpPreloadQueue();
    };

    img.onerror = () => {
      entry.status = 'error';
      activeLoads = Math.max(0, activeLoads - 1);
      entry.listeners.clear();
      pumpPreloadQueue();
    };

    img.src = task.url;
  }
}

function requestFrameImage(url, { priority = false, onReady = null } = {}) {
  if (!url) return null;
  const cached = frameImageCache.get(url);
  if (cached) {
    // 刷新 LRU 位置
    frameImageCache.delete(url);
    frameImageCache.set(url, cached);
    if (cached.status === 'loading' && onReady) {
      cached.listeners.add(onReady);
    }
    return cached;
  }

  if (!queuedUrls.has(url)) {
    queuedUrls.add(url);
    const task = { url, onReady };
    if (priority) {
      pendingLoadQueue.unshift(task);
    } else {
      pendingLoadQueue.push(task);
    }
    pumpPreloadQueue();
  } else if (priority) {
    const idx = pendingLoadQueue.findIndex((t) => t.url === url);
    if (idx > 0) {
      const [item] = pendingLoadQueue.splice(idx, 1);
      if (onReady) item.onReady = onReady;
      pendingLoadQueue.unshift(item);
    }
  }
  return null;
}

/**
 * 二分查找时间 <= targetMs 的最大索引；若均大于 targetMs 返回 -1
 */
export function binarySearchFloor(items, targetMs) {
  if (!Array.isArray(items) || items.length === 0) return -1;
  let lo = 0;
  let hi = items.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const t = Number(items[mid]?.t) || 0;
    if (t <= targetMs) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

/**
 * 在 Canvas 上绘制矢量鼠标箭头及可选说明标签 / 虚线参照圈
 */
export function drawVectorCursor(
  ctx,
  x,
  y,
  {
    color = '#3b82f6',
    alpha = 1,
    pressed = false,
    label = '',
    dashedHalo = false,
  } = {},
) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;

  ctx.save();
  ctx.globalAlpha = alpha;

  if (dashedHalo) {
    ctx.save();
    ctx.beginPath();
    ctx.setLineDash([4, 3]);
    ctx.arc(x, y, 16, 0, Math.PI * 2);
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.8;
    ctx.stroke();
    ctx.restore();
  }

  // 光标本体
  ctx.save();
  ctx.translate(x, y);
  const scale = pressed ? 0.88 : 1;
  ctx.scale(scale, scale);

  ctx.shadowColor = 'rgba(0, 0, 0, 0.55)';
  ctx.shadowBlur = 6;
  ctx.shadowOffsetX = 1;
  ctx.shadowOffsetY = 2;

  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(0, 19);
  ctx.lineTo(4.8, 14.8);
  ctx.lineTo(8.5, 22);
  ctx.lineTo(11.3, 20.6);
  ctx.lineTo(7.6, 13.4);
  ctx.lineTo(13.8, 13.4);
  ctx.closePath();

  ctx.fillStyle = color;
  ctx.fill();

  ctx.shadowColor = 'transparent';
  ctx.lineWidth = 1.75;
  ctx.strokeStyle = '#ffffff';
  ctx.lineJoin = 'round';
  ctx.stroke();
  ctx.restore();

  // 可选胶囊标签（如「原作者停在这里」）
  if (label) {
    ctx.save();
    ctx.font = '600 11.5px -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';
    const textW = ctx.measureText(label).width;
    const pillW = Math.ceil(textW + 16);
    const pillH = 22;

    let boxX = x + 15;
    let boxY = y + 18;
    if (boxX + pillW > VIEWPORT.width - 8) {
      boxX = Math.max(8, x - pillW - 8);
    }
    if (boxY + pillH > VIEWPORT.height - 8) {
      boxY = Math.max(8, y - pillH - 8);
    }

    ctx.beginPath();
    ctx.roundRect(boxX, boxY, pillW, pillH, 6);
    ctx.fillStyle = 'rgba(15, 23, 42, 0.9)';
    ctx.fill();
    ctx.lineWidth = 1.2;
    ctx.strokeStyle = color;
    ctx.stroke();

    ctx.fillStyle = '#f8fafc';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, boxX + 8, boxY + pillH / 2 + 0.5);
    ctx.restore();
  }

  ctx.restore();
}

function easeOutCubic(t) {
  return 1 - Math.pow(1 - t, 3);
}

/**
 * 帧流 + 矢量鼠标 60fps 同步回放渲染器
 */
export class PlaybackStage {
  constructor(containerEl, { onTogglePlay } = {}) {
    this.containerEl = containerEl;
    this.onTogglePlay = onTogglePlay || null;

    this.rootEl = document.createElement('div');
    this.rootEl.className = 'playback-stage-root';

    this.canvas = document.createElement('canvas');
    this.canvas.className = 'playback-canvas';
    this.canvas.width = VIEWPORT.width;
    this.canvas.height = VIEWPORT.height;
    this.ctx = this.canvas.getContext('2d');

    this.rootEl.appendChild(this.canvas);
    this.containerEl.innerHTML = '';
    this.containerEl.appendChild(this.rootEl);

    this.track = null;
    this.pointerEvents = [];
    this.downEvents = [];
    this.upEvents = [];
    this.lastRenderMs = 0;

    this._handleClick = () => {
      this.onTogglePlay?.();
    };
    this.canvas.addEventListener('click', this._handleClick);

    this._drawEmptyPlaceholder('等待加载会话帧…');
  }

  /**
   * 设置或切换当前回放轨道数据，并按优先级触发 JPEG 预加载
   */
  setTrack(trackConfig) {
    if (!trackConfig) {
      this.clear();
      return;
    }

    const frames = Array.isArray(trackConfig.frames)
      ? [...trackConfig.frames].sort((a, b) => (Number(a.t) || 0) - (Number(b.t) || 0))
      : [];
    const events = Array.isArray(trackConfig.events)
      ? [...trackConfig.events].sort((a, b) => (Number(a.t) || 0) - (Number(b.t) || 0))
      : [];

    this.track = {
      sessionId: trackConfig.sessionId,
      color: trackConfig.color || '#3b82f6',
      frames: frames.map((f) => ({
        t: Number(f.t) || 0,
        file: f.file,
        url: buildFrameAssetUrl(trackConfig.sessionId, f.file),
      })),
      events,
      durationMs: Number(trackConfig.durationMs) || 0,
    };

    this.pointerEvents = [];
    this.downEvents = [];
    this.upEvents = [];

    for (const ev of events) {
      if (!ev || typeof ev !== 'object') continue;
      if (Number.isFinite(ev.x) && Number.isFinite(ev.y)) {
        this.pointerEvents.push({
          t: Number(ev.t) || 0,
          x: Number(ev.x),
          y: Number(ev.y),
          type: ev.type,
        });
      }
      if (ev.type === 'down') {
        this.downEvents.push({
          t: Number(ev.t) || 0,
          x: Number(ev.x) || 0,
          y: Number(ev.y) || 0,
        });
      } else if (ev.type === 'up') {
        this.upEvents.push({
          t: Number(ev.t) || 0,
        });
      }
    }

    // 分批按关键位置预加载：首帧与当前帧附近优先，其余顺序入队
    const total = this.track.frames.length;
    if (total > 0) {
      const firstUrl = this.track.frames[0].url;
      requestFrameImage(firstUrl, {
        priority: true,
        onReady: () => this.renderAt(this.lastRenderMs),
      });
      for (let i = 1; i < total; i += 1) {
        requestFrameImage(this.track.frames[i].url, {
          priority: false,
          onReady: () => {
            // 当前正停在尚未加载的那一帧附近时实时补绘
            const activeIdx = this._findTargetFrameIndex(this.lastRenderMs);
            if (activeIdx === i) {
              this.renderAt(this.lastRenderMs);
            }
          },
        });
      }
    }

    this.renderAt(this.lastRenderMs);
  }

  _findTargetFrameIndex(ms) {
    if (!this.track || this.track.frames.length === 0) return -1;
    const idx = binarySearchFloor(this.track.frames, ms);
    return idx >= 0 ? idx : 0;
  }

  _findClosestLoadedImage(targetIdx) {
    const frames = this.track.frames;
    const target = frames[targetIdx];
    if (target) {
      const entry = frameImageCache.get(target.url);
      if (entry?.status === 'loaded') {
        return { entry, exact: true };
      }
      // 提权正在等待的目标帧
      requestFrameImage(target.url, {
        priority: true,
        onReady: () => this.renderAt(this.lastRenderMs),
      });
    }

    // 向前找最近已缓存帧垫底，避免黑屏闪烁
    for (let i = targetIdx - 1; i >= 0; i -= 1) {
      const entry = frameImageCache.get(frames[i].url);
      if (entry?.status === 'loaded') {
        return { entry, exact: false };
      }
    }
    for (let i = targetIdx + 1; i < frames.length; i += 1) {
      const entry = frameImageCache.get(frames[i].url);
      if (entry?.status === 'loaded') {
        return { entry, exact: false };
      }
    }
    return null;
  }

  _interpolateCursor(ms) {
    const list = this.pointerEvents;
    if (list.length === 0) return null;

    const idx = binarySearchFloor(list, ms);
    if (idx < 0) {
      return { x: list[0].x, y: list[0].y, pressed: false };
    }

    const prev = list[idx];
    const next = list[idx + 1];
    let x = prev.x;
    let y = prev.y;

    if (next) {
      const dt = next.t - prev.t;
      if (dt > 0) {
        if (dt <= 260) {
          const ratio = (ms - prev.t) / dt;
          x = prev.x + (next.x - prev.x) * ratio;
          y = prev.y + (next.y - prev.y) * ratio;
        } else {
          // 长时间停顿后，仅在移动发生前 180ms 内平滑过渡过去
          const moveStart = next.t - 180;
          if (ms > moveStart) {
            const p = easeOutCubic(Math.min(1, (ms - moveStart) / 180));
            x = prev.x + (next.x - prev.x) * p;
            y = prev.y + (next.y - prev.y) * p;
          }
        }
      }
    }

    const downIdx = binarySearchFloor(this.downEvents, ms);
    const upIdx = binarySearchFloor(this.upEvents, ms);
    const lastDownT = downIdx >= 0 ? this.downEvents[downIdx].t : -1;
    const lastUpT = upIdx >= 0 ? this.upEvents[upIdx].t : -1;
    const pressed = lastDownT > lastUpT && ms - lastDownT < 1500;

    return { x, y, pressed };
  }

  _drawClickRipples(ms, color) {
    if (this.downEvents.length === 0) return;
    const ctx = this.ctx;
    const RIPPLE_DURATION = 520;

    for (let i = 0; i < this.downEvents.length; i += 1) {
      const ev = this.downEvents[i];
      const elapsed = ms - ev.t;
      if (elapsed < 0 || elapsed > RIPPLE_DURATION) continue;

      const p = elapsed / RIPPLE_DURATION;
      const radius = 5 + 30 * easeOutCubic(p);
      const alpha = Math.max(0, 0.85 * (1 - p));

      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.beginPath();
      ctx.arc(ev.x, ev.y, radius, 0, Math.PI * 2);
      ctx.strokeStyle = color;
      ctx.lineWidth = 2.6;
      ctx.stroke();

      ctx.globalAlpha = alpha * 0.28;
      ctx.fillStyle = color;
      ctx.fill();
      ctx.restore();
    }
  }

  _drawEmptyPlaceholder(message) {
    const ctx = this.ctx;
    ctx.save();
    ctx.fillStyle = '#070a10';
    ctx.fillRect(0, 0, VIEWPORT.width, VIEWPORT.height);
    ctx.fillStyle = '#64748b';
    ctx.font = '500 15px -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(message, VIEWPORT.width / 2, VIEWPORT.height / 2);
    ctx.restore();
  }

  /**
   * 渲染指定毫秒时刻的画面帧 + 点击波纹 + 矢量光标
   */
  renderAt(ms) {
    this.lastRenderMs = Math.max(0, Number(ms) || 0);
    const ctx = this.ctx;

    if (!this.track) {
      this._drawEmptyPlaceholder('暂无轨道数据');
      return;
    }

    if (this.track.frames.length === 0) {
      this._drawEmptyPlaceholder('该轨道尚未捕获画面帧');
    } else {
      const targetIdx = this._findTargetFrameIndex(this.lastRenderMs);
      const hit = this._findClosestLoadedImage(targetIdx);
      if (hit?.entry?.img) {
        ctx.drawImage(hit.entry.img, 0, 0, VIEWPORT.width, VIEWPORT.height);
      } else {
        this._drawEmptyPlaceholder('正在解码页面帧…');
      }
    }

    this._drawClickRipples(this.lastRenderMs, this.track.color);

    const cursor = this._interpolateCursor(this.lastRenderMs);
    if (cursor) {
      drawVectorCursor(ctx, cursor.x, cursor.y, {
        color: this.track.color,
        pressed: cursor.pressed,
      });
    }
  }

  clear() {
    this.track = null;
    this.pointerEvents = [];
    this.downEvents = [];
    this.upEvents = [];
    this._drawEmptyPlaceholder('暂无回放轨道');
  }

  destroy() {
    this.canvas.removeEventListener('click', this._handleClick);
    this.track = null;
    this.containerEl.innerHTML = '';
  }
}
