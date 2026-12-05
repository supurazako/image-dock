import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import sharp from 'sharp';
import { createAuth } from './auth.js';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';

const root = dirname(fileURLToPath(import.meta.url));
const types = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };
const fail = (status, message) => Object.assign(new Error(message), { status });
const idAlphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
export function shortId(length = 8) {
  let value = '';
  while (value.length < length) {
    for (const byte of randomBytes(length)) {
      if (byte >= 248) continue;
      value += idAlphabet[byte % idAlphabet.length];
      if (value.length === length) break;
    }
  }
  return value;
}
export async function createApp(env = process.env, { accessKeySet } = {}) {
  const origin = new URL(env.APP_ORIGIN || 'http://localhost:3080').origin;
  const auth = createAuth(env, accessKeySet);
  const data = resolve(env.DATA_DIR || './data');
  await mkdir(resolve(data, 'images'), { recursive: true });
  const db = new DatabaseSync(resolve(data, 'library.sqlite'));
  db.exec('CREATE TABLE IF NOT EXISTS images (id TEXT PRIMARY KEY, name TEXT NOT NULL, url TEXT NOT NULL, bytes INTEGER NOT NULL, created TEXT NOT NULL)');
  const mode = env.STORAGE_MODE || 'local';
  if (!['local', 'r2'].includes(mode)) throw new Error('Invalid STORAGE_MODE');
  let s3;
  let publicBase;
  if (mode === 'r2') {
    for (const key of ['R2_ENDPOINT', 'R2_BUCKET', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'PUBLIC_BASE_URL']) {
      if (!env[key]) throw new Error(`Missing ${key}`);
    }
    publicBase = new URL(env.PUBLIC_BASE_URL);
    if (publicBase.protocol !== 'https:' || publicBase.search || publicBase.hash) throw new Error('PUBLIC_BASE_URL must be an HTTPS base URL');
    s3 = new S3Client({ endpoint: env.R2_ENDPOINT, region: 'auto', credentials: { accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY } });
  }
  const maxDimension = Number(env.MAX_DIMENSION || 2560);
  const quality = Number(env.WEBP_QUALITY || 85);
  if (!Number.isInteger(maxDimension) || maxDimension < 64 || maxDimension > 16384 || !Number.isInteger(quality) || quality < 1 || quality > 100) throw new Error('Invalid image optimization settings');
  if (!db.prepare('PRAGMA table_info(images)').all().some(c => c.name === 'original_bytes')) db.exec('ALTER TABLE images ADD COLUMN original_bytes INTEGER NOT NULL DEFAULT 0');
  await mkdir(resolve(data, 'originals'), { recursive: true });
  let uploads = 0;
  async function body(req, limit, message = 'ファイルが大きすぎます（上限20MB）。') {
    const chunks = []; let bytes = 0;
    for await (const chunk of req) {
      bytes += chunk.length;
      if (bytes > limit) throw fail(413, message);
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }
  const server = http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' https: blob:; connect-src 'self' ${publicBase ? publicBase.origin : ''}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`);
    res.setHeader('Cache-Control', 'no-store');
    const json = (status, value) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(value)); };
    try {
      const path = new URL(req.url, origin).pathname;
      try { await auth.verify(req); } catch { throw fail(401, 'Cloudflare Accessで認証してください。ページを再読み込みしてください。'); }
      if (!['GET', 'HEAD'].includes(req.method) && req.headers.origin !== origin) throw fail(403, 'アクセス元を確認できません。APP_ORIGINを確認してください。');
      if (path.startsWith('/api/')) {
        if (path === '/api/images' && req.method === 'GET') {
          const url = new URL(req.url, origin);
          const offset = Math.max(0, Math.min(1_000_000, Number.parseInt(url.searchParams.get('offset') || '0') || 0));
          return json(200, { mode, authMode: auth.mode, images: db.prepare('SELECT * FROM images ORDER BY created DESC, id DESC LIMIT 60 OFFSET ?').all(offset) });
        }
        if (path === '/api/images' && req.method === 'POST') {
          if (uploads >= 2) throw fail(429, 'アップロード中です。少し待ってください。');
          uploads++;
          try {
            const buffer = await body(req, 20 * 1024 * 1024);
            let info;
            try { info = await sharp(buffer, { limitInputPixels: 40_000_000, animated: true }).metadata(); }
            catch { throw fail(415, '読み取れる画像を選んでください。'); }
            if (!types[info.format]) throw fail(415, 'PNG・JPEG・WebP・GIFに対応しています。');
            let id = shortId();
            while (db.prepare('SELECT 1 FROM images WHERE id = ?').get(id)) id = shortId();
            const animated = (info.pages || 1) > 1;
            let output = buffer;
            let format = info.format;
            if (!animated) {
              try {
                output = await sharp(buffer, { limitInputPixels: 40_000_000 }).rotate()
                  .resize(maxDimension, maxDimension, { fit: 'inside', withoutEnlargement: true })
                  .webp({ quality, alphaQuality: 100, smartSubsample: true }).toBuffer();
                format = 'webp';
              } catch { throw fail(415, '画像を変換できません。別の画像をお試しください。'); }
            }
            const date = new Date().toISOString().slice(0, 10);
            const key = `${id}.${format === 'jpeg' ? 'jpg' : format}`;
            await mkdir(resolve(data, 'originals', date), { recursive: true });
            await writeFile(resolve(data, 'originals', date, `${id}.${info.format === 'jpeg' ? 'jpg' : info.format}`), buffer, { flag: 'wx' });
            const name = (req.headers['x-file-name'] ? decodeURIComponent(req.headers['x-file-name']) : 'clipboard').slice(0, 200);
            let url;
            if (s3) {
              await s3.send(new PutObjectCommand({ Bucket: env.R2_BUCKET, Key: key, Body: output, ContentType: types[format], ContentDisposition: 'inline', CacheControl: 'public, max-age=31536000, immutable' }));
              url = `${publicBase.href.replace(/\/$/, '')}/${key}`;
            } else {
              await mkdir(dirname(resolve(data, 'images', key)), { recursive: true });
              await writeFile(resolve(data, 'images', key), output, { flag: 'wx' });
              url = `${origin}/media/${key}`;
            }
            const image = { id, name, url, bytes: output.length, original_bytes: buffer.length, created: new Date().toISOString() };
            db.prepare('INSERT INTO images (id, name, url, bytes, created, original_bytes) VALUES (?, ?, ?, ?, ?, ?)').run(id, name, url, image.bytes, image.created, image.original_bytes);
            return json(201, image);
          } finally { uploads--; }
        }
        const rename = path.match(/^\/api\/images\/([0-9A-Za-z-]{1,64})$/);
        if (rename && req.method === 'PATCH') {
          const payload = await body(req, 4 * 1024, 'リクエストが大きすぎます。');
          let input;
          try { input = JSON.parse(payload.toString('utf8')); }
          catch { throw fail(400, 'JSONの形式を確認してください。'); }
          if (!input || typeof input.name !== 'string') throw fail(400, '画像名を入力してください。');
          const name = input.name.trim();
          if (!name || name.length > 200) throw fail(400, '画像名は1〜200文字で入力してください。');
          if (/[\r\n]/.test(name)) throw fail(400, '画像名に改行は使えません。');
          const existing = db.prepare('SELECT * FROM images WHERE id = ?').get(rename[1]);
          if (!existing) throw fail(404, '画像が見つかりません。');
          db.prepare('UPDATE images SET name = ? WHERE id = ?').run(name, rename[1]);
          return json(200, { ...existing, name });
        }
        throw fail(404, '見つかりません。');
      }
      if (!['GET', 'HEAD'].includes(req.method)) throw fail(405, 'Method not allowed');
      if (mode === 'local' && /^\/media\/(?:\d{4}-\d{2}-\d{2}\/)?[0-9A-Za-z-]{8,}\.(png|jpg|gif|webp)$/.test(path)) {
        const file = await readFile(resolve(data, 'images', path.slice(7)));
        res.writeHead(200, { 'Content-Type': path.endsWith('.jpg') ? types.jpeg : types[path.split('.').at(-1)], 'Cache-Control': 'public, max-age=31536000, immutable' });
        return res.end(req.method === 'HEAD' ? undefined : file);
      }
      const assets = { '/': ['index.html', 'text/html; charset=utf-8'], '/app.js': ['app.js', 'text/javascript; charset=utf-8'], '/style.css': ['style.css', 'text/css; charset=utf-8'] };
      if (!assets[path]) throw fail(404, '見つかりません。');
      const [file, type] = assets[path];
      res.writeHead(200, { 'Content-Type': type });
      res.end(req.method === 'HEAD' ? undefined : await readFile(resolve(root, 'public', file)));
    } catch (error) {
      if (res.headersSent) return res.destroy();
      const status = error.status || (error instanceof SyntaxError || error instanceof URIError ? 400 : error.code === 'ENOENT' ? 404 : 500);
      if (status === 500) console.error('Request failed:', error.stack);
      json(status, { error: status === 500 ? '処理に失敗しました。サーバーの設定を確認してください。' : error.message });
    }
  });
  server.requestTimeout = 120_000;
  server.on('close', () => { db.close(); s3?.destroy(); });
  return server;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const server = await createApp();
  server.listen(Number(process.env.PORT || 3080), process.env.HOST || '127.0.0.1', () => console.log(`Image Dock listening on ${process.env.APP_ORIGIN || 'http://localhost:3080'}`));
}
