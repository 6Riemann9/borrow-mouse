const MAX_RECORD_BODY_BYTES = Math.floor(1.5 * 1024 * 1024);

const RECORDABLE_RESOURCE_TYPES = new Set([
  'Document',
  'XHR',
  'Fetch',
  'Script',
  'Stylesheet',
]);

const STRIPPED_REPLAY_HEADERS = new Set([
  'content-length',
  'transfer-encoding',
  'content-encoding',
  'connection',
  'keep-alive',
  'proxy-connection',
  'upgrade',
  'te',
  'trailer',
]);

function makeKey(method, url) {
  return `${(method || 'GET').toUpperCase()} ${url || ''}`;
}

function isHttpUrl(url) {
  return typeof url === 'string' && (url.startsWith('http://') || url.startsWith('https://'));
}

function getHeaderValue(headers, targetName) {
  if (!Array.isArray(headers)) return undefined;
  const lower = targetName.toLowerCase();
  for (const h of headers) {
    if (h && typeof h.name === 'string' && h.name.toLowerCase() === lower) {
      return h.value;
    }
  }
  return undefined;
}

function sanitizeResponseHeaders(headers) {
  if (!Array.isArray(headers)) return [];
  const clean = [];
  for (const h of headers) {
    if (!h || typeof h.name !== 'string') continue;
    const name = h.name.trim();
    if (!name) continue;
    if (STRIPPED_REPLAY_HEADERS.has(name.toLowerCase())) continue;
    clean.push({
      name,
      value: h.value == null ? '' : String(h.value),
    });
  }
  return clean;
}

/**
 * 基于 CDP Fetch 域的最小侵入式网络录制与隔离回放器。
 */
export class NetworkRecorder {
  constructor() {
    this._cdp = null;
    this._sessionId = undefined;
    this._mode = 'off';
    this._entries = [];
    this._replayQueues = new Map();
    this._listener = null;
    this._requestListener = null;
    this._requestStartAt = new Map();
    this._inFlight = new Set();
    this._delayTimers = new Set();
    this._aborted = false;
  }

