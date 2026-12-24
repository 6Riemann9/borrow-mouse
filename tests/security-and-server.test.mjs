import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

import {
  DEFAULT_HOST,
  isAllowedHostHeader,
  isAllowedSameOrigin,
  isCloudMetadataHostname,
  isLoopbackHost,
  isPrivateOrLoopbackHostname,
  normalizeTargetUrl,
  parseBlockPrivateNetwork,
  parseServerHost,
  resolveWebStaticPath,
} from '../src/server/security.mjs';
import { resolveAssetPath } from '../src/server/store.mjs';
import { createAppServer } from '../src/server/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(__dirname, '../src/web');

test('parseServerHost defaults to 127.0.0.1 and honors --host / HOST', () => {
  assert.equal(parseServerHost([], {}), DEFAULT_HOST);
  assert.equal(parseServerHost([], { HOST: '0.0.0.0' }), '0.0.0.0');
  assert.equal(parseServerHost(['--host', '127.0.0.2'], { HOST: '0.0.0.0' }), '127.0.0.2');
  assert.equal(parseServerHost(['--host=localhost'], {}), 'localhost');
  assert.equal(isLoopbackHost('127.0.0.1'), true);
  assert.equal(isLoopbackHost('localhost'), true);
  assert.equal(isLoopbackHost('::1'), true);
  assert.equal(isLoopbackHost('0.0.0.0'), false);
  assert.equal(isLoopbackHost('192.168.1.10'), false);
});

test('parseBlockPrivateNetwork handles CLI flag and env variable', () => {
  assert.equal(parseBlockPrivateNetwork([], {}), false);
  assert.equal(parseBlockPrivateNetwork(['--block-private-network'], {}), true);
  assert.equal(parseBlockPrivateNetwork([], { BLOCK_PRIVATE_NETWORK: '1' }), true);
  assert.equal(parseBlockPrivateNetwork([], { BLOCK_PRIVATE_NETWORK: 'true' }), true);
  assert.equal(parseBlockPrivateNetwork([], { BLOCK_PRIVATE_NETWORK: '0' }), false);
});

test('normalizeTargetUrl blocks dangerous schemes and cloud metadata SSRF unconditionally', () => {
  assert.equal(normalizeTargetUrl('example.com'), 'https://example.com/');
  assert.equal(normalizeTargetUrl('127.0.0.1:4180/demo/search.html'), 'http://127.0.0.1:4180/demo/search.html');

  assert.throws(() => normalizeTargetUrl(''), /有效的网页地址/);
  assert.throws(() => normalizeTargetUrl('file:///etc/passwd'), /不支持的协议/);
  assert.throws(() => normalizeTargetUrl('javascript:alert(1)'), /不支持的协议/);
  assert.throws(() => normalizeTargetUrl('http://169.254.169.254/latest/meta-data/'), /云元数据/);
  assert.throws(() => normalizeTargetUrl('http://metadata.google.internal/computeMetadata/v1/'), /云元数据/);
  assert.equal(isCloudMetadataHostname('169.254.169.254'), true);
  assert.equal(isPrivateOrLoopbackHostname('192.168.1.1'), true);
  assert.equal(isPrivateOrLoopbackHostname('10.0.0.5'), true);
  assert.equal(isPrivateOrLoopbackHostname('example.com'), false);
});

test('normalizeTargetUrl enforces private network isolation while permitting self /demo/ origin', () => {
  const opts = { blockPrivateNetwork: true, allowedSelfOrigin: 'http://127.0.0.1:4180' };
  assert.equal(
    normalizeTargetUrl('http://127.0.0.1:4180/demo/search.html', opts),
    'http://127.0.0.1:4180/demo/search.html',
  );
  assert.equal(normalizeTargetUrl('https://example.com/path', opts), 'https://example.com/path');
  assert.throws(() => normalizeTargetUrl('http://127.0.0.1:8080/admin', opts), /内网隔离/);
  assert.throws(() => normalizeTargetUrl('http://192.168.1.10/', opts), /内网隔离/);
  assert.throws(() => normalizeTargetUrl('http://127.0.0.1:4180/api/sessions', opts), /内网隔离/);
});

