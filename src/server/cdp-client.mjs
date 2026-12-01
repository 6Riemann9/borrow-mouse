import { EventEmitter } from 'node:events';

const WS_CONNECTING = 0;
const WS_OPEN = 1;

async function decodeWsData(data) {
  if (typeof data === 'string') return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
  }
  if (data && typeof data.text === 'function') {
    return await data.text();
  }
  return String(data);
}

/**
 * 基于 Node 24 原生 globalThis.WebSocket 的轻量 CDP JSON-RPC 客户端。
 */
export class CDPClient extends EventEmitter {
  constructor(wsUrl) {
    super();
    if (!wsUrl) {
      throw new Error('CDPClient 需要有效的 DevTools WebSocket URL');
    }
    if (typeof globalThis.WebSocket !== 'function') {
      throw new Error('当前 Node 运行时缺少原生 globalThis.WebSocket，请使用 Node 22/24+');
    }
    this.wsUrl = wsUrl;
    this._ws = null;
    this._nextId = 1;
    this._pending = new Map();
    this._closed = false;
    this._connectPromise = null;
  }

  /**
   * 建立与 Chromium DevTools 的 WebSocket 连接。
   */
  async connect(timeoutMs = 10000) {
    if (this._closed) {
      throw new Error('CDPClient 已关闭，无法重新连接');
    }
    if (this._ws && this._ws.readyState === WS_OPEN) {
      return this;
    }
    if (this._connectPromise) {
      return this._connectPromise;
    }

    this._connectPromise = new Promise((resolve, reject) => {
      let settled = false;
      const ws = new globalThis.WebSocket(this.wsUrl);
      this._ws = ws;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this._connectPromise = null;
        try {
          ws.close();
        } catch {
          // 忽略关闭异常
        }
        reject(new Error(`连接 CDP WebSocket 超时 (${timeoutMs}ms): ${this.wsUrl}`));
      }, timeoutMs);

      const cleanupConnectHandlers = () => {
        clearTimeout(timer);
      };

      ws.addEventListener('open', () => {
        if (settled) return;
        settled = true;
        cleanupConnectHandlers();
        this.emit('open');
        resolve(this);
      });

      ws.addEventListener('message', (event) => {
        void this._handleRawMessage(event.data);
      });

      ws.addEventListener('error', (event) => {
        const message = event?.message || event?.error?.message || 'CDP WebSocket 发生错误';
        const err = new Error(message);
        if (!settled) {
          settled = true;
          cleanupConnectHandlers();
          this._connectPromise = null;
          reject(err);
          return;
        }
        if (this.listenerCount('error') > 0) {
          this.emit('error', err);
        }
      });

      ws.addEventListener('close', (event) => {
        cleanupConnectHandlers();
        const reason = event?.reason || `code=${event?.code ?? 'unknown'}`;
        if (!settled) {
          settled = true;
          this._connectPromise = null;
          reject(new Error(`CDP WebSocket 在握手完成前关闭 (${reason})`));
        }
        this._rejectAllPending(new Error(`CDP WebSocket 连接已关闭 (${reason})`));
        this._closed = true;
        this.emit('close', { code: event?.code, reason: event?.reason });
      });
    });

    return this._connectPromise;
  }

  async _handleRawMessage(raw) {
    let msg;
    try {
      const text = await decodeWsData(raw);
      msg = JSON.parse(text);
    } catch (err) {
      if (this.listenerCount('error') > 0) {
        this.emit('error', new Error(`解析 CDP 消息失败: ${err.message}`));
      }
      return;
    }

    if (typeof msg.id === 'number') {
      const entry = this._pending.get(msg.id);
      if (!entry) return;
      this._pending.delete(msg.id);
      clearTimeout(entry.timer);

      if (msg.error) {
        const detail = msg.error.data ? ` (${msg.error.data})` : '';
        entry.errorStub.message = `CDP ${entry.method} 失败 [${msg.error.code}]: ${msg.error.message}${detail}`;
        entry.errorStub.cdpCode = msg.error.code;
        entry.errorStub.cdpMethod = entry.method;
        entry.reject(entry.errorStub);
      } else {
        entry.resolve(msg.result ?? {});
      }
      return;
    }

    if (msg.method) {
      const payload = {
        params: msg.params ?? {},
        sessionId: msg.sessionId,
      };
      this.emit('message', {
        method: msg.method,
        params: payload.params,
        sessionId: payload.sessionId,
      });
      this.emit(msg.method, payload);
    }
  }

  _rejectAllPending(err) {
    for (const [id, entry] of this._pending.entries()) {
      clearTimeout(entry.timer);
      entry.errorStub.message = `${entry.method} 中止: ${err.message}`;
      entry.reject(entry.errorStub);
      this._pending.delete(id);
    }
  }

  /**
   * 发送 CDP 命令并返回结果 Promise。
   */
  async send(method, params = {}, sessionId = undefined, timeoutMs = 15000) {
    if (this._closed) {
      throw new Error(`CDPClient 已关闭，无法发送 ${method}`);
    }
    if (!this._ws || this._ws.readyState === WS_CONNECTING) {
      if (this._connectPromise) {
        await this._connectPromise;
      } else {
        throw new Error(`CDPClient 尚未连接，请先调用 connect() 再发送 ${method}`);
      }
    }
    if (!this._ws || this._ws.readyState !== WS_OPEN) {
      throw new Error(`CDP WebSocket 未处于 OPEN 状态，无法发送 ${method}`);
    }

    const id = this._nextId++;
    const errorStub = new Error(`CDP ${method} 调用失败`);
    if (Error.captureStackTrace) {
      Error.captureStackTrace(errorStub, this.send);
    }

    const payload = { id, method, params };
    if (sessionId !== undefined) {
      payload.sessionId = sessionId;
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this._pending.has(id)) return;
        this._pending.delete(id);
        errorStub.message = `CDP 命令超时 (${timeoutMs}ms): ${method}${sessionId ? ` [session=${sessionId}]` : ''}`;
        reject(errorStub);
      }, timeoutMs);

      this._pending.set(id, {
        method,
        resolve,
        reject,
        timer,
        errorStub,
      });

      try {
        this._ws.send(JSON.stringify(payload));
      } catch (err) {
        clearTimeout(timer);
        this._pending.delete(id);
        errorStub.message = `发送 CDP 命令失败 (${method}): ${err.message}`;
        reject(errorStub);
      }
    });
  }

  /**
   * 安全关闭 CDP WebSocket 连接并清理全部未决请求。
   */
  close() {
    if (this._closed) return;
    this._closed = true;
    this._rejectAllPending(new Error('CDPClient 主动关闭'));
    const ws = this._ws;
    this._ws = null;
    if (!ws) return;
    try {
      if (ws.readyState === WS_OPEN || ws.readyState === WS_CONNECTING) {
        ws.close();
      }
    } catch {
      // 忽略关闭过程中的底层异常
    }
  }
}
