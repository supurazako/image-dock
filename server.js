import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, writeFile, mkdtemp, stat, rm } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import sharp from 'sharp';
import { createAuth } from './auth.js';
import { S3Client, PutObjectCommand, HeadObjectCommand, GetObjectCommand, DeleteObjectCommand, CopyObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

const root = dirname(fileURLToPath(import.meta.url));
const types = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', heif: 'image/heif' };
const maxInputPixels = 80_000_000;
const execFileAsync = promisify(execFile);
const videoTypes = { mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska', avi: 'video/x-msvideo', mpeg: 'video/mpeg', mpg: 'video/mpeg', '3gp': 'video/3gpp', ts: 'video/mp2t', m2ts: 'video/mp2t', ogv: 'video/ogg' };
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
  db.exec(`CREATE TABLE IF NOT EXISTS videos (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, status TEXT NOT NULL,
    original_key TEXT, stored_key TEXT, bytes INTEGER NOT NULL DEFAULT 0,
    original_bytes INTEGER NOT NULL DEFAULT 0, content_type TEXT,
    duration REAL, passthrough INTEGER NOT NULL DEFAULT 0, shared_key TEXT, error TEXT, created TEXT NOT NULL, updated TEXT NOT NULL
  )`);
  if (!db.prepare('PRAGMA table_info(videos)').all().some(c => c.name === 'passthrough')) db.exec('ALTER TABLE videos ADD COLUMN passthrough INTEGER NOT NULL DEFAULT 0');
  if (!db.prepare('PRAGMA table_info(videos)').all().some(c => c.name === 'shared_key')) db.exec('ALTER TABLE videos ADD COLUMN shared_key TEXT');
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
  const videoBucket = env.R2_VIDEO_BUCKET || 'video-dock';
  const maxVideoBytes = Number(env.MAX_VIDEO_BYTES || 5 * 1024 ** 3);
  if (!Number.isSafeInteger(maxVideoBytes) || maxVideoBytes < 1 || maxVideoBytes > 5 * 1024 ** 3) throw new Error('Invalid MAX_VIDEO_BYTES');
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
  const heifConvertPath = env.HEIF_CONVERT_PATH || 'heif-convert';
  const heifDecoder = env.HEIF_DECODER || 'ffmpeg';
  async function heifToPng(buffer) {
    const work = await mkdtemp(resolve(data, 'heic-'));
    try {
      const input = resolve(work, 'input.heic');
      const output = resolve(work, 'output.png');
      await writeFile(input, buffer);
      const childEnv = { ...process.env };
      if (env.LIBHEIF_PLUGIN_PATH) childEnv.LIBHEIF_PLUGIN_PATH = env.LIBHEIF_PLUGIN_PATH;
      await execFileAsync(heifConvertPath, ['--quiet', ...(heifDecoder ? ['-d', heifDecoder] : []), input, output], { timeout: 180_000, maxBuffer: 4 * 1024 * 1024, env: childEnv });
      let file = output;
      try { await stat(file); }
      catch { file = resolve(work, 'output-1.png'); }
      return await readFile(file);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }
  const videoQueue = [];
  let videoBusy = false;
  let videoChild = null;
  const ffmpegPath = env.FFMPEG_PATH || 'ffmpeg';
  const ffprobePath = env.FFPROBE_PATH || 'ffprobe';
  const videoThreads = Number(env.VIDEO_THREADS || 0);
  if (!Number.isInteger(videoThreads) || videoThreads < 0 || videoThreads > 64) throw new Error('Invalid VIDEO_THREADS');

  const publicShareBase = publicBase ? publicBase.href.replace(/\/$/, '') : '';
  const publicVideo = row => ({
    id: row.id, name: row.name, status: row.status, bytes: row.bytes, original_bytes: row.original_bytes,
    duration: row.duration, passthrough: Boolean(row.passthrough), shared: Boolean(row.shared_key),
    sharedUrl: row.shared_key ? `${publicShareBase}/${row.shared_key}` : null,
    error: row.error, created: row.created, updated: row.updated,
  });

  function runProcess(command, args) {
    return new Promise((resolveProcess, rejectProcess) => {
      const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      videoChild = child;
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', chunk => { stdout += chunk; if (stdout.length > 1_000_000) stdout = stdout.slice(-1_000_000); });
      child.stderr.on('data', chunk => { stderr += chunk; if (stderr.length > 200_000) stderr = stderr.slice(-200_000); });
      child.on('error', error => { if (videoChild === child) videoChild = null; rejectProcess(error); });
      child.on('close', code => {
        if (videoChild === child) videoChild = null;
        if (code === 0) resolveProcess({ stdout, stderr });
        else rejectProcess(Object.assign(new Error(`${command} exited with ${code}`), { stderr, code }));
      });
    });
  }

  async function downloadObject(key, destination) {
    const result = await s3.send(new GetObjectCommand({ Bucket: videoBucket, Key: key }));
    if (!result.Body) throw new Error('Empty R2 object');
    await pipeline(result.Body, createWriteStream(destination));
  }

  function videoDownloadName(name) {
    const base = name.replace(/\.[^./\\]+$/, '').split(/[\\/]/).pop() || 'video';
    return `${base}.mp4`;
  }

  function videoContentDisposition(name) {
    const filename = videoDownloadName(name);
    const fallback = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'video.mp4';
    return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(filename).replace(/'/g, '%27')}`;
  }

  async function processVideo(id) {
    const row = db.prepare('SELECT * FROM videos WHERE id = ?').get(id);
    if (!row || !row.original_key || row.status === 'processing' || row.status === 'ready') return;
    db.prepare("UPDATE videos SET status = 'processing', error = NULL, updated = ? WHERE id = ?").run(new Date().toISOString(), id);
    let work;
    try {
      if (row.passthrough) {
        const head = await s3.send(new HeadObjectCommand({ Bucket: videoBucket, Key: row.original_key }));
        const storedKey = `videos/${id}.mp4`;
        await s3.send(new CopyObjectCommand({
          Bucket: videoBucket, Key: storedKey, CopySource: `${videoBucket}/${row.original_key}`,
          MetadataDirective: 'REPLACE', ContentType: 'video/mp4',
          ContentDisposition: videoContentDisposition(row.name), CacheControl: 'private, max-age=0',
        }));
        try { await s3.send(new DeleteObjectCommand({ Bucket: videoBucket, Key: row.original_key })); }
        catch (error) { console.error('Could not remove incoming video:', id, error.name); }
        db.prepare("UPDATE videos SET status = 'ready', stored_key = ?, bytes = ?, duration = NULL, error = NULL, updated = ? WHERE id = ?").run(storedKey, head.ContentLength ?? row.original_bytes, new Date().toISOString(), id);
        return;
      }
      work = await mkdtemp(resolve(data, 'video-work-'));
      const extension = row.original_key.split('.').pop() || 'video';
      const input = resolve(work, `source.${extension}`);
      const output = resolve(work, 'output.mp4');
      await downloadObject(row.original_key, input);
      const probe = await runProcess(ffprobePath, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', input]);
      if (!probe.stdout.trim()) throw new Error('No video stream');
      let duration = null;
      try {
        const result = await runProcess(ffprobePath, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', input]);
        const parsed = Number.parseFloat(result.stdout.trim());
        if (Number.isFinite(parsed) && parsed > 0) duration = parsed;
      } catch {}
      await runProcess(ffmpegPath, [
        '-hide_banner', '-loglevel', 'error', '-y', '-i', input,
        '-map', '0:v:0', '-map', '0:a?', '-map_metadata', '-1',
        '-vf', "scale='min(1920,iw)':'min(1920,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
        '-c:v', 'libx264', ...(videoThreads ? ['-threads', String(videoThreads)] : []), '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', output,
      ]);
      const size = (await stat(output)).size;
      const storedKey = `videos/${id}.mp4`;
      await s3.send(new PutObjectCommand({
        Bucket: videoBucket, Key: storedKey, Body: createReadStream(output), ContentLength: size,
        ContentType: 'video/mp4', ContentDisposition: videoContentDisposition(row.name), CacheControl: 'private, max-age=0',
      }));
      try { await s3.send(new DeleteObjectCommand({ Bucket: videoBucket, Key: row.original_key })); }
      catch (error) { console.error('Could not remove original video:', id, error.name); }
      db.prepare("UPDATE videos SET status = 'ready', stored_key = ?, bytes = ?, duration = ?, error = NULL, updated = ? WHERE id = ?").run(storedKey, size, duration, new Date().toISOString(), id);
    } catch (error) {
      console.error('Video processing failed:', id, error.code || error.name, (error.stderr || '').slice(-600));
      const message = row.passthrough ? '動画を保存できませんでした。再試行してください。' : '動画を変換できませんでした。形式を確認して再試行してください。';
      db.prepare("UPDATE videos SET status = 'failed', error = ?, updated = ? WHERE id = ?").run(message, new Date().toISOString(), id);
    } finally {
      if (work) await rm(work, { recursive: true, force: true });
    }
  }

  async function pumpVideos() {
    if (videoBusy) return;
    videoBusy = true;
    try {
      while (videoQueue.length) {
        try { await processVideo(videoQueue.shift()); }
        catch (error) { console.error('Video queue failed:', error.name); }
      }
    } finally {
      videoBusy = false;
      if (videoQueue.length) void pumpVideos();
    }
  }

  function enqueueVideo(id) {
    if (!videoQueue.includes(id)) videoQueue.push(id);
    void pumpVideos();
  }

  if (s3) {
    db.prepare("UPDATE videos SET status = 'failed', error = ?, updated = ? WHERE status = 'processing'").run('サーバー再起動により変換が中断されました。再試行してください。', new Date().toISOString());
    for (const row of db.prepare("SELECT id FROM videos WHERE status = 'queued'").all()) enqueueVideo(row.id);
  }
  const server = http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' https: blob:; connect-src 'self' ${publicBase ? publicBase.origin : ''} ${s3 ? new URL(env.R2_ENDPOINT).origin : ''} ${s3 ? `https://${videoBucket}.${new URL(env.R2_ENDPOINT).host}` : ''}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`);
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
            try { info = await sharp(buffer, { limitInputPixels: maxInputPixels, animated: true }).metadata(); }
            catch { throw fail(415, '読み取れる画像を選んでください。'); }
            if (!types[info.format]) throw fail(415, 'PNG・JPEG・WebP・GIF・HEICに対応しています。');
            let id = shortId();
            while (db.prepare('SELECT 1 FROM images WHERE id = ?').get(id)) id = shortId();
            const isHeif = info.format === 'heif';
            const animated = !isHeif && (info.pages || 1) > 1;
            let output = buffer;
            let format = info.format;
            if (!animated) {
              try {
                let source = buffer;
                if (isHeif && info.compression !== 'av1') source = await heifToPng(buffer);
                output = await sharp(source, { limitInputPixels: maxInputPixels }).rotate()
                  .resize(maxDimension, maxDimension, { fit: 'inside', withoutEnlargement: true })
                  .webp({ quality, alphaQuality: 100, smartSubsample: true }).toBuffer();
                format = 'webp';
              } catch (error) {
                console.error('Image conversion failed:', info.format, error.name, error.message?.slice(0, 200));
                throw fail(415, isHeif ? 'HEIC画像を変換できませんでした。heif-convertの設定を確認してください。' : '画像を変換できません。別の画像をお試しください。');
              }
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
        if (path === '/api/videos' && req.method === 'GET') {
          const url = new URL(req.url, origin);
          const offset = Math.max(0, Math.min(1_000_000, Number.parseInt(url.searchParams.get('offset') || '0') || 0));
          const videos = s3 ? db.prepare('SELECT * FROM videos ORDER BY created DESC, id DESC LIMIT 60 OFFSET ?').all(offset).map(publicVideo) : [];
          return json(200, { mode, authMode: auth.mode, maxBytes: s3 ? maxVideoBytes : 0, videos });
        }
        if (path === '/api/videos/presign' && req.method === 'POST') {
          if (!s3) throw fail(501, '動画はR2モードで利用できます。');
          const payload = await body(req, 4 * 1024, 'リクエストが大きすぎます。');
          let input;
          try { input = JSON.parse(payload.toString('utf8')); }
          catch { throw fail(400, 'JSONの形式を確認してください。'); }
          const name = typeof input?.name === 'string' ? input.name.trim() : '';
          if (!name || name.length > 200) throw fail(400, 'ファイル名は1〜200文字で入力してください。');
          const size = Number(input.size);
          if (!Number.isSafeInteger(size) || size <= 0) throw fail(400, 'ファイルサイズを確認できません。');
          if (size > maxVideoBytes) throw fail(413, `動画は${Math.floor(maxVideoBytes / 1024 / 1024)}MBまでです。`);
          const extension = name.includes('.') ? name.split('.').pop().toLowerCase() : '';
          if (!Object.hasOwn(videoTypes, extension)) throw fail(415, 'MP4・MOV・WebM・MKVなどの動画を選んでください。');
          const passthrough = input.skipTranscode === true;
          if (passthrough && !['mp4', 'm4v'].includes(extension)) throw fail(415, '変換済み保存はMP4ファイルを選んでください。');
          const contentType = passthrough ? 'video/mp4' : typeof input.type === 'string' && /^video\//.test(input.type) ? input.type : videoTypes[extension];
          let id = shortId();
          while (db.prepare('SELECT 1 FROM videos WHERE id = ?').get(id)) id = shortId();
          const originalKey = `incoming/${id}.${extension}`;
          const uploadUrl = await getSignedUrl(s3, new PutObjectCommand({ Bucket: videoBucket, Key: originalKey, ContentType: contentType }), { expiresIn: 43200 });
          const now = new Date().toISOString();
          db.prepare('INSERT INTO videos (id, name, status, original_key, original_bytes, content_type, passthrough, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(id, name, 'uploading', originalKey, size, contentType, passthrough ? 1 : 0, now, now);
          return json(201, { id, uploadUrl, contentType, passthrough, expiresIn: 43200 });
        }
        const videoAction = path.match(/^\/api\/videos\/([0-9A-Za-z-]{1,64})\/(complete|retry|download|share)$/);
        if (videoAction) {
          if (!s3) throw fail(501, '動画はR2モードで利用できます。');
          const [, id, action] = videoAction;
          const row = db.prepare('SELECT * FROM videos WHERE id = ?').get(id);
          if (!row) throw fail(404, '動画が見つかりません。');
          if (action === 'download' && ['GET', 'HEAD'].includes(req.method)) {
            if (row.status !== 'ready' || !row.stored_key) throw fail(409, '動画の変換が完了していません。');
            const url = await getSignedUrl(s3, new GetObjectCommand({ Bucket: videoBucket, Key: row.stored_key }), { expiresIn: 300 });
            res.writeHead(302, { Location: url, 'Cache-Control': 'no-store' });
            return res.end();
          }
          if (action === 'complete' && req.method === 'POST') {
            if (row.status === 'ready') return json(200, publicVideo(row));
            if (row.status === 'queued' || row.status === 'processing') return json(202, publicVideo(row));
            if (row.status !== 'uploading') throw fail(409, 'この動画はアップロード待ちではありません。');
            let head;
            try { head = await s3.send(new HeadObjectCommand({ Bucket: videoBucket, Key: row.original_key })); }
            catch { throw fail(409, 'アップロードを確認できませんでした。もう一度お試しください。'); }
            db.prepare("UPDATE videos SET status = 'queued', original_bytes = ?, error = NULL, updated = ? WHERE id = ?").run(head.ContentLength ?? row.original_bytes, new Date().toISOString(), id);
            enqueueVideo(id);
            return json(202, publicVideo(db.prepare('SELECT * FROM videos WHERE id = ?').get(id)));
          }
          if (action === 'retry' && req.method === 'POST') {
            if (row.status !== 'failed') throw fail(409, '再試行できる状態ではありません。');
            if (!row.original_key) throw fail(409, '元の動画が残っていません。');
            try { await s3.send(new HeadObjectCommand({ Bucket: videoBucket, Key: row.original_key })); }
            catch { throw fail(409, '元の動画が見つかりません。削除して再度アップロードしてください。'); }
            db.prepare("UPDATE videos SET status = 'queued', error = NULL, updated = ? WHERE id = ?").run(new Date().toISOString(), id);
            enqueueVideo(id);
            return json(202, publicVideo(db.prepare('SELECT * FROM videos WHERE id = ?').get(id)));
          }
          if (action === 'share' && req.method === 'POST') {
            if (row.status !== 'ready' || !row.stored_key) throw fail(409, '変換が完了してから共有してください。');
            if (row.shared_key) return json(200, publicVideo(row));
            if (mode !== 'r2') throw fail(501, '共有はR2モードで利用できます。');
            const shareKey = `shared-videos/${shortId(20)}.mp4`;
            try {
              await s3.send(new CopyObjectCommand({
                Bucket: env.R2_BUCKET, Key: shareKey, CopySource: `${videoBucket}/${row.stored_key}`,
                MetadataDirective: 'REPLACE', ContentType: 'video/mp4', ContentDisposition: 'inline', CacheControl: 'public, max-age=300',
              }));
            } catch (error) {
              console.error('Could not create shared video copy:', id, error.name);
              throw fail(502, '共有用のコピーを作成できませんでした。もう一度お試しください。');
            }
            db.prepare('UPDATE videos SET shared_key = ?, updated = ? WHERE id = ?').run(shareKey, new Date().toISOString(), id);
            return json(200, publicVideo(db.prepare('SELECT * FROM videos WHERE id = ?').get(id)));
          }
          if (action === 'share' && req.method === 'DELETE') {
            if (row.shared_key) {
              try { await s3.send(new DeleteObjectCommand({ Bucket: env.R2_BUCKET, Key: row.shared_key })); }
              catch (error) {
                console.error('Could not delete shared video copy:', id, error.name);
                throw fail(502, '共有を停止できませんでした。もう一度お試しください。');
              }
              db.prepare('UPDATE videos SET shared_key = NULL, updated = ? WHERE id = ?').run(new Date().toISOString(), id);
            }
            return json(200, publicVideo(db.prepare('SELECT * FROM videos WHERE id = ?').get(id)));
          }
          throw fail(404, '見つかりません。');
        }
        const videoDelete = path.match(/^\/api\/videos\/([0-9A-Za-z-]{1,64})$/);
        if (videoDelete && req.method === 'DELETE') {
          if (!s3) throw fail(501, '動画はR2モードで利用できます。');
          const row = db.prepare('SELECT * FROM videos WHERE id = ?').get(videoDelete[1]);
          if (!row) throw fail(404, '動画が見つかりません。');
          if (row.status === 'processing') throw fail(409, '変換中は削除できません。完了後にもう一度お試しください。');
          if (row.shared_key) {
            try { await s3.send(new DeleteObjectCommand({ Bucket: env.R2_BUCKET, Key: row.shared_key })); }
            catch (error) {
              console.error('Could not delete shared video copy:', row.id, error.name);
              throw fail(502, '共有リンクを停止できませんでした。もう一度お試しください。');
            }
          }
          const queueIndex = videoQueue.indexOf(row.id);
          if (queueIndex !== -1) videoQueue.splice(queueIndex, 1);
          for (const key of [row.original_key, row.stored_key].filter(Boolean)) {
            try { await s3.send(new DeleteObjectCommand({ Bucket: videoBucket, Key: key })); }
            catch (error) { console.error('Could not delete video object:', row.id, error.name); }
          }
          db.prepare('DELETE FROM videos WHERE id = ?').run(row.id);
          return json(200, { ok: true });
        }
        throw fail(404, '見つかりません。');
      }
      if (!['GET', 'HEAD'].includes(req.method)) throw fail(405, 'Method not allowed');
      if (mode === 'local' && /^\/media\/(?:\d{4}-\d{2}-\d{2}\/)?[0-9A-Za-z-]{8,}\.(png|jpg|gif|webp)$/.test(path)) {
        const file = await readFile(resolve(data, 'images', path.slice(7)));
        res.writeHead(200, { 'Content-Type': path.endsWith('.jpg') ? types.jpeg : types[path.split('.').at(-1)], 'Cache-Control': 'public, max-age=31536000, immutable' });
        return res.end(req.method === 'HEAD' ? undefined : file);
      }
      const assets = {
        '/': ['index.html', 'text/html; charset=utf-8'],
        '/videos': ['videos.html', 'text/html; charset=utf-8'],
        '/videos/': ['videos.html', 'text/html; charset=utf-8'],
        '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
        '/videos.js': ['videos.js', 'text/javascript; charset=utf-8'],
        '/style.css': ['style.css', 'text/css; charset=utf-8'],
      };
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
  server.on('close', () => { if (videoChild) videoChild.kill('SIGTERM'); db.close(); s3?.destroy(); });
  return server;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const server = await createApp();
  server.listen(Number(process.env.PORT || 3080), process.env.HOST || '127.0.0.1', () => console.log(`Image Dock listening on ${process.env.APP_ORIGIN || 'http://localhost:3080'}`));
}
