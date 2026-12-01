import { VIEWPORT, drawVectorCursor } from './playback-stage.js';

const CONTROL_KEYS = new Set([
  'Backspace',
  'Enter',
  'Tab',
  'Escape',
  'Delete',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  'Insert',
]);

const MODIFIER_ONLY_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'CapsLock']);

function getModifiersMask(e) {
  return (
    (e.altKey ? 1 : 0) |
    (e.ctrlKey ? 2 : 0) |
    (e.metaKey ? 4 : 0) |
    (e.shiftKey ? 8 : 0)
  );
}

function mapMouseButton(buttonNum) {
  if (buttonNum === 2) return 'right';
  if (buttonNum === 1) return 'middle';
  return 'left';
}

function normalizeAddressInput(raw) {
  const val = String(raw || '').trim();
  if (!val) return '';
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(val)) return val;
  if (/^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(\/|$)/i.test(val)) {
    return `http://${val}`;
  }
  return `https://${val}`;
}

/**
 * 实时操控真实 Chromium 画布组件（带远程地址栏、坐标换算、中文输入法代理与虚影光标）
 */
export class LiveStage {
  constructor(containerEl, { onInput } = {}) {
    this.containerEl = containerEl;
    this.onInput = onInput || (() => {});

    this.interactive = true;
    this.ghostCursor = null;
    this.lastImage = null;
    this.pendingDataUrl = null;
    this.isDecodingFrame = false;

    this.lastMoveSentAt = 0;
    this.lastMoveX = -1;
    this.lastMoveY = -1;

    this.isComposing = false;
    this.lastCompositionEndAt = 0;
    this.lastComposedText = '';
    this.pastedHandledAt = 0;
    this.activeControlKeys = new Map();

    this._buildDom();
    this._bindEvents();
    this.reset();
  }

  _buildDom() {
    this.rootEl = document.createElement('div');
    this.rootEl.className = 'live-stage-root';

    // 迷你远程浏览器工具条
    this.toolbarEl = document.createElement('div');
    this.toolbarEl.className = 'live-toolbar';

    this.backBtn = document.createElement('button');
    this.backBtn.type = 'button';
    this.backBtn.className = 'live-nav-btn live-btn-back';
    this.backBtn.textContent = '← 后退';
    this.backBtn.title = '远程浏览器后退';

    this.reloadBtn = document.createElement('button');
    this.reloadBtn.type = 'button';
    this.reloadBtn.className = 'live-nav-btn live-btn-reload';
    this.reloadBtn.textContent = '↻ 刷新';
    this.reloadBtn.title = '刷新当前远程页面';

    this.urlInput = document.createElement('input');
    this.urlInput.type = 'text';
    this.urlInput.className = 'live-url-input';
    this.urlInput.placeholder = '输入新网址按回车跳转…';
    this.urlInput.spellcheck = false;
    this.urlInput.setAttribute('aria-label', '远程浏览器地址栏');

    this.hintSpan = document.createElement('span');
    this.hintSpan.className = 'live-hint';
    this.hintSpan.textContent = '点击画布操控网页 · 支持中文输入法';

    this.toolbarEl.append(this.backBtn, this.reloadBtn, this.urlInput, this.hintSpan);

    // 1024×640 等比画布与隐藏 IME 代理文本框
    this.canvasWrapEl = document.createElement('div');
    this.canvasWrapEl.className = 'live-canvas-wrap';

    this.canvas = document.createElement('canvas');
    this.canvas.className = 'live-canvas';
    this.canvas.width = VIEWPORT.width;
    this.canvas.height = VIEWPORT.height;
    this.ctx = this.canvas.getContext('2d');

    this.proxyTextarea = document.createElement('textarea');
    this.proxyTextarea.className = 'live-ime-proxy';
    this.proxyTextarea.setAttribute('aria-label', '远程浏览器键盘与中文输入代理');
    this.proxyTextarea.setAttribute('autocomplete', 'off');
    this.proxyTextarea.setAttribute('autocorrect', 'off');
    this.proxyTextarea.setAttribute('autocapitalize', 'off');
    this.proxyTextarea.spellcheck = false;

    this.canvasWrapEl.append(this.canvas, this.proxyTextarea);

    // 底部键盘焦点状态条
    this.kbdBarEl = document.createElement('div');
    this.kbdBarEl.className = 'live-kbd-bar';
    this.kbdStateEl = document.createElement('span');
    this.kbdStateEl.className = 'live-kbd-state';
    this.kbdStateEl.textContent = '提示：点击画布后即可直接使用鼠标、滚轮与中文键盘操作页面';
    this.coordLabelEl = document.createElement('span');
    this.coordLabelEl.className = 'live-coord-label';
    this.coordLabelEl.textContent = `${VIEWPORT.width} × ${VIEWPORT.height}`;
    this.kbdBarEl.append(this.kbdStateEl, this.coordLabelEl);

    this.rootEl.append(this.toolbarEl, this.canvasWrapEl, this.kbdBarEl);
    this.containerEl.innerHTML = '';
    this.containerEl.appendChild(this.rootEl);
  }

