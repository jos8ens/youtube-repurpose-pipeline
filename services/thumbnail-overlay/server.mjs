#!/usr/bin/env node
/**
 * YouTube-style CTR thumbnail: subject framed on the RIGHT, full frame sharp;
 * LEFT column reserved for text with a dark gradient (drawn in Pillow).
 * Text: line 1 = hook (white), line 2 = main (yellow); strong stroke + shadow.
 */

import http from 'node:http';
import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  existsSync,
} from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const __dirname = dirname(fileURLToPath(import.meta.url));

const PORT = Number(process.env.PORT || 8787);
const SECRET = process.env.OVERLAY_SECRET || '';
const FONT_DIR = process.env.FONT_CACHE_DIR || '/tmp/n8n-ar-fonts';
const BUNDLED_FONT = '/app/fonts/Cairo-Bold.ttf';
const FONT_FILENAME = 'Cairo-Bold.ttf';
const FONT_PATH = existsSync(BUNDLED_FONT) ? BUNDLED_FONT : join(FONT_DIR, FONT_FILENAME);
const FONT_URL = `https://raw.githubusercontent.com/google/fonts/main/ofl/cairo/${encodeURIComponent('Cairo[slnt,wght].ttf')}`;

const OUT_W = 1920;
const OUT_H = 1080;
/** 0 = show left of source, 1 = show right — higher = subject shifts RIGHT in frame */
const CROP_X_BIAS = Math.min(
  1,
  Math.max(0, Number(process.env.THUMB_CROP_X_BIAS) || 0.78),
);
/** >1 zooms in before crop; keep modest so face stays fully in frame */
const THUMB_ZOOM = Math.max(
  1,
  Math.min(1.35, Number(process.env.THUMB_ZOOM) || 1.06),
);

/** Production failsafe — never long; fits safe box. */
const DEFAULT_TEXT =
  '\u0644\u0627 \u062a\u062b\u0642!\n\u0623\u0628\u062f\u0627\u064b!';
const DEFAULT_LABEL = 'د. نايف بن نهار';
/** Hard caps: exactly 2 lines, ≤2 words/line (matches Phase 2). */
const THUMB_MAX_LINES = 2;
const THUMB_MAX_WORDS_PER_LINE = Number(
  process.env.THUMB_MAX_WORDS_PER_LINE || 2,
);
const THUMB_MAX_GRAPHEMES_PER_LINE = Number(
  process.env.THUMB_MAX_GRAPHEMES_PER_LINE || 14,
);

const VENV_PYTHON = '/app/venv/bin/python3';

function pythonBin() {
  if (existsSync(VENV_PYTHON)) return VENV_PYTHON;
  return 'python3';
}

function renderScriptPath() {
  return join(__dirname, 'render_arabic_text.py');
}