test('Host DNS-rebinding and same-origin CSWSH/CSRF validators reject hostile headers', () => {
  assert.equal(isAllowedHostHeader('127.0.0.1:4180', '127.0.0.1'), true);
  assert.equal(isAllowedHostHeader('localhost:4180', '127.0.0.1'), true);
  assert.equal(isAllowedHostHeader('evil.attacker.test:4180', '127.0.0.1'), false);
  assert.equal(isAllowedHostHeader('', '127.0.0.1'), false);

  assert.equal(isAllowedSameOrigin('http://127.0.0.1:4180', '127.0.0.1:4180', { requireOrigin: true }), true);
  assert.equal(isAllowedSameOrigin('http://evil.example', '127.0.0.1:4180', { requireOrigin: true }), false);
  assert.equal(isAllowedSameOrigin(undefined, '127.0.0.1:4180', { requireOrigin: true }), false);
  assert.equal(isAllowedSameOrigin(undefined, '127.0.0.1:4180', { requireOrigin: false }), true);
  assert.equal(
    isAllowedSameOrigin('http://127.0.0.1:4180', '127.0.0.1:4180', { secFetchSite: 'cross-site' }),
    false,
  );
});

test('static and session asset path resolvers block traversal attacks', () => {
  assert.ok(resolveWebStaticPath(WEB_DIR, '/').endsWith('index.html'));
  assert.equal(resolveWebStaticPath(WEB_DIR, '/../server/index.mjs'), null);
  assert.equal(resolveWebStaticPath(WEB_DIR, '/%00index.html'), path.resolve(WEB_DIR, '%00index.html'));
  assert.equal(resolveWebStaticPath(WEB_DIR, '/foo\0bar'), null);
  assert.equal(resolveWebStaticPath(WEB_DIR, '/..\\server\\index.mjs'), null);

  assert.throws(() => resolveAssetPath('../escape', 'frames/a.jpg'), /无效的 sessionId/);
  assert.throws(() => resolveAssetPath('valid_session_1', '../secret.json'), /路径穿越/);
  assert.throws(() => resolveAssetPath('valid_session_1', '/etc/passwd'), /绝对路径/);
});

function httpRequest({ port, method = 'GET', reqPath = '/', headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: '127.0.0.1', port, method, path: reqPath, headers },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => resolve({ statusCode: res.statusCode, headers: res.headers, body }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

test('HTTP and WebSocket server enforce loopback host, CSWSH origin checks, and security headers', async () => {
  const app = await createAppServer({ host: '127.0.0.1', port: 0 });
  const port = app.address.port;
  try {
    // 1. Valid health check returns security headers
    const health = await httpRequest({ port, reqPath: '/api/health' });
    assert.equal(health.statusCode, 200);
    assert.equal(health.headers['x-content-type-options'], 'nosniff');
    assert.equal(health.headers['referrer-policy'], 'same-origin');
    const parsedHealth = JSON.parse(health.body);
    assert.ok(parsedHealth.viewport);

    // 2. DNS rebinding Host header is rejected with 403
    const rebind = await httpRequest({
      port,
      reqPath: '/api/health',
      headers: { Host: 'evil.rebind.test:4180' },
    });
    assert.equal(rebind.statusCode, 403);

    // 3. Cross-origin DELETE /api/sessions/:id is rejected with 403
    const crossDelete = await httpRequest({
      port,
      method: 'DELETE',
      reqPath: '/api/sessions/nonexistent_id',
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(crossDelete.statusCode, 403);

    // 4. Cross-origin WebSocket /ws upgrade is rejected with 403
    await assert.rejects(
      () =>
        new Promise((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
            headers: { Origin: 'https://evil.example' },
          });
          ws.once('open', () => {
            ws.close();
            resolve();
          });
          ws.once('unexpected-response', (_req, res) => {
            reject(new Error(`HTTP ${res.statusCode}`));
          });
          ws.once('error', reject);
        }),
      /HTTP 403/,
    );

    // 5. Missing-Origin WebSocket /ws upgrade is rejected with 403
    await assert.rejects(
      () =>
        new Promise((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
          ws.once('open', () => {
            ws.close();
            resolve();
          });
          ws.once('unexpected-response', (_req, res) => {
            reject(new Error(`HTTP ${res.statusCode}`));
          });
          ws.once('error', reject);
        }),
      /HTTP 403/,
    );

    // 6. Same-origin WebSocket /ws upgrade succeeds
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
        headers: { Origin: `http://127.0.0.1:${port}` },
      });
      ws.once('open', () => {
        ws.close();
        resolve();
      });
      ws.once('error', reject);
    });
  } finally {
    await app.close();
  }
});
