#!/usr/bin/env node
/**
 * Phase 1: YouTube metadata (yt-dlp JSON) + audio extract (mp3).
 * Production: set MEDIA_SECRET, PUBLIC_BASE_URL, persist DATA_DIR volume.
 */

import http from 'node:http';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PORT = Number(process.env.PORT || 8790);
const SECRET = process.env.MEDIA_SECRET || '';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data', 'audio');
/** Same origin n8n uses as media_api_base (typically pipeline-gateway, not this port alone). */
const PUBLIC_BASE = (
  process.env.PUBLIC_BASE_URL || `http://127.0.0.1:${PORT}`
).replace(/\/$/, '');

const MAX_JSON = 80 * 1024 * 1024;
/** Max JSON body for /v1/files/store (base64 expands ~4/3). */
const MAX_STORE_JSON = 280 * 1024 * 1024;

const STORE_EXT = new Set(['jpg', 'jpeg', 'png', 'webp', 'mp4']);

function ensureDirs() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function unauthorized(res) {
  res.writeHead(401, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'unauthorized' }));
}

function bad(res, code, msg) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: msg }));
}

function ok(res, obj) {
  res.writeHead(200, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(obj));
}

function checkSecret(req) {
  if (!SECRET) return true;
  const h = req.headers['x-media-secret'];
  return h === SECRET;
}

function safeFileBase(name) {
  const base = path.basename(name);
  if (/^[a-zA-Z0-9_-]+\.mp3$/.test(base)) return base;
  if (
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.(jpg|jpeg|png|webp|mp4)$/i.test(
      base,
    )
  )
    return base.toLowerCase();
  return null;
}

function mimeForFileBase(base) {
  const ext = path.extname(base).slice(1).toLowerCase();
  const map = {
    mp3: 'audio/mpeg',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    webp: 'image/webp',
    mp4: 'video/mp4',
  };
  return map[ext] || 'application/octet-stream';
}

function pickThumbnail(info) {
  if (info.thumbnail && typeof info.thumbnail === 'string') return info.thumbnail;
  const thumbs = Array.isArray(info.thumbnails) ? info.thumbnails : [];
  if (!thumbs.length) return null;
  let best = thumbs[0];
  let score = (best.width || 0) + (best.preference || 0) * 1000;
  for (const t of thumbs) {
    const s = (t.width || 0) + (t.preference || 0) * 1000;
    if (s >= score) {
      score = s;
      best = t;
    }
  }
  return best.url || best.src || null;
}

function mapMetadata(info) {
  const channel =
    info.channel ||
    info.uploader ||
    info.channel_id ||
    info.uploader_id ||
    null;
  return {
    title: info.title || null,
    description: info.description || null,
    duration_seconds:
      typeof info.duration === 'number' ? info.duration : null,
    channel,
    channel_id: info.channel_id || null,
    thumbnail_url: pickThumbnail(info),
    video_id: info.id || null,
  };
}

function ytDlpJson(url) {
  const r = spawnSync(
    'yt-dlp',
    ['--dump-json', '--no-download', '--no-warnings', '--no-playlist', url],
    {
      encoding: 'utf8',
      maxBuffer: MAX_JSON,
      timeout: 180000,
    },
  );
  if (r.error) throw r.error;
  if (r.status !== 0) {
    const err = (r.stderr || r.stdout || '').trim() || 'yt-dlp metadata failed';
    throw new Error(err);
  }
  return JSON.parse(r.stdout);
}

function ytDlpAudio(url, outTemplate) {
  const r = spawnSync(
    'yt-dlp',
    [
      '-x',
      '--audio-format',
      'mp3',
      '--audio-quality',
      '5',
      '--no-playlist',
      '--newline',
      '-o',
      outTemplate,
      url,
    ],
    {
      encoding: 'utf8',
      maxBuffer: 20 * 1024 * 1024,
      timeout: 900000,
    },
  );
  if (r.status !== 0) {
    const err = (r.stderr || r.stdout || '').trim() || 'yt-dlp audio failed';
    throw new Error(err);
  }
}

