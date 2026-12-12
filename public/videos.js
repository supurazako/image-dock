const $ = id => document.getElementById(id);
let videos = [], offset = 0, busy = false, timer, pollTimer, maxBytes = 0;
function notice(message, error = false) { clearTimeout(timer); $('status').textContent = message; $('status').classList.toggle('error', error); if (!error) timer = setTimeout(() => $('status').textContent = '', 4500); }
async function api(path, options) {
  const response = await fetch(path, options);
  if (response.redirected || !response.headers.get('content-type')?.includes('application/json')) { showAuthMessage(); throw new Error('Cloudflare Accessで再認証してください。'); }
  const value = await response.json();
  if (!response.ok) {
    if (response.status === 401) showAuthMessage();
    throw new Error(value.error || '処理に失敗しました。');
  }
  return value;
}
function showAuthMessage() { clearTimeout(pollTimer); $('auth-message').hidden = false; $('workspace').hidden = true; $('logout').hidden = true; videos = []; $('video-list').replaceChildren(); }
function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes, unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}
function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  const total = Math.round(seconds);
  const hours = Math.floor(total / 3600), minutes = Math.floor((total % 3600) / 60), rest = total % 60;
  return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}` : `${minutes}:${String(rest).padStart(2, '0')}`;
}
function statusLabel(status) {
  if (status === 'uploading') return 'アップロード待ち';
  if (status === 'queued') return '変換待ち';
  if (status === 'processing') return '変換中…';
  if (status === 'failed') return '変換に失敗';
  return '';
}
async function load(reset = false) {
  const result = await api(`/api/videos?offset=${reset ? 0 : offset}`);
  if (reset) { videos = []; offset = 0; }
  videos.push(...result.videos); offset += result.videos.length;
  maxBytes = result.maxBytes || maxBytes;
  $('auth-message').hidden = true; $('workspace').hidden = false; $('logout').hidden = result.authMode !== 'access';
  $('mode').textContent = result.mode === 'r2' ? 'R2・非公開' : 'ローカル保存';
  $('limit').textContent = `MP4・MOV・WebMなど · 最大${formatBytes(maxBytes || 2 * 1024 * 1024 * 1024)}`;
  const r2 = result.mode === 'r2';
  $('add-files').hidden = !r2; $('dropzone').hidden = !r2; $('video-note').hidden = !r2; $('video-option').hidden = !r2; $('local-note').hidden = r2;
  $('more').hidden = result.videos.length < 60;
  render();
  schedulePoll();
}
function action(label, run) {
  const button = document.createElement('button');
  button.type = 'button'; button.className = 'video-action'; button.textContent = label;
  button.onclick = () => { try { Promise.resolve(run()).catch(e => notice(e.message, true)); } catch (e) { notice(e.message, true); } };
  return button;
}
function render() {
  $('video-list').replaceChildren();
  $('count').textContent = videos.length ? `${videos.length}本${$('more').hidden ? '' : ' 読み込み済み'}` : '';
  $('empty').hidden = videos.length !== 0;
  for (const video of videos) {
    const row = document.createElement('article'); row.className = 'video-row';
    const poster = document.createElement('div'); poster.className = 'video-poster'; poster.innerHTML = '<svg class="icon" aria-hidden="true"><use href="#icon-video"/></svg>';
    const info = document.createElement('div'); info.className = 'video-info';
    const name = document.createElement('p'); name.className = 'video-name'; name.textContent = video.name; name.title = video.name;
    const meta = document.createElement('p'); meta.className = 'video-meta';
    const date = new Date(video.created).toLocaleDateString('ja-JP');
    const label = video.passthrough && (video.status === 'queued' || video.status === 'processing') ? '保存中…' : video.passthrough && video.status === 'failed' ? '保存に失敗' : statusLabel(video.status);
    const detail = video.status === 'ready'
      ? [formatBytes(video.bytes), formatDuration(video.duration), video.passthrough ? '変換なし' : ''].filter(Boolean).join(' · ')
      : label;
    meta.textContent = `${date} · ${detail}`;
    if (video.status === 'processing') meta.classList.add('processing');
    info.append(name, meta);
    if (video.status === 'failed' && video.error) {
      const error = document.createElement('p'); error.className = 'video-error'; error.textContent = video.error; info.append(error);
    }
    const actions = document.createElement('div'); actions.className = 'video-actions';
    if (video.status === 'ready') {
      const download = document.createElement('a'); download.className = 'video-action video-download'; download.href = `/api/videos/${encodeURIComponent(video.id)}/download`; download.textContent = 'ダウンロード'; actions.append(download);
    }
    if (video.status === 'failed') {
      actions.append(action('再試行', async () => {
        await api(`/api/videos/${encodeURIComponent(video.id)}/retry`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        await load(true); notice('再変換を開始しました。');
      }));
    }
    if (video.status === 'uploading') {
      actions.append(action('変換を開始', async () => {
        await api(`/api/videos/${encodeURIComponent(video.id)}/complete`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        await load(true); notice('変換を開始しました。');
      }));
    }
    if (video.status !== 'processing') {
      actions.append(action('削除', async () => {
        if (!confirm(`${video.name}を削除しますか？\n保存済みの動画ファイルも削除されます。`)) return;
        await api(`/api/videos/${encodeURIComponent(video.id)}`, { method: 'DELETE' });
        videos = videos.filter(item => item.id !== video.id);
        render(); notice('動画を削除しました。');
      }));
    }
    row.append(poster, info, actions);
    $('video-list').append(row);
  }
}
function schedulePoll() {
  clearTimeout(pollTimer);
  if (!videos.some(video => video.status === 'queued' || video.status === 'processing')) return;
  pollTimer = setTimeout(() => { if (!busy) load(true).catch(e => notice(e.message, true)); }, 3000);
}
function putFile(url, file, contentType, onProgress) {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open('PUT', url);
    request.setRequestHeader('Content-Type', contentType);
    request.upload.onprogress = event => { if (event.lengthComputable) onProgress(Math.round(event.loaded / event.total * 100)); };
    request.onload = () => request.status >= 200 && request.status < 300 ? resolve() : reject(new Error(`R2へのアップロードに失敗しました（${request.status}）。`));
    request.onerror = () => reject(new Error('R2へのアップロードに失敗しました。通信を確認してください。'));
    request.send(file);
  });
}
async function upload(files) {
  if (busy) return notice('アップロード完了後にもう一度お試しください。');
  if (!maxBytes) return notice('動画はR2モードで利用できます。', true);
  const list = [...files]; if (!list.length) return;
  const passthrough = $('passthrough').checked;
  busy = true; $('dropzone').classList.add('uploading'); $('dropzone').setAttribute('aria-busy', 'true'); $('add-files').disabled = true; let success = 0;
  try {
    for (const file of list) {
      if (file.size > maxBytes) { notice(`${file.name}: 上限${formatBytes(maxBytes)}を超えています。`, true); continue; }
      if (passthrough && !/\.(mp4|m4v)$/i.test(file.name)) { notice(`${file.name}: 変換済み保存はMP4のみ対応しています。`, true); continue; }
      let preset;
      try {
        notice(`アップロード中… ${file.name}`);
        preset = await api('/api/videos/presign', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: file.name, size: file.size, type: file.type, skipTranscode: passthrough }) });
        await putFile(preset.uploadUrl, file, preset.contentType, percent => notice(`アップロード中… ${percent}%`));
      } catch (error) {
        if (preset) await api(`/api/videos/${encodeURIComponent(preset.id)}`, { method: 'DELETE' }).catch(() => {});
        await load(true).catch(() => {});
        notice(error.message, true);
        return;
      }
      try {
        await api(`/api/videos/${encodeURIComponent(preset.id)}/complete`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        success++;
        await load(true);
      } catch (error) {
        await load(true).catch(() => {});
        notice(error.message, true);
        return;
      }
    }
    if (success) notice(`${success}本をアップロードしました。変換が終わるまでお待ちください。`);
  } finally {
    busy = false; $('files').value = ''; $('dropzone').classList.remove('uploading'); $('dropzone').setAttribute('aria-busy', 'false'); $('add-files').disabled = false;
    schedulePoll();
  }
}
$('add-files').onclick = () => $('files').click();
$('dropzone').onclick = () => { if (!busy) $('files').click(); };
$('dropzone').onkeydown = event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); $('files').click(); } };
$('files').onchange = event => upload(event.target.files);
for (const event of ['dragenter', 'dragover']) $('dropzone').addEventListener(event, event => { event.preventDefault(); $('dropzone').classList.add('drag'); });
$('dropzone').ondragleave = () => $('dropzone').classList.remove('drag');
$('dropzone').ondrop = event => { event.preventDefault(); $('dropzone').classList.remove('drag'); upload(event.dataTransfer.files); };
window.addEventListener('dragover', event => event.preventDefault());
window.addEventListener('drop', event => event.preventDefault());
$('more').onclick = () => load().catch(e => notice(e.message, true));
load(true).catch(e => notice(e.message, true));
