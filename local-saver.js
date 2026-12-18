/**
 * 小红书笔记下载器 - 本机落盘小服务(纯 Node.js 零依赖)
 * 职责:
 *  - 仅监听 127.0.0.1:18923(本机回环,外网与局域网不可访问)
 *  - 将 Chrome 插件抓取的图片直接以文件夹形式写入指定目录,无需 ZIP 压缩包、无需弹窗选路径
 *  - 支持一键用 Windows 资源管理器打开目标目录
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');

const HOST = '127.0.0.1';
const PORT = 18923;
const BASE_DIR = '\\\\192.168.2.19\\团队文件-商品-2026\\小红书素材\\博主参考图';
const VIDEO_SUBDIR = '01-视频';
const MAX_BODY_BYTES = 150 * 1024 * 1024; // 单篇最高支持 150MB
const VIDEO_HOST_RE = /(^|\.)(xhscdn|rednotecdn|xiaohongshu)\.com$/i;
const VIDEO_TIMEOUT_MS = 120000;

function sanitizeSegment(name, fallback = '未命名') {
  let s = String(name ?? '')
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[. ]+|[. ]+$/g, ''); // 去掉首尾点和空格(防止 SMB 拒绝 . 开头及 Windows 尾部点异常)
  if (s === '.' || s === '..') s = '';
  if (s.length > 50) s = s.slice(0, 50).replace(/[. ]+$/g, '');
  return s || fallback;
}

function extractExt(name, fallback = 'jpg') {
  const m = /\.([a-zA-Z0-9]{2,5})$/.exec(String(name || '').trim());
  return m ? m[1].toLowerCase() : fallback;
}

/** 同时扫描博主目录与 01-视频 子目录,算出下一个不重复的组号(如 01、02、...、99、100) */
function getNextGroupNumber(authorDir) {
  let maxGroup = 0;
  const dirs = [authorDir, path.join(authorDir, VIDEO_SUBDIR)];
  for (const dir of dirs) {
    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const ent of entries) {
        if (!ent.isFile()) continue;
        const m = /^(\d+)\s*[（(]\d+[）)]/.exec(ent.name);
        if (m) {
          const n = parseInt(m[1], 10);
          if (Number.isFinite(n) && n > maxGroup) maxGroup = n;
        }
      }
    } catch (_) {
      // 目录尚不存在或为空,忽略
    }
  }
  return maxGroup + 1;
}

function formatGroupNo(n) {
  return String(n).padStart(2, '0');
}

