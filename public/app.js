const $ = id => document.getElementById(id);
let images = [], offset = 0, busy = false, timer, renaming = null;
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
function showAuthMessage() { if ($('rename-dialog').open) $('rename-dialog').close(); $('auth-message').hidden = false; $('workspace').hidden = true; $('logout').hidden = true; images = []; $('gallery').replaceChildren(); }
async function load(reset = false) {
  const result = await api(`/api/images?offset=${reset ? 0 : offset}`);
  if (reset) { images = []; offset = 0; }
  images.push(...result.images); offset += result.images.length;
  $('auth-message').hidden = true; $('workspace').hidden = false; $('logout').hidden = result.authMode !== 'access';
  $('mode').textContent = result.mode === 'r2' ? 'img.supurazako.com' : 'ローカル保存';
  $('more').hidden = result.images.length < 60;
  render();
}
async function copy(text) { await navigator.clipboard.writeText(text); notice('コピーしました。貼り付け先でペーストできます。'); }
function action(label, run) { const button = document.createElement('button'); button.textContent = label; button.onclick = () => { try { Promise.resolve(run()).catch(e => notice(e.message, true)); } catch (e) { notice(e.message, true); } }; return button; }
function showRenameError(message) { $('rename-error').textContent = message; $('rename-error').hidden = !message; }
function openRename(image) {
  if ($('rename-dialog').open) return;
  renaming = image;
  $('rename-input').value = image.name;
  showRenameError('');
  $('rename-dialog').showModal();
  $('rename-input').select();
}
function render() {
  const query = $('search').value.toLocaleLowerCase();
  const filtered = images.filter(i => i.name.toLocaleLowerCase().includes(query));
  $('gallery').replaceChildren();
  $('count').textContent = query ? `${filtered.length}件` : `${images.length}枚${$('more').hidden ? '' : ' 読み込み済み'}`;
  $('empty').hidden = filtered.length !== 0;
  $('empty-title').textContent = query ? '画像が見つかりません' : '最初の1枚を追加しましょう';
  $('empty-description').textContent = query ? '別のファイル名で検索してみてください。検索対象は読み込み済みの画像です。' : '画像を貼り付けると、ここに並びます。';
  for (const image of filtered) {
    const card = document.createElement('article'); card.className = 'card';
    const link = document.createElement('a'); link.className = 'thumbnail'; link.href = image.url; link.target = '_blank'; link.rel = 'noopener noreferrer';
    const img = document.createElement('img'); img.src = image.url; img.alt = image.name; img.loading = 'lazy'; link.append(img);
    const details = document.createElement('div'); details.className = 'details';
    const name = document.createElement('button'); name.type = 'button'; name.className = 'filename'; name.textContent = image.name; name.title = 'クリックして名前を変更'; name.setAttribute('aria-label', `${image.name}の名前を変更`); name.onclick = () => openRename(image);
    const meta = document.createElement('p'); meta.className = 'meta';
    const saved = image.original_bytes > image.bytes ? ` · ${Math.round((1 - image.bytes / image.original_bytes) * 100)}%削減` : '';
    meta.textContent = `${new Date(image.created).toLocaleDateString('ja-JP')} · ${(image.bytes / 1024).toFixed(1)} KB${saved}`;
    meta.title = `元画像 ${(image.original_bytes / 1024).toFixed(1)} KB ／ 配信 ${(image.bytes / 1024).toFixed(1)} KB`;
    const actions = document.createElement('div'); actions.className = 'actions';
    const menu = document.createElement('details'); menu.className = 'copy-menu';
    const summary = document.createElement('summary'); summary.textContent = '•••'; summary.setAttribute('aria-label', `${image.name}の操作`);
    const panel = document.createElement('div'); panel.className = 'copy-menu-panel';
    menu.append(summary, panel);
    panel.append(action('名前を変更', () => { menu.open = false; openRename(image); }), action('Markdownをコピー', () => { menu.open = false; return copy(`![](${image.url})`); }), action('画像をコピー（PNG）', async () => {
      menu.open = false;
      if (!window.ClipboardItem) throw new Error('このブラウザは画像コピーに対応していません。URLをコピーしてください。');
      // Begin clipboard write in the click gesture; PNG conversion also supports JPEG/WebP/GIF.
      const blob = (async () => {
        const response = await fetch(image.url);
        if (!response.ok) throw new Error('画像を取得できません。');
        const bitmap = await createImageBitmap(await response.blob());
        try { const canvas = document.createElement('canvas'); canvas.width = bitmap.width; canvas.height = bitmap.height; canvas.getContext('2d').drawImage(bitmap, 0, 0); return await new Promise((resolve, reject) => canvas.toBlob(b => b ? resolve(b) : reject(new Error('画像を変換できません。')), 'image/png')); }
        finally { bitmap.close(); }
      })();
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]); notice('画像をコピーしました（アニメーションは静止画になります）。');
    }));
    actions.append(action('リンクをコピー', () => copy(image.url)), menu);
    details.append(name, meta, actions); card.append(link, details); $('gallery').append(card);
  }
}
async function upload(files) {
  if (busy) return notice('アップロード完了後にもう一度お試しください。');
  const list = [...files]; if (!list.length) return;
  busy = true; $('dropzone').classList.add('uploading'); $('dropzone').setAttribute('aria-busy', 'true'); $('add-files').disabled = true; let success = 0;
  try {
    for (const file of list) {
      if (file.size > 20 * 1024 * 1024) { notice(`${file.name}: 上限20MBを超えています。`, true); continue; }
      notice(`アップロード中… ${success + 1} / ${list.length}`);
      try { const image = await api('/api/images', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(file.name || 'clipboard.png') }, body: file }); images.unshift(image); offset++; success++; render(); }
      catch (e) { notice(e.message, true); return; }
    }
    if (success) notice(`${success}枚アップロードしました。URLまたはMarkdownをコピーできます。`);
  } finally { busy = false; $('files').value = ''; $('dropzone').classList.remove('uploading'); $('dropzone').setAttribute('aria-busy', 'false'); $('add-files').disabled = false; }
}
$('paste-hint').textContent = /Mac|iPhone|iPad/.test(navigator.userAgent) ? '⌘V' : 'Ctrl+V';
$('add-files').onclick = () => $('files').click();
$('dropzone').onclick = () => { if (!busy) $('files').click(); };
window.addEventListener('click', e => { for (const menu of document.querySelectorAll('.copy-menu[open]')) if (!menu.contains(e.target)) menu.open = false; });
window.addEventListener('keydown', e => { if (e.key === 'Escape') for (const menu of document.querySelectorAll('.copy-menu[open]')) { menu.open = false; menu.querySelector('summary').focus(); } });
$('dropzone').onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('files').click(); } };
$('files').onchange = e => upload(e.target.files);
for (const event of ['dragenter', 'dragover']) $('dropzone').addEventListener(event, e => { e.preventDefault(); $('dropzone').classList.add('drag'); });
$('dropzone').ondragleave = () => $('dropzone').classList.remove('drag');
$('dropzone').ondrop = e => { e.preventDefault(); $('dropzone').classList.remove('drag'); upload(e.dataTransfer.files); };
window.addEventListener('dragover', e => e.preventDefault()); window.addEventListener('drop', e => e.preventDefault());
window.addEventListener('paste', e => { if ($('workspace').hidden || !e.clipboardData.files.length) return; e.preventDefault(); upload(e.clipboardData.files); });
$('search').oninput = render;
$('more').onclick = () => load().catch(e => notice(e.message, true));
$('rename-cancel').onclick = () => $('rename-dialog').close();
$('rename-dialog').addEventListener('close', () => { renaming = null; });
$('rename-input').oninput = () => { if (!$('rename-error').hidden) showRenameError(''); };
$('rename-form').addEventListener('submit', async e => {
  e.preventDefault();
  if (!renaming) return;
  const name = $('rename-input').value.trim();
  if (!name) return showRenameError('画像名を入力してください。');
  $('rename-save').disabled = true;
  try {
    const updated = await api(`/api/images/${encodeURIComponent(renaming.id)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) });
    const index = images.findIndex(image => image.id === updated.id);
    if (index !== -1) images[index] = updated;
    $('rename-dialog').close();
    render();
    notice('画像名を変更しました。URLは変わりません。');
  } catch (error) {
    showRenameError(error.message);
  } finally {
    $('rename-save').disabled = false;
  }
});
load(true).catch(e => notice(e.message, true));
