#!/usr/bin/env node
/**
 * Phase 4: still image + audio → MP4 (H.264 + AAC).
 * POST /v1/render JSON { "audio_url", "image_url" } or { "audio_url", "image_base64" }
 * Optional: VIDEO_RENDER_SECRET → require X-Video-Render-Secret
 */

import http from 'node:http';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PORT = Number(process.env.PORT || 8791);
const SECRET = process.env.VIDEO_RENDER_SECRET || '';

const MAX_DOWNLOAD = 500 * 1024 * 1024;

function unauthorized(res) {
  res.writeHead(401, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'unauthorized' }));
}

function bad(res, code, msg) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: msg }));
}

function checkSecret(req) {
  if (!SECRET) return true;
  return req.headers['x-video-render-secret'] === SECRET;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => {
      chunks.push(c);
      if (Buffer.concat(chunks).length > 2 * 1024 * 1024) {
        req.destroy();
        reject(new Error('body too large'));
      }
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

async function downloadToFile(url, destPath) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`download failed ${res.status} ${url.slice(0, 80)}`);
  const len = res.headers.get('content-length');
  if (len && Number(len) > MAX_DOWNLOAD) throw new Error('remote file too large');
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_DOWNLOAD) throw new Error('downloaded file too large');
  fs.writeFileSync(destPath, buf);
}

/**
 * Still image + spoken audio → MP4.
 *
 * Uses ~1 fps video (still frame) so libx264 work scales with *duration in seconds*,
 * not duration×25 — long Arabic voice-overs no longer exceed reverse-proxy timeouts.
 * Audio from Phase 1 is MP3: try stream-copy into MP4 first (no AAC re-encode);
 * fall back to AAC if the muxer rejects the combination.
 */
function renderMp4(imagePath, audioPath, outPath) {
  const vf =
    'scale=1920:1080:force_original_aspect_ratio=decrease,' +
    'pad=1920:1080:(ow-iw)/2:(oh-ih)/2,format=yuv420p';
  const preset = process.env.FFMPEG_PRESET || 'ultrafast';
  const crf = process.env.FFMPEG_CRF || '26';
  const outFps = process.env.VIDEO_OUT_FPS || '1';

  const base = [
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-loop',
    '1',
    '-framerate',
    '1',
    '-i',
    imagePath,
    '-i',
    audioPath,
    '-c:v',
    'libx264',
    '-preset',
    preset,
    '-crf',
    crf,
    '-tune',
    'stillimage',
    '-vf',
    vf,
    '-r',
    outFps,
    '-pix_fmt',
    'yuv420p',
    '-shortest',
    '-movflags',
    '+faststart',
  ];

  const run = (audioArgs) =>
    spawnSync('ffmpeg', [...base, ...audioArgs, outPath], {
      encoding: 'utf8',
      maxBuffer: 20 * 1024 * 1024,
      timeout: 900000,
    });

  let r = run(['-c:a', 'copy']);
  if (r.status !== 0) {
    r = run(['-c:a', 'aac', '-b:a', '128k', '-ar', '48000']);
  }
  if (r.status !== 0) {
    throw new Error((r.stderr || r.stdout || 'ffmpeg failed').trim() || 'ffmpeg failed');
  }
}

async function handleRender(req, res) {
  if (!checkSecret(req)) return unauthorized(res);

  let body;
  try {
    body = await readBody(req);
  } catch {
    return bad(res, 400, 'invalid JSON body');
  }

  const audio_url = String(body.audio_url || '').trim();
  const image_url = String(body.image_url || '').trim();
  const image_b64 =
    typeof body.image_base64 === 'string' ? body.image_base64.trim() : '';
  if (!audio_url) return bad(res, 422, 'audio_url is required');
  if (!image_url && !image_b64) {
    return bad(res, 422, 'image_url or image_base64 is required');
  }

  const dir = mkdtempSync(path.join(tmpdir(), 'vidrend-'));
  const imgPath = path.join(dir, 'in.img');
  const audPath = path.join(dir, 'in.aud');
  const outPath = path.join(dir, 'out.mp4');

  try {
    if (image_b64) {
      let buf;
      try {
        buf = Buffer.from(image_b64, 'base64');
      } catch {
        return bad(res, 400, 'invalid image_base64');
      }
      if (!buf.length || buf.length > 25 * 1024 * 1024) {
        return bad(res, 400, 'image_base64 empty or too large');
      }
      fs.writeFileSync(imgPath, buf);
    } else {
      await downloadToFile(image_url, imgPath);
    }
    await downloadToFile(audio_url, audPath);
    renderMp4(imgPath, audPath, outPath);
    const mp4 = fs.readFileSync(outPath);
    res.writeHead(200, {
      'Content-Type': 'video/mp4',
      'Content-Length': mp4.length,
      'Cache-Control': 'no-store',
    });
    res.end(mp4);
  } catch (e) {
    const msg = e.message || 'render failed';
    const code = /download failed|too large|unauthorized/i.test(msg) ? 502 : 500;
    bad(res, code, msg);
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url || '/', `http://${req.headers.host || 'local'}`);

    if (req.method === 'GET' && u.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(
        'video-render ok\nPOST /v1/render JSON {"audio_url","image_url"|"image_base64"}\n',
      );
      return;
    }

    if (req.method === 'POST' && u.pathname === '/v1/render') {
      await handleRender(req, res);
      return;
    }

    res.writeHead(404);
    res.end();
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.message || 'error' }));
  }
});

server.listen(PORT, () => {
  console.error(`video-render listening on :${PORT}`);
});
