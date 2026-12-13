{
'use strict';
const API = 'https://www.googleapis.com/youtube/v3/';
const KEY = 'myfeed.v1';
const CACHE_TTL = 15 * 60 * 1000;
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const uid = () => Math.random().toString(36).slice(2, 10);

/* ---------- state ---------- */
const defaults = () => ({ apiKey: '', hideShorts: true, current: null, themes: [] });
let S;
function load() {
  try { S = Object.assign(defaults(), JSON.parse(localStorage.getItem(KEY)) || {}); }
  catch { S = defaults(); }
  S.themes.forEach(t => { t.channels ||= []; t.xLinks ||= []; t.igLinks ||= []; });
}
function save() { try { localStorage.setItem(KEY, JSON.stringify(S)); } catch {} }
const cacheKey = id => 'myfeed.cache.' + id;
function getCache(id) { try { return JSON.parse(localStorage.getItem(cacheKey(id))); } catch { return null; } }
function setCache(id, v) { try { localStorage.setItem(cacheKey(id), JSON.stringify(v)); } catch {} }
function dropCache(id) { try { localStorage.removeItem(cacheKey(id)); } catch {} }
const theme = () => S.themes.find(t => t.id === S.current) || S.themes[0];

let toastT;
function toast(msg) {
  const el = $('#toast'); el.textContent = msg; el.hidden = false;
  clearTimeout(toastT); toastT = setTimeout(() => el.hidden = true, 2600);
}

/* ---------- YouTube API ---------- */
async function yt(path, params) {
  const q = new URLSearchParams({ ...params, key: S.apiKey });
  const r = await fetch(API + path + '?' + q);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const reason = j?.error?.errors?.[0]?.reason || '';
    if (reason === 'quotaExceeded') throw new Error('今日のYouTube APIの利用上限に達しました。明日になると戻ります。');
    if (r.status === 400 || r.status === 403) throw new Error('APIキーが正しくないか、使えない設定になっています。設定を確認してね。(' + (reason || r.status) + ')');
    throw new Error('YouTubeから取得できませんでした (' + r.status + ')');
  }
  return j;
}

async function resolveChannel(input) {
  input = input.trim();
  let m, params = { part: 'snippet,contentDetails' };
  if ((m = input.match(/(UC[\w-]{22})/))) params.id = m[1];
  else if ((m = input.match(/@([\w.\-·　-鿿가-힯]+)/))) params.forHandle = '@' + m[1];
  else if (/^[\w.\-]+$/.test(input)) params.forHandle = '@' + input;
  else throw new Error('チャンネルのURLか「@ハンドル名」を入れてね');
  const j = await yt('channels', params);
  const c = j.items?.[0];
  if (!c) throw new Error('チャンネルが見つかりませんでした');
  return {
    id: c.id,
    title: c.snippet.title,
    thumb: c.snippet.thumbnails?.default?.url || '',
    uploads: c.contentDetails.relatedPlaylists.uploads
  };
}

