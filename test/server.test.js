import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import sharp from 'sharp';
import { generateKeyPair, exportJWK, createLocalJWKSet, SignJWT } from 'jose';
import { createApp } from '../server.js';
import { createAuth } from '../auth.js';

const origin = 'https://upload.example.com';
const issuer = 'https://image-dock-test.cloudflareaccess.com';
const config = { APP_ORIGIN: origin, CF_ACCESS_TEAM_DOMAIN: issuer, CF_ACCESS_AUD: 'test-app' };
const pair = await generateKeyPair('RS256');
const jwk = await exportJWK(pair.publicKey);
const accessKeySet = createLocalJWKSet({ keys: [{ ...jwk, kid: 'test' }] });
const now = Math.floor(Date.now() / 1000);
const heifPluginDir = [process.env.LIBHEIF_PLUGIN_PATH, join(homedir(), '.local/lib/libheif/plugins')].filter(Boolean).find(dir => existsSync(join(dir, 'libheif-ffmpegdec.so')));
const heifConvertEnv = { ...process.env, ...(heifPluginDir ? { LIBHEIF_PLUGIN_PATH: heifPluginDir } : {}) };
const heifConverter = [process.env.HEIF_CONVERT_PATH, 'heif-convert', join(homedir(), '.local/bin/heif-convert')].filter(Boolean).find(command => spawnSync(command, ['--list-decoders'], { env: heifConvertEnv, encoding: 'utf8' }).stdout?.includes('ffmpeg'));
const sign = (overrides = {}, key = pair.privateKey) => new SignJWT({ iss: issuer, aud: 'test-app', sub: 'user-id', iat: now, exp: now + 3600, ...overrides }).setProtectedHeader({ alg: 'RS256', kid: 'test' }).sign(key);

test('Access protects UI, API and local media; uploads and library persist', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'image-dock-'));
  const env = { ...config, DATA_DIR: directory };
  let server;
  const start = async () => { server = await createApp(env, { accessKeySet }); await new Promise(r => server.listen(0, '127.0.0.1', r)); return `http://127.0.0.1:${server.address().port}`; };
  const stop = () => new Promise(r => server.close(r));
  const token = await sign();
  const headers = { origin, 'cf-access-jwt-assertion': token, 'x-file-name': encodeURIComponent('日本語.png') };
  try {
    let base = await start();
    for (const path of ['/', '/videos', '/app.js', '/videos.js', '/api/images', '/api/videos', '/media/2026-01-01/00000000-0000-0000-0000-000000000000.webp']) assert.equal((await fetch(`${base}${path}`)).status, 401);
    assert.equal((await fetch(base, { headers })).status, 200);
    assert.equal((await fetch(`${base}/videos`, { headers })).status, 200);
    assert.equal((await fetch(`${base}/videos.js`, { headers })).status, 200);
    assert.equal((await fetch(`${base}/api/login`, { method: 'POST', headers, body: '{}' })).status, 404);
    const videoList = await (await fetch(`${base}/api/videos`, { headers })).json();
    assert.equal(videoList.mode, 'local'); assert.equal(videoList.authMode, 'access'); assert.deepEqual(videoList.videos, []); assert.equal(videoList.maxBytes, 0);
    assert.equal((await fetch(`${base}/api/videos/presign`, { method: 'POST', headers, body: JSON.stringify({ name: 'test.mp4', size: 1024, type: 'video/mp4' }) })).status, 501);
    assert.equal((await fetch(`${base}/api/images`, { method: 'POST', headers: { ...headers, origin: 'https://evil.example' }, body: 'x' })).status, 403);
    assert.equal((await fetch(`${base}/api/images`, { method: 'POST', headers, body: '<svg></svg>' })).status, 415);
    const png = await sharp({ create: { width: 3000, height: 100, channels: 4, background: { r: 22, g: 132, b: 107, alpha: 0.5 } } }).png().toBuffer();
    const upload = await fetch(`${base}/api/images`, { method: 'POST', headers, body: png });
    assert.equal(upload.status, 201);
    const image = await upload.json(); assert.equal(image.name, '日本語.png');
    assert.match(new URL(image.url).pathname, /^\/media\/[0-9A-Za-z]{8}\.webp$/);
    const rename = await fetch(`${base}/api/images/${image.id}`, { method: 'PATCH', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ name: '  変更後 日本語.png  ' }) });
    assert.equal(rename.status, 200);
    const renamed = await rename.json();
    assert.equal(renamed.id, image.id); assert.equal(renamed.name, '変更後 日本語.png'); assert.equal(renamed.url, image.url);
    assert.equal((await fetch(`${base}/api/images/${image.id}`, { method: 'PATCH', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ name: renamed.name }) })).status, 200);
    assert.equal((await fetch(`${base}/api/images/${image.id}`, { method: 'PATCH', headers: { ...headers, origin: 'https://evil.example', 'content-type': 'application/json' }, body: '{"name":"x"}' })).status, 403);
    assert.equal((await fetch(`${base}/api/images/${image.id}`, { method: 'PATCH', headers: { ...headers, 'content-type': 'application/json' }, body: '{"name":"   "}' })).status, 400);
    assert.equal((await fetch(`${base}/api/images/${image.id}`, { method: 'PATCH', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'a'.repeat(201) }) })).status, 400);
    assert.equal((await fetch(`${base}/api/images/${image.id}`, { method: 'PATCH', headers: { ...headers, 'content-type': 'application/json' }, body: 'not json' })).status, 400);
    assert.equal((await fetch(`${base}/api/images/NotAnImage`, { method: 'PATCH', headers: { ...headers, 'content-type': 'application/json' }, body: '{"name":"x"}' })).status, 404);
    const media = await fetch(`${base}${new URL(image.url).pathname}`, { headers });
    assert.equal(media.headers.get('content-type'), 'image/webp');
    const converted = await sharp(Buffer.from(await media.arrayBuffer())).metadata();
    assert.equal(converted.width, 2560); assert.equal(converted.hasAlpha, true); assert.equal(converted.exif, undefined); assert.ok(image.bytes < png.length);
    assert.equal(image.original_bytes, png.length);
    const originalPath = new URL(image.url).pathname.replace('/media/', '').replace('.webp', '.png');
    assert.deepEqual(await readFile(join(directory, 'originals', image.created.slice(0, 10), originalPath)), png);
    assert.equal((await (await fetch(`${base}/api/images`, { headers })).json()).images.length, 1);
    await stop(); base = await start();
    const result = await (await fetch(`${base}/api/images`, { headers })).json();
    assert.equal(result.images[0].id, image.id); assert.equal(result.images[0].name, '変更後 日本語.png'); assert.equal(result.authMode, 'access');
  } finally { if (server?.listening) await stop(); await rm(directory, { recursive: true, force: true }); }
});

