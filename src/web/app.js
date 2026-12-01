import { LiveStage } from './live-stage.js';
import { PlaybackStage, VIEWPORT } from './playback-stage.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

function $(id) {
  return document.getElementById(id);
}

function getSpaceFinderUrl() {
  return `${location.origin}/demo/search.html`;
}

function formatSeconds(ms) {
  const sec = Math.max(0, Number(ms) || 0) / 1000;
  return `${sec.toFixed(1)}s`;
}

function formatStopwatch(ms) {
  const totalSec = Math.max(0, Number(ms) || 0) / 1000;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec - mins * 60;
  return `${String(mins).padStart(2, '0')}:${secs.toFixed(1).padStart(4, '0')}`;
}

function formatRelativeTime(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function normalizeStartUrl(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) return trimmed;
  if (/^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+)?(\/|$)/i.test(trimmed)) {
    return `http://${trimmed}`;
  }
  return `https://${trimmed}`;
}

function suggestReplayUrl(initialUrl) {
  if (!initialUrl || typeof initialUrl !== 'string') return '';
  try {
    const parsed = new URL(initialUrl, location.origin);
    if (parsed.pathname.includes('/demo/search.html') && !parsed.searchParams.has('fix')) {
      parsed.searchParams.set('fix', '1');
      return parsed.toString();
    }
  } catch {
    // 忽略非标准 URL
  }
  return '';
}

function createSvgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  return el;
}

async function copyTextToClipboard(text) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 降级到 execCommand
    }
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  textarea.remove();
  return ok;
}

class StudioApp {
  constructor() {
    this.dom = {
      browserBadge: $('browser-badge'),
      recordLauncher: $('record-launcher'),
      urlInput: $('url-input'),
      btnStartRecord: $('btn-start-record'),
      btnHistory: $('btn-history'),
      historyCount: $('history-count'),
      btnShare: $('btn-share'),

      historyDrawer: $('history-drawer'),
      btnCloseHistory: $('btn-close-history'),
      historyList: $('history-list'),

      recordingBanner: $('recording-banner'),
      recordTimer: $('record-timer'),
      recordStatusHint: $('record-status-hint'),
      recordTitleInput: $('record-title-input'),
      btnStopRecord: $('btn-stop-record'),
      btnCancelSession: $('btn-cancel-session'),

      takeoverBanner: $('takeover-banner'),
      takeoverBannerStatus: $('takeover-banner-status'),
      takeoverTimer: $('takeover-timer'),
      takeoverNoteInput: $('takeover-note-input'),
      btnFinishTakeover: $('btn-finish-takeover'),
      btnCancelTakeover: $('btn-cancel-takeover'),

      emptyState: $('empty-state'),
      btnQuickSpacefinder: $('btn-quick-spacefinder'),
      btnQuickExample: $('btn-quick-example'),
      recentSessionsQuick: $('recent-sessions-quick'),
      recentSessionsList: $('recent-sessions-list'),
      btnOpenAllHistory: $('btn-open-all-history'),

      liveRecordStage: $('live-record-stage'),
      liveRecordMount: $('live-record-mount'),
      liveRecordStatusPill: $('live-record-status-pill'),

      compareStage: $('compare-stage'),
      paneOrig: $('pane-orig'),
      paneOrigTitle: $('pane-orig-title'),
      paneOrigStatus: $('pane-orig-status'),
      paneOrigMount: $('pane-orig-mount'),

      paneBranch: $('pane-branch'),
      paneBranchTitle: $('pane-branch-title'),
      branchSelector: $('branch-selector'),
      paneBranchStatus: $('pane-branch-status'),
      paneBranchMount: $('pane-branch-mount'),
      takeoverProgressOverlay: $('takeover-progress-overlay'),
      takeoverProgressText: $('takeover-progress-text'),
      takeoverProgressBar: $('takeover-progress-bar'),
      takeoverProgressPercent: $('takeover-progress-percent'),

      paneReplay: $('pane-replay'),
      paneReplayTitle: $('pane-replay-title'),
      replaySelector: $('replay-selector'),
      paneReplayStatus: $('pane-replay-status'),
      paneReplayMount: $('pane-replay-mount'),

      timelineDock: $('timeline-dock'),
      btnPlayPause: $('btn-play-pause'),
      btnRestart: $('btn-restart'),
      timeDisplay: $('time-display'),
      sessionMetaPill: $('session-meta-pill'),
      btnTakeover: $('btn-takeover'),
      timelineSvgContainer: $('timeline-svg-container'),
      timelineSvg: $('timeline-svg'),

      replayUrlInput: $('replay-url-input'),
      replayLabelInput: $('replay-label-input'),
      btnStartReplay: $('btn-start-replay'),
      replayProgressWrap: $('replay-progress-wrap'),
      replayProgressText: $('replay-progress-text'),
      replayProgressBar: $('replay-progress-bar'),
      replayProgressPercent: $('replay-progress-percent'),

      toastContainer: $('toast-container'),
    };

    this.state = {
      mode: 'empty', // 'empty' | 'recording' | 'playback' | 'takeover-pending' | 'takeover-live'
      sessionsList: [],
      session: null,
      activeBranchId: null,
      activeReplayId: null,

      currentMs: 0,
      isPlaying: false,
      playbackRate: 1,

      forkTimeMs: 0,
      takeoverPercent: 0,
      isReplayingTrack: false,

      recordStartedAt: 0,
      takeoverStartedAt: 0,
    };

    this.ws = null;
    this.wsConnectPromise = null;
    this.timerInterval = null;
    this.rafId = null;
    this.lastRafTs = 0;

    this.origPlayback = new PlaybackStage(this.dom.paneOrigMount, {
      onTogglePlay: () => this.togglePlayPause(),
    });
    this.replayPlayback = new PlaybackStage(this.dom.paneReplayMount, {
      onTogglePlay: () => this.togglePlayPause(),
    });
    this.branchPlayback = null;
    this.branchMountKind = null; // 'playback' | 'live' | null

    this.liveRecordStage = null;
    this.takeoverLiveStage = null;

    this.timelineScrubberGroup = null;
    this.timelineWidth = 800;
    this.isScrubbing = false;

    this._init();
  }

  _init() {
    this.dom.urlInput.value = getSpaceFinderUrl();
    this._bindDomEvents();
    this._observeTimelineWidth();
    this._renderUiState();
    void this._bootstrap();
  }

  async _bootstrap() {
    await Promise.all([this.refreshHealth(), this.refreshSessionList()]);

    const sessionParam = new URLSearchParams(location.search).get('session');
    if (sessionParam) {
      await this.loadSessionById(sessionParam);
    }
  }

  showToast(message, type = 'info', durationMs = 3600) {
    const el = document.createElement('div');
    el.className = `toast toast-${type}`;
    el.textContent = message;
    this.dom.toastContainer.appendChild(el);
    setTimeout(() => {
      el.remove();
    }, durationMs);
  }

