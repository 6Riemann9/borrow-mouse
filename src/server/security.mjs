import path from 'node:path';

export const DEFAULT_HOST = '127.0.0.1';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

const CLOUD_METADATA_HOSTS = new Set([
  '169.254.169.254',
  '169.254.170.2',
  '100.100.100.200',
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  'fd00:ec2::254',
  '[fd00:ec2::254]',
]);

export function isLoopbackHost(host) {
  if (typeof host !== 'string') return false;
  const normalized = host.trim().toLowerCase();
  if (LOOPBACK_HOSTS.has(normalized)) return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(normalized)) return true;
  return false;
}

export function parseServerHost(argv = process.argv.slice(2), env = process.env) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--host' && argv[i + 1]) {
      const h = argv[i + 1].trim();
      if (h) return h;
    } else if (argv[i].startsWith('--host=')) {
      const h = argv[i].slice('--host='.length).trim();
      if (h) return h;
    }
  }
  const envHost = typeof env.HOST === 'string' ? env.HOST.trim() : '';
  return envHost || DEFAULT_HOST;
}

export function parseBlockPrivateNetwork(argv = process.argv.slice(2), env = process.env) {
  if (argv.includes('--block-private-network')) return true;
  const v = String(env.BLOCK_PRIVATE_NETWORK || '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes';
}

function stripIpv6Brackets(hostname) {
  const lower = String(hostname || '').trim().toLowerCase();
  return lower.startsWith('[') && lower.endsWith(']') ? lower.slice(1, -1) : lower;
}

export function isPrivateOrLoopbackHostname(hostname) {
  const h = stripIpv6Brackets(hostname);
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h === '::1' || h === '0.0.0.0' || h === '::') {
    return true;
  }
  if (/^fc[0-9a-f]{2}:/i.test(h) || /^fd[0-9a-f]{2}:/i.test(h) || /^fe[89ab][0-9a-f]:/i.test(h)) {
    return true;
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return false;
}

export function isCloudMetadataHostname(hostname) {
  const h = stripIpv6Brackets(hostname);
  return CLOUD_METADATA_HOSTS.has(h) || CLOUD_METADATA_HOSTS.has(`[${h}]`);
}

export function normalizeTargetUrl(rawUrl, options = {}) {
  const { blockPrivateNetwork = false, allowedSelfOrigin = null } = options;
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
  if (isCloudMetadataHostname(parsed.hostname)) {
    throw new Error(`禁止访问云元数据地址: ${parsed.hostname}`);
  }
  if (blockPrivateNetwork && isPrivateOrLoopbackHostname(parsed.hostname)) {
    const isSelfDemo =
      allowedSelfOrigin &&
      parsed.origin.toLowerCase() === allowedSelfOrigin.toLowerCase() &&
      parsed.pathname.startsWith('/demo/');
    if (!isSelfDemo) {
      throw new Error(`当前处于内网隔离模式，禁止访问私网或本机地址: ${parsed.hostname}`);
    }
  }
  return parsed.toString();
}

export function parseHostHeaderHostname(hostHeader) {
  if (typeof hostHeader !== 'string' || !hostHeader.trim()) return '';
  try {
    return new URL(`http://${hostHeader.trim()}`).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/**
 * Protects against DNS rebinding when the server is bound to loopback.
 */
export function isAllowedHostHeader(hostHeader, bindHost = DEFAULT_HOST) {
  if (!isLoopbackHost(bindHost)) return true;
  if (typeof hostHeader !== 'string' || !hostHeader.trim()) return false;
  const hostname = parseHostHeaderHostname(hostHeader);
  return isLoopbackHost(hostname);
}

/**
 * Validates same-origin headers for WebSocket upgrades (CSWSH defense)
 * and state-mutating HTTP endpoints (CSRF defense).
 */
export function isAllowedSameOrigin(originHeader, hostHeader, options = {}) {
  const { requireOrigin = false, secFetchSite = '' } = options;
  const normalizedFetchSite = String(secFetchSite || '').trim().toLowerCase();
  if (normalizedFetchSite && normalizedFetchSite !== 'same-origin' && normalizedFetchSite !== 'none') {
    return false;
  }

  if (!originHeader || typeof originHeader !== 'string') {
    return !requireOrigin;
  }

  if (typeof hostHeader !== 'string' || !hostHeader.trim()) {
    return false;
  }

  let parsedOrigin;
  let parsedHost;
  try {
    parsedOrigin = new URL(originHeader.trim());
    parsedHost = new URL(`http://${hostHeader.trim()}`);
  } catch {
    return false;
  }

  if (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') {
    return false;
  }

  return parsedOrigin.host.toLowerCase() === parsedHost.host.toLowerCase();
}

export function resolveWebStaticPath(webDir, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  if (!rel || rel.includes('\0') || rel.includes('\\')) return null;
  const segments = rel.split('/');
  if (segments.some((s) => !s || s === '.' || s === '..')) return null;
  const resolved = path.resolve(webDir, ...segments);
  const prefix = (webDir.endsWith(path.sep) ? webDir : webDir + path.sep).toLowerCase();
  if (!resolved.toLowerCase().startsWith(prefix)) return null;
  return resolved;
}