test('JWT verification rejects invalid signatures, issuer, audience, expiry, not-before and missing expiry', async () => {
  const auth = createAuth(config, accessKeySet);
  const verify = token => auth.verify({ headers: { 'cf-access-jwt-assertion': token } });
  await verify(await sign());
  const forgedKey = await generateKeyPair('RS256');
  for (const token of ['forged', await sign({}, forgedKey.privateKey), await sign({ iss: 'https://evil.example' }), await sign({ aud: 'other-app' }), await sign({ exp: now - 60 }), await sign({ nbf: now + 3600 }), await sign({ exp: undefined })]) {
    await assert.rejects(verify(token));
  }
  await assert.rejects(auth.verify({ headers: { 'cf-access-authenticated-user-email': 'owner@example.com', cookie: 'session=old-password-session' } }));
});

test('Access is default and fails closed with missing configuration', () => {
  assert.throws(() => createAuth({}), /requires CF_ACCESS/);
  assert.throws(() => createAuth({ ...config, CF_ACCESS_TEAM_DOMAIN: 'https://evil.example' }), /TEAM_DOMAIN/);
  assert.throws(() => createAuth({ ...config, APP_ORIGIN: 'http://localhost:3080' }), /HTTPS/);
  assert.throws(() => createAuth({ AUTH_MODE: 'invalid' }), /Invalid/);
});

test('explicit local development requires loopback origin, host and client', async () => {
  assert.throws(() => createAuth({ AUTH_MODE: 'local', APP_ORIGIN: origin }), /loopback/);
  assert.throws(() => createAuth({ AUTH_MODE: 'local', HOST: '0.0.0.0' }), /loopback/);
  const auth = createAuth({ AUTH_MODE: 'local' });
  await auth.verify({ headers: { host: 'localhost:3080' }, socket: { remoteAddress: '127.0.0.1' } });
  await assert.rejects(auth.verify({ headers: { host: 'upload.example.com' }, socket: { remoteAddress: '127.0.0.1' } }));
  await assert.rejects(auth.verify({ headers: { host: 'localhost:3080' }, socket: { remoteAddress: '192.168.1.2' } }));
});

