import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SESSION_SCHEMA, VIEWPORT } from '../shared/protocol.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SESSIONS_DIR = path.resolve(__dirname, '../../data/sessions');

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,80}$/;

function createHttpError(message, statusCode = 400, code = 'STORE_ERROR') {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

function assertValidId(id, label = 'sessionId') {
  if (typeof id !== 'string' || !SAFE_ID_RE.test(id)) {
    throw createHttpError(`无效的 ${label}`, 400, 'INVALID_ID');
  }
  return id;
}

function generateId(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

function inferTitle(initialUrl, finalUrl) {
  const raw = finalUrl || initialUrl || '';
  try {
    const parsed = new URL(raw);
    return parsed.hostname + (parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : '');
  } catch {
    return raw || '未命名录制会话';
  }
}

function decodeBase64Image(frame) {
  const raw = frame?.dataBase64 || frame?.dataUrl || '';
  if (!raw || typeof raw !== 'string') {
    return null;
  }
  const stripped = raw.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '');
  return Buffer.from(stripped, 'base64');
}

function sanitizeEvents(events) {
  if (!Array.isArray(events)) {
    return [];
  }
  return events.map((ev) => {
    const clean = { ...ev };
    delete clean.dataBase64;
    delete clean.dataUrl;
    clean.t = Math.max(0, Math.round(Number(clean.t) || 0));
    return clean;
  });
}

function sanitizeRecordedNetwork(entries) {
  if (!Array.isArray(entries)) {
    return [];
  }
  return entries.map((item) => ({
    key: item.key || `${item.method || 'GET'} ${item.url || ''}`,
    method: item.method || 'GET',
    url: item.url || '',
    resourceType: item.resourceType || 'Other',
    status: Number(item.status) || 200,
    responseHeaders: Array.isArray(item.responseHeaders) ? item.responseHeaders : [],
    bodyBase64: typeof item.bodyBase64 === 'string' ? item.bodyBase64 : '',
    latencyMs: Number.isFinite(Number(item.latencyMs))
      ? Math.max(0, Math.round(Number(item.latencyMs)))
      : 0,
  }));
}

async function writeSessionJson(sessionDir, session) {
  const targetPath = path.join(sessionDir, 'session.json');
  const tmpPath = path.join(sessionDir, `session.${process.pid}.${Date.now()}.tmp`);
  const payload = JSON.stringify(session, null, 2);
  await fs.writeFile(tmpPath, payload, 'utf8');
  try {
    await fs.rename(tmpPath, targetPath);
  } catch (err) {
    // Windows 下若目标被并发读取占用，回退直接覆盖并清理临时文件
    await fs.writeFile(targetPath, payload, 'utf8');
    await fs.rm(tmpPath, { force: true }).catch(() => {});
  }
}

/**
 * 校验并解析会话内资源路径，防止任何形式的路径穿越。
 */
export function resolveAssetPath(sessionId, relPath) {
  assertValidId(sessionId, 'sessionId');
  if (typeof relPath !== 'string' || !relPath.trim() || relPath.includes('\0')) {
    throw createHttpError('无效的资源路径', 400, 'INVALID_PATH');
  }

  const trimmed = relPath.trim();
  if (path.isAbsolute(trimmed) || /^[a-zA-Z]:/.test(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('\\')) {
    throw createHttpError('禁止使用绝对路径访问资源', 403, 'PATH_TRAVERSAL');
  }

  const normalized = trimmed.replace(/\\/g, '/');
  const segments = normalized.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) {
    throw createHttpError('禁止路径穿越', 403, 'PATH_TRAVERSAL');
  }

  const sessionDir = path.resolve(SESSIONS_DIR, sessionId);
  const resolved = path.resolve(sessionDir, ...segments);
  const prefix = (sessionDir.endsWith(path.sep) ? sessionDir : sessionDir + path.sep).toLowerCase();
  if (!resolved.toLowerCase().startsWith(prefix)) {
    throw createHttpError('路径越界', 403, 'PATH_TRAVERSAL');
  }
  return resolved;
}

/**
 * 将混合帧数组落盘：已带 `file` 索引的直接保留引用，含图片数据的写入 `frames/<subDir>/00001.jpg...`。
 * 返回只含 `{ t, file }` 的纯索引数组。
 */
async function persistFrames(sessionId, sessionDir, subDir, frames) {
  if (!Array.isArray(frames) || frames.length === 0) {
    return [];
  }

  const sorted = [...frames].sort((a, b) => (Number(a?.t) || 0) - (Number(b?.t) || 0));
  const outDir = path.join(sessionDir, 'frames', subDir);
  let dirCreated = false;
  let seq = 0;
  const saved = [];

  for (const frame of sorted) {
    if (!frame || typeof frame !== 'object') {
      continue;
    }
    const t = Math.max(0, Math.round(Number(frame.t) || 0));
    const buf = decodeBase64Image(frame);
    if (buf && buf.length > 0) {
      if (!dirCreated) {
        await fs.mkdir(outDir, { recursive: true });
        dirCreated = true;
      }
      seq += 1;
      const filename = `${String(seq).padStart(5, '0')}.jpg`;
      const relFile = `frames/${subDir}/${filename}`;
      await fs.writeFile(path.join(outDir, filename), buf);
      saved.push({ t, file: relFile });
    } else if (typeof frame.file === 'string' && frame.file.trim()) {
      resolveAssetPath(sessionId, frame.file);
      saved.push({ t, file: frame.file.trim().replace(/\\/g, '/') });
    }
  }

  return saved;
}

/**
 * 初始化磁盘存储根目录。
 */
export async function initStore() {
  await fs.mkdir(SESSIONS_DIR, { recursive: true });
  return SESSIONS_DIR;
}

/**
 * 返回按创建时间倒序排列的会话摘要列表。
 */
export async function listSessions() {
  await initStore();
  const entries = await fs.readdir(SESSIONS_DIR, { withFileTypes: true });
  const summaries = [];

  for (const entry of entries) {
    if (!entry.isDirectory() || !SAFE_ID_RE.test(entry.name)) {
      continue;
    }
    try {
      const raw = await fs.readFile(path.join(SESSIONS_DIR, entry.name, 'session.json'), 'utf8');
      const s = JSON.parse(raw);
      summaries.push({
        id: s.id || entry.name,
        title: s.title || '未命名会话',
        author: s.author || '原作者',
        initialUrl: s.initialUrl || '',
        finalUrl: s.finalUrl || s.initialUrl || '',
        durationMs: Number(s.durationMs) || 0,
        createdAt: s.createdAt || '',
        updatedAt: s.updatedAt || s.createdAt || '',
        branchCount: Array.isArray(s.branches) ? s.branches.length : 0,
        replayCount: Array.isArray(s.replays) ? s.replays.length : 0,
        frameCount: Array.isArray(s.frames) ? s.frames.length : 0,
        eventCount: Array.isArray(s.events) ? s.events.length : 0,
        coverFile: Array.isArray(s.frames) && s.frames[0]?.file ? s.frames[0].file : null,
      });
    } catch {
      // 跳过损坏或未写完的目录
    }
  }

  summaries.sort((a, b) => {
    const cmp = (b.createdAt || '').localeCompare(a.createdAt || '');
    return cmp !== 0 ? cmp : (b.id || '').localeCompare(a.id || '');
  });
  return summaries;
}

/**
 * 读取指定会话完整 JSON（不含图片 base64）。
 */
export async function getSession(id) {
  assertValidId(id, 'sessionId');
  const jsonPath = path.join(SESSIONS_DIR, id, 'session.json');
  try {
    const raw = await fs.readFile(jsonPath, 'utf8');
    const session = JSON.parse(raw);
    if (!Array.isArray(session.branches)) session.branches = [];
    if (!Array.isArray(session.replays)) session.replays = [];
    if (!Array.isArray(session.frames)) session.frames = [];
    if (!Array.isArray(session.events)) session.events = [];
    return session;
  } catch (err) {
    if (err.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

/**
 * 创建并落盘一条新录制会话。
 */
export async function createSessionRecord({
  id,
  title,
  author,
  initialUrl,
  finalUrl,
  viewport,
  durationMs,
  initialCookies,
  initialStorage,
  recordedNetwork,
  events,
  frames,
}) {
  await initStore();
  const sessionId = id ? assertValidId(id, 'sessionId') : generateId('sess');
  const sessionDir = path.join(SESSIONS_DIR, sessionId);
  await fs.mkdir(sessionDir, { recursive: true });

  const savedFrames = await persistFrames(sessionId, sessionDir, 'orig', frames);
  const cleanEvents = sanitizeEvents(events);
  const computedDuration = Number.isFinite(Number(durationMs))
    ? Math.max(0, Math.round(Number(durationMs)))
    : Math.max(
        0,
        ...savedFrames.map((f) => f.t),
        ...cleanEvents.map((e) => e.t),
      );

  const now = new Date().toISOString();
  const session = {
    schema: SESSION_SCHEMA,
    id: sessionId,
    title: typeof title === 'string' && title.trim() ? title.trim() : inferTitle(initialUrl, finalUrl),
    author: typeof author === 'string' && author.trim() ? author.trim() : '原作者',
    createdAt: now,
    updatedAt: now,
    initialUrl: initialUrl || '',
    finalUrl: finalUrl || initialUrl || '',
    viewport: viewport && viewport.width && viewport.height ? viewport : { ...VIEWPORT },
    durationMs: computedDuration,
    initialCookies: Array.isArray(initialCookies) ? initialCookies : [],
    initialStorage:
      initialStorage && typeof initialStorage === 'object'
        ? initialStorage
        : { origin: '', localStorage: {}, sessionStorage: {} },
    recordedNetwork: sanitizeRecordedNetwork(recordedNetwork),
    events: cleanEvents,
    frames: savedFrames,
    branches: [],
    replays: [],
  };

  await writeSessionJson(sessionDir, session);
  return session;
}

/**
 * 为指定会话追加一条时间线接手分支，复用 forkTimeMs 之前的 orig 帧索引。
 */
export async function addBranchRecord(
  sessionId,
  { forkTimeMs, author, note, durationMs, events, frames },
) {
  const session = await getSession(sessionId);
  if (!session) {
    throw createHttpError(`会话不存在: ${sessionId}`, 404, 'SESSION_NOT_FOUND');
  }

  const safeForkMs = Math.max(0, Math.round(Number(forkTimeMs) || 0));
  const branchId = generateId('br');
  const sessionDir = path.join(SESSIONS_DIR, sessionId);

  const inputFrames = Array.isArray(frames) ? frames : [];
  const hasReusedIndex = inputFrames.some((f) => f && typeof f.file === 'string' && !f.dataBase64 && !f.dataUrl);
  const prefixFrames = !hasReusedIndex
    ? (session.frames || [])
        .filter((f) => (Number(f.t) || 0) <= safeForkMs && f.file)
        .map((f) => ({ t: Number(f.t) || 0, file: f.file }))
    : [];

  const mergedInput = [...prefixFrames, ...inputFrames];
  const savedFrames = await persistFrames(sessionId, sessionDir, branchId, mergedInput);
  const cleanEvents = sanitizeEvents(events);
  const computedDuration = Number.isFinite(Number(durationMs))
    ? Math.max(safeForkMs, Math.round(Number(durationMs)))
    : Math.max(
        safeForkMs,
        ...savedFrames.map((f) => f.t),
        ...cleanEvents.map((e) => e.t),
      );

  const branch = {
    id: branchId,
    forkTimeMs: safeForkMs,
    author: typeof author === 'string' && author.trim() ? author.trim() : '接手协作者',
    note: typeof note === 'string' ? note.trim() : '',
    createdAt: new Date().toISOString(),
    durationMs: computedDuration,
    events: cleanEvents,
    frames: savedFrames,
  };

  session.branches.push(branch);
  session.updatedAt = new Date().toISOString();
  await writeSessionJson(sessionDir, session);
  return { session, branch };
}

/**
 * 为指定会话追加一条另一 URL 的对照重放记录。
 */
export async function addReplayRecord(
  sessionId,
  { targetUrl, label, durationMs, events, frames },
) {
  const session = await getSession(sessionId);
  if (!session) {
    throw createHttpError(`会话不存在: ${sessionId}`, 404, 'SESSION_NOT_FOUND');
  }

  const replayId = generateId('rep');
  const sessionDir = path.join(SESSIONS_DIR, sessionId);
  const savedFrames = await persistFrames(sessionId, sessionDir, replayId, frames);
  const cleanEvents = sanitizeEvents(events);
  const computedDuration = Number.isFinite(Number(durationMs))
    ? Math.max(0, Math.round(Number(durationMs)))
    : Math.max(
        0,
        ...savedFrames.map((f) => f.t),
        ...cleanEvents.map((e) => e.t),
      );

  const replay = {
    id: replayId,
    targetUrl: targetUrl || '',
    label: typeof label === 'string' && label.trim() ? label.trim() : targetUrl || '对照 URL 重放',
    createdAt: new Date().toISOString(),
    durationMs: computedDuration,
    events: cleanEvents,
    frames: savedFrames,
  };

  session.replays.push(replay);
  session.updatedAt = new Date().toISOString();
  await writeSessionJson(sessionDir, session);
  return { session, replay };
}

/**
 * 彻底删除指定会话目录及所有帧文件。
 */
export async function deleteSession(id) {
  assertValidId(id, 'sessionId');
  const sessionDir = path.join(SESSIONS_DIR, id);
  try {
    await fs.access(sessionDir);
  } catch (err) {
    if (err.code === 'ENOENT') {
      return false;
    }
    throw err;
  }
  await fs.rm(sessionDir, { recursive: true, force: true });
  return true;
}