  _toLogicalCoords(clientX, clientY) {
    const rect = this.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) {
      return { x: 0, y: 0 };
    }
    const rawX = ((clientX - rect.left) / rect.width) * VIEWPORT.width;
    const rawY = ((clientY - rect.top) / rect.height) * VIEWPORT.height;
    return {
      x: Math.max(0, Math.min(VIEWPORT.width, Math.round(rawX))),
      y: Math.max(0, Math.min(VIEWPORT.height, Math.round(rawY))),
    };
  }

  _positionImeProxyNearClient(clientX, clientY) {
    const wrapRect = this.canvasWrapEl.getBoundingClientRect();
    if (!wrapRect.width || !wrapRect.height) return;
    const left = Math.max(8, Math.min(wrapRect.width - 24, Math.round(clientX - wrapRect.left)));
    const top = Math.max(8, Math.min(wrapRect.height - 24, Math.round(clientY - wrapRect.top)));
    this.proxyTextarea.style.left = `${left}px`;
    this.proxyTextarea.style.top = `${top}px`;
  }

  _emit(event) {
    if (!this.interactive) return;
    this.onInput(event);
  }

  _bindEvents() {
    this._onBack = () => this._emit({ type: 'back' });
    this._onReload = () => this._emit({ type: 'reload' });
    this._onUrlKeyDown = (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        const url = normalizeAddressInput(this.urlInput.value);
        if (url) {
          this.urlInput.value = url;
          this._emit({ type: 'navigate', url });
          this.focusKeyboard();
        }
      }
    };

    this.backBtn.addEventListener('click', this._onBack);
    this.reloadBtn.addEventListener('click', this._onReload);
    this.urlInput.addEventListener('keydown', this._onUrlKeyDown);

    this._onPointerMove = (e) => {
      const { x, y } = this._toLogicalCoords(e.clientX, e.clientY);
      this.coordLabelEl.textContent = `${x}, ${y} · ${VIEWPORT.width}×${VIEWPORT.height}`;
      if (!this.interactive) return;

      const now = performance.now();
      if (now - this.lastMoveSentAt < 25) return;
      if (x === this.lastMoveX && y === this.lastMoveY) return;

      this.lastMoveSentAt = now;
      this.lastMoveX = x;
      this.lastMoveY = y;
      this._emit({ type: 'move', x, y });
    };

    this._onPointerDown = (e) => {
      if (!this.interactive) return;
      e.preventDefault();
      this._positionImeProxyNearClient(e.clientX, e.clientY);
      this.focusKeyboard();

      try {
        this.canvas.setPointerCapture?.(e.pointerId);
      } catch {
        // 忽略合成事件不支持 capture 的情况
      }

      const { x, y } = this._toLogicalCoords(e.clientX, e.clientY);
      if (x !== this.lastMoveX || y !== this.lastMoveY) {
        this.lastMoveSentAt = performance.now();
        this.lastMoveX = x;
        this.lastMoveY = y;
        this._emit({ type: 'move', x, y });
      }
      this._emit({
        type: 'down',
        x,
        y,
        button: mapMouseButton(e.button),
      });
    };

    this._onPointerUp = (e) => {
      if (!this.interactive) return;
      e.preventDefault();
      try {
        if (this.canvas.hasPointerCapture?.(e.pointerId)) {
          this.canvas.releasePointerCapture(e.pointerId);
        }
      } catch {
        // ignore
      }
      const { x, y } = this._toLogicalCoords(e.clientX, e.clientY);
      this._emit({
        type: 'up',
        x,
        y,
        button: mapMouseButton(e.button),
      });
      this.focusKeyboard();
    };

    this._onWheel = (e) => {
      if (!this.interactive) return;
      e.preventDefault();
      const { x, y } = this._toLogicalCoords(e.clientX, e.clientY);
      let scale = 1;
      if (e.deltaMode === 1) scale = 32;
      else if (e.deltaMode === 2) scale = VIEWPORT.height;

      this._emit({
        type: 'wheel',
        x,
        y,
        deltaX: Math.round(e.deltaX * scale),
        deltaY: Math.round(e.deltaY * scale),
      });
    };

    this._onContextMenu = (e) => {
      e.preventDefault();
    };

    this.canvas.addEventListener('pointermove', this._onPointerMove);
    this.canvas.addEventListener('pointerdown', this._onPointerDown);
    this.canvas.addEventListener('pointerup', this._onPointerUp);
    this.canvas.addEventListener('wheel', this._onWheel, { passive: false });
    this.canvas.addEventListener('contextmenu', this._onContextMenu);

    // 中文输入法 & 控制键代理处理
    this._onCompositionStart = () => {
      this.isComposing = true;
    };

    this._onCompositionEnd = (e) => {
      this.isComposing = false;
      const text = e.data || this.proxyTextarea.value || '';
      this.proxyTextarea.value = '';
      if (text) {
        this.lastCompositionEndAt = performance.now();
        this.lastComposedText = text;
        this._emit({ type: 'insertText', text });
      }
    };

    this._onProxyInput = (e) => {
      if (this.isComposing || e.isComposing) {
        return;
      }
      const val = this.proxyTextarea.value;
      this.proxyTextarea.value = '';
      if (!val) return;

      // 防止部分浏览器在 compositionend 后再触发一次 insertFromComposition 造成重复上屏
      if (
        e.inputType === 'insertFromComposition' ||
        (performance.now() - this.lastCompositionEndAt < 80 && val === this.lastComposedText)
      ) {
        this.lastComposedText = '';
        return;
      }

      this._emit({ type: 'insertText', text: val });
    };

    this._onPaste = (e) => {
      const text = e.clipboardData?.getData('text/plain');
      if (text) {
        e.preventDefault();
        this.proxyTextarea.value = '';
        this.pastedHandledAt = performance.now();
        this._emit({ type: 'insertText', text });
      }
    };

    this._onProxyKeyDown = (e) => {
      if (!this.interactive) return;
      if (this.isComposing || e.isComposing || e.key === 'Process' || e.keyCode === 229) {
        return;
      }

      const hasShortcutMod = e.ctrlKey || e.metaKey || (e.altKey && e.key !== 'AltGraph');
      const isCtrlV = (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'v';

      // Ctrl/Meta+V 交由 paste 事件优先尝试读取本地文本；若无本地文本则降级发远程 Ctrl+V
      if (isCtrlV) {
        const beforeAt = this.pastedHandledAt;
        const payload = {
          key: e.key,
          code: e.code || 'KeyV',
          windowsVirtualKeyCode: e.keyCode || e.which || 86,
          modifiers: getModifiersMask(e),
        };
        setTimeout(() => {
          if (this.pastedHandledAt === beforeAt && this.interactive) {
            this._emit({ type: 'keydown', ...payload });
            this._emit({ type: 'keyup', ...payload });
          }
        }, 16);
        return;
      }

      const isControl =
        CONTROL_KEYS.has(e.key) || (hasShortcutMod && !MODIFIER_ONLY_KEYS.has(e.key));
      if (!isControl) {
        // 普通可打印按键交给 input 事件发送 insertText，避免 keydown+insertText 双重录入
        return;
      }

      e.preventDefault();
      const mapKey = e.code || e.key;
      const payload = {
        key: e.key,
        code: e.code || '',
        windowsVirtualKeyCode: e.keyCode || e.which || 0,
        modifiers: getModifiersMask(e),
      };
      this.activeControlKeys.set(mapKey, payload);
      this._emit({ type: 'keydown', ...payload });
    };

    this._onProxyKeyUp = (e) => {
      const mapKey = e.code || e.key;
      const payload = this.activeControlKeys.get(mapKey);
      if (!payload) return;
      this.activeControlKeys.delete(mapKey);
      this._emit({ type: 'keyup', ...payload });
    };

    this._onProxyFocus = () => {
      this.kbdStateEl.classList.add('is-focused');
      this.kbdStateEl.textContent = '键盘已聚焦：可直接输入中文 / 英文与控制键（Enter、Backspace、方向键等）';
    };

    this._onProxyBlur = () => {
      this.kbdStateEl.classList.remove('is-focused');
      this.kbdStateEl.textContent = '提示：点击画布后即可直接使用鼠标、滚轮与中文键盘操作页面';
      this.isComposing = false;
      this.proxyTextarea.value = '';
      // 释放尚未抬起的控制键
      for (const payload of this.activeControlKeys.values()) {
        this._emit({ type: 'keyup', ...payload });
      }
      this.activeControlKeys.clear();
    };

    this.proxyTextarea.addEventListener('compositionstart', this._onCompositionStart);
    this.proxyTextarea.addEventListener('compositionend', this._onCompositionEnd);
    this.proxyTextarea.addEventListener('input', this._onProxyInput);
    this.proxyTextarea.addEventListener('paste', this._onPaste);
    this.proxyTextarea.addEventListener('keydown', this._onProxyKeyDown);
    this.proxyTextarea.addEventListener('keyup', this._onProxyKeyUp);
    this.proxyTextarea.addEventListener('focus', this._onProxyFocus);
    this.proxyTextarea.addEventListener('blur', this._onProxyBlur);
  }

  _redrawCurrentCanvas() {
    const ctx = this.ctx;
    if (this.lastImage) {
      ctx.drawImage(this.lastImage, 0, 0, VIEWPORT.width, VIEWPORT.height);
    } else {
      ctx.fillStyle = '#070a10';
      ctx.fillRect(0, 0, VIEWPORT.width, VIEWPORT.height);
      ctx.fillStyle = '#94a3b8';
      ctx.font = '500 15px -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('正在连接真实 Chromium 画面…', VIEWPORT.width / 2, VIEWPORT.height / 2);
    }

    if (this.ghostCursor && Number.isFinite(this.ghostCursor.x) && Number.isFinite(this.ghostCursor.y)) {
      drawVectorCursor(ctx, this.ghostCursor.x, this.ghostCursor.y, {
        color: '#3b82f6',
        alpha: 0.78,
        dashedHalo: true,
        label: '原作者停在这里',
      });
    }
  }

  _pumpNextFrame() {
    if (this.isDecodingFrame || !this.pendingDataUrl) return;
    const raw = this.pendingDataUrl;
    this.pendingDataUrl = null;
    this.isDecodingFrame = true;

    const src = raw.startsWith('data:') ? raw : `data:image/jpeg;base64,${raw}`;
    const img = new Image();
    img.onload = () => {
      this.lastImage = img;
      this.isDecodingFrame = false;
      this._redrawCurrentCanvas();
      this._pumpNextFrame();
    };
    img.onerror = () => {
      this.isDecodingFrame = false;
      this._pumpNextFrame();
    };
    img.src = src;
  }

  renderFrame(dataUrl) {
    if (!dataUrl || typeof dataUrl !== 'string') return;
    this.pendingDataUrl = dataUrl;
    this._pumpNextFrame();
  }

  setUrl(url) {
    if (typeof url !== 'string') return;
    if (document.activeElement !== this.urlInput) {
      this.urlInput.value = url;
    }
  }

  setGhostCursor(cursor) {
    if (cursor && Number.isFinite(Number(cursor.x)) && Number.isFinite(Number(cursor.y))) {
      this.ghostCursor = { x: Number(cursor.x), y: Number(cursor.y) };
    } else {
      this.ghostCursor = null;
    }
    this._redrawCurrentCanvas();
  }

  setInteractive(enabled) {
    this.interactive = Boolean(enabled);
    this.backBtn.disabled = !this.interactive;
    this.reloadBtn.disabled = !this.interactive;
    this.urlInput.disabled = !this.interactive;
    this.canvasWrapEl.style.cursor = this.interactive ? 'crosshair' : 'default';
  }

  focusKeyboard() {
    try {
      this.proxyTextarea.focus({ preventScroll: true });
    } catch {
      this.proxyTextarea.focus();
    }
  }

  reset() {
    this.lastImage = null;
    this.pendingDataUrl = null;
    this.isDecodingFrame = false;
    this.ghostCursor = null;
    this.lastMoveSentAt = 0;
    this.lastMoveX = -1;
    this.lastMoveY = -1;
    this.isComposing = false;
    this.proxyTextarea.value = '';
    this.activeControlKeys.clear();
    this.urlInput.value = '';
    this.setInteractive(true);
    this._redrawCurrentCanvas();
  }

  destroy() {
    this.backBtn.removeEventListener('click', this._onBack);
    this.reloadBtn.removeEventListener('click', this._onReload);
    this.urlInput.removeEventListener('keydown', this._onUrlKeyDown);

    this.canvas.removeEventListener('pointermove', this._onPointerMove);
    this.canvas.removeEventListener('pointerdown', this._onPointerDown);
    this.canvas.removeEventListener('pointerup', this._onPointerUp);
    this.canvas.removeEventListener('wheel', this._onWheel);
    this.canvas.removeEventListener('contextmenu', this._onContextMenu);

    this.proxyTextarea.removeEventListener('compositionstart', this._onCompositionStart);
    this.proxyTextarea.removeEventListener('compositionend', this._onCompositionEnd);
    this.proxyTextarea.removeEventListener('input', this._onProxyInput);
    this.proxyTextarea.removeEventListener('paste', this._onPaste);
    this.proxyTextarea.removeEventListener('keydown', this._onProxyKeyDown);
    this.proxyTextarea.removeEventListener('keyup', this._onProxyKeyUp);
    this.proxyTextarea.removeEventListener('focus', this._onProxyFocus);
    this.proxyTextarea.removeEventListener('blur', this._onProxyBlur);

    this.containerEl.innerHTML = '';
  }
}