test('R2 image and video origins are permitted by CSP', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'image-dock-csp-'));
  const server = await createApp({ ...config, DATA_DIR: directory, STORAGE_MODE: 'r2', R2_ENDPOINT: 'https://test.r2.cloudflarestorage.com', R2_BUCKET: 'test', R2_VIDEO_BUCKET: 'test-videos', R2_ACCESS_KEY_ID: 'test', R2_SECRET_ACCESS_KEY: 'test', PUBLIC_BASE_URL: 'https://img.supurazako.com' }, { accessKeySet });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/`, { headers: { 'cf-access-jwt-assertion': await sign() } });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-security-policy'), /connect-src 'self' https:\/\/img\.supurazako\.com https:\/\/test\.r2\.cloudflarestorage\.com https:\/\/test-videos\.test\.r2\.cloudflarestorage\.com;/);
  } finally { await new Promise(r => server.close(r)); await rm(directory, { recursive: true, force: true }); }
});

test('video presigning validates input and records an upload', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'image-dock-video-'));
  const server = await createApp({ ...config, DATA_DIR: directory, STORAGE_MODE: 'r2', R2_ENDPOINT: 'https://test.r2.cloudflarestorage.com', R2_BUCKET: 'test', R2_VIDEO_BUCKET: 'test-videos', R2_ACCESS_KEY_ID: 'test', R2_SECRET_ACCESS_KEY: 'test', PUBLIC_BASE_URL: 'https://img.supurazako.com' }, { accessKeySet });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { origin, 'cf-access-jwt-assertion': await sign(), 'content-type': 'application/json' };
  try {
    const rejected = await fetch(`${base}/api/videos/presign`, { method: 'POST', headers, body: JSON.stringify({ name: 'notes.txt', size: 10, type: 'text/plain' }) });
    assert.equal(rejected.status, 415);
    const oversized = await fetch(`${base}/api/videos/presign`, { method: 'POST', headers, body: JSON.stringify({ name: 'large.mp4', size: 6 * 1024 ** 3, type: 'video/mp4' }) });
    assert.equal(oversized.status, 413);
    const response = await fetch(`${base}/api/videos/presign`, { method: 'POST', headers, body: JSON.stringify({ name: 'clip.mp4', size: 1024, type: 'video/mp4' }) });
    assert.equal(response.status, 201);
    const upload = await response.json();
    assert.match(upload.uploadUrl, /X-Amz-Signature=/);
    assert.equal(upload.contentType, 'video/mp4'); assert.equal(upload.expiresIn, 43200); assert.equal(upload.passthrough, false);
    const passthrough = await fetch(`${base}/api/videos/presign`, { method: 'POST', headers, body: JSON.stringify({ name: 'already.mp4', size: 2048, type: 'video/mp4', skipTranscode: true }) });
    assert.equal(passthrough.status, 201);
    const passthroughUpload = await passthrough.json();
    assert.equal(passthroughUpload.passthrough, true);
    assert.equal((await fetch(`${base}/api/videos/presign`, { method: 'POST', headers, body: JSON.stringify({ name: 'already.mov', size: 2048, type: 'video/quicktime', skipTranscode: true }) })).status, 415);
    const list = await (await fetch(`${base}/api/videos`, { headers })).json();
    assert.equal(list.videos.length, 2); assert.equal(list.videos.find(video => video.name === 'clip.mp4')?.status, 'uploading'); assert.equal(list.videos.find(video => video.name === 'already.mp4')?.passthrough, true); assert.equal(list.maxBytes, 5 * 1024 ** 3);
    assert.equal((await fetch(`${base}/api/videos/${upload.id}/share`, { method: 'POST', headers, body: '{}' })).status, 409);
  } finally { await new Promise(r => server.close(r)); await rm(directory, { recursive: true, force: true }); }
});

test('HEIC uploads are converted to WebP and the original HEIC is kept', { skip: !heifConverter && 'heif-convert with ffmpeg decoder is not installed' }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'image-dock-heic-'));
  const server = await createApp({ ...config, DATA_DIR: directory, HEIF_CONVERT_PATH: heifConverter, HEIF_DECODER: 'ffmpeg', LIBHEIF_PLUGIN_PATH: heifPluginDir }, { accessKeySet });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { origin, 'cf-access-jwt-assertion': await sign(), 'x-file-name': encodeURIComponent('IMG_0001.HEIC') };
  try {
    const heic = await readFile(new URL('./fixtures/photo.heic', import.meta.url));
    const upload = await fetch(`${base}/api/images`, { method: 'POST', headers, body: heic });
    assert.equal(upload.status, 201);
    const image = await upload.json();
    assert.equal(image.name, 'IMG_0001.HEIC'); assert.equal(image.original_bytes, heic.length);
    assert.match(new URL(image.url).pathname, /\.webp$/);
    const media = await fetch(`${base}${new URL(image.url).pathname}`, { headers });
    assert.equal(media.headers.get('content-type'), 'image/webp');
    const converted = await sharp(Buffer.from(await media.arrayBuffer())).metadata();
    assert.equal(converted.format, 'webp'); assert.equal(converted.width, 64); assert.equal(converted.height, 48);
    assert.deepEqual(await readFile(join(directory, 'originals', image.created.slice(0, 10), `${image.id}.heif`)), heic);
  } finally { await new Promise(r => server.close(r)); await rm(directory, { recursive: true, force: true }); }
});