const isoDur = s => {
  const m = String(s || '').match(/P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
  if (!m) return 0;
  return (+m[1] || 0) * 86400 + (+m[2] || 0) * 3600 + (+m[3] || 0) * 60 + (+m[4] || 0);
};
const fmtDur = n => {
  const h = Math.floor(n / 3600), m = Math.floor(n % 3600 / 60), s = n % 60;
  return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0');
};
function ago(iso) {
  const d = (Date.now() - new Date(iso)) / 1000;
  if (d < 3600) return Math.max(1, Math.floor(d / 60)) + '分前';
  if (d < 86400) return Math.floor(d / 3600) + '時間前';
  if (d < 86400 * 30) return Math.floor(d / 86400) + '日前';
  if (d < 86400 * 365) return Math.floor(d / 86400 / 30) + 'か月前';
  return Math.floor(d / 86400 / 365) + '年前';
}

async function fetchTheme(t) {
  const lists = await Promise.allSettled(t.channels.map(c =>
    yt('playlistItems', { part: 'snippet', playlistId: c.uploads, maxResults: 15 })));
  const failed = lists.filter(r => r.status === 'rejected');
  if (failed.length && failed.length === lists.length) throw failed[0].reason;
  const ids = [];
  lists.forEach(r => r.status === 'fulfilled' && r.value.items?.forEach(i => {
    const id = i.snippet?.resourceId?.videoId;
    if (id && !ids.includes(id)) ids.push(id);
  }));
  const vids = [];
  for (let i = 0; i < ids.length; i += 50) {
    const j = await yt('videos', { part: 'snippet,contentDetails,status,liveStreamingDetails', id: ids.slice(i, i + 50).join(',') });
    j.items?.forEach(v => {
      if (v.status?.privacyStatus === 'private') return;
      const live = v.snippet.liveBroadcastContent;
      vids.push({
        id: v.id,
        title: v.snippet.title,
        ch: v.snippet.channelTitle,
        at: v.liveStreamingDetails?.actualStartTime || v.snippet.publishedAt,
        sched: live === 'upcoming' ? v.liveStreamingDetails?.scheduledStartTime : null,
        live: live === 'live',
        dur: isoDur(v.contentDetails?.duration),
        thumb: v.snippet.thumbnails?.medium?.url || v.snippet.thumbnails?.default?.url || '',
        embed: v.status?.embeddable !== false
      });
    });
  }
  vids.sort((a, b) => new Date(b.at) - new Date(a.at));
  return { at: Date.now(), items: vids, partial: failed.length };
}

/* ---------- render: tabs & feed ---------- */
let loading = false, shown = 20;
function renderTabs() {
  const tabs = $('#tabs');
  tabs.hidden = !S.themes.length;
  tabs.innerHTML = S.themes.map(t =>
    `<button role="tab" data-id="${esc(t.id)}" aria-selected="${t.id === theme()?.id}">${esc(t.name || '無題')}</button>`).join('');
  tabs.querySelector('[aria-selected=true]')?.scrollIntoView({ inline: 'center', block: 'nearest' });
}

function linksHtml(t) {
  const x = t.xLinks.map(l => `<a href="${esc(l.url)}" target="_blank" rel="noopener"><span class="dot"></span>X: ${esc(l.name)}</a>`);
  const ig = t.igLinks.map(l => `<a class="ig" href="${esc(l.url)}" target="_blank" rel="noopener"><span class="dot"></span>${esc(l.name)}</a>`);
  const all = x.concat(ig);
  return all.length ? `<div class="links">${all.join('')}</div>` : '';
}

function videoHtml(v) {
  const badge = v.live ? '<span class="dur live">ライブ中</span>'
    : v.sched ? '<span class="dur live">予定</span>'
    : v.dur ? `<span class="dur">${fmtDur(v.dur)}</span>` : '';
  const when = v.sched ? new Date(v.sched).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) + ' 開始予定' : ago(v.at);
  return `<button class="v" data-v="${esc(v.id)}">
    <div class="th">${v.thumb ? `<img loading="lazy" src="${esc(v.thumb)}" alt="">` : ''}${badge}</div>
    <h3>${esc(v.title)}</h3><p>${esc(v.ch)} ・ ${esc(when)}</p></button>`;
}

function visible(items) {
  return items.filter(v => !(S.hideShorts && !v.live && !v.sched && v.dur > 0 && v.dur <= 180));
}