function segmentWords(line) {
  return String(line)
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

/** Clamp to N Unicode code points (reasonable for Arabic/Latin mix). */
function clampGraphemes(s, max) {
  const arr = [...String(s)];
  if (arr.length <= max) return String(s);
  return arr.slice(0, max).join('');
}

function stripZw(s) {
  return String(s).replace(/[\u200B-\u200D\uFEFF]/g, '');
}

/**
 * Production-safe:2 lines, max 2 words/line, hard grapheme cap, no sentence wrapping.
 * Any violation or empty line → DEFAULT_TEXT.
 */
function sanitizeThumbnailText(raw) {
  try {
    const maxW = THUMB_MAX_WORDS_PER_LINE;
    const maxG = THUMB_MAX_GRAPHEMES_PER_LINE;
    let t = stripZw(String(raw ?? '').replace(/\r/g, '').trim());
    if (!t) return DEFAULT_TEXT;

    let lines = t
      .split('\n')
      .map((s) => s.replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .slice(0, THUMB_MAX_LINES);

    const allWords = segmentWords(lines.join(' '));
    if (lines.length === 1 && allWords.length > maxW) {
      const a = allWords.slice(0, maxW).join(' ').trim();
      const b = allWords.slice(maxW, maxW * 2).join(' ').trim();
      lines = [a, b || '\u0623\u0628\u062f\u0627\u064b!'];
    }
    if (lines.length < 2) {
      const w = segmentWords(lines[0] || '');
      lines = [
        w.slice(0, maxW).join(' ').trim() || '\u0644\u0627 \u062a\u062b\u0642!',
        w.slice(maxW, maxW * 2).join(' ').trim() || '\u0623\u0628\u062f\u0627\u064b!',
      ];
    }

    const w1 = segmentWords(lines[0]).slice(0, maxW);
    const w2 = segmentWords(lines[1]).slice(0, maxW);
    let l1 = clampGraphemes(w1.join(' ').trim(), maxG);
    let l2 = clampGraphemes(w2.join(' ').trim(), maxG);
    if (!l1 || !l2) return DEFAULT_TEXT;
    if (segmentWords(l1).length > maxW || segmentWords(l2).length > maxW) {
      return DEFAULT_TEXT;
    }
    return `${l1}\n${l2}`;
  } catch {
    return DEFAULT_TEXT;
  }
}

function normalizeLabel(raw) {
  if (raw === undefined || raw === null) return DEFAULT_LABEL;
  const t = String(raw).trim();
  return t || DEFAULT_LABEL;
}

function ensureFont() {
  if (existsSync(FONT_PATH)) return;
  mkdirSync(FONT_DIR, { recursive: true });
  const target = join(FONT_DIR, FONT_FILENAME);
  const r = spawnSync('curl', ['-fsSL', '-o', target, FONT_URL], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (r.status !== 0) {
    throw new Error(`curl font failed: ${r.stderr?.toString() || r.status}`);
  }
}

function probeSize(inPath) {
  const r = spawnSync(
    'ffprobe',
    [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=width,height',
      '-of',
      'csv=p=0:s=x',
      inPath,
    ],
    { encoding: 'utf8' },
  );
  if (r.status !== 0) {
    throw new Error(`ffprobe failed: ${r.stderr || r.status}`);
  }
  const line = (r.stdout || '').trim();
  const [ws, hs] = line.split('x');
  const width = Number(ws);
  const height = Number(hs);
  if (!width || !height) {
    throw new Error(`ffprobe bad size: ${line}`);
  }
  return { width, height };
}

function runFfmpegBackground(inPath, bgPath) {
  const bx = CROP_X_BIAS;
  const z = THUMB_ZOOM;
  // Single sharp pass: subject on the right via crop bias; no blur on the photo
  // (readability comes from the left gradient in Pillow). Grade + vignette + mild unsharp.
  const vf = [
    `scale=iw*${z}:ih*${z}:flags=lanczos,`,
    `scale=${OUT_W}:${OUT_H}:force_original_aspect_ratio=increase,`,
    `crop=${OUT_W}:${OUT_H}:(iw-${OUT_W})*${bx}:(ih-${OUT_H})/2,`,
    `eq=contrast=1.07:brightness=-0.018:saturation=1.04,`,
    `colorbalance=rs=0.042:gs=-0.016:bs=-0.046,`,
    `unsharp=5:5:0.35:5:5:0.01,`,
    `vignette=PI/7`,
  ].join('');

  const r = spawnSync(
    'ffmpeg',
    [
      '-y',
      '-i',
      inPath,
      '-vf',
      vf,
      '-frames:v',
      '1',
      '-q:v',
      '2',
      bgPath,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  if (r.status !== 0) {
    throw new Error(`ffmpeg background failed: ${r.stderr?.toString() || r.status}`);
  }
}

function runPythonTextLayer(specPath, pngOut) {
  const py = pythonBin();
  const script = renderScriptPath();
  const rr = spawnSync(py, [script, specPath, pngOut], {
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
  });
  if (rr.status !== 0) {
    throw new Error(
      `Arabic overlay render failed: ${rr.stderr || rr.stdout || rr.status}`,
    );
  }
}

function runFfmpegOverlay(bgPath, overlayPng, outPath) {
  const filterComplex = '[0:v][1:v]overlay=0:0:format=auto';
  const r = spawnSync(
    'ffmpeg',
    [
      '-y',
      '-i',
      bgPath,
      '-i',
      overlayPng,
      '-filter_complex',
      filterComplex,
      '-frames:v',
      '1',
      '-q:v',
      '2',
      outPath,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  if (r.status !== 0) {
    throw new Error(`ffmpeg overlay failed: ${r.stderr?.toString() || r.status}`);
  }
}

async function handleOverlay(body) {
  const image_url =
    typeof body.image_url === 'string' ? body.image_url.trim() : '';
  const rawText = typeof body.text === 'string' ? body.text : '';
  const text = sanitizeThumbnailText(rawText);
  const includeSpeaker = body.include_speaker_label !== false;
  let brandLabel = '';
  if (includeSpeaker) {
    brandLabel =
      typeof body.brand_label === 'string' && body.brand_label.trim()
        ? body.brand_label.trim()
        : DEFAULT_LABEL;
  }

  if (!image_url) {
    const err = new Error('image_url is required');
    err.statusCode = 400;
    throw err;
  }

  ensureFont();
  const dir = mkdtempSync(join(tmpdir(), 'thumb-ov-'));
  const inPath = join(dir, 'in.img');
  const bgPath = join(dir, 'bg.jpg');
  const specPath = join(dir, 'spec.json');
  const textPng = join(dir, 'text.png');
  const outPath = join(dir, 'out.jpg');

  try {
    const res = await fetch(image_url);
    if (!res.ok) {
      throw new Error(`download failed ${res.status}`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    writeFileSync(inPath, buf);

    runFfmpegBackground(inPath, bgPath);
    const { width, height } = probeSize(bgPath);

    const lines = text.split('\n').map((s) => s.trim());

    const spec = {
      lines,
      label: brandLabel,
      width,
      height,
      font_path: FONT_PATH,
      font_size_max: Math.round(height * 0.198),
      font_size_min: Math.round(height * 0.115),
      target_text_height_frac: 0.34,
      max_text_width_frac: 0.2,
      text_safe_inset_right_px: 40,
      line_spacing: 2,
      margin_x: Math.round(width * 0.138),
      headline_paste_inset_px: 112,
      secondary_line_scale: 0.82,
      primary_line_scale: 1.0,
      headline_panel_center: false,
      letter_track: 1.02,
      stroke_width_primary: 14,
      stroke_width_secondary: 11,
      primary_fill_rgba: [255, 232, 58, 255],
      secondary_fill_rgba: [255, 255, 255, 255],
      stroke_rgba: [0, 0, 0, 255],
      shadow_layers_primary: [
        { dx: 10, dy: 12, rgba: [0, 0, 0, 220] },
        { dx: 5, dy: 6, rgba: [0, 0, 0, 150] },
        { dx: 2, dy: 3, rgba: [0, 0, 0, 90] },
      ],
      shadow_layers_secondary: [
        { dx: 8, dy: 10, rgba: [0, 0, 0, 200] },
        { dx: 4, dy: 5, rgba: [0, 0, 0, 125] },
        { dx: 2, dy: 2, rgba: [0, 0, 0, 80] },
      ],
      label_font_size: Math.round(height * 0.053),
      label_gap_after_headline: 76,
      label_clearance_buffer: 20,
      label_pad_x: 26,
      label_pad_y: 16,
      label_radius: 12,
      panel_width_frac: 0.4,
      label_fill_rgba: [255, 252, 248, 255],
      label_stroke_rgba: [0, 0, 0, 210],
      label_stroke_width: 1,
      label_shadow_rgba: [0, 0, 0, 100],
      label_pill_top_rgba: [38, 34, 32, 254],
      label_pill_bot_rgba: [8, 6, 5, 255],
      label_pill_border_rgba: [255, 218, 100, 90],
      badge_glow_rgba: [255, 205, 85, 65],
      badge_glow_blur: 12,
      badge_glow_pad: 12,
    };
    writeFileSync(specPath, JSON.stringify(spec), { encoding: 'utf8' });

    runPythonTextLayer(specPath, textPng);
    runFfmpegOverlay(bgPath, textPng, outPath);
    return readFileSync(outPath);
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(
      'thumbnail-overlay ok (CTR layout: text left / subject right)\nPOST /overlay JSON {"image_url","text?","brand_label?","include_speaker_label?"}\n',
    );
    return;
  }

  if (req.method !== 'POST' || !req.url?.startsWith('/overlay')) {
    res.writeHead(404);
    res.end();
    return;
  }

  if (SECRET) {
    const h = req.headers['x-overlay-secret'];
    if (h !== SECRET) {
      res.writeHead(401);
      res.end('unauthorized');
      return;
    }
  }

  const chunks = [];
  for await (const c of req) chunks.push(c);
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    res.writeHead(400);
    res.end('invalid json');
    return;
  }

  try {
    const jpeg = await handleOverlay(body);
    res.writeHead(200, {
      'Content-Type': 'image/jpeg',
      'Content-Length': jpeg.length,
    });
    res.end(jpeg);
  } catch (e) {
    const code = e.statusCode || 500;
    res.writeHead(code, { 'Content-Type': 'text/plain' });
    res.end(e.message || 'error');
  }
});

server.listen(PORT, () => {
  console.error(`thumbnail-overlay listening on :${PORT}`);
});
