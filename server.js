import express from 'express';
import multer from 'multer';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const { BOT_TOKEN, CHAT_ID, APP_PASSWORD, PORT = 3000, TELEGRAM_API_ROOT = 'https://api.telegram.org' } = process.env;
if (!BOT_TOKEN || !CHAT_ID || !APP_PASSWORD) {
  console.error('Set BOT_TOKEN, CHAT_ID and APP_PASSWORD in .env (see .env.example).');
  process.exit(1);
}

const here = path.dirname(fileURLToPath(import.meta.url));
const DB_FILE = path.join(here, 'data', 'library.json');
const STATE_FILE = path.join(here, 'data', 'state.json');
const API = `${TELEGRAM_API_ROOT}/bot${BOT_TOKEN}`;
const FILE_API = `${TELEGRAM_API_ROOT}/file/bot${BOT_TOKEN}`;
const MAX_UPLOAD = 50 * 1024 * 1024; // Telegram Bot API limit for uploads

/* ---------- tiny JSON "database" ---------- */
function readDb() {
  try { return JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch { return []; }
}
function writeDb(rows) {
  fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(rows, null, 2));
  fs.renameSync(tmp, DB_FILE);
}

/* ---------- Telegram helpers ---------- */
async function tg(method, body) {
  const init = { method: 'POST' };
  if (body instanceof FormData) init.body = body;
  else { init.body = JSON.stringify(body); init.headers = { 'content-type': 'application/json' }; }
  const r = await fetch(`${API}/${method}`, init);
  const j = await r.json();
  if (!j.ok) {
    const err = new Error(j.description || 'Telegram error');
    err.code = j.error_code;
    throw err;
  }
  return j.result;
}

const pathCache = new Map(); // file_id -> { file_path, at }
async function filePathFor(file_id) {
  const hit = pathCache.get(file_id);
  if (hit && Date.now() - hit.at < 50 * 60 * 1000) return hit.file_path;
  const info = await tg('getFile', { file_id });
  pathCache.set(file_id, { file_path: info.file_path, at: Date.now() });
  return info.file_path;
}

/* ---------- auth: one shared password, httpOnly cookie ---------- */
const SESSION = crypto.createHmac('sha256', APP_PASSWORD).update('tarang-session-v1').digest('hex');
function cookie(req, name) {
  const m = (req.headers.cookie || '').split(';').map((s) => s.trim()).find((s) => s.startsWith(name + '='));
  return m ? decodeURIComponent(m.slice(name.length + 1)) : '';
}
function safeEq(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
function auth(req, res, next) {
  if (safeEq(cookie(req, 'tarang'), SESSION)) return next();
  res.status(401).json({ error: 'Login required' });
}
const attempts = new Map(); // ip -> { n, at }
function limited(ip) {
  const a = attempts.get(ip);
  if (!a || Date.now() - a.at > 15 * 60 * 1000) { attempts.set(ip, { n: 1, at: Date.now() }); return false; }
  a.n++;
  return a.n > 10;
}

/* ---------- app ---------- */
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(here, 'public')));

const upload = multer({ dest: os.tmpdir(), limits: { fileSize: MAX_UPLOAD, files: 1 } });

app.post('/api/login', (req, res) => {
  if (limited(req.ip)) return res.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' });
  const given = crypto.createHmac('sha256', APP_PASSWORD).update('tarang-session-v1').digest('hex');
  const probe = crypto.createHmac('sha256', String(req.body?.password ?? '')).update('tarang-session-v1').digest('hex');
  if (!safeEq(probe, given)) return res.status(401).json({ error: 'Wrong password' });
  const secure = req.secure || req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `tarang=${SESSION}; HttpOnly; SameSite=Strict; Path=/${req.body?.remember ? '; Max-Age=' + 60 * 60 * 24 * 30 : ''}${secure}`);
  res.json({ ok: true });
});