function render(err) {
  renderTabs();
  const main = $('#main');
  if (!S.themes.length) {
    main.innerHTML = `<div class="empty"><h2>自分だけのフィードを作ろう</h2>
      <p>テーマ（タブ）を作って、YouTubeチャンネルやXのリスト、インスタのアカウントを登録すると、ここにはそれだけが並びます。おすすめは出てきません。</p>
      <button class="btn" data-act="settings">はじめる</button></div>`;
    return;
  }
  const t = theme();
  let html = linksHtml(t);
  if (err) html += `<div class="err">${esc(err)}</div>`;
  if (!t.channels.length) {
    html += `<div class="empty"><p>このテーマにはまだYouTubeチャンネルが登録されていません。</p>
      <button class="btn ghost" data-act="settings">チャンネルを追加</button></div>`;
  } else if (!S.apiKey) {
    html += `<div class="empty"><p>YouTubeの新着を表示するには、設定でAPIキーを入れてね。</p>
      <button class="btn ghost" data-act="settings">設定を開く</button></div>`;
  } else {
    const c = getCache(t.id);
    if (!c) html += `<div class="empty"><p>${loading ? '読み込み中…' : '更新ボタンで読み込みます'}</p></div>`;
    else {
      const items = visible(c.items);
      if (c.partial) html += `<div class="err">一部のチャンネルが読み込めませんでした。</div>`;
      html += items.length
        ? `<div class="feed">${items.slice(0, shown).map(videoHtml).join('')}</div>` +
          (items.length > shown ? `<button class="btn ghost more" data-act="more">もっと見る</button>` : '')
        : `<div class="empty"><p>新着動画はありません。</p></div>`;
    }
  }
  main.innerHTML = html;
}

async function refresh(force) {
  const t = theme();
  if (!t || !t.channels.length || !S.apiKey || loading) return render();
  const c = getCache(t.id);
  if (!force && c && Date.now() - c.at < CACHE_TTL) return render();
  loading = true; $('#btnRefresh').classList.add('spin'); render();
  let err;
  try { setCache(t.id, await fetchTheme(t)); }
  catch (e) { err = e.message; }
  loading = false; $('#btnRefresh').classList.remove('spin');
  render(err);
}

function selectTheme(id) {
  if (S.current === id) return;
  S.current = id; shown = 20; save();
  window.scrollTo(0, 0); refresh(false);
}

/* ---------- player ---------- */
let ytReady, player, currentVid;
function loadYTApi() {
  if (ytReady) return ytReady;
  ytReady = new Promise(res => {
    window.onYouTubeIframeAPIReady = res;
    const s = document.createElement('script');
    s.src = 'https://www.youtube.com/iframe_api';
    document.head.appendChild(s);
  });
  return ytReady;
}
function findVideo(id) {
  for (const t of S.themes) { const v = getCache(t.id)?.items.find(x => x.id === id); if (v) return v; }
}
async function openPlayer(id) {
  const v = findVideo(id); if (!v) return;
  currentVid = id;
  $('#ptitle').textContent = v.title;
  $('#pch').textContent = v.ch;
  $('#pend').hidden = true; $('#perr').hidden = true;
  $('#player').hidden = false;
  document.body.style.overflow = 'hidden';
  history.pushState({ player: 1 }, '');
  await loadYTApi();
  if (player) { player.loadVideoById(id); return; }
  player = new YT.Player('ytp', {
    host: 'https://www.youtube-nocookie.com',
    videoId: id,
    playerVars: { autoplay: 1, playsinline: 1, rel: 0, modestbranding: 1, iv_load_policy: 3 },
    events: {
      onStateChange: e => { if (e.data === 0) $('#pend').hidden = false; },
      onError: e => {
        const el = $('#perr');
        el.innerHTML = 'この動画はアプリ内で再生できない設定になっています。<br><a href="https://www.youtube.com/watch?v=' + encodeURIComponent(currentVid) + '" target="_blank" rel="noopener">YouTubeで開く</a>（おすすめが表示される点に注意）';
        el.hidden = false;
      }
    }
  });
}
function closePlayer(fromPop) {
  if ($('#player').hidden) return;
  try { player?.stopVideo(); } catch {}
  $('#player').hidden = true;
  document.body.style.overflow = '';
  if (!fromPop && history.state?.player) history.back();
}

/* ---------- settings ---------- */
function openSettings() {
  renderSettings();
  $('#settings').hidden = false;
  document.body.style.overflow = 'hidden';
  history.pushState({ settings: 1 }, '');
}
function closeSettings(fromPop) {
  if ($('#settings').hidden) return;
  $('#settings').hidden = true;
  document.body.style.overflow = '';
  if (!fromPop && history.state?.settings) history.back();
  if (!S.themes.find(t => t.id === S.current)) S.current = S.themes[0]?.id || null;
  save(); refresh(false);
}