function readBody(req, maxBytes = MAX_JSON) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > maxBytes) {
        reject(new Error('body too large'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        if (!raw.trim()) return resolve({});
        resolve(JSON.parse(raw));
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

async function handleStore(req, res) {
  if (!checkSecret(req)) return unauthorized(res);
  let body;
  try {
    body = await readBody(req, MAX_STORE_JSON);
  } catch (e) {
    if (e.message === 'body too large')
      return bad(res, 413, 'request body too large');
    return bad(res, 400, 'invalid JSON body');
  }
  const b64 = String(body.base64 || '').trim();
  const extRaw = String(body.extension || '')
    .trim()
    .replace(/^\./, '')
    .toLowerCase();
  if (!b64) return bad(res, 422, 'base64 is required');
  if (!STORE_EXT.has(extRaw)) {
    return bad(
      res,
      422,
      `extension must be one of: ${[...STORE_EXT].join(', ')}`,
    );
  }
  let buf;
  try {
    buf = Buffer.from(b64, 'base64');
  } catch {
    return bad(res, 422, 'invalid base64');
  }
  if (!buf.length) return bad(res, 422, 'empty file after decode');
  const fileName = `${crypto.randomUUID()}.${extRaw}`;
  const fp = path.join(DATA_DIR, fileName);
  try {
    fs.writeFileSync(fp, buf);
  } catch (e) {
    return bad(res, 500, e.message || 'write failed');
  }
  const rel = `/v1/files/${fileName}`;
  ok(res, {
    file_name: fileName,
    path_on_server: fp,
    download_path: rel,
    download_url: `${PUBLIC_BASE}${rel}`,
  });
}

async function handleExtract(req, res) {
  if (!checkSecret(req)) return unauthorized(res);
  let body;
  try {
    body = await readBody(req);
  } catch {
    return bad(res, 400, 'invalid JSON body');
  }
  const youtube_url = String(body.youtube_url || '').trim();
  if (!youtube_url) return bad(res, 422, 'youtube_url is required');

  let info;
  try {
    info = ytDlpJson(youtube_url);
  } catch (e) {
    return bad(res, 502, e.message || 'metadata fetch failed');
  }

  const id = info.id;
  if (!id) return bad(res, 502, 'could not resolve video id');

  const outTemplate = path.join(DATA_DIR, `${id}.%(ext)s`);
  try {
    ytDlpAudio(youtube_url, outTemplate);
  } catch (e) {
    return bad(res, 502, e.message || 'audio extract failed');
  }

  const mp3Name = `${id}.mp3`;
  const mp3Path = path.join(DATA_DIR, mp3Name);
  if (!fs.existsSync(mp3Path)) {
    return bad(
      res,
      502,
      'audio file missing after extract (check ffmpeg / yt-dlp)',
    );
  }

  const rel = `/v1/files/${mp3Name}`;
  const metadata = mapMetadata(info);
  ok(res, {
    metadata,
    audio: {
      video_id: id,
      file_name: mp3Name,
      path_on_server: mp3Path,
      download_path: rel,
      download_url: `${PUBLIC_BASE}${rel}`,
    },
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url || '/', `http://${req.headers.host || 'local'}`);

    if (req.method === 'GET' && u.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(
        'youtube-media ok\nPOST /v1/youtube/extract JSON {"youtube_url"}\nPOST /v1/files/store JSON {"base64","extension"}\nGET /v1/files/{name}\n',
      );
      return;
    }

    if (
      req.method === 'GET' &&
      u.pathname.startsWith('/v1/files/') &&
      u.pathname.length > '/v1/files/'.length
    ) {
      // Public GET so download_url works without custom headers (protect POST with MEDIA_SECRET).
      const base = safeFileBase(u.pathname.slice('/v1/files/'.length));
      if (!base) return bad(res, 400, 'invalid file');
      const fp = path.join(DATA_DIR, base);
      if (!fs.existsSync(fp)) return bad(res, 404, 'not found');
      res.writeHead(200, {
        'Content-Type': mimeForFileBase(base),
        'Content-Length': fs.statSync(fp).size,
        'Cache-Control': 'public, max-age=3600',
      });
      fs.createReadStream(fp).pipe(res);
      return;
    }

    if (req.method === 'POST' && u.pathname === '/v1/youtube/extract') {
      await handleExtract(req, res);
      return;
    }

    if (req.method === 'POST' && u.pathname === '/v1/files/store') {
      await handleStore(req, res);
      return;
    }

    res.writeHead(404);
    res.end();
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.message || 'error' }));
  }
});

ensureDirs();
server.listen(PORT, () => {
  console.error(`youtube-media listening on :${PORT} data=${DATA_DIR}`);
});