app.post('/api/logout', (req, res) => {
  res.setHeader('Set-Cookie', 'tarang=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
  res.json({ ok: true });
});

app.get('/api/tracks', auth, (req, res) => {
  res.json(readDb().map(({ id, title, artist, album, duration, size }) => ({ id, title, artist, album: album || '', duration, size })));
});

const AUDIO_MIME = /^(audio\/mpeg|audio\/mp3|audio\/mp4|audio\/x-m4a|audio\/m4a)$/i;

app.post('/api/upload', auth, upload.single('file'), async (req, res) => {
  const f = req.file;
  if (!f) return res.status(400).json({ error: 'No file received' });
  try {
    // multer reads names as latin1; restore UTF-8
    const original = Buffer.from(f.originalname, 'latin1').toString('utf8');
    const title = (req.body.title || original.replace(/\.[^.]+$/, '')).slice(0, 120);
    const artist = (req.body.artist || '').slice(0, 120);
    const album = (req.body.album || '').slice(0, 120);
    const blob = await fs.openAsBlob(f.path, { type: f.mimetype });

    const asAudio = AUDIO_MIME.test(f.mimetype);
    const form = new FormData();
    form.set('chat_id', CHAT_ID);
    form.set(asAudio ? 'audio' : 'document', blob, original);
    if (asAudio) { form.set('title', title); if (artist) form.set('performer', artist); }
    form.set('caption', `${title}${artist ? ' - ' + artist : ''}`.slice(0, 200));

    const msg = await tg(asAudio ? 'sendAudio' : 'sendDocument', form);
    const media = msg.audio || msg.document;
    const row = {
      id: crypto.randomUUID(),
      title,
      artist,
      album,
      filename: original,
      file_id: media.file_id,
      message_id: msg.message_id,
      mime: f.mimetype || media.mime_type || 'audio/mpeg',
      size: media.file_size || f.size,
      duration: msg.audio?.duration || 0,
      added: Date.now(),
    };
    const rows = readDb();
    rows.push(row);
    writeDb(rows);
    res.json({ id: row.id, title, artist, album, duration: row.duration, size: row.size });
  } catch (e) {
    console.error('upload failed:', e.message);
    res.status(502).json({ error: e.message });
  } finally {
    fs.unlink(f.path, () => {});
  }
});

app.get('/api/stream/:id', auth, async (req, res) => {
  const row = readDb().find((r) => r.id === req.params.id);
  if (!row) return res.status(404).json({ error: 'Not found' });
  try {
    const fp = await filePathFor(row.file_id);
    const headers = req.headers.range ? { range: req.headers.range } : {};
    const up = await fetch(`${FILE_API}/${fp}`, { headers });
    res.status(up.status);
    res.setHeader('Content-Type', row.mime);
    res.setHeader('Accept-Ranges', 'bytes');
    for (const h of ['content-length', 'content-range']) {
      const v = up.headers.get(h);
      if (v) res.setHeader(h, v);
    }
    if (req.query.dl) {
      const ext = (path.extname(row.filename || '') || '.mp3').replace(/[^.\w]/g, '');
      const base = `${row.artist ? row.artist + ' - ' : ''}${row.title}`.replace(/[\\/:*?"<>|\r\n]/g, '_');
      res.setHeader('Content-Disposition', `attachment; filename="download${ext}"; filename*=UTF-8''${encodeURIComponent(base + ext)}`);
    }
    res.setHeader('Cache-Control', 'private, max-age=3600');
    await pipeline(Readable.fromWeb(up.body), res);
  } catch (e) {
    if (res.headersSent) return res.destroy();
    const tooBig = /too big/i.test(e.message);
    res.status(tooBig ? 413 : 502).json({
      error: tooBig ? 'Telegram lets bots download files up to 20 MB. See README for the local Bot API option.' : e.message,
    });
  }
});

app.patch('/api/tracks/:id', auth, (req, res) => {
  const rows = readDb();
  const row = rows.find((r) => r.id === req.params.id);
  if (!row) return res.status(404).json({ error: 'Not found' });
  const b = req.body || {};
  if (typeof b.title === 'string' && b.title.trim()) row.title = b.title.trim().slice(0, 120);
  if (typeof b.artist === 'string') row.artist = b.artist.trim().slice(0, 120);
  if (typeof b.album === 'string') row.album = b.album.trim().slice(0, 120);
  writeDb(rows);
  res.json({ ok: true });
});

app.get('/api/state', auth, (req, res) => {
  try { res.json(JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))); } catch { res.json({}); }
});
app.put('/api/state', auth, (req, res) => {
  const b = req.body;
  if (!b || typeof b !== 'object' || Array.isArray(b)) return res.status(400).json({ error: 'Bad state' });
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  const tmp = STATE_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(b));
  fs.renameSync(tmp, STATE_FILE);
  res.json({ ok: true });
});

app.delete('/api/tracks/:id', auth, async (req, res) => {
  const rows = readDb();
  const row = rows.find((r) => r.id === req.params.id);
  if (!row) return res.status(404).json({ error: 'Not found' });
  try {
    await tg('deleteMessage', { chat_id: CHAT_ID, message_id: row.message_id });
  } catch (e) {
    console.warn('could not delete Telegram message (removing from library anyway):', e.message);
  }
  writeDb(rows.filter((r) => r.id !== row.id));
  pathCache.delete(row.file_id);
  res.json({ ok: true });
});

app.use((err, req, res, next) => {
  if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'File is over 50 MB, the Telegram bot upload limit.' });
  console.error(err);
  res.status(500).json({ error: 'Server error' });
});

app.listen(PORT, async () => {
  console.log(`YOU running on http://localhost:${PORT}`);
  try {
    const me = await tg('getMe', {});
    const chat = await tg('getChat', { chat_id: CHAT_ID });
    console.log(`Bot @${me.username} -> group "${chat.title || CHAT_ID}"`);
  } catch (e) {
    console.error('Telegram check failed:', e.message, '- is the bot in the group and is CHAT_ID right?');
  }
});