function themeHtml(t, i) {
  const ch = t.channels.map(c => `<div class="item"><img src="${esc(c.thumb)}" alt=""><span>${esc(c.title)}</span>
    <button class="x" data-act="delch" data-t="${esc(t.id)}" data-id="${esc(c.id)}" aria-label="${esc(c.title)}を削除">×</button></div>`).join('');
  const lk = (arr, kind) => arr.map((l, j) => `<div class="item"><span>${esc(l.name)} <small style="color:var(--sub)">${esc(l.url.replace(/^https?:\/\/(www\.)?/, ''))}</small></span>
    <button class="x" data-act="dellink" data-kind="${kind}" data-t="${esc(t.id)}" data-i="${j}" aria-label="削除">×</button></div>`).join('');
  return `<div class="theme" data-t="${esc(t.id)}">
    <div class="head">
      <input type="text" value="${esc(t.name)}" data-act="rename" data-t="${esc(t.id)}" aria-label="テーマ名">
      <button class="mini" data-act="up" data-t="${esc(t.id)}" aria-label="左へ" ${i === 0 ? 'disabled' : ''}>←</button>
      <button class="mini" data-act="down" data-t="${esc(t.id)}" aria-label="右へ" ${i === S.themes.length - 1 ? 'disabled' : ''}>→</button>
      <button class="x" data-act="deltheme" data-t="${esc(t.id)}" aria-label="テーマを削除"><svg viewBox="0 0 24 24" width="18" height="18"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13"/></svg></button>
    </div>
    <h4>YouTubeチャンネル</h4>${ch}
    <form class="row" data-act="addch" data-t="${esc(t.id)}">
      <input type="text" name="q" placeholder="@ハンドル名 または チャンネルURL" autocomplete="off" required>
      <button class="btn sm">追加</button></form>
    <h4>Xのリスト</h4>${lk(t.xLinks, 'x')}
    <form class="row" data-act="addx" data-t="${esc(t.id)}">
      <input type="url" name="u" placeholder="https://x.com/i/lists/…" required>
      <button class="btn sm">追加</button></form>
    <h4>Instagramアカウント</h4>${lk(t.igLinks, 'ig')}
    <form class="row" data-act="addig" data-t="${esc(t.id)}">
      <input type="text" name="u" placeholder="ユーザー名 または プロフィールURL" autocomplete="off" required>
      <button class="btn sm">追加</button></form>
  </div>`;
}

function renderSettings() {
  $('#sbody').innerHTML = `
  <div class="sec"><h3>テーマ（タブ）</h3>
    <p class="note">テーマごとに、YouTubeチャンネル・Xのリスト・インスタのアカウントを登録します。</p>
    ${S.themes.map(themeHtml).join('')}
    <form class="row" data-act="addtheme" style="margin-top:14px">
      <input type="text" name="n" placeholder="新しいテーマ名（例：料理）" required>
      <button class="btn sm">作成</button></form>
  </div>
  <div class="sec"><h3>YouTube APIキー</h3>
    <p class="note">YouTubeの新着を取ってくるのに必要です（無料）。キーはこのスマホの中だけに保存されます。</p>
    <div class="row"><input type="password" id="apiKey" value="${esc(S.apiKey)}" placeholder="AIza…" autocomplete="off">
      <button class="btn sm ghost" data-act="showkey">表示</button></div>
    <details><summary style="margin-top:10px;font-size:14px">APIキーの作り方</summary>
      <ol class="steps">
        <li>パソコンで <a href="https://console.cloud.google.com/" target="_blank" rel="noopener">Google Cloud Console</a> を開き、Googleアカウントでログイン</li>
        <li>上部の「プロジェクトを選択」→「新しいプロジェクト」で適当な名前で作成</li>
        <li>「APIとサービス」→「ライブラリ」で「YouTube Data API v3」を検索して「有効にする」</li>
        <li>「APIとサービス」→「認証情報」→「認証情報を作成」→「APIキー」</li>
        <li>作られたキーの「キーを制限」で、アプリの制限を「ウェブサイト」にしてこのアプリのアドレスを登録、APIの制限を「YouTube Data API v3」だけにする</li>
        <li>キーをコピーして上の欄に貼り付け</li>
      </ol></details>
  </div>
  <div class="sec"><h3>表示</h3>
    <label class="chk"><input type="checkbox" id="hideShorts" ${S.hideShorts ? 'checked' : ''}> 3分以下の短い動画（ショート）を表示しない</label>
  </div>
  <div class="sec"><h3>バックアップ</h3>
    <p class="note">設定をテキストでコピーして保存できます。機種変更のときは、貼り付けて「読み込む」。</p>
    <div class="row"><button class="btn sm ghost" data-act="export">設定をコピー</button></div>
    <textarea id="importBox" placeholder="ここにバックアップを貼り付け" style="margin-top:10px"></textarea>
    <div class="row"><button class="btn sm ghost" data-act="import">読み込む</button></div>
  </div>`;
}