  _sleepReplay(ms) {
    if (ms <= 0 || this._aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this._delayTimers.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this._delayTimers.add(done);
    });
  }

  _clearDelayTimers() {
    for (const done of [...this._delayTimers]) {
      done();
    }
    this._delayTimers.clear();
  }

  /**
   * 挂载到指定 CDP session 并开启 'record' / 'replay' / 'off' 模式。
   */
  async attach(cdp, sessionId, mode = 'off', recordedEntries = []) {
    await this.disable();

    this._cdp = cdp;
    this._sessionId = sessionId;
    this._mode = mode || 'off';
    this._entries = Array.isArray(recordedEntries) ? [...recordedEntries] : [];
    this._replayQueues = new Map();
    this._requestStartAt.clear();
    this._aborted = false;

    if (this._mode === 'off') {
      return;
    }

    if (this._mode === 'record') {
      await cdp.send('Network.enable', {}, sessionId).catch(() => {});
      this._requestListener = (event) => {
        if (event.sessionId !== this._sessionId) return;
        const requestId = event.params?.requestId;
        if (requestId) {
          this._requestStartAt.set(requestId, Date.now());
        }
      };
      cdp.on('Network.requestWillBeSent', this._requestListener);
    }

    if (this._mode === 'replay') {
      for (const entry of this._entries) {
        if (!entry || !entry.url) continue;
        const key = entry.key || makeKey(entry.method, entry.url);
        let queue = this._replayQueues.get(key);
        if (!queue) {
          queue = [];
          this._replayQueues.set(key, queue);
        }
        queue.push(entry);
      }
    }

    this._listener = (event) => {
      if (event.sessionId !== this._sessionId) return;
      const task =
        this._mode === 'record'
          ? this._handleRecordPaused(event.params)
          : this._handleReplayPaused(event.params);
      this._inFlight.add(task);
      task.finally(() => {
        this._inFlight.delete(task);
      });
    };

    cdp.on('Fetch.requestPaused', this._listener);

    if (this._mode === 'record') {
      await cdp.send(
        'Fetch.enable',
        { patterns: [{ urlPattern: '*', requestStage: 'Response' }] },
        sessionId,
      );
    } else if (this._mode === 'replay') {
      await cdp.send(
        'Fetch.enable',
        { patterns: [{ urlPattern: '*', requestStage: 'Request' }] },
        sessionId,
      );
    }
  }

  async _handleRecordPaused(params) {
    const requestId = params?.requestId;
    if (!requestId || !this._cdp) return;

    const responseAt = Date.now();
    const networkId = params.networkId;
    const startedAt = networkId ? this._requestStartAt.get(networkId) : undefined;
    const latencyMs = typeof startedAt === 'number' ? Math.max(0, responseAt - startedAt) : 0;

    const cdp = this._cdp;
    const sessionId = this._sessionId;

    try {
      const status = params.responseStatusCode;
      const resourceType = params.resourceType;
      const url = params.request?.url || '';
      const method = (params.request?.method || 'GET').toUpperCase();

      const shouldRecord =
        !params.responseErrorReason &&
        typeof status === 'number' &&
        status >= 200 &&
        status < 300 &&
        status !== 204 &&
        RECORDABLE_RESOURCE_TYPES.has(resourceType) &&
        isHttpUrl(url);

      if (!shouldRecord) {
        return;
      }

      const contentLengthHeader = getHeaderValue(params.responseHeaders, 'content-length');
      if (contentLengthHeader !== undefined) {
        const declaredSize = Number(contentLengthHeader);
        if (Number.isFinite(declaredSize) && declaredSize >= MAX_RECORD_BODY_BYTES) {
          return;
        }
      }

      const bodyResult = await cdp.send('Fetch.getResponseBody', { requestId }, sessionId);
      const rawBody = bodyResult?.body ?? '';
      const buf = bodyResult?.base64Encoded
        ? Buffer.from(rawBody, 'base64')
        : Buffer.from(rawBody, 'utf8');

      if (buf.byteLength >= MAX_RECORD_BODY_BYTES) {
        return;
      }

      const key = makeKey(method, url);
      this._entries.push({
        key,
        method,
        url,
        resourceType,
        status,
        responseHeaders: Array.isArray(params.responseHeaders)
          ? params.responseHeaders.map((h) => ({ name: String(h.name), value: String(h.value ?? '') }))
          : [],
        bodyBase64: buf.toString('base64'),
        latencyMs,
      });
    } catch {
      // 忽略单个响应抓包失败，确保 finally 放行请求
    } finally {
      if (networkId) {
        this._requestStartAt.delete(networkId);
      }
      if (params.responseErrorReason) {
        await cdp
          .send('Fetch.failRequest', { requestId, errorReason: params.responseErrorReason }, sessionId)
          .catch(() => cdp.send('Fetch.continueRequest', { requestId }, sessionId).catch(() => {}));
      } else {
        await cdp
          .send('Fetch.continueResponse', { requestId }, sessionId)
          .catch(() => cdp.send('Fetch.continueRequest', { requestId }, sessionId).catch(() => {}));
      }
    }
  }

  async _handleReplayPaused(params) {
    const requestId = params?.requestId;
    if (!requestId || !this._cdp) return;

    const cdp = this._cdp;
    const sessionId = this._sessionId;
    let fulfilled = false;

    try {
      const url = params.request?.url || '';
      const method = (params.request?.method || 'GET').toUpperCase();
      const key = makeKey(method, url);
      const queue = this._replayQueues.get(key);

      if (queue && queue.length > 0) {
        // 同步出队后再异步延时，确保同一时刻并发到达的请求互不阻塞、按序消费
        const entry = queue.shift();
        const rawLatency = Number(entry.latencyMs) || 0;
        const resourceType = entry.resourceType || params.resourceType;
        const isAjax = resourceType === 'XHR' || resourceType === 'Fetch';

        if (isAjax || rawLatency > 20) {
          const delay = isAjax
            ? Math.min(Math.max(0, rawLatency), 3000)
            : Math.min(Math.max(0, rawLatency), 120);
          if (delay > 0) {
            await this._sleepReplay(delay);
          }
        }

        if (this._aborted) {
          return;
        }

        await cdp.send(
          'Fetch.fulfillRequest',
          {
            requestId,
            responseCode: entry.status || 200,
            responseHeaders: sanitizeResponseHeaders(entry.responseHeaders),
            body: entry.bodyBase64 || '',
          },
          sessionId,
        );
        fulfilled = true;
      }
    } catch {
      // 回放注入失败时回退到真实请求放行，绝不挂起页面
    } finally {
      if (!fulfilled && !this._aborted) {
        await cdp.send('Fetch.continueRequest', { requestId }, sessionId).catch(() => {});
      }
    }
  }

  /**
   * 等待当前所有在途的录制/延迟回放拦截任务完成，最多等待 timeoutMs。
   */
  async waitForInFlight(timeoutMs = 3000) {
    const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
    while (this._inFlight.size > 0) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await Promise.race([
        Promise.allSettled([...this._inFlight]),
        new Promise((resolve) => setTimeout(resolve, remaining)),
      ]);
    }
  }

  /**
   * 立即中止延迟等待（用于强行关闭浏览器会话时快速退出）。
   */
  abort() {
    this._aborted = true;
    this._clearDelayTimers();
  }

  /**
   * 等待在途拦截处理完成，随后停用 Fetch 拦截并切回直连真实网络。
   */
  async disable(waitTimeoutMs = 3000) {
    const cdp = this._cdp;
    const sessionId = this._sessionId;
    const prevMode = this._mode;

    if (this._inFlight.size > 0 && !this._aborted) {
      await this.waitForInFlight(waitTimeoutMs);
    }

    if (cdp && this._listener) {
      cdp.off('Fetch.requestPaused', this._listener);
    }
    if (cdp && this._requestListener) {
      cdp.off('Network.requestWillBeSent', this._requestListener);
    }
    this._listener = null;
    this._requestListener = null;
    this._requestStartAt.clear();
    this._mode = 'off';

    if (cdp && prevMode !== 'off') {
      await cdp.send('Fetch.disable', {}, sessionId).catch(() => {});
    }
  }

  /**
   * 返回当前录制到的网络响应条目副本。
   */
  getRecordedEntries() {
    return [...this._entries];
  }
}
