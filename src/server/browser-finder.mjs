import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function isExecutableFile(filePath) {
  if (!filePath) return false;
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

function inferKindFromPath(filePath) {
  const lower = filePath.toLowerCase();
  if (lower.includes('msedge')) return 'edge';
  if (lower.includes('ms-playwright') || lower.includes('chromium')) return 'playwright-chromium';
  if (lower.includes('chrome')) return 'chrome';
  return 'custom';
}

function parseChromiumVersion(dirName) {
  const match = /^chromium-(\d+)$/i.exec(dirName);
  return match ? Number(match[1]) : -1;
}

function findPlaywrightChromiumCandidates(localAppData) {
  const pwRoot = path.join(localAppData, 'ms-playwright');
  const candidates = [];

  try {
    if (!fs.existsSync(pwRoot)) return candidates;
    const entries = fs.readdirSync(pwRoot, { withFileTypes: true });
    const chromiumDirs = entries
      .filter((entry) => entry.isDirectory() && /^chromium-/i.test(entry.name))
      .sort((a, b) => {
        const numA = parseChromiumVersion(a.name);
        const numB = parseChromiumVersion(b.name);
        if (numA !== numB) return numB - numA;
        return b.name.localeCompare(a.name);
      });

    for (const dir of chromiumDirs) {
      candidates.push(path.join(pwRoot, dir.name, 'chrome-win64', 'chrome.exe'));
      candidates.push(path.join(pwRoot, dir.name, 'chrome-win', 'chrome.exe'));
    }
  } catch {
    // 忽略目录不可读异常，继续回退到系统浏览器路径
  }

  return candidates;
}

/**
 * 按优先级查找本机可用 Chromium / Chrome / Edge 可执行文件。
 * 优先级：CHROME_PATH -> Playwright Chromium -> Chrome 标准路径 -> Edge 标准路径。
 */
export function findBrowserExecutable() {
  const checked = [];
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
  const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';

  const envPath = process.env.CHROME_PATH?.trim();
  if (envPath) {
    checked.push(`CHROME_PATH=${envPath}`);
    if (isExecutableFile(envPath)) {
      return { executablePath: path.resolve(envPath), kind: inferKindFromPath(envPath) };
    }
  }

  for (const pwPath of findPlaywrightChromiumCandidates(localAppData)) {
    checked.push(pwPath);
    if (isExecutableFile(pwPath)) {
      return { executablePath: pwPath, kind: 'playwright-chromium' };
    }
  }

  const chromePaths = [
    path.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ];
  for (const chromePath of chromePaths) {
    checked.push(chromePath);
    if (isExecutableFile(chromePath)) {
      return { executablePath: chromePath, kind: 'chrome' };
    }
  }

  const edgePaths = [
    path.join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ];
  for (const edgePath of edgePaths) {
    checked.push(edgePath);
    if (isExecutableFile(edgePath)) {
      return { executablePath: edgePath, kind: 'edge' };
    }
  }

  const detail = checked.length > 0 ? checked.map((p) => `  - ${p}`).join('\n') : '  (无候选路径)';
  throw new Error(
    [
      '未找到可用的 Chromium / Chrome / Edge 浏览器可执行文件。',
      '已检查路径：',
      detail,
      '排查建议：',
      '  1. 确认已安装 Google Chrome 或 Microsoft Edge，或执行 `npx playwright install chromium`；',
      '  2. 或设置环境变量 `CHROME_PATH` 指向有效的 chrome.exe / msedge.exe 绝对路径。',
    ].join('\n'),
  );
}