function normIg(u) {
  u = u.trim();
  const m = u.match(/instagram\.com\/([\w.]+)/);
  const name = (m ? m[1] : u.replace(/^@/, '')).replace(/\/$/, '');
  if (!/^[\w.]+$/.test(name)) throw new Error('インスタのユーザー名かURLを入れてね');
  return { name: '@' + name, url: 'https://www.instagram.com/' + name + '/' };
}
function normX(u) {
  let url;
  try { url = new URL(u.trim()); } catch { throw new Error('XのリストのURLを貼り付けてね'); }
  if (!/(^|\.)(x|twitter)\.com$/.test(url.hostname)) throw new Error('x.com のURLを貼り付けてね');
  url.hostname = 'x.com'; url.search = '';
  return url.href;
}

async function onSettingsSubmit(e) {
  const f = e.target.closest('form'); if (!f) return;
  e.preventDefault();
  const act = f.dataset.act, t = S.themes.find(x => x.id === f.dataset.t);
  const btn = f.querySelector('button');
  try {
    if (act === 'addtheme') {
      const id = uid();
      S.themes.push({ id, name: f.n.value.trim(), channels: [], xLinks: [], igLinks: [] });
      if (!S.current) S.current = id;
    } else if (act === 'addch') {
      S.apiKey = $('#apiKey').value.trim();
      if (!S.apiKey) throw new Error('先にYouTube APIキーを入れてね（下の欄）');
      btn.disabled = true; btn.textContent = '検索中…';
      const c = await resolveChannel(f.q.value);
      if (t.channels.some(x => x.id === c.id)) throw new Error('もう登録されています');
      t.channels.push(c); dropCache(t.id);
      toast(c.title + ' を追加しました');
    } else if (act === 'addx') {
      const url = normX(f.u.value);
      const name = prompt2(t, 'xLinks');
      t.xLinks.push({ name, url });
    } else if (act === 'addig') {
      const l = normIg(f.u.value);
      if (t.igLinks.some(x => x.url === l.url)) throw new Error('もう登録されています');
      t.igLinks.push(l);
    }
    save(); renderSettings();
  } catch (err) {
    toast(err.message);
    if (btn) { btn.disabled = false; btn.textContent = '追加'; }
  }
}
// X list label: theme name (+ number if several)
function prompt2(t, k) { return t.name + (t[k].length ? ' ' + (t[k].length + 1) : ''); }