  async refreshHealth() {
    try {
      const res = await fetch('/api/health', { cache: 'no-store' });
      const data = await res.json();
      if (data.ok && data.browser) {
        const kind = data.browser.kind || 'Chromium';
        this.dom.browserBadge.className = 'browser-badge';
        this.dom.browserBadge.textContent = `内核就绪: ${kind}`;
        this.dom.browserBadge.title = data.browser.executablePath || kind;
      } else {
        this.dom.browserBadge.className = 'browser-badge is-error';
        this.dom.browserBadge.textContent = '未检测到可用浏览器';
        this.dom.browserBadge.title = data.error || '请检查 Chrome / Edge / Playwright Chromium 安装';
      }
    } catch (err) {
      this.dom.browserBadge.className = 'browser-badge is-error';
      this.dom.browserBadge.textContent = '服务连接异常';
      this.dom.browserBadge.title = err.message;
    }
  }

  async refreshSessionList() {
    try {
      const res = await fetch('/api/sessions', { cache: 'no-store' });
      const data = await res.json();
      const list = Array.isArray(data) ? data : (data.sessions || []);
      this.state.sessionsList = list;
      this.dom.historyCount.textContent = String(list.length);
      this._renderHistoryList();
      this._renderRecentQuick();
    } catch (err) {
      this.showToast(`获取历史会话失败: ${err.message}`, 'error');
    }
  }

  async loadSessionById(sessionId) {
    if (!sessionId) return;
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}`, {
        cache: 'no-store',
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      const session = data.session || data;
      this.openSessionInPlayback(session, { autoPlay: false, initialMs: 0 });
    } catch (err) {
      this.showToast(`无法加载会话 (${sessionId}): ${err.message}`, 'error');
      this._syncUrlQuery(null);
      this.state.mode = 'empty';
      this._renderUiState();
    }
  }

  _syncUrlQuery(sessionId) {
    const url = new URL(location.href);
    if (sessionId) {
      url.searchParams.set('session', sessionId);
    } else {
      url.searchParams.delete('session');
    }
    history.replaceState(null, '', url.pathname + url.search);
  }

  ensureWsConnected() {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      return Promise.resolve(this.ws);
    }
    if (this.wsConnectPromise) {
      return this.wsConnectPromise;
    }

    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${proto}//${location.host}/ws`;