/** 按优先级流式下载无水印原视频并直写目标文件(不占内存,支持大视频) */
async function downloadVideoToFile(candidates, filePath) {
  let lastErr = null;
  for (const rawUrl of candidates) {
    if (!rawUrl || typeof rawUrl !== 'string') continue;
    let u;
    try {
      const normalized = rawUrl.startsWith('//') ? `https:${rawUrl}` : rawUrl.replace(/^http:\/\//i, 'https:');
      u = new URL(normalized);
      if ((u.protocol !== 'https:' && u.protocol !== 'http:') || !VIDEO_HOST_RE.test(u.hostname)) {
        continue;
      }
    } catch (_) {
      continue;
    }

    try {
      const resp = await fetch(u.href, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          Referer: 'https://www.xiaohongshu.com/',
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(VIDEO_TIMEOUT_MS),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const ct = resp.headers.get('content-type') || '';
      if (/^text\/html/i.test(ct)) throw new Error('CDN返回了网页而非视频');
      if (!resp.body) throw new Error('响应流为空');

      const ws = fs.createWriteStream(filePath);
      await pipeline(Readable.fromWeb(resp.body), ws);
      const st = fs.statSync(filePath);
      if (st.size <= 0) {
        fs.unlinkSync(filePath);
        throw new Error('视频文件为空');
      }
      return st.size;
    } catch (e) {
      lastErr = e;
      try {
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      } catch (_) {
        // ignore cleanup error
      }
    }
  }
  throw lastErr || new Error('所有视频地址均下载失败');
}

function isInsideBaseDir(targetPath) {
  const normBase = path.resolve(BASE_DIR).toLowerCase();
  const normTarget = path.resolve(targetPath).toLowerCase();
  return normTarget === normBase || normTarget.startsWith(normBase + path.sep);
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('单篇图片数据超过 150MB 上限'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch (e) {
        reject(new Error(`请求 JSON 格式错误: ${e.message}`));
      }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    });
    res.end();
    return;
  }

  if (req.method === 'GET' && req.url === '/health') {
    let accessible = false;
    try {
      accessible = fs.existsSync(BASE_DIR);
    } catch (_) {
      accessible = false;
    }
    sendJson(res, 200, { ok: true, baseDir: BASE_DIR, accessible });
    return;
  }

  if (req.method === 'POST' && req.url === '/save-note') {
    try {
      const body = await readJsonBody(req);
      const author = sanitizeSegment(body.author, '未知博主');
      const images = Array.isArray(body.images) ? body.images : [];
      const videos = Array.isArray(body.videos) ? body.videos : [];

      if (!images.length && !videos.length) {
        sendJson(res, 400, { ok: false, error: '没有可保存的图片或视频' });
        return;
      }

      if (!fs.existsSync(BASE_DIR)) {
        sendJson(res, 500, { ok: false, error: `共享目录不可访问: ${BASE_DIR}` });
        return;
      }

      // 不再建单篇子文件夹,直接保存到对应博主文件夹下,按组号 01（1）、01（2）、01（3） 顺延命名
      const authorDir = path.join(BASE_DIR, author);
      if (!isInsideBaseDir(authorDir)) {
        sendJson(res, 400, { ok: false, error: '非法目标路径' });
        return;
      }

      const videoDir = path.join(authorDir, VIDEO_SUBDIR);
      if (!isInsideBaseDir(videoDir)) {
        sendJson(res, 400, { ok: false, error: '非法视频目录路径' });
        return;
      }
      fs.mkdirSync(authorDir, { recursive: true });
      fs.mkdirSync(videoDir, { recursive: true });

      const groupNum = getNextGroupNumber(authorDir);
      const groupLabel = formatGroupNo(groupNum);

      let videoCount = 0;
      let imageCount = 0;
      let totalBytes = 0;
      const savedNames = [];

      // 1) 视频文件写入 <博主文件夹>\01-视频\<组号>（1）.mp4
      if (videos.length) {
        for (let i = 0; i < videos.length; i += 1) {
          const vid = videos[i];
          const candidates = Array.isArray(vid && vid.candidates)
            ? vid.candidates
            : vid && vid.url
              ? [vid.url]
              : [];
          if (!candidates.length) continue;
          const ext = extractExt(`a.${(vid && vid.ext) || 'mp4'}`, 'mp4');
          const fileName = `${groupLabel}（${videoCount + 1}）.${ext}`;
          const filePath = path.join(videoDir, fileName);
          if (!isInsideBaseDir(filePath)) continue;
          const size = await downloadVideoToFile(candidates, filePath);
          videoCount += 1;
          totalBytes += size;
          savedNames.push(`${VIDEO_SUBDIR}/${fileName}`);
        }
      }

      // 2) 图片(含图文原图与视频封面)直接写入 <博主文件夹>\<组号>（1）.jpg
      for (let i = 0; i < images.length; i += 1) {
        const img = images[i];
        if (!img || typeof img.b64 !== 'string') continue;
        const ext = extractExt(img.name, 'jpg');
        const fileName = `${groupLabel}（${imageCount + 1}）.${ext}`;
        const filePath = path.join(authorDir, fileName);
        if (!isInsideBaseDir(filePath)) continue;
        const buf = Buffer.from(img.b64, 'base64');
        fs.writeFileSync(filePath, buf);
        imageCount += 1;
        totalBytes += buf.length;
        savedNames.push(fileName);
      }

      sendJson(res, 200, {
        ok: true,
        authorDir,
        noteDir: authorDir,
        videoDir,
        groupLabel,
        files: savedNames,
        imageCount,
        videoCount,
        count: imageCount + videoCount,
        totalBytes,
      });
    } catch (e) {
      sendJson(res, 500, { ok: false, error: e.message || String(e) });
    }
    return;
  }

  if (req.method === 'POST' && req.url === '/open-dir') {
    try {
      const body = await readJsonBody(req);
      const requested = typeof body.dir === 'string' && body.dir.trim() ? body.dir.trim() : BASE_DIR;
      const target = isInsideBaseDir(requested) && fs.existsSync(requested) ? requested : BASE_DIR;
      const child = spawn('explorer.exe', [target], { detached: true, stdio: 'ignore' });
      child.unref();
      sendJson(res, 200, { ok: true, dir: target });
    } catch (e) {
      sendJson(res, 500, { ok: false, error: e.message || String(e) });
    }
    return;
  }

  sendJson(res, 404, { ok: false, error: 'Not Found' });
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.log(`[xhs-local-saver] 端口 ${PORT} 已在运行中，无需重复启动`);
    process.exit(0);
  }
  console.error('[xhs-local-saver] 启动失败:', err);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log(`[xhs-local-saver] listening on http://${HOST}:${PORT} -> ${BASE_DIR}`);
});
