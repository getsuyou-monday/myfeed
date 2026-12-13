{
'use strict';
const API = 'https://www.googleapis.com/youtube/v3/';
const KEY = 'myfeed.v1';          // 設定（テーマ・チャンネル）
const LAST = 'myfeed.last';       // テーマごとの最終更新時刻
const HIST = 'myfeed.hist';       // このアプリで見た動画の履歴
const YTH = 'myfeed.ythist';      // 取り込んだ YouTube 本体の視聴履歴
const POS = 'myfeed.pos';         // 動画ごとの再生位置（続きから再生用）
const TTL = 15 * 60 * 1000;
const FULL_PAGES = 100;           // 検索用に1チャンネルあたり最大 50×100 本を保存
const doneFull = c => c.full === FULL_PAGES;
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const uid = () => Math.random().toString(36).slice(2, 10);
const ls = {
  get(k, d) { try { const v = JSON.parse(localStorage.getItem(k)); return v ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
  del(k) { try { localStorage.removeItem(k); } catch {} }
};

/* ---------- 設定 ---------- */
const defaults = () => ({ apiKey: '', hideShorts: true, recs: true, view: 'new', current: null, themes: [] });
let S;
function load() {
  S = Object.assign(defaults(), ls.get(KEY, {}));
  S.themes.forEach(t => { t.channels ||= []; });
  // 旧バージョンのキャッシュを掃除
  try { Object.keys(localStorage).filter(k => k.startsWith('myfeed.cache.')).forEach(k => localStorage.removeItem(k)); } catch {}
}
const save = () => ls.set(KEY, S);
const theme = () => S.themes.find(t => t.id === S.current) || S.themes[0];
const allChannels = () => { const m = new Map(); S.themes.forEach(t => t.channels.forEach(c => m.set(c.id, c))); return [...m.values()]; };

let toastT;
function toast(msg) {
  const el = $('#toast'); el.textContent = msg; el.hidden = false;
  clearTimeout(toastT); toastT = setTimeout(() => el.hidden = true, 2600);
}

/* ---------- 動画の保存（IndexedDB。使えなければメモリだけ） ---------- */
const V = new Map();
let dbp;
function db() {
  return dbp ||= new Promise(res => {
    try {
      const r = indexedDB.open('myfeed', 2);
      const t = setTimeout(() => res(null), 4000); // 開けないときはメモリだけで動かす
      r.onupgradeneeded = () => { if (!r.result.objectStoreNames.contains('videos')) r.result.createObjectStore('videos', { keyPath: 'id' }); };
      r.onsuccess = () => { clearTimeout(t); r.result.onversionchange = () => r.result.close(); res(r.result); };
      r.onerror = () => { clearTimeout(t); res(null); };
    } catch { res(null); }
  });
}
async function loadVideos() {
  const d = await db(); if (!d) return;
  await new Promise(res => {
    try {
      const q = d.transaction('videos').objectStore('videos').getAll();
      q.onsuccess = () => { q.result.forEach(v => V.set(v.id, v)); vver++; res(); };
      q.onerror = res;
    } catch { res(); }
  });
}
async function putVideos(list) {
  list.forEach(v => V.set(v.id, v));
  if (list.length) vver++;
  const d = await db(); if (!d || !list.length) return;
  await new Promise(res => {
    try {
      const tx = d.transaction('videos', 'readwrite'), st = tx.objectStore('videos');
      list.forEach(v => st.put(v));
      tx.oncomplete = tx.onerror = res;
    } catch { res(); }
  });
}
async function deleteChannelVideos(chId) {
  const ids = [...V.values()].filter(v => v.ch === chId).map(v => v.id);
  ids.forEach(id => V.delete(id));
  vver++;
  const d = await db(); if (!d || !ids.length) return;
  await new Promise(res => {
    try {
      const tx = d.transaction('videos', 'readwrite'), st = tx.objectStore('videos');
      ids.forEach(id => st.delete(id));
      tx.oncomplete = tx.onerror = res;
    } catch { res(); }
  });
}

/* ---------- YouTube API ---------- */
async function yt(path, params) {
  const q = new URLSearchParams({ ...params, key: S.apiKey });
  const r = await fetch(API + path + '?' + q);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const reason = j?.error?.errors?.[0]?.reason || '';
    const e = new Error(
      reason === 'quotaExceeded' ? '今日のYouTube APIの利用上限に達しました。明日になると戻ります。'
      : reason === 'playlistNotFound' ? 'チャンネルの動画一覧が見つかりませんでした'
      : (r.status === 400 || r.status === 403) ? 'APIキーが正しくないか、使えない設定になっています。設定を確認してね。(' + (reason || r.status) + ')'
      : 'YouTubeから取得できませんでした (' + r.status + ')');
    e.reason = reason;
    throw e;
  }
  return j;
}

async function resolveChannel(input) {
  input = input.trim();
  let m, params = { part: 'snippet,contentDetails' };
  if ((m = input.match(/(UC[\w-]{22})/))) params.id = m[1];
  else if ((m = input.match(/@([^\s/?#]+)/))) params.forHandle = '@' + decodeURIComponent(m[1]);
  else if (/^[\w.\-]+$/.test(input)) params.forHandle = '@' + input;
  else throw new Error('チャンネルのURLか「@ハンドル名」を入れてね');
  const c = (await yt('channels', params)).items?.[0];
  if (!c) throw new Error('チャンネルが見つかりませんでした');
  return { id: c.id, title: c.snippet.title, thumb: c.snippet.thumbnails?.default?.url || '', uploads: c.contentDetails.relatedPlaylists.uploads };
}

const isoDur = s => {
  const m = String(s || '').match(/P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
  return m ? (+m[1] || 0) * 86400 + (+m[2] || 0) * 3600 + (+m[3] || 0) * 60 + (+m[4] || 0) : 0;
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

// 動画IDの一覧から詳細を取得して保存
async function fetchDetails(ids, keep = () => true) {
  const out = [];
  for (let i = 0; i < ids.length; i += 50) {
    const j = await yt('videos', { part: 'snippet,contentDetails,status,liveStreamingDetails', id: ids.slice(i, i + 50).join(',') });
    j.items?.forEach(v => {
      if (v.status?.privacyStatus === 'private' || !keep({ ch: v.snippet.channelId })) return;
      const live = v.snippet.liveBroadcastContent;
      out.push({
        id: v.id, ch: v.snippet.channelId, chTitle: v.snippet.channelTitle,
        title: v.snippet.title,
        desc: (v.snippet.description || '').slice(0, 1500),
        tags: (v.snippet.tags || []).slice(0, 30),
        at: v.liveStreamingDetails?.actualStartTime || v.snippet.publishedAt,
        sched: live === 'upcoming' ? v.liveStreamingDetails?.scheduledStartTime || null : null,
        live: live === 'live',
        dur: isoDur(v.contentDetails?.duration),
        thumb: v.snippet.thumbnails?.medium?.url || v.snippet.thumbnails?.default?.url || '',
        embed: v.status?.embeddable !== false
      });
    });
  }
  await putVideos(out);
  return out;
}

// 1チャンネル分を更新。full=true なら過去の動画もさかのぼって保存（検索用）
async function updateChannel(c, full) {
  const known = id => V.has(id);
  let token = '', pages = full ? FULL_PAGES : 1;
  for (let p = 0; p < pages; p++) {
    const j = await yt('playlistItems', { part: 'contentDetails', playlistId: c.uploads, maxResults: full ? 50 : 20, ...(token ? { pageToken: token } : {}) });
    const page = (j.items || []).map(i => i.contentDetails?.videoId).filter(Boolean);
    // 新しい動画と、ライブ状態が変わりうる動画だけ詳細を取る（ページごとに保存するので途中で閉じても無駄にならない）
    const ids = page.filter(id => { const v = V.get(id); return !v || v.live || v.sched; });
    const wasKnown = page.every(known);
    if (ids.length) await fetchDetails(ids);
    if (full) { progress.pages++; updProg(); }
    token = j.nextPageToken;
    if (!token) break;
    if (!full && wasKnown) break;
  }
  if (full) { c.full = FULL_PAGES; save(); }
}

/* ---------- 検索・おすすめ用の文字処理 ---------- */
const norm = s => String(s || '').normalize('NFKC').toLowerCase().replace(/[ァ-ヶ]/g, c => String.fromCharCode(c.charCodeAt(0) - 0x60));
const STOP = new Set(['http','https','www','com','youtube','youtu','channel','チャンネル','チャンネル登録','登録','動画','公式','instagram','twitter','tiktok','shorts','short','line','概要欄','お願い','おねがい','よろしく','します','しました','こと','もの','ため','これ','それ','あれ','この','その','あの','です','ます','した','する','して','いる','ある','なる','今回','今日','みなさん','皆さん','さん','ちゃん','くん','the','and','for','you','with','from','this','that','are','sns','official','music','video','mv','vlog','part','ep'].map(norm));
const seg = (() => { try { return new Intl.Segmenter('ja', { granularity: 'word' }); } catch { return null; } })();
function words(text) {
  const t = norm(text), out = [];
  if (seg) { for (const s of seg.segment(t)) if (s.isWordLike) out.push(s.segment); }
  else out.push(...t.split(/[^\p{L}\p{N}]+/u));
  return out.filter(w => w.length >= 2 && !/^\d+$/.test(w) && !STOP.has(w) && !/^[a-z0-9]{12,}$/.test(w));
}
// 動画ごとの特徴（タグ×3、タイトル×2、説明文の冒頭×0.5）
function vec(v) {
  if (v._vec) return v._vec;
  const m = new Map(), add = (w, x) => m.set(w, Math.min(4, (m.get(w) || 0) + x));
  v.tags.forEach(t => { const n = norm(t); if (n.length >= 2 && !STOP.has(n)) add(n, 3); words(t).forEach(w => add(w, 1)); });
  words(v.title).forEach(w => add(w, 2));
  words(v.desc.split(/https?:\/\//)[0].slice(0, 300)).forEach(w => add(w, 0.5));
  return v._vec = m;
}
const searchText = v => v._s ||= norm([v.title, v.tags.join(' '), v.chTitle, v.desc].join('\n'));

const isShort = v => !v.live && !v.sched && v.dur > 0 && v.dur <= 180;
// チャンネルの動画を新しい順に。結果は使い回す（動画が増えたら作り直す）
let vver = 0;
const poolCache = new Map();
function pool(chIds) {
  const key = [...chIds].sort().join() + '|' + vver + '|' + S.hideShorts;
  let p = poolCache.get(key);
  if (!p) {
    p = [];
    for (const v of V.values()) if (chIds.has(v.ch) && !(S.hideShorts && isShort(v))) p.push(v);
    p.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0)); // 日付は文字列のまま比べる（速い）
    if (poolCache.size > 20) poolCache.clear();
    poolCache.set(key, p);
  }
  return p;
}
// おすすめの下ごしらえ：全動画の言葉の分解を、画面が固まらないよう少しずつ進める
const prepping = new Set();
function prepTaste(chIds, then) {
  const key = tasteKey(chIds);
  if (prepping.has(key)) return;
  prepping.add(key);
  const list = pool(chIds).filter(v => !v._vec);
  let i = 0;
  const step = () => {
    const end = performance.now() + 12;
    while (i < list.length && performance.now() < end) vec(list[i++]);
    if (i < list.length) return setTimeout(step, 0);
    taste(chIds); prepping.delete(key); then?.();
  };
  step();
}

/* ---------- 見た履歴とおすすめ ---------- */
const hist = () => ls.get(HIST, []);
const ytHist = () => ls.get(YTH, []);   // Googleデータエクスポートから取り込んだ YouTube 本体の履歴（新しい順）
let W = null;
const watched = () => W ||= new Set([...hist(), ...ytHist()]);
function addHist(id) { ls.set(HIST, [id, ...hist().filter(x => x !== id)].slice(0, 60)); W = null; }

// 再生位置：{ id: 秒 }。見終わったら消す。最大300本
let P = null;
const posAll = () => P ||= ls.get(POS, {});
const posOf = id => posAll()[id] || 0;
function setPos(id, sec, dur) {
  const m = posAll();
  delete m[id];
  if (sec >= 10 && !(dur && sec > dur - 20)) m[id] = Math.floor(sec); // 最初の10秒未満・残り20秒以内は記録しない
  const keys = Object.keys(m); if (keys.length > 300) delete m[keys[0]];
  ls.set(POS, m);
}

// 取り込んだファイル（JSON でも HTML でも）から動画IDを新しい順に取り出す
async function importYtHistory(file) {
  const text = await file.text();
  const ids = [];
  for (const m of text.matchAll(/watch\?v(?:=|\\u003d)([\w-]{11})/g)) if (!ids.includes(m[1])) { ids.push(m[1]); if (ids.length >= 1000) break; }
  if (!ids.length) throw new Error('ファイルの中に YouTube の視聴履歴が見つかりませんでした');
  if (!S.apiKey) throw new Error('先にYouTube APIキーを入れてね');
  // 保存していない動画は詳細を取得（登録チャンネルの動画だけ残す）
  const reg = new Set(allChannels().map(c => c.id));
  const need = ids.filter(id => !V.has(id));
  await fetchDetails(need, v => reg.has(v.ch));
  ls.set(YTH, ids); W = null;
  return { total: ids.length, mine: ids.filter(id => V.get(id) && reg.has(V.get(id).ch)).length };
}

// 視聴履歴から「好み」を作り、動画ごとの近さを返す（履歴がなければ null）
let tasteCache = { key: '', val: null };
const tasteKey = chIds => [...chIds].sort().join() + '|' + watched().size + '|' + hist()[0] + '|' + vver + '|' + S.hideShorts;
const tasteReady = chIds => tasteCache.key === tasteKey(chIds);
function taste(chIds) {
  const key = tasteKey(chIds);
  if (tasteCache.key === key) return tasteCache.val;
  let val = null;
  const seen = [...new Set([...hist(), ...ytHist()])].map(id => V.get(id)).filter(v => v && chIds.has(v.ch)).slice(0, 20);
  if (seen.length) {
    // 言葉の珍しさ（どの動画にも出てくる言葉は重視しない）。重くならないよう新しい順に一定数だけで数える
    const all = pool(chIds), df = new Map();
    all.forEach(v => vec(v).forEach((_, w) => df.set(w, (df.get(w) || 0) + 1)));
    const N = all.length || 1, idf = w => { const d = df.get(w) || 1; return d > N * 0.5 ? 0 : Math.log(1 + N / d); };
    // 最近見たものほど強く
    const prof = new Map();
    // 直近に見た動画を特に重視
    seen.forEach((v, i) => { const k = Math.pow(0.75, i); vec(v).forEach((x, w) => prof.set(w, (prof.get(w) || 0) + x * k * idf(w))); });
    val = v => {
      let s = 0;
      vec(v).forEach((x, w) => { const p = prof.get(w); if (p) s += p * x * idf(w); });
      return s / Math.sqrt(vec(v).size + 6);
    };
  }
  tasteCache = { key, val };
  return val;
}

let recCache = { key: '', val: [] };
function recommend(t, limit = 60) {
  const chIds = new Set(t.channels.map(c => c.id));
  const rk = tasteKey(chIds) + '|' + limit;
  if (recCache.key === rk) return recCache.val;
  recCache = { key: rk, val: recommend0(chIds, limit) };
  return recCache.val;
}
function recommend0(chIds, limit) {
  const sim = taste(chIds); if (!sim) return [];
  const w = watched(), now = Date.now();
  const scored = pool(chIds).filter(v => !w.has(v.id) && !v.sched).map(v => {
    const s = sim(v) * (1 + 0.3 * Math.exp(-(now - new Date(v.at)) / 864e5 / 60));
    return { v, s };
  }).filter(o => o.s > 0.4).sort((a, b) => b.s - a.s);
  // 同じチャンネルばかりにならないように
  const per = new Map(), out = [], cap = Math.max(3, Math.ceil(limit / Math.max(1, chIds.size)));
  for (const o of scored) {
    const n = per.get(o.v.ch) || 0; if (n >= cap) continue;
    per.set(o.v.ch, n + 1); out.push(o);
    if (out.length >= limit) break;
  }
  return out;
}

/* ---------- 画面 ---------- */
let loading = false, shown = 20, mode = 'feed', scope = 'theme', query = '', qShown = 30;
const progress = { on: false, done: 0, total: 0, pages: 0 };

function renderTabs() {
  const tabs = $('#tabs');
  tabs.hidden = !S.themes.length || mode === 'search' && scope === 'all';
  tabs.innerHTML = S.themes.map(t =>
    `<button role="tab" data-id="${esc(t.id)}" aria-selected="${t.id === theme()?.id}">${esc(t.name || '無題')}</button>`).join('');
  tabs.querySelector('[aria-selected=true]')?.scrollIntoView({ inline: 'center', block: 'nearest' });
}

function badge(v) {
  return v.live ? '<span class="dur live">ライブ中</span>'
    : v.sched ? '<span class="dur live">予定</span>'
    : v.dur ? `<span class="dur">${fmtDur(v.dur)}</span>` : '';
}
function when(v) {
  return v.sched ? new Date(v.sched).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) + ' 開始予定' : ago(v.at);
}
// 途中まで見た動画は赤いバー、見終わった動画は「視聴済み」
function thumb(v) {
  const p = posOf(v.id), pct = p && v.dur ? Math.min(100, p / v.dur * 100) : 0;
  const mark = pct ? `<span class="bar"><i style="width:${pct.toFixed(1)}%"></i></span>` : watched().has(v.id) ? '<span class="seen">視聴済み</span>' : '';
  return `<div class="th">${v.thumb ? `<img loading="lazy" src="${esc(v.thumb)}" alt="">` : ''}${badge(v)}${mark}</div>`;
}
const videoHtml = v => `<button class="v" data-v="${esc(v.id)}">${thumb(v)}<h3>${esc(v.title)}</h3><p>${esc(v.chTitle)} ・ ${esc(when(v))}</p></button>`;
const rowHtml = v => `<button class="v row-v" data-v="${esc(v.id)}">${thumb(v)}<div><h3>${esc(v.title)}</h3><p>${esc(v.chTitle)}<br>${esc(when(v))}</p></div></button>`;

// このテーマで最後に見た動画のうち、途中で止めたもの（見終わったものは出さない）
function resumeVideo(chIds) {
  for (const id of hist()) {
    const v = V.get(id);
    if (!v || !chIds.has(v.ch)) continue;
    return posOf(id) && !v.live ? v : null;
  }
  return null;
}

function feedHtml(t, err) {
  let html = '';
  if (err) html += `<div class="err">${esc(err)}</div>`;
  if (!t.channels.length) return html + `<div class="empty"><p>このテーマにはまだチャンネルが登録されていません。</p><button class="btn ghost" data-act="settings">チャンネルを追加</button></div>`;
  if (!S.apiKey) return html + `<div class="empty"><p>新着を表示するには、設定でAPIキーを入れてね。</p><button class="btn ghost" data-act="settings">設定を開く</button></div>`;
  const chIds = new Set(t.channels.map(c => c.id));
  const latest = pool(chIds);
  if (!latest.length) return html + `<div class="empty"><p>${loading ? '読み込み中…' : '更新ボタンで読み込みます'}</p></div>`;
  const view = S.recs ? S.view : 'new';
  if (S.recs) html += `<div class="seg" role="tablist" aria-label="表示">
      <button role="tab" data-view="new" aria-selected="${view === 'new'}">新着</button>
      <button role="tab" data-view="recs" aria-selected="${view === 'recs'}">おすすめ</button></div>`;
  let items = latest;
  if (view === 'recs') {
    // 一番上に「続きから」：このテーマで最後に見た、途中までの動画
    const rv = resumeVideo(chIds);
    if (rv) html += `<div class="resume"><p class="lbl">続きから ・ ${fmtDur(posOf(rv.id))}〜</p>${videoHtml(rv)}</div>`;
    // 初回の計算は少し重いので、先に「計算中」を出してから計算する
    if (!tasteReady(chIds)) {
      prepTaste(chIds, () => { if (mode === 'feed' && S.view === 'recs') render(); });
      return html + `<div class="empty"><p>おすすめを計算中…</p></div>`;
    }
    items = recommend(t).map(o => o.v);
    if (!items.length) return html + `<div class="empty"><p>${taste(chIds) ? '似ている動画が見つかりませんでした。' : 'このテーマの動画をまだ見ていません。何本か見ると、ここに似ている動画が並びます。'}</p></div>`;
  }
  html += `<div class="feed">${items.slice(0, shown).map(videoHtml).join('')}</div>`;
  if (items.length > shown) html += `<button class="btn ghost more" data-act="more">もっと見る</button>`;
  return html;
}

function searchShell() {
  return `<form class="sbox" id="sform" role="search">
      <input type="search" id="q" placeholder="登録チャンネルの動画を検索" value="${esc(query)}" autocomplete="off" enterkeyhint="search">
    </form>
    <div class="scope" role="group" aria-label="検索の範囲">
      <button data-scope="theme" aria-pressed="${scope === 'theme'}">このテーマ</button>
      <button data-scope="all" aria-pressed="${scope === 'all'}">すべてのチャンネル</button>
    </div>
    <div id="sres"></div>`;
}
function renderResults() {
  const box = $('#sres'); if (!box) return;
  const t = theme();
  const chIds = new Set(scope === 'all' ? allChannels().map(c => c.id) : (t?.channels || []).map(c => c.id));
  const ps = `<p class="note" id="sprog"${progress.on ? '' : ' hidden'}>${esc(progText())}</p>`;
  const terms = norm(query).split(/\s+/).filter(Boolean);
  if (!terms.length) {
    const p = pool(chIds);
    const old = p.reduce((m, v) => v.at < m ? v.at : m, '9999');
    const since = p.length ? `（${new Date(old).getFullYear()}年${new Date(old).getMonth() + 1}月以降の動画）` : '';
    box.innerHTML = ps + `<p class="note">${p.length}本の動画から探せます${since}。タイトル・タグ・説明文が対象です。</p>`;
    return;
  }
  const res = [];
  pool(chIds).forEach(v => {
    const s = searchText(v);
    if (!terms.every(w => s.includes(w))) return;
    const ti = norm(v.title), tg = norm(v.tags.join(' '));
    let sc = 0; terms.forEach(w => { sc += 1 + (ti.includes(w) ? 4 : 0) + (tg.includes(w) ? 2 : 0); });
    res.push([sc, v]);
  });
  // 視聴履歴に近い動画を上に（言葉の一致を優先しつつ、好みで並べ替え）
  // 下ごしらえが済んでいなければ、まず言葉の一致だけで出して、済んだら並べ直す
  if (!tasteReady(chIds)) prepTaste(chIds, () => { if (mode === 'search') renderResults(); });
  const sim = tasteReady(chIds) ? taste(chIds) : null;
  if (sim && res.length > 1) {
    const ss = res.map(r => sim(r[1])), mx = Math.max(...ss) || 1;
    res.forEach((r, i) => { r[0] += 5 * ss[i] / mx; });
  }
  res.sort((a, b) => b[0] - a[0] || (a[1].at < b[1].at ? 1 : a[1].at > b[1].at ? -1 : 0));
  const nCh = chIds.size;
  box.innerHTML = ps + `<p class="note">${res.length}件</p>` +
    (res.length ? `<div class="list">${res.slice(0, qShown).map(r => rowHtml(r[1])).join('')}</div>` : '') +
    (res.length > qShown ? `<button class="btn ghost more" data-act="qmore">もっと見る</button>` : '') +
    `<div class="deep"><p class="note">見つからないときは、YouTube側で${scope === 'all' ? 'すべての登録チャンネル' : 'このテーマのチャンネル'}の中だけを検索できます${nCh > 10 ? '（10チャンネルまで。テーマを絞ってね）' : ''}。</p>
     <button class="btn ghost sm" data-act="deep" ${nCh > 10 || !nCh || deepBusy ? 'disabled' : ''}>${deepBusy ? '探しています…' : 'YouTubeで古い動画も探す'}</button></div>`;
}
function progText() {
  return `検索用に過去の動画を保存中…（${progress.done}/${progress.total}チャンネル、${progress.pages * 50}本ぶん確認済み）`;
}
function updProg() {
  const el = $('#sprog'); if (!el) return;
  el.hidden = !progress.on; el.textContent = progText();
}

// 登録チャンネルの中だけを YouTube 側で検索（1チャンネルにつき無料枠を100使う）
let deepBusy = false;
async function deepSearch() {
  const q = query.trim(); if (!q || deepBusy) return;
  const t = theme();
  const chs = scope === 'all' ? allChannels() : (t?.channels || []);
  if (!chs.length || chs.length > 10) return;
  deepBusy = true; renderResults();
  let added = 0, err = '';
  for (const c of chs) {
    try {
      const j = await yt('search', { part: 'id', channelId: c.id, q, type: 'video', maxResults: 25 });
      const ids = (j.items || []).map(i => i.id?.videoId).filter(id => id && !V.has(id));
      if (ids.length) added += (await fetchDetails(ids)).length;
    } catch (e) { err = e.message; if (e.reason === 'quotaExceeded') break; }
  }
  deepBusy = false;
  toast(err && !added ? err : added ? `${added}本の動画を新しく見つけました` : '新しい動画は見つかりませんでした');
  renderResults();
}

let lastErr = '';
function render(err) {
  if (err !== undefined) lastErr = err;
  renderTabs();
  const main = $('#main');
  $('#btnSearch').setAttribute('aria-pressed', mode === 'search');
  if (!S.themes.length) {
    main.innerHTML = `<div class="empty"><h2>自分だけのYouTubeを作ろう</h2>
      <p>テーマ（タブ）を作ってチャンネルを登録すると、ここにはそれだけが並びます。知らないチャンネルのおすすめは出てきません。</p>
      <button class="btn" data-act="settings">はじめる</button></div>`;
    return;
  }
  if (mode === 'search') {
    if (!$('#sform')) main.innerHTML = searchShell();
    else main.querySelectorAll('[data-scope]').forEach(b => b.setAttribute('aria-pressed', b.dataset.scope === scope));
    renderResults();
    return;
  }
  main.innerHTML = feedHtml(theme(), lastErr);
}

async function refresh(force) {
  const t = theme();
  if (!t || !t.channels.length || !S.apiKey || loading) return render();
  const last = ls.get(LAST, {});
  if (!force && last[t.id] && Date.now() - last[t.id] < TTL) return render();
  loading = true; $('#btnRefresh').classList.add('spin'); render('');
  let err = '';
  const r = await Promise.allSettled(t.channels.map(c => updateChannel(c, false)));
  const bad = r.filter(x => x.status === 'rejected');
  if (bad.length) err = bad.length === r.length ? bad[0].reason.message : '一部のチャンネルが読み込めませんでした。';
  else { last[t.id] = Date.now(); ls.set(LAST, last); }
  loading = false; $('#btnRefresh').classList.remove('spin');
  render(err);
  backfill();
}

// 検索用に、まだ過去分を保存していないチャンネルを順番に取得
async function backfill() {
  if (progress.on || !S.apiKey) return;
  const todo = allChannels().filter(c => !doneFull(c));
  if (!todo.length) return;
  Object.assign(progress, { on: true, done: 0, total: todo.length, pages: 0 });
  updProg();
  for (const c of todo) {
    try { await updateChannel(c, true); }
    catch (e) { if (e.reason === 'quotaExceeded' || e.reason === 'keyInvalid') break; }
    progress.done++; updProg();
  }
  progress.on = false;
  render();
}

function selectTheme(id) {
  if (S.current === id) return;
  S.current = id; shown = 20; lastErr = ''; save();
  window.scrollTo(0, 0);
  if (mode === 'search') render(); else refresh(false);
}

/* ---------- 検索モード ---------- */
function openSearch() {
  if (mode === 'search') return closeSearch();
  mode = 'search'; qShown = 30;
  history.pushState({ search: 1 }, '');
  render();
  $('#q')?.focus();
}
function closeSearch(fromPop) {
  if (mode !== 'search') return;
  mode = 'feed';
  if (!fromPop && history.state?.search) history.back();
  render();
}

/* ---------- プレーヤー ---------- */
let ytReady, player, currentVid;
function loadYTApi() {
  return ytReady ||= new Promise(res => {
    window.onYouTubeIframeAPIReady = res;
    const s = document.createElement('script');
    s.src = 'https://www.youtube.com/iframe_api';
    document.head.appendChild(s);
  });
}
// 再生中は5秒ごとに位置を記録
let posT = null;
let started = false; // 実際に再生が始まるまでは位置を記録しない（読み込み中に閉じても続きの位置が消えないように）
function savePos() {
  if (!player?.getCurrentTime || !currentVid || !started) return;
  try {
    const v = V.get(currentVid);
    setPos(currentVid, player.getCurrentTime(), v?.dur || player.getDuration?.());
  } catch {}
}
// ミニプレーヤー：再生を止めずに右下へ縮める／元に戻す
const isMini = () => $('#player').classList.contains('mini');
function minimizePlayer(fromPop) {
  if ($('#player').hidden || isMini()) return;
  exitFull();
  $('#player').classList.add('mini');
  document.body.classList.add('has-mini');
  document.body.style.overflow = '';
  if (!fromPop && history.state?.player) { ignorePop = true; history.back(); }
  showCtl(!isPlaying());
  if (mode === 'feed') render();
}
function expandPlayer() {
  if (!isMini()) return;
  $('#player').classList.remove('mini');
  document.body.classList.remove('has-mini');
  document.body.style.overflow = 'hidden';
  history.pushState({ player: 1 }, '');
  showCtl(!isPlaying());
}
let ignorePop = false;

async function openPlayer(id) {
  const v = V.get(id); if (!v) return;
  if (isMini()) { $('#player').classList.remove('mini'); document.body.classList.remove('has-mini'); }
  else if (!$('#player').hidden && history.state?.player) history.replaceState({ player: 1 }, ''); // 念のため二重に積まない
  savePos();
  currentVid = id; started = false;
  addHist(id);
  const start = v.live ? 0 : posOf(id);
  $('#ptitle').textContent = v.title;
  $('#pch').textContent = v.chTitle + ' ・ ' + when(v) + (start ? ` ・ ${fmtDur(start)}から再生` : '');
  $('#pend').hidden = true; $('#perr').hidden = true;
  $('#poster img').src = 'https://i.ytimg.com/vi/' + encodeURIComponent(id) + '/hqdefault.jpg';
  $('#poster').hidden = false; setPlayIcon(false); showCtl(true);
  $('#cSeek').hidden = !!v.live; rate = 1; $('#cRate').textContent = '1x';
  const wasOpen = !$('#player').hidden && history.state?.player;
  $('#player').hidden = false;
  document.body.style.overflow = 'hidden';
  if (!wasOpen) history.pushState({ player: 1 }, '');
  await loadYTApi();
  clearInterval(posT); posT = setInterval(savePos, 5000);
  clearInterval(tickT); tickT = setInterval(tick, 500);
  if (player) { player.loadVideoById({ videoId: id, startSeconds: start }); return; }
  player = new YT.Player('ytp', {
    host: 'https://www.youtube-nocookie.com',
    videoId: id,
    // YouTube 側の操作ボタンは出さない（押すと YouTube に飛ぶ部分があるため）。操作は自前のボタンで
    playerVars: { autoplay: 1, playsinline: 1, rel: 0, controls: 0, disablekb: 1, fs: 0, modestbranding: 1, iv_load_policy: 3, cc_load_policy: 0, start },
    events: {
      onStateChange: e => {
        const s = e.data;
        if (s === 1) { started = true; $('#poster').hidden = true; setPlayIcon(true); showCtl(false); captionsOff(); }
        if (s === 5 || s === -1) { $('#poster').hidden = false; setPlayIcon(false); showCtl(true); }
        if (s === 2) { setPlayIcon(false); showCtl(true); }
        if (s === 0) { setPos(currentVid, 0); $('#pend').hidden = false; $('#poster').hidden = false; setPlayIcon(false); exitFull(); }
        if (s === 2) savePos(); // 一時停止したとき
      },
      onError: () => {
        const el = $('#perr');
        el.innerHTML = 'この動画はアプリ内で再生できない設定になっています。<br><a href="https://www.youtube.com/watch?v=' + encodeURIComponent(currentVid) + '" target="_blank" rel="noopener">YouTubeで開く</a>（おすすめが表示される点に注意）';
        el.hidden = false;
      }
    }
  });
}
// 字幕は最初オフ（YouTube 側の設定で自動表示されるのを止める）
function captionsOff() {
  try { player.unloadModule('captions'); } catch {}
}
/* 自前の操作ボタン */
let tickT = null, hideT = null, rate = 1, seeking = false, lastTap = 0;
const RATES = [1, 1.25, 1.5, 2, 0.75];
const isPlaying = () => { try { return player?.getPlayerState?.() === 1; } catch { return false; } };
function setPlayIcon(playing) {
  $('#cPlayIcon').setAttribute('d', playing ? 'M7 5h3.5v14H7zM13.5 5H17v14h-3.5z' : 'M8 5v14l11-7z');
  $('#cPlay').setAttribute('aria-label', playing ? '一時停止' : '再生');
}
function showCtl(stay) {
  const f = $('.pframe'); f.classList.add('show');
  clearTimeout(hideT);
  if (!stay) hideT = setTimeout(() => { if (isPlaying() && !seeking) f.classList.remove('show'); }, 3000);
}
function tick() {
  if (!player?.getCurrentTime || $('#player').hidden) return;
  try {
    const t = player.getCurrentTime() || 0, d = player.getDuration() || V.get(currentVid)?.dur || 0;
    const sk = $('#cSeek');
    if (!seeking) { sk.max = Math.max(1, Math.floor(d)); sk.value = Math.floor(t); }
    $('#cTime').textContent = fmtDur(Math.floor(seeking ? +sk.value : t)) + ' / ' + fmtDur(Math.floor(d));
  } catch {}
}
function skip(sec) {
  if (!player?.getCurrentTime) return;
  player.seekTo(Math.max(0, player.getCurrentTime() + sec), true);
  showCtl(!isPlaying()); tick();
}
function togglePlay() {
  if (!player?.getPlayerState) return;
  if (isPlaying()) player.pauseVideo(); else player.playVideo();
}
$('#cPlay').addEventListener('click', togglePlay);
$('#cBack').addEventListener('click', () => skip(-10));
$('#cFwd').addEventListener('click', () => skip(10));
$('#cRate').addEventListener('click', () => {
  rate = RATES[(RATES.indexOf(rate) + 1) % RATES.length];
  try { player?.setPlaybackRate(rate); } catch {}
  $('#cRate').textContent = rate + 'x'; showCtl(!isPlaying());
});
const seekEl = $('#cSeek');
seekEl.addEventListener('input', () => { seeking = true; showCtl(true); tick(); });
seekEl.addEventListener('change', () => { player?.seekTo(+seekEl.value, true); seeking = false; showCtl(!isPlaying()); });
// 動画をタップ：操作ボタンの表示切り替え。左右をダブルタップ：10秒移動
$('#shield').addEventListener('click', e => {
  if (isMini()) return expandPlayer();
  const now = Date.now(), r = e.currentTarget.getBoundingClientRect(), x = (e.clientX - r.left) / r.width;
  if (now - lastTap < 300 && (x < 0.35 || x > 0.65)) { skip(x < 0.35 ? -10 : 10); lastTap = 0; return; }
  lastTap = now;
  const f = $('.pframe');
  if (f.classList.contains('show') && isPlaying()) { f.classList.remove('show'); clearTimeout(hideT); }
  else showCtl(!isPlaying());
});

// 自前の全画面ボタン：動画部分を全画面にして横向きに固定
async function enterFull() {
  const el = $('.pframe');
  try {
    await (el.requestFullscreen ? el.requestFullscreen({ navigationUI: 'hide' }) : el.webkitRequestFullscreen());
    try { await screen.orientation.lock('landscape'); } catch {}
  } catch { toast('この端末では全画面にできませんでした。スマホを横に向けてみてね'); }
}
function exitFull() {
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
}
// 全画面ボタンは押すたびに 入る／戻る を切り替える
const ICON_FULL = 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5', ICON_EXIT = 'M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5';
function toggleFull() { if (document.fullscreenElement) exitFull(); else enterFull(); showCtl(!isPlaying()); }
document.addEventListener('fullscreenchange', () => {
  const on = !!document.fullscreenElement;
  $('#btnFull path').setAttribute('d', on ? ICON_EXIT : ICON_FULL);
  $('#btnFull').setAttribute('aria-label', on ? '全画面をやめる' : '横向きの全画面');
  if (!on) { try { screen.orientation.unlock(); } catch {} }
});

// バックグラウンドで聴く：今の位置から Brave で YouTube のページを開く（Brave の設定でバックグラウンド再生できる）
function openInYouTube() {
  let t = 0;
  try { t = Math.floor(player?.getCurrentTime?.() || 0); } catch {}
  try { player?.pauseVideo(); } catch {}
  if (currentVid) setPos(currentVid, t, V.get(currentVid)?.dur);
  const path = 'm.youtube.com/watch?v=' + encodeURIComponent(currentVid) + (t ? '&t=' + t + 's' : '');
  // Android では YouTube アプリではなく Brave で開くように指定する
  location.href = /Android/i.test(navigator.userAgent)
    ? 'intent://' + path + '#Intent;scheme=https;package=com.brave.browser;S.browser_fallback_url=' + encodeURIComponent('https://' + path) + ';end'
    : 'https://' + path;
}

function closePlayer(fromPop) {
  if ($('#player').hidden) return;
  savePos(); clearInterval(posT); clearInterval(tickT); exitFull();
  try { player?.stopVideo(); } catch {}
  const wasMini = isMini();
  $('#player').hidden = true;
  $('#player').classList.remove('mini'); document.body.classList.remove('has-mini');
  document.body.style.overflow = '';
  if (!fromPop && !wasMini && history.state?.player) { ignorePop = true; history.back(); }
  if (mode === 'feed') render(); // おすすめを更新
}

/* ---------- 設定 ---------- */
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
  const id = esc(t.id);
  const ch = t.channels.map(c => `<div class="item"><img src="${esc(c.thumb)}" alt=""><span>${esc(c.title)}</span>
    <button class="x" data-act="delch" data-t="${id}" data-id="${esc(c.id)}" aria-label="${esc(c.title)}を削除">×</button></div>`).join('');
  return `<div class="theme">
    <div class="head">
      <input type="text" value="${esc(t.name)}" data-act="rename" data-t="${id}" aria-label="テーマ名">
      <button class="mini" data-act="up" data-t="${id}" aria-label="左へ" ${i === 0 ? 'disabled' : ''}>←</button>
      <button class="mini" data-act="down" data-t="${id}" aria-label="右へ" ${i === S.themes.length - 1 ? 'disabled' : ''}>→</button>
      <button class="x" data-act="deltheme" data-t="${id}" aria-label="テーマを削除"><svg viewBox="0 0 24 24" width="18" height="18"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13"/></svg></button>
    </div>
    <h4>チャンネル</h4>${ch}
    <form class="row" data-act="addch" data-t="${id}">
      <input type="text" name="q" placeholder="@ハンドル名 または チャンネルURL" autocomplete="off" required>
      <button class="btn sm">追加</button></form>
  </div>`;
}

function renderSettings() {
  const nV = V.size, nH = hist().length;
  const pend = allChannels().filter(c => !doneFull(c)).length;
  $('#sbody').innerHTML = `
  <div class="sec"><h3>テーマ（タブ）</h3>
    <p class="note">テーマごとに、見たいYouTubeチャンネルを登録します。</p>
    ${S.themes.map(themeHtml).join('')}
    <form class="row" data-act="addtheme" style="margin-top:14px">
      <input type="text" name="n" placeholder="新しいテーマ名（例：料理）" required>
      <button class="btn sm">作成</button></form>
  </div>
  <div class="sec"><h3>表示</h3>
    <label class="chk"><input type="checkbox" id="hideShorts" ${S.hideShorts ? 'checked' : ''}> 3分以下の短い動画（ショート）を表示しない</label>
    <label class="chk"><input type="checkbox" id="recs" ${S.recs ? 'checked' : ''}> 「おすすめ」タブを表示する</label>
    <p class="note">おすすめは、見た動画をもとに、登録したチャンネルの中からだけ選びます。</p>
  </div>
  <div class="sec"><h3>見た履歴</h3>
    <p class="note">このアプリで見た動画：${nH}本。YouTube本体から取り込んだ履歴：${ytHist().length}本（このスマホの中だけに保存）。</p>
    <button class="btn sm ghost" data-act="clearhist">履歴を消す</button>
  </div>
  <div class="sec"><h3>YouTube本体の視聴履歴を取り込む</h3>
    <p class="note">Googleのデータエクスポート（Google Takeout）で書き出した視聴履歴のファイル（watch-history.json または watch-history.html）を選ぶと、おすすめと「視聴済み」の表示に使います。登録していないチャンネルの履歴は使いません。取り込むたびに前回分と入れ替わります。</p>
    <label class="btn sm ghost" for="ythFile">ファイルを選ぶ</label>
    <input type="file" id="ythFile" accept=".json,.html,application/json,text/html" hidden>
  </div>
  <div class="sec"><h3>検索用データ</h3>
    <p class="note">${nV}本の動画を保存済み${pend ? `（${pend}チャンネル分は次に開いたときに取得）` : ''}。1チャンネルにつき最新${FULL_PAGES * 50}本まで保存します。それより古い動画は、検索画面の「YouTubeで古い動画も探す」で探せます。</p>
    <button class="btn sm ghost" data-act="reindex">保存し直す</button>
  </div>
  <div class="sec"><h3>YouTube APIキー</h3>
    <p class="note">動画の取得に必要です（無料）。キーはこのスマホの中だけに保存されます。</p>
    <div class="row"><input type="password" id="apiKey" value="${esc(S.apiKey)}" placeholder="AIza…" autocomplete="off">
      <button class="btn sm ghost" data-act="showkey">表示</button></div>
    <details><summary style="margin-top:10px;font-size:14px">APIキーの作り方</summary>
      <ol class="steps">
        <li>パソコンで <a href="https://console.cloud.google.com/" target="_blank" rel="noopener">Google Cloud Console</a> を開き、Googleアカウントでログイン</li>
        <li>「プロジェクトを選択」→「新しいプロジェクト」で作成</li>
        <li>「APIとサービス」→「ライブラリ」で「YouTube Data API v3」を「有効にする」</li>
        <li>「APIとサービス」→「認証情報」→「認証情報を作成」→「APIキー」</li>
        <li>APIの制限は「YouTube Data API v3」、アプリケーションの制限は「ウェブサイト」にしてこのアプリのアドレスを登録</li>
        <li>キーをコピーして上の欄に貼り付け</li>
      </ol></details>
  </div>
  <div class="sec"><h3>バックアップ</h3>
    <p class="note">テーマとチャンネルの設定をテキストでコピーできます。機種変更のときは、貼り付けて「読み込む」。</p>
    <div class="row"><button class="btn sm ghost" data-act="export">設定をコピー</button></div>
    <textarea id="importBox" placeholder="ここにバックアップを貼り付け" style="margin-top:10px"></textarea>
    <div class="row"><button class="btn sm ghost" data-act="import">読み込む</button></div>
  </div>`;
}

async function onSettingsSubmit(e) {
  const f = e.target.closest('form'); if (!f) return;
  e.preventDefault();
  const act = f.dataset.act, t = S.themes.find(x => x.id === f.dataset.t);
  const btn = f.querySelector('button');
  try {
    if (act === 'addtheme') {
      const id = uid();
      S.themes.push({ id, name: f.n.value.trim(), channels: [] });
      if (!S.current) S.current = id;
    } else if (act === 'addch') {
      S.apiKey = $('#apiKey').value.trim();
      if (!S.apiKey) throw new Error('先にYouTube APIキーを入れてね（下の欄）');
      btn.disabled = true; btn.textContent = '検索中…';
      const c = await resolveChannel(f.q.value);
      if (t.channels.some(x => x.id === c.id)) throw new Error('もう登録されています');
      const other = allChannels().find(x => x.id === c.id); // 別テーマで登録済みなら保存状況を引き継ぐ
      if (other?.full) c.full = other.full;
      t.channels.push(c);
      const last = ls.get(LAST, {}); delete last[t.id]; ls.set(LAST, last);
      toast(c.title + ' を追加しました');
    }
    save(); renderSettings();
  } catch (err) {
    toast(err.message);
    if (btn) { btn.disabled = false; btn.textContent = '追加'; }
  }
}

async function onSettingsClick(e) {
  const b = e.target.closest('[data-act]'); if (!b || b.tagName === 'FORM' || b.tagName === 'INPUT') return;
  const act = b.dataset.act, t = S.themes.find(x => x.id === b.dataset.t);
  const i = S.themes.indexOf(t);
  if (act === 'delch') {
    t.channels = t.channels.filter(c => c.id !== b.dataset.id);
    if (!allChannels().some(c => c.id === b.dataset.id)) await deleteChannelVideos(b.dataset.id);
  }
  else if (act === 'up' && i > 0) S.themes.splice(i - 1, 0, S.themes.splice(i, 1)[0]);
  else if (act === 'down' && i < S.themes.length - 1) S.themes.splice(i + 1, 0, S.themes.splice(i, 1)[0]);
  else if (act === 'deltheme') {
    if (b.dataset.armed !== '1') { b.dataset.armed = '1'; b.textContent = '削除'; b.style.width = 'auto'; b.style.color = 'var(--acc)'; toast('もう一度押すと「' + t.name + '」を削除します'); return; }
    S.themes.splice(i, 1);
    const keep = new Set(allChannels().map(c => c.id));
    for (const c of t.channels) if (!keep.has(c.id)) await deleteChannelVideos(c.id);
  }
  else if (act === 'showkey') { const k = $('#apiKey'); k.type = k.type === 'password' ? 'text' : 'password'; return; }
  else if (act === 'clearhist') {
    if (b.dataset.armed !== '1') { b.dataset.armed = '1'; b.textContent = 'もう一度押すと消します'; return; }
    ls.del(HIST); ls.del(YTH); W = null; toast('履歴を消しました');
  }
  else if (act === 'reindex') {
    allChannels().forEach(c => c.full = false); save();
    toast('次に一覧を開いたときに保存し直します');
    backfill();
  }
  else if (act === 'export') {
    const data = JSON.stringify({ themes: S.themes.map(t => ({ id: t.id, name: t.name, channels: t.channels.map(({ full, ...c }) => c) })), hideShorts: S.hideShorts, recs: S.recs });
    navigator.clipboard?.writeText(data).then(() => toast('コピーしました（APIキーは含みません）'), () => { $('#importBox').value = data; toast('下の欄に出力しました。長押しでコピーしてね'); });
    return;
  }
  else if (act === 'import') {
    try {
      const d = JSON.parse($('#importBox').value);
      if (!Array.isArray(d.themes)) throw 0;
      S = Object.assign(defaults(), d, { apiKey: S.apiKey, current: null });
      S.themes.forEach(t => { t.channels ||= []; });
      ls.del(LAST);
      toast('読み込みました');
    } catch { toast('バックアップの形式が正しくありません'); return; }
  }
  else return;
  save(); renderSettings();
}

/* ---------- 操作 ---------- */
$('#tabs').addEventListener('click', e => { const b = e.target.closest('[data-id]'); if (b) selectTheme(b.dataset.id); });
$('#main').addEventListener('click', e => {
  const v = e.target.closest('[data-v]'); if (v) return openPlayer(v.dataset.v);
  const sc = e.target.closest('[data-scope]'); if (sc) { scope = sc.dataset.scope; qShown = 30; return render(); }
  const vw = e.target.closest('[data-view]'); if (vw) { S.view = vw.dataset.view; shown = 20; save(); window.scrollTo(0, 0); return render(); }
  const a = e.target.closest('[data-act]'); if (!a) return;
  if (a.dataset.act === 'settings') openSettings();
  if (a.dataset.act === 'more') { shown += 20; render(); }
  if (a.dataset.act === 'qmore') { qShown += 30; renderResults(); }
  if (a.dataset.act === 'deep') deepSearch();
});
let qT;
$('#main').addEventListener('input', e => {
  if (e.target.id !== 'q') return;
  clearTimeout(qT); qT = setTimeout(() => { query = e.target.value; qShown = 30; renderResults(); }, 150);
});
$('#main').addEventListener('submit', e => { e.preventDefault(); $('#q')?.blur(); });
$('#btnSearch').addEventListener('click', openSearch);
$('#btnRefresh').addEventListener('click', () => refresh(true));
$('#btnSettings').addEventListener('click', openSettings);
$('#btnSClose').addEventListener('click', () => closeSettings());
$('#btnClose').addEventListener('click', () => closePlayer());
$('#btnClose2').addEventListener('click', () => closePlayer());
$('#btnFull').addEventListener('click', toggleFull);
$('#btnBg').addEventListener('click', openInYouTube);
$('#btnMin').addEventListener('click', () => minimizePlayer());
$('#btnReplay').addEventListener('click', () => { $('#pend').hidden = true; player?.seekTo(0); player?.playVideo(); });
$('#sbody').addEventListener('submit', onSettingsSubmit);
$('#sbody').addEventListener('click', onSettingsClick);
$('#sbody').addEventListener('change', async e => {
  const el = e.target;
  if (el.id === 'ythFile' && el.files[0]) {
    const label = $('label[for=ythFile]'); label.textContent = '読み込み中…';
    try {
      const r = await importYtHistory(el.files[0]);
      toast(`${r.total}本の履歴を取り込みました（登録チャンネルの動画は${r.mine}本）`);
    } catch (err) { toast(err.message); }
    renderSettings();
    return;
  }
  if (el.id === 'apiKey') { S.apiKey = el.value.trim(); save(); }
  if (el.id === 'hideShorts') { S.hideShorts = el.checked; save(); }
  if (el.id === 'recs') { S.recs = el.checked; save(); }
  if (el.dataset.act === 'rename') { const t = S.themes.find(x => x.id === el.dataset.t); t.name = el.value.trim() || '無題'; save(); }
});
// Androidの「戻る」で一番上の画面だけ閉じる
window.addEventListener('popstate', () => {
  if (ignorePop) { ignorePop = false; return; }
  if (!$('#player').hidden && !isMini()) return minimizePlayer(true); // 「戻る」は閉じずに小さくする
  if (!$('#settings').hidden) return closeSettings(true);
  if (mode === 'search') return closeSearch(true);
});

// 横スワイプでテーマ切り替え
let sx = null, sy = 0;
$('#main').addEventListener('touchstart', e => { sx = e.touches[0].clientX; sy = e.touches[0].clientY; }, { passive: true });
$('#main').addEventListener('touchend', e => {
  if (sx === null) return;
  if (e.target.closest('.rscroll')) { sx = null; return; }
  const dx = e.changedTouches[0].clientX - sx, dy = e.changedTouches[0].clientY - sy; sx = null;
  if (Math.abs(dx) < 70 || Math.abs(dy) > Math.abs(dx) * 0.6) return;
  const i = S.themes.indexOf(theme()), n = S.themes[i + (dx < 0 ? 1 : -1)];
  if (n) selectTheme(n.id);
}, { passive: true });

document.addEventListener('visibilitychange', () => { if (!document.hidden && mode === 'feed') refresh(false); });
// 新しい版が公開されたら自動で切り替える（動画を見ていないときだけ再読み込み）
if ('serviceWorker' in navigator) {
  const hadCtl = !!navigator.serviceWorker.controller;
  let pendingReload = false;
  const reloadIfIdle = () => {
    if ($('#player').hidden && $('#settings').hidden) location.reload(); else pendingReload = true;
  };
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (hadCtl) reloadIfIdle(); });
  navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then(reg => {
    document.addEventListener('visibilitychange', () => { if (!document.hidden) reg.update().catch(() => {}); });
  }).catch(() => {});
  // 動画やプレーヤーを閉じたあとに、保留していた再読み込みをする
  document.addEventListener('click', () => { if (pendingReload) setTimeout(() => { if ($('#player').hidden && $('#settings').hidden) location.reload(); }, 300); });
}

load();
if (!S.current && S.themes[0]) S.current = S.themes[0].id;
render();
loadVideos().then(async () => {
  render();
  await refresh(false);
  // 手が空いたときに、おすすめ・検索の並び替え用の計算を先に済ませておく
  const warm = () => { const t = theme(); if (t) prepTaste(new Set(t.channels.map(c => c.id)), () => { if (mode === 'feed' && S.view === 'recs') render(); }); };
  (window.requestIdleCallback || (f => setTimeout(f, 1500)))(warm, { timeout: 4000 });
  backfill();
});
}