function onSettingsClick(e) {
  const b = e.target.closest('[data-act]'); if (!b || b.tagName === 'FORM' || b.tagName === 'INPUT') return;
  const act = b.dataset.act, t = S.themes.find(x => x.id === b.dataset.t);
  const i = S.themes.indexOf(t);
  if (act === 'delch') { t.channels = t.channels.filter(c => c.id !== b.dataset.id); dropCache(t.id); }
  else if (act === 'dellink') { t[b.dataset.kind === 'x' ? 'xLinks' : 'igLinks'].splice(+b.dataset.i, 1); }
  else if (act === 'up' && i > 0) { S.themes.splice(i - 1, 0, S.themes.splice(i, 1)[0]); }
  else if (act === 'down' && i < S.themes.length - 1) { S.themes.splice(i + 1, 0, S.themes.splice(i, 1)[0]); }
  else if (act === 'deltheme') {
    if (b.dataset.armed !== '1') { b.dataset.armed = '1'; b.textContent = '削除'; b.style.width = 'auto'; b.style.color = 'var(--acc)'; toast('もう一度押すと「' + t.name + '」を削除します'); return; }
    S.themes.splice(i, 1); dropCache(t.id);
  }
  else if (act === 'showkey') { const k = $('#apiKey'); k.type = k.type === 'password' ? 'text' : 'password'; return; }
  else if (act === 'export') {
    const data = JSON.stringify({ ...S, apiKey: undefined });
    navigator.clipboard?.writeText(data).then(() => toast('コピーしました（APIキーは含みません）'), () => { $('#importBox').value = data; toast('下の欄に出力しました。長押しでコピーしてね'); });
    return;
  }
  else if (act === 'import') {
    try {
      const d = JSON.parse($('#importBox').value);
      if (!Array.isArray(d.themes)) throw 0;
      const key = S.apiKey;
      S = Object.assign(defaults(), d, { apiKey: key });
      S.themes.forEach(x => dropCache(x.id));
      toast('読み込みました');
    } catch { toast('バックアップの形式が正しくありません'); return; }
  }
  else return;
  save(); renderSettings();
}

/* ---------- events ---------- */
$('#tabs').addEventListener('click', e => { const b = e.target.closest('[data-id]'); if (b) selectTheme(b.dataset.id); });
$('#main').addEventListener('click', e => {
  const v = e.target.closest('[data-v]'); if (v) return openPlayer(v.dataset.v);
  const a = e.target.closest('[data-act]'); if (!a) return;
  if (a.dataset.act === 'settings') openSettings();
  if (a.dataset.act === 'more') { shown += 20; render(); }
});
$('#btnRefresh').addEventListener('click', () => refresh(true));
$('#btnSettings').addEventListener('click', openSettings);
$('#btnSClose').addEventListener('click', () => closeSettings());
$('#btnClose').addEventListener('click', () => closePlayer());
$('#btnClose2').addEventListener('click', () => closePlayer());
$('#btnReplay').addEventListener('click', () => { $('#pend').hidden = true; player?.seekTo(0); player?.playVideo(); });
$('#sbody').addEventListener('submit', onSettingsSubmit);
$('#sbody').addEventListener('click', onSettingsClick);
$('#sbody').addEventListener('change', e => {
  if (e.target.id === 'apiKey') { S.apiKey = e.target.value.trim(); save(); }
  if (e.target.id === 'hideShorts') { S.hideShorts = e.target.checked; save(); }
  if (e.target.dataset.act === 'rename') { const t = S.themes.find(x => x.id === e.target.dataset.t); t.name = e.target.value.trim() || '無題'; save(); }
});
window.addEventListener('popstate', () => { closePlayer(true); closeSettings(true); });

// swipe between themes
let sx = null, sy = 0;
$('#main').addEventListener('touchstart', e => { sx = e.touches[0].clientX; sy = e.touches[0].clientY; }, { passive: true });
$('#main').addEventListener('touchend', e => {
  if (sx === null) return;
  const dx = e.changedTouches[0].clientX - sx, dy = e.changedTouches[0].clientY - sy; sx = null;
  if (Math.abs(dx) < 70 || Math.abs(dy) > Math.abs(dx) * 0.6) return;
  const i = S.themes.indexOf(theme()), n = S.themes[i + (dx < 0 ? 1 : -1)];
  if (n) selectTheme(n.id);
}, { passive: true });

document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(false); });
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});

load();
if (!S.current && S.themes[0]) S.current = S.themes[0].id;
refresh(false);
}