    this.wsConnectPromise = new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      this.ws = ws;
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.wsConnectPromise = null;
        try {
          ws.close();
        } catch {
          // ignore
        }
        reject(new Error('WebSocket 连接超时'));
      }, 6000);

      ws.addEventListener('open', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.wsConnectPromise = null;
        resolve(ws);
      });

      ws.addEventListener('message', (event) => {
        this._handleWsMessage(event.data);
      });

      ws.addEventListener('error', () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          this.wsConnectPromise = null;
          reject(new Error('WebSocket 连接失败'));
        }
      });

      ws.addEventListener('close', () => {
        clearTimeout(timer);
        if (this.ws === ws) {
          this.ws = null;
        }
        this.wsConnectPromise = null;
        this._handleUnexpectedWsClose();
      });
    });

    return this.wsConnectPromise;
  }

  async sendWsMessage(payload) {
    const ws = await this.ensureWsConnected();
    if (ws.readyState !== WebSocket.OPEN) {
      throw new Error('WebSocket 未连接');
    }
    ws.send(JSON.stringify(payload));
  }

  _handleUnexpectedWsClose() {
    const busy =
      this.state.mode === 'recording' ||
      this.state.mode === 'takeover-pending' ||
      this.state.mode === 'takeover-live' ||
      this.state.isReplayingTrack;

    if (!busy) return;

    this._stopTimers();
    this.state.isReplayingTrack = false;
    this.dom.replayProgressWrap.classList.add('hidden');
    this.showToast('与服务端的实时连接已断开，操作已中止', 'error');

    if (this.state.session) {
      this.openSessionInPlayback(this.state.session, {
        autoPlay: false,
        initialMs: this.state.currentMs,
      });
    } else {
      this.state.mode = 'empty';
      this._renderUiState();
    }
  }

  _handleWsMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    switch (msg.type) {
      case 'live:ready': {
        if (this.state.mode === 'recording') {
          this.state.recordStartedAt = Date.now();
          this._startStopwatch('record');
          this.dom.recordStatusHint.textContent = '浏览器已就绪，请直接点击或输入中文操作';
          this.dom.liveRecordStatusPill.textContent = '真实 Chromium 已就绪 · 正在录制';
          this.dom.btnStopRecord.disabled = false;
          if (msg.url) {
            this.liveRecordStage?.setUrl(msg.url);
          }
          this.liveRecordStage?.focusKeyboard();
        }
        break;
      }

      case 'frame': {
        if (msg.mode === 'record' && this.state.mode === 'recording') {
          this.liveRecordStage?.renderFrame(msg.dataUrl);
        } else if (
          (msg.mode === 'takeover-replay' || msg.mode === 'takeover-live') &&
          (this.state.mode === 'takeover-pending' || this.state.mode === 'takeover-live')
        ) {
          this.takeoverLiveStage?.renderFrame(msg.dataUrl);
        }
        break;
      }

      case 'url': {
        if (this.state.mode === 'recording') {
          this.liveRecordStage?.setUrl(msg.url);
        } else if (this.state.mode === 'takeover-live' || this.state.mode === 'takeover-pending') {
          this.takeoverLiveStage?.setUrl(msg.url);
        }
        break;
      }

      case 'record:saved': {
        this._stopTimers();
        this.liveRecordStage?.destroy();
        this.liveRecordStage = null;
        this.showToast('录制已保存并生成可分叉时间线', 'success');
        void this.refreshSessionList();
        if (msg.session) {
          this.openSessionInPlayback(msg.session, { autoPlay: false, initialMs: 0 });
        }
        break;
      }

      case 'takeover:progress': {
        if (this.state.mode !== 'takeover-pending') break;
        const pct = Math.max(this.state.takeoverPercent, Math.min(99, Number(msg.percent) || 0));
        this.state.takeoverPercent = pct;
        this.dom.takeoverProgressText.textContent = msg.message || '正在快进重放历史操作…';
        this.dom.takeoverProgressBar.style.width = `${pct}%`;
        this.dom.takeoverProgressPercent.textContent = `${pct}%`;
        this.dom.paneBranchStatus.textContent = `快进中 ${pct}%`;
        break;
      }

      case 'takeover:ready': {
        if (this.state.mode !== 'takeover-pending') break;
        this.state.mode = 'takeover-live';
        this.state.takeoverStartedAt = Date.now();
        this._startStopwatch('takeover');

        this.dom.takeoverProgressOverlay.classList.add('hidden');
        this.dom.paneBranch.classList.add('is-takeover-live');
        this.dom.paneBranchTitle.textContent = '你的接手实操（真实浏览器）';
        this.dom.paneBranchStatus.textContent = `已从 ${formatSeconds(this.state.forkTimeMs)} 接管`;
        this.dom.takeoverBannerStatus.textContent = `已接管真实 Chromium（真实网络已恢复，从 ${formatSeconds(this.state.forkTimeMs)} 继续）`;
        this.dom.btnFinishTakeover.disabled = false;

        this.takeoverLiveStage?.setInteractive(true);
        this.takeoverLiveStage?.setGhostCursor(msg.ghostCursor || null);
        this.takeoverLiveStage?.focusKeyboard();
        this.showToast('已接手真实浏览器，现在可以直接操作页面了', 'success');
        break;
      }

      case 'takeover:saved': {
        this._stopTimers();
        this.dom.paneBranch.classList.remove('is-takeover-live');
        this.showToast('接手分支已保存，已进入并排对比视图', 'success');
        void this.refreshSessionList();
        if (msg.session) {
          const branch = msg.branch;
          const previewStartMs = branch ? Math.max(0, branch.forkTimeMs - 900) : 0;
          this.openSessionInPlayback(msg.session, {
            branchId: branch?.id || null,
            autoPlay: true,
            initialMs: previewStartMs,
          });
        }
        break;
      }

      case 'replay:progress': {
        this.state.isReplayingTrack = true;
        const pct = Math.max(0, Math.min(100, Number(msg.percent) || 0));
        this.dom.replayProgressWrap.classList.remove('hidden');
        this.dom.replayProgressText.textContent = msg.message || '正在重放对照 URL…';
        this.dom.replayProgressBar.style.width = `${pct}%`;
        this.dom.replayProgressPercent.textContent = `${pct}%`;
        break;
      }

      case 'replay:saved': {
        this.state.isReplayingTrack = false;
        this.dom.replayProgressWrap.classList.add('hidden');
        this.dom.btnStartReplay.disabled = false;
        this.dom.btnTakeover.disabled = false;
        this.showToast('对照 URL 重放完成，已加入同屏对比', 'success');
        void this.refreshSessionList();
        if (msg.session) {
          this.openSessionInPlayback(msg.session, {
            branchId: this.state.activeBranchId,
            replayId: msg.replay?.id || null,
            autoPlay: true,
            initialMs: 0,
          });
        }
        break;
      }

      case 'session:cancelled': {
        break;
      }

      case 'error': {
        this.showToast(msg.message || '操作发生错误', 'error', 5000);
        this._recoverFromOperationError();
        break;
      }

      default:
        break;
    }
  }

  _recoverFromOperationError() {
    if (this.state.isReplayingTrack) {
      this.state.isReplayingTrack = false;
      this.dom.replayProgressWrap.classList.add('hidden');
      this.dom.btnStartReplay.disabled = false;
      this.dom.btnTakeover.disabled = false;
    }

    if (this.state.mode === 'recording') {
      this._stopTimers();
      this.liveRecordStage?.destroy();
      this.liveRecordStage = null;
      if (this.state.session) {
        this.openSessionInPlayback(this.state.session, { autoPlay: false, initialMs: 0 });
      } else {
        this.state.mode = 'empty';
        this._renderUiState();
      }
    } else if (this.state.mode === 'takeover-pending' || this.state.mode === 'takeover-live') {
      this._stopTimers();
      this.dom.paneBranch.classList.remove('is-takeover-live');
      if (this.state.session) {
        this.openSessionInPlayback(this.state.session, {
          branchId: this.state.activeBranchId,
          replayId: this.state.activeReplayId,
          autoPlay: false,
          initialMs: this.state.forkTimeMs,
        });
      }
    }
  }

  _bindDomEvents() {
    // 顶部快捷测试网址按钮
    document.querySelectorAll('.preset-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const preset = btn.dataset.preset;
        const url = preset === 'spacefinder' ? getSpaceFinderUrl() : btn.dataset.url;
        if (url) {
          this.dom.urlInput.value = url;
          this.dom.urlInput.focus();
        }
      });
    });

    // 启动浏览器并录制
    this.dom.recordLauncher.addEventListener('submit', (e) => {
      e.preventDefault();
      void this.startRecording(this.dom.urlInput.value);
    });

    // 引导态一键按钮
    this.dom.btnQuickSpacefinder.addEventListener('click', () => {
      const url = getSpaceFinderUrl();
      this.dom.urlInput.value = url;
      void this.startRecording(url);
    });

    this.dom.btnQuickExample.addEventListener('click', () => {
      const url = 'https://example.com/';
      this.dom.urlInput.value = url;
      void this.startRecording(url);
    });

    this.dom.btnOpenAllHistory.addEventListener('click', (e) => {
      e.stopPropagation();
      this._toggleHistoryDrawer(true);
    });

    // 历史录制抽屉开关
    this.dom.btnHistory.addEventListener('click', (e) => {
      e.stopPropagation();
      const willOpen = this.dom.historyDrawer.classList.contains('hidden');
      this._toggleHistoryDrawer(willOpen);
    });

    this.dom.btnCloseHistory.addEventListener('click', () => {
      this._toggleHistoryDrawer(false);
    });

    document.addEventListener('click', (e) => {
      if (
        !this.dom.historyDrawer.classList.contains('hidden') &&
        !this.dom.historyDrawer.contains(e.target) &&
        !this.dom.btnHistory.contains(e.target)
      ) {
        this._toggleHistoryDrawer(false);
      }
    });

    // 复制分享链接
    this.dom.btnShare.addEventListener('click', async () => {
      if (!this.state.session) return;
      const shareUrl = `${location.origin}/?session=${encodeURIComponent(this.state.session.id)}`;
      const ok = await copyTextToClipboard(shareUrl);
      if (ok) {
        this.showToast(`已复制分享链接：/?session=${this.state.session.id}`, 'success');
      } else {
        this.showToast(`请手动复制地址栏链接: ${shareUrl}`, 'info');
      }
    });

    // 结束录制 / 取消录制
    this.dom.btnStopRecord.addEventListener('click', () => {
      void this.stopRecording();
    });

    this.dom.btnCancelSession.addEventListener('click', () => {
      void this.cancelLiveSession();
    });

    // 接手控制
    this.dom.btnTakeover.addEventListener('click', () => {
      void this.startTakeoverAtCurrentTime();
    });

    this.dom.btnFinishTakeover.addEventListener('click', () => {
      void this.finishTakeover();
    });

    this.dom.btnCancelTakeover.addEventListener('click', () => {
      void this.cancelTakeover();
    });

    // 播放控制
    this.dom.btnPlayPause.addEventListener('click', () => this.togglePlayPause());
    this.dom.btnRestart.addEventListener('click', () => {
      this.seekTo(0);
      this.startPlayback();
    });

    document.querySelectorAll('.speed-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const rate = Number(btn.dataset.speed) || 1;
        this.state.playbackRate = rate;
        document.querySelectorAll('.speed-btn').forEach((b) => {
          b.classList.toggle('is-active', Number(b.dataset.speed) === rate);
        });
      });
    });

    // 分支 / 对照下拉切换
    this.dom.branchSelector.addEventListener('change', () => {
      if (!this.state.session) return;
      this.openSessionInPlayback(this.state.session, {
        branchId: this.dom.branchSelector.value || null,
        replayId: this.state.activeReplayId,
        autoPlay: false,
        initialMs: this.state.currentMs,
      });
    });

    this.dom.replaySelector.addEventListener('change', () => {
      if (!this.state.session) return;
      this.openSessionInPlayback(this.state.session, {
        branchId: this.state.activeBranchId,
        replayId: this.dom.replaySelector.value || null,
        autoPlay: false,
        initialMs: this.state.currentMs,
      });
    });

    // 第 3 栏 URL 对照重放
    this.dom.btnStartReplay.addEventListener('click', () => {
      void this.startReplayOnUrl();
    });

    // 时间轴点击与拖拽定位
    const handleTimelinePointer = (clientX) => {
      if (this.state.mode !== 'playback' || !this.state.session) return;
      const rect = this.dom.timelineSvgContainer.getBoundingClientRect();
      if (!rect.width) return;
      const padX = 16;
      const usable = Math.max(1, rect.width - padX * 2);
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left - padX) / usable));
      const maxMs = this._getMaxTimelineMs();
      this.seekTo(Math.round(ratio * maxMs));
    };

    this.dom.timelineSvgContainer.addEventListener('pointerdown', (e) => {
      if (this.state.mode !== 'playback') return;
      e.preventDefault();
      this.pausePlayback();
      this.isScrubbing = true;
      try {
        this.dom.timelineSvgContainer.setPointerCapture?.(e.pointerId);
      } catch {
        // ignore
      }
      handleTimelinePointer(e.clientX);
    });

    this.dom.timelineSvgContainer.addEventListener('pointermove', (e) => {
      if (!this.isScrubbing) return;
      handleTimelinePointer(e.clientX);
    });

    const endScrub = (e) => {
      if (!this.isScrubbing) return;
      this.isScrubbing = false;
      try {
        if (this.dom.timelineSvgContainer.hasPointerCapture?.(e.pointerId)) {
          this.dom.timelineSvgContainer.releasePointerCapture(e.pointerId);
        }
      } catch {
        // ignore
      }
    };
    this.dom.timelineSvgContainer.addEventListener('pointerup', endScrub);
    this.dom.timelineSvgContainer.addEventListener('pointercancel', endScrub);

    // 全局 Space 播放暂停 & Esc 收起抽屉
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !this.dom.historyDrawer.classList.contains('hidden')) {
        this._toggleHistoryDrawer(false);
        return;
      }
      if (e.code === 'Space' && this.state.mode === 'playback') {
        const tag = document.activeElement?.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || document.activeElement?.isContentEditable) {
          return;
        }
        e.preventDefault();
        this.togglePlayPause();
      }
    });
  }

  _observeTimelineWidth() {
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const w = Math.round(entry.contentRect.width);
        if (w > 100 && w !== this.timelineWidth) {
          this.timelineWidth = w;
          if (this.state.mode === 'playback') {
            this._renderTimelineSvg();
          }
        }
      }
    });
    ro.observe(this.dom.timelineSvgContainer);
  }

  _toggleHistoryDrawer(open) {
    this.dom.historyDrawer.classList.toggle('hidden', !open);
    this.dom.btnHistory.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) {
      void this.refreshSessionList();
    }
  }

  _renderHistoryList() {
    const list = this.state.sessionsList;
    this.dom.historyList.innerHTML = '';

    if (!list.length) {
      const empty = document.createElement('div');
      empty.className = 'history-empty';
      empty.textContent = '还没有录制过任何网页，输入 URL 开始第一次录制吧';
      this.dom.historyList.appendChild(empty);
      return;
    }

    for (const item of list) {
      const row = document.createElement('div');
      row.className = 'history-item';
      if (this.state.session?.id === item.id) {
        row.classList.add('is-active');
      }
      row.dataset.sessionId = item.id;

      const main = document.createElement('div');
      main.className = 'history-item-main';

      const title = document.createElement('div');
      title.className = 'history-item-title';
      title.textContent = item.title || '未命名录制';

      const url = document.createElement('div');
      url.className = 'history-item-url';
      url.textContent = item.initialUrl || '';

      const meta = document.createElement('div');
      meta.className = 'history-item-meta';

      const dur = document.createElement('span');
      dur.className = 'meta-chip';
      dur.textContent = formatSeconds(item.durationMs);
      meta.appendChild(dur);

      if (item.branchCount > 0) {
        const br = document.createElement('span');
        br.className = 'meta-chip meta-chip-orange';
        br.textContent = `${item.branchCount} 个接手分支`;
        meta.appendChild(br);
      }
      if (item.replayCount > 0) {
        const rep = document.createElement('span');
        rep.className = 'meta-chip meta-chip-green';
        rep.textContent = `${item.replayCount} 次 URL 对照`;
        meta.appendChild(rep);
      }

      const timeSpan = document.createElement('span');
      timeSpan.textContent = formatRelativeTime(item.createdAt);
      meta.appendChild(timeSpan);

      main.append(title, url, meta);

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'history-delete-btn';
      delBtn.textContent = '删除';
      delBtn.title = '删除此会话';
      delBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        await this.deleteSessionById(item.id);
      });

      row.append(main, delBtn);
      row.addEventListener('click', () => {
        if (this._isBusyInLiveMode() || this.state.isReplayingTrack) {
          this.showToast('请先等待或取消当前浏览器任务再切换会话', 'info');
          return;
        }
        this._toggleHistoryDrawer(false);
        void this.loadSessionById(item.id);
      });

      this.dom.historyList.appendChild(row);
    }
  }

  _renderRecentQuick() {
    const list = this.state.sessionsList.slice(0, 3);
    this.dom.recentSessionsList.innerHTML = '';
    if (!list.length) {
      this.dom.recentSessionsQuick.classList.add('hidden');
      return;
    }
    this.dom.recentSessionsQuick.classList.remove('hidden');

    for (const item of list) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'recent-card-btn';

      const title = document.createElement('span');
      title.className = 'recent-card-title';
      title.textContent = item.title || item.initialUrl || item.id;

      const meta = document.createElement('span');
      meta.className = 'recent-card-meta';
      meta.textContent = `${formatSeconds(item.durationMs)} · ${item.branchCount || 0} 分支 · ${item.replayCount || 0} 对照`;

      btn.append(title, meta);
      btn.addEventListener('click', () => {
        void this.loadSessionById(item.id);
      });
      this.dom.recentSessionsList.appendChild(btn);
    }
  }

  async deleteSessionById(sessionId) {
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}`, {
        method: 'DELETE',
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      this.showToast('已删除会话记录', 'info');
      if (this.state.session?.id === sessionId) {
        this.pausePlayback();
        this.state.session = null;
        this.state.activeBranchId = null;
        this.state.activeReplayId = null;
        this.state.mode = 'empty';
        this._syncUrlQuery(null);
        this._renderUiState();
      }
      await this.refreshSessionList();
    } catch (err) {
      this.showToast(`删除失败: ${err.message}`, 'error');
    }
  }

  _isBusyInLiveMode() {
    return (
      this.state.mode === 'recording' ||
      this.state.mode === 'takeover-pending' ||
      this.state.mode === 'takeover-live'
    );
  }

  _startStopwatch(kind) {
    this._stopTimers();
    this.timerInterval = setInterval(() => {
      if (kind === 'record') {
        this.dom.recordTimer.textContent = formatStopwatch(Date.now() - this.state.recordStartedAt);
      } else if (kind === 'takeover') {
        this.dom.takeoverTimer.textContent = formatStopwatch(Date.now() - this.state.takeoverStartedAt);
      }
    }, 100);
  }

  _stopTimers() {
    if (this.timerInterval) {
      clearInterval(this.timerInterval);
      this.timerInterval = null;
    }
  }

  async startRecording(rawUrl) {
    if (this._isBusyInLiveMode() || this.state.isReplayingTrack) {
      this.showToast('当前有正在进行的浏览器任务，请先完成或取消', 'info');
      return;
    }

    const normalizedUrl = normalizeStartUrl(rawUrl);
    if (!normalizedUrl) {
      this.showToast('请输入有效的网页 URL', 'error');
      this.dom.urlInput.focus();
      return;
    }
    this.dom.urlInput.value = normalizedUrl;

    this.pausePlayback();
    this._toggleHistoryDrawer(false);

    this.state.mode = 'recording';
    this.state.recordStartedAt = Date.now();
    this.dom.recordTimer.textContent = '00:00.0';
    this.dom.recordTitleInput.value = '';
    this.dom.recordStatusHint.textContent = '正在启动独立 Chromium 实例…';
    this.dom.liveRecordStatusPill.textContent = '正在启动真实 Chromium…';
    this.dom.btnStopRecord.disabled = true;

    this.liveRecordStage?.destroy();
    this.liveRecordStage = new LiveStage(this.dom.liveRecordMount, {
      onInput: (event) => {
        void this.sendWsMessage({ type: 'input', event }).catch(() => {});
      },
    });
    this.liveRecordStage.setUrl(normalizedUrl);

    this._renderUiState();

    try {
      await this.sendWsMessage({
        type: 'record:start',
        url: normalizedUrl,
        author: '原作者',
      });
    } catch (err) {
      this.showToast(`启动录制失败: ${err.message}`, 'error');
      this._recoverFromOperationError();
    }
  }

  async stopRecording() {
    if (this.state.mode !== 'recording') return;
    this.dom.btnStopRecord.disabled = true;
    this.dom.recordStatusHint.textContent = '正在采集截图与状态快照并写入磁盘…';
    try {
      await this.sendWsMessage({
        type: 'record:stop',
        title: this.dom.recordTitleInput.value.trim(),
      });
    } catch (err) {
      this.dom.btnStopRecord.disabled = false;
      this.showToast(`结束录制失败: ${err.message}`, 'error');
    }
  }

  async cancelLiveSession() {
    this._stopTimers();
    this.liveRecordStage?.destroy();
    this.liveRecordStage = null;

    try {
      await this.sendWsMessage({ type: 'session:cancel' });
    } catch {
      // ignore
    }

    if (this.state.session) {
      this.openSessionInPlayback(this.state.session, {
        branchId: this.state.activeBranchId,
        replayId: this.state.activeReplayId,
        autoPlay: false,
        initialMs: this.state.currentMs,
      });
    } else {
      this.state.mode = 'empty';
      this._renderUiState();
    }
  }

  _ensureBranchMount(kind) {
    if (this.branchMountKind === kind) return;
    if (this.branchPlayback) {
      this.branchPlayback.destroy();
      this.branchPlayback = null;
    }
    if (this.takeoverLiveStage) {
      this.takeoverLiveStage.destroy();
      this.takeoverLiveStage = null;
    }

    if (kind === 'playback') {
      this.branchPlayback = new PlaybackStage(this.dom.paneBranchMount, {
        onTogglePlay: () => this.togglePlayPause(),
      });
    } else if (kind === 'live') {
      this.takeoverLiveStage = new LiveStage(this.dom.paneBranchMount, {
        onInput: (event) => {
          void this.sendWsMessage({ type: 'input', event }).catch(() => {});
        },
      });
    }
    this.branchMountKind = kind;
  }

  _getActiveBranch() {
    const branches = this.state.session?.branches || [];
    if (branches.length === 0) return null;
    return branches.find((b) => b.id === this.state.activeBranchId) || branches[branches.length - 1];
  }

  _getActiveReplay() {
    const replays = this.state.session?.replays || [];
    if (replays.length === 0) return null;
    return replays.find((r) => r.id === this.state.activeReplayId) || replays[replays.length - 1];
  }

  _getMaxTimelineMs() {
    const s = this.state.session;
    if (!s) return 1000;
    const branch = this._getActiveBranch();
    const replay = this._getActiveReplay();
    return Math.max(
      1000,
      Number(s.durationMs) || 0,
      Number(branch?.durationMs) || 0,
      Number(replay?.durationMs) || 0,
    );
  }

  openSessionInPlayback(session, { branchId = undefined, replayId = undefined, autoPlay = false, initialMs = 0 } = {}) {
    this.pausePlayback();
    const isSwitchingSession = this.state.session?.id !== session.id;
    this.state.session = session;
    this.state.mode = 'playback';

    const branches = session.branches || [];
    const replays = session.replays || [];

    if (branchId !== undefined) {
      this.state.activeBranchId = branchId;
    } else {
      this.state.activeBranchId = branches.length > 0 ? branches[branches.length - 1].id : null;
    }

    if (replayId !== undefined) {
      this.state.activeReplayId = replayId;
    } else {
      this.state.activeReplayId = replays.length > 0 ? replays[replays.length - 1].id : null;
    }

    const activeBranch = this._getActiveBranch();
    const activeReplay = this._getActiveReplay();
    this.state.activeBranchId = activeBranch?.id || null;
    this.state.activeReplayId = activeReplay?.id || null;

    this._syncUrlQuery(session.id);

    // 配置原录制轨道
    this.dom.paneOrigTitle.textContent = session.title ? `原录制 · ${session.title}` : '原录制路径';
    this.origPlayback.setTrack({
      sessionId: session.id,
      frames: session.frames || [],
      events: session.events || [],
      color: '#3b82f6',
      durationMs: session.durationMs,
    });

    // 配置接手分支轨道
    this._populateTrackSelect(this.dom.branchSelector, branches, this.state.activeBranchId, (b, idx) => {
      const note = b.note ? ` · ${b.note}` : '';
      return `#${idx + 1} 从 ${formatSeconds(b.forkTimeMs)} 接手${note}`;
    });
    if (activeBranch) {
      this._ensureBranchMount('playback');
      this.dom.paneBranchTitle.textContent = activeBranch.note
        ? `接手分支 · ${activeBranch.note}`
        : `接手分支（${formatSeconds(activeBranch.forkTimeMs)} 分叉）`;
      this.branchPlayback.setTrack({
        sessionId: session.id,
        frames: activeBranch.frames || [],
        events: activeBranch.events || [],
        color: '#f97316',
        durationMs: activeBranch.durationMs,
      });
    } else {
      this._ensureBranchMount(null);
    }

    // 配置对照 URL 重放轨道
    this._populateTrackSelect(this.dom.replaySelector, replays, this.state.activeReplayId, (r, idx) => {
      return `#${idx + 1} ${r.label || r.targetUrl}`;
    });
    if (activeReplay) {
      this.dom.paneReplayTitle.textContent = `对照 · ${activeReplay.label || activeReplay.targetUrl}`;
      this.replayPlayback.setTrack({
        sessionId: session.id,
        frames: activeReplay.frames || [],
        events: activeReplay.events || [],
        color: '#10b981',
        durationMs: activeReplay.durationMs,
      });
    } else {
      this.replayPlayback.clear();
    }

    // 第 3 栏 URL 自动预填（如 /demo/search.html 自动补 ?fix=1）
    const suggested = suggestReplayUrl(session.initialUrl);
    if (suggested) {
      this.dom.replayUrlInput.value = suggested;
      if (isSwitchingSession || !this.dom.replayLabelInput.value.trim()) {
        this.dom.replayLabelInput.value = '修复版 (?fix=1)';
      }
    } else if (isSwitchingSession) {
      this.dom.replayUrlInput.value = '';
      this.dom.replayLabelInput.value = '';
    }

    this.dom.sessionMetaPill.textContent = `${session.title || '录制会话'} · ${session.initialUrl || ''}`;
    this.dom.sessionMetaPill.title = session.initialUrl || '';

    this._renderUiState();
    this._renderHistoryList();
    this._renderTimelineSvg();

    const maxMs = this._getMaxTimelineMs();
    this.seekTo(Math.max(0, Math.min(maxMs, initialMs)));

    if (autoPlay) {
      this.startPlayback();
    }
  }

  _populateTrackSelect(selectEl, items, selectedId, labelFormatter) {
    selectEl.innerHTML = '';
    if (!Array.isArray(items) || items.length <= 1) {
      selectEl.classList.add('hidden');
      return;
    }
    items.forEach((item, idx) => {
      const opt = document.createElement('option');
      opt.value = item.id;
      opt.textContent = labelFormatter(item, idx);
      opt.selected = item.id === selectedId;
      selectEl.appendChild(opt);
    });
    selectEl.classList.remove('hidden');
  }

  _renderUiState() {
    const mode = this.state.mode;
    const busy = this._isBusyInLiveMode();

    // 顶部输入区状态
    this.dom.urlInput.disabled = busy;
    this.dom.btnStartRecord.disabled = busy || this.state.isReplayingTrack;
    document.querySelectorAll('.preset-btn').forEach((b) => {
      b.disabled = busy;
    });
    this.dom.btnShare.disabled = !this.state.session;

    // 模式横幅
    this.dom.recordingBanner.classList.toggle('hidden', mode !== 'recording');
    this.dom.takeoverBanner.classList.toggle(
      'hidden',
      mode !== 'takeover-pending' && mode !== 'takeover-live',
    );

    // 主舞台区域切换
    this.dom.emptyState.classList.toggle('hidden', mode !== 'empty');
    this.dom.liveRecordStage.classList.toggle('hidden', mode !== 'recording');
    const showCompare = mode === 'playback' || mode === 'takeover-pending' || mode === 'takeover-live';
    this.dom.compareStage.classList.toggle('hidden', !showCompare);
    this.dom.timelineDock.classList.toggle('hidden', mode !== 'playback');

    if (showCompare) {
      let panes = 1;
      const showBranch =
        mode === 'takeover-pending' ||
        mode === 'takeover-live' ||
        Boolean(this._getActiveBranch());
      const showReplay = mode === 'playback' && Boolean(this._getActiveReplay());

      this.dom.paneOrig.classList.remove('hidden');
      this.dom.paneBranch.classList.toggle('hidden', !showBranch);
      this.dom.paneReplay.classList.toggle('hidden', !showReplay);

      if (showBranch) panes += 1;
      if (showReplay) panes += 1;
      this.dom.compareStage.dataset.panes = String(panes);
    }

    this._updatePlayPauseButton();
  }

  _updatePlayPauseButton() {
    this.dom.btnPlayPause.textContent = this.state.isPlaying ? '暂停' : '播放';
  }

  togglePlayPause() {
    if (this.state.mode !== 'playback' || !this.state.session) return;
    if (this.state.isPlaying) {
      this.pausePlayback();
    } else {
      const maxMs = this._getMaxTimelineMs();
      if (this.state.currentMs >= maxMs - 20) {
        this.seekTo(0);
      }
      this.startPlayback();
    }
  }

  startPlayback() {
    if (this.state.mode !== 'playback' || !this.state.session) return;
    if (this.state.isPlaying) return;
    this.state.isPlaying = true;
    this._updatePlayPauseButton();
    this.lastRafTs = performance.now();

    const tick = (now) => {
      if (!this.state.isPlaying || this.state.mode !== 'playback') {
        this.rafId = null;
        return;
      }
      const delta = Math.max(0, now - this.lastRafTs);
      this.lastRafTs = now;

      const maxMs = this._getMaxTimelineMs();
      const nextMs = Math.min(maxMs, this.state.currentMs + delta * this.state.playbackRate);
      this.seekTo(nextMs);

      if (nextMs >= maxMs) {
        this.pausePlayback();
        return;
      }
      this.rafId = requestAnimationFrame(tick);
    };

    this.rafId = requestAnimationFrame(tick);
  }

  pausePlayback() {
    this.state.isPlaying = false;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this._updatePlayPauseButton();
  }

  seekTo(ms) {
    const maxMs = this._getMaxTimelineMs();
    const clamped = Math.max(0, Math.min(maxMs, Number(ms) || 0));
    this.state.currentMs = clamped;

    this.origPlayback.renderAt(clamped);
    if (this.branchMountKind === 'playback' && this.branchPlayback) {
      this.branchPlayback.renderAt(clamped);
    }
    if (this._getActiveReplay()) {
      this.replayPlayback.renderAt(clamped);
    }

    this.dom.timeDisplay.textContent = `${formatSeconds(clamped)} / ${formatSeconds(maxMs)}`;
    this.dom.btnTakeover.textContent = `从 ${formatSeconds(clamped)} 接手真实浏览器`;

    this._updatePaneStatusLabels(clamped);
    this._updateTimelineScrubber(clamped, maxMs);
  }

  _updatePaneStatusLabels(ms) {
    if (!this.state.session) return;
    const origDur = Number(this.state.session.durationMs) || 0;
    const activeBranch = this._getActiveBranch();
    const activeReplay = this._getActiveReplay();

    if (activeBranch) {
      const forkMs = Number(activeBranch.forkTimeMs) || 0;
      const forkStr = formatSeconds(forkMs);
      if (ms <= forkMs) {
        this.dom.paneOrigStatus.textContent = `前 ${forkStr} 同步`;
        this.dom.paneBranchStatus.textContent = `前 ${forkStr} 同步`;
      } else {
        this.dom.paneOrigStatus.textContent = ms >= origDur ? `原录制已结束 (${formatSeconds(origDur)})` : `分叉前原路径`;
        this.dom.paneBranchStatus.textContent =
          ms >= activeBranch.durationMs
            ? `已从 ${forkStr} 分叉 · 已播完`
            : `已从 ${forkStr} 分叉`;
      }
    } else {
      this.dom.paneOrigStatus.textContent =
        ms >= origDur && origDur > 0 ? '已播完' : (this.state.isPlaying ? '播放中' : '已暂停');
    }

    if (activeReplay) {
      const repDur = Number(activeReplay.durationMs) || 0;
      this.dom.paneReplayStatus.textContent =
        ms >= repDur && repDur > 0 ? `对照已播完 (${formatSeconds(repDur)})` : '对照 URL 同步重放';
    }
  }

  _renderTimelineSvg() {
    const svg = this.dom.timelineSvg;
    const session = this.state.session;
    if (!svg || !session) return;

    const w = Math.max(320, this.timelineWidth);
    const h = 76;
    const padX = 16;
    const usableW = Math.max(100, w - padX * 2);
    const maxMs = this._getMaxTimelineMs();

    const msToX = (t) => padX + (Math.max(0, Math.min(maxMs, Number(t) || 0)) / maxMs) * usableW;

    svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
    svg.innerHTML = '';

    // 1. 时间刻度线
    const tickStepMs = maxMs <= 8000 ? 1000 : maxMs <= 25000 ? 2000 : 5000;
    const gridGroup = createSvgEl('g', { class: 'tl-grid' });
    for (let t = 0; t <= maxMs; t += tickStepMs) {
      const x = msToX(t);
      gridGroup.appendChild(
        createSvgEl('line', {
          x1: x,
          y1: 0,
          x2: x,
          y2: h,
          stroke: 'rgba(255,255,255,0.06)',
          'stroke-width': 1,
        }),
      );
      const label = createSvgEl('text', {
        x: x + 3,
        y: 12,
        fill: '#64748b',
        'font-size': '10',
        'font-family': 'ui-monospace, monospace',
      });
      label.textContent = `${(t / 1000).toFixed(0)}s`;
      gridGroup.appendChild(label);
    }
    svg.appendChild(gridGroup);

    // 2. 原录制蓝色主轨 (y = 24)
    const origY = 24;
    const origEndX = msToX(session.durationMs || 0);
    const origGroup = createSvgEl('g');
    origGroup.appendChild(
      createSvgEl('line', {
        x1: padX,
        y1: origY,
        x2: Math.max(padX + 2, origEndX),
        y2: origY,
        stroke: '#3b82f6',
        'stroke-width': 4,
        'stroke-linecap': 'round',
      }),
    );
    for (const ev of session.events || []) {
      if (ev.type === 'down') {
        origGroup.appendChild(
          createSvgEl('circle', {
            cx: msToX(ev.t),
            cy: origY,
            r: 3.2,
            fill: '#93c5fd',
            stroke: '#1d4ed8',
            'stroke-width': 1,
          }),
        );
      }
    }
    svg.appendChild(origGroup);

    // 3. 接手分支橙色分叉轨 (y = 46)
    const branchY = 46;
    const activeBranch = this._getActiveBranch();
    if (activeBranch) {
      const forkX = msToX(activeBranch.forkTimeMs || 0);
      const branchEndX = msToX(activeBranch.durationMs || activeBranch.forkTimeMs || 0);
      const curveEndX = Math.min(branchEndX, forkX + Math.min(28, Math.max(8, (branchEndX - forkX) * 0.45)));

      const brGroup = createSvgEl('g');
      // 从原轨向下平滑分叉贝塞尔曲线
      const pathD =
        branchEndX > forkX + 2
          ? `M ${forkX} ${origY} C ${forkX + 10} ${origY}, ${curveEndX - 10} ${branchY}, ${curveEndX} ${branchY} L ${branchEndX} ${branchY}`
          : `M ${forkX} ${origY} L ${forkX} ${branchY}`;

      brGroup.appendChild(
        createSvgEl('path', {
          d: pathD,
          fill: 'none',
          stroke: '#f97316',
          'stroke-width': 4,
          'stroke-linecap': 'round',
        }),
      );

      // 分叉点高亮标记
      brGroup.appendChild(
        createSvgEl('circle', {
          cx: forkX,
          cy: origY,
          r: 5,
          fill: '#f97316',
          stroke: '#ffffff',
          'stroke-width': 1.6,
        }),
      );

      for (const ev of activeBranch.events || []) {
        if (ev.type === 'down' && (Number(ev.t) || 0) >= (activeBranch.forkTimeMs || 0)) {
          brGroup.appendChild(
            createSvgEl('circle', {
              cx: msToX(ev.t),
              cy: branchY,
              r: 3,
              fill: '#fdba74',
              stroke: '#c2410c',
              'stroke-width': 1,
            }),
          );
        }
      }
      svg.appendChild(brGroup);
    }

    // 4. 对照 URL 重放绿色平行轨 (y = 63)
    const replayY = 63;
    const activeReplay = this._getActiveReplay();
    if (activeReplay) {
      const repEndX = msToX(activeReplay.durationMs || 0);
      const repGroup = createSvgEl('g');
      repGroup.appendChild(
        createSvgEl('line', {
          x1: padX,
          y1: replayY,
          x2: Math.max(padX + 2, repEndX),
          y2: replayY,
          stroke: '#10b981',
          'stroke-width': 4,
          'stroke-linecap': 'round',
        }),
      );
      for (const ev of activeReplay.events || []) {
        if (ev.type === 'down') {
          repGroup.appendChild(
            createSvgEl('circle', {
              cx: msToX(ev.t),
              cy: replayY,
              r: 2.8,
              fill: '#6ee7b7',
              stroke: '#047857',
              'stroke-width': 1,
            }),
          );
        }
      }
      svg.appendChild(repGroup);
    }

    // 5. 白色拖动游标（仅更新 transform，保证 60fps 流畅）
    const scrubber = createSvgEl('g', { id: 'tl-scrubber-group' });
    scrubber.appendChild(
      createSvgEl('line', {
        x1: 0,
        y1: 2,
        x2: 0,
        y2: h - 2,
        stroke: '#ffffff',
        'stroke-width': 2,
      }),
    );
    scrubber.appendChild(
      createSvgEl('polygon', {
        points: '-6,2 6,2 0,10',
        fill: '#ffffff',
      }),
    );
    scrubber.appendChild(
      createSvgEl('circle', {
        cx: 0,
        cy: h - 5,
        r: 3.5,
        fill: '#ffffff',
      }),
    );
    svg.appendChild(scrubber);
    this.timelineScrubberGroup = scrubber;

    this._updateTimelineScrubber(this.state.currentMs, maxMs);
  }

  _updateTimelineScrubber(ms, maxMs) {
    if (!this.timelineScrubberGroup) return;
    const w = Math.max(320, this.timelineWidth);
    const padX = 16;
    const usableW = Math.max(100, w - padX * 2);
    const safeMax = Math.max(1, maxMs);
    const sx = padX + (Math.max(0, Math.min(safeMax, ms)) / safeMax) * usableW;
    this.timelineScrubberGroup.setAttribute('transform', `translate(${sx.toFixed(2)}, 0)`);
  }

  async startTakeoverAtCurrentTime() {
    if (this.state.mode !== 'playback' || !this.state.session) return;
    if (this.state.isReplayingTrack) {
      this.showToast('对照 URL 正在重放中，请稍候完成再接手', 'info');
      return;
    }

    this.pausePlayback();
    const forkTimeMs = Math.round(this.state.currentMs);
    this.state.forkTimeMs = forkTimeMs;
    this.state.takeoverPercent = 10;
    this.state.mode = 'takeover-pending';

    // 左栏定格在 X.Xs
    this.origPlayback.renderAt(forkTimeMs);
    this.dom.paneOrigTitle.textContent = `原录制 · ${this.state.session.title || '原路径'}`;
    this.dom.paneOrigStatus.textContent = `定格在 ${formatSeconds(forkTimeMs)}（原录制参照）`;

    // 右栏切入接手实例容器 + 快进进度遮罩
    this._ensureBranchMount('live');
    this.takeoverLiveStage.reset();
    this.takeoverLiveStage.setInteractive(false);
    this.takeoverLiveStage.setUrl(this.state.session.initialUrl || '');

    this.dom.paneBranch.classList.remove('is-takeover-live');
    this.dom.paneBranchTitle.textContent = '准备接手真实浏览器';
    this.dom.paneBranchStatus.textContent = '快进准备中…';
    this.dom.branchSelector.classList.add('hidden');

    this.dom.takeoverProgressOverlay.classList.remove('hidden');
    this.dom.takeoverProgressText.textContent = '正在启动独立 Chromium 实例并加载网络快照…';
    this.dom.takeoverProgressBar.style.width = '10%';
    this.dom.takeoverProgressPercent.textContent = '10%';

    this.dom.takeoverBannerStatus.textContent = `正在从 ${formatSeconds(forkTimeMs)} 启动接手实例…`;
    this.dom.takeoverTimer.textContent = '00:00.0';
    this.dom.takeoverNoteInput.value = '';
    this.dom.btnFinishTakeover.disabled = true;

    this._renderUiState();

    try {
      await this.sendWsMessage({
        type: 'takeover:start',
        sessionId: this.state.session.id,
        forkTimeMs,
        fastReplay: true,
      });
    } catch (err) {
      this.showToast(`启动接手失败: ${err.message}`, 'error');
      this._recoverFromOperationError();
    }
  }

  async finishTakeover() {
    if (this.state.mode !== 'takeover-live') return;
    this.dom.btnFinishTakeover.disabled = true;
    this.takeoverLiveStage?.setInteractive(false);
    this.dom.takeoverBannerStatus.textContent = '正在保存接手分支并生成并排对比…';
    try {
      await this.sendWsMessage({
        type: 'takeover:finish',
        note: this.dom.takeoverNoteInput.value.trim(),
        author: '接手协作者',
      });
    } catch (err) {
      this.dom.btnFinishTakeover.disabled = false;
      this.takeoverLiveStage?.setInteractive(true);
      this.showToast(`保存接手分支失败: ${err.message}`, 'error');
    }
  }

  async cancelTakeover() {
    this._stopTimers();
    this.dom.paneBranch.classList.remove('is-takeover-live');
    this.dom.takeoverProgressOverlay.classList.add('hidden');
    try {
      await this.sendWsMessage({ type: 'session:cancel' });
    } catch {
      // ignore
    }
    if (this.state.session) {
      this.openSessionInPlayback(this.state.session, {
        branchId: this.state.activeBranchId,
        replayId: this.state.activeReplayId,
        autoPlay: false,
        initialMs: this.state.forkTimeMs,
      });
    }
  }

  async startReplayOnUrl() {
    if (this.state.mode !== 'playback' || !this.state.session) return;
    if (this.state.isReplayingTrack) return;

    const targetUrl = normalizeStartUrl(this.dom.replayUrlInput.value);
    if (!targetUrl) {
      this.showToast('请输入要在第 3 栏重放对照的目标 URL', 'error');
      this.dom.replayUrlInput.focus();
      return;
    }

    this.dom.replayUrlInput.value = targetUrl;
    const label = this.dom.replayLabelInput.value.trim() || targetUrl;

    this.state.isReplayingTrack = true;
    this.dom.btnStartReplay.disabled = true;
    this.dom.btnTakeover.disabled = true;
    this.dom.replayProgressWrap.classList.remove('hidden');
    this.dom.replayProgressText.textContent = '正在启动对照浏览器…';
    this.dom.replayProgressBar.style.width = '5%';
    this.dom.replayProgressPercent.textContent = '5%';

    try {
      await this.sendWsMessage({
        type: 'replay:start',
        sessionId: this.state.session.id,
        targetUrl,
        label,
      });
    } catch (err) {
      this.showToast(`启动对照重放失败: ${err.message}`, 'error');
      this._recoverFromOperationError();
    }
  }
}

window.addEventListener('DOMContentLoaded', () => {
  window.__borrowMouseApp = new StudioApp();
});
