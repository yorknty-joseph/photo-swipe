// 照片篩選 PWA — 前端直接呼叫 Google Drive / Sheets API,不需要 Apps Script。
//
// 登入:OAuth 2.0「瀏覽器端」流程(redirect,response_type=token)。只用 Client ID,沒有密鑰。
//       拿到的 access token 有效 1 小時,只存在這台裝置的 localStorage。
// 寫入:每次滑動變成一筆「待同步操作」存進 localStorage,由背景佇列依序送出。
//       這樣復原一定排在搬移之後(不會搶跑),App 關掉或登入過期也不會遺失,下次打開會接著同步。

import { CLIENT_ID } from './config.js';

// ====== 常數(與 Apps Script 版相同,兩版可以混用同一個資料夾) ======
const CATEGORIES = { reject: '1_沒用', reference: '2_值得參考', product: '3_可研究成產品' };
const LABELS     = { reject: '沒用',   reference: '值得參考',   product: '可研究成產品' };
const LOG_SHEET_NAME = '照片篩選紀錄';
const THUMB_W = 1200, ZOOM_W = 2400;
const UNDO_MAX = 30;

const SCOPE  = 'https://www.googleapis.com/auth/drive';
const DRIVE  = 'https://www.googleapis.com/drive/v3';
const SHEETS = 'https://sheets.googleapis.com/v4/spreadsheets';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const SHEET_MIME  = 'application/vnd.google-apps.spreadsheet';

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const store = {
  get(k, d = null) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { localStorage.setItem(k, JSON.stringify(v)); },
  del(k) { localStorage.removeItem(k); },
};

// ====== 登入(OAuth redirect) ======
class AuthError extends Error {}

function appUrl() { return location.origin + location.pathname.replace(/[^/]*$/, ''); }

// selectAccount=true → 讓 Google 顯示帳號選擇畫面(第一次登入、切換帳號用)
function login(selectAccount) {
  const state = crypto.randomUUID();
  sessionStorage.setItem('ps.state', state);
  sessionStorage.setItem('ps.autoLoginAt', String(Date.now()));
  const p = new URLSearchParams({
    client_id: CLIENT_ID, redirect_uri: appUrl(), response_type: 'token',
    scope: SCOPE, include_granted_scopes: 'true', state,
  });
  if (selectAccount === true) p.set('prompt', 'select_account');
  location.assign('https://accounts.google.com/o/oauth2/v2/auth?' + p);
}

/** 從 Google 導回來時,網址 # 後面帶著 token;取出後立刻從網址列清掉。回傳錯誤訊息或 null。 */
function consumeAuthRedirect() {
  if (!location.hash || !/(access_token|error)=/.test(location.hash)) return null;
  const p = new URLSearchParams(location.hash.slice(1));
  history.replaceState(null, '', location.pathname + location.search);
  const expected = sessionStorage.getItem('ps.state');
  sessionStorage.removeItem('ps.state');
  if (p.get('error')) return p.get('error') === 'access_denied' ? '你取消了授權。' : '登入失敗:' + p.get('error');
  if (!expected || p.get('state') !== expected) return '登入驗證不符,請再登入一次。';
  if (!(p.get('scope') || '').split(' ').includes(SCOPE)) {
    return '需要勾選「查看、編輯、建立及刪除你的所有 Google 雲端硬碟檔案」權限,才能搬移照片。';
  }
  const ttl = (Number(p.get('expires_in')) || 3600) * 1000;
  store.set('ps.token', { t: p.get('access_token'), exp: Date.now() + ttl - 60_000 });
  store.set('ps.authed', true);
  return null;
}

function getToken() {
  const tok = store.get('ps.token');
  return tok && tok.exp > Date.now() ? tok.t : null;
}

// ====== Google API 呼叫 ======
let authNeeded = false;

async function gfetch(url, opts = {}) {
  for (let attempt = 0; ; attempt++) {
    const t = getToken();
    if (!t) { requireLogin(); throw new AuthError('登入已過期'); }
    const headers = { Authorization: 'Bearer ' + t, ...(opts.headers || {}) };
    if (opts.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
    const res = await fetch(url, { ...opts, headers });
    if (res.status === 401) { store.del('ps.token'); requireLogin(); throw new AuthError('登入已過期'); }
    if ((res.status === 429 || res.status >= 500) && attempt < 3) { await sleep(800 * 2 ** attempt); continue; }
    if (!res.ok) {
      let msg = res.statusText;
      try { msg = (await res.json()).error.message || msg; } catch {}
      const err = new Error(`${res.status} ${msg}`);
      err.status = res.status;
      throw err;
    }
    return res;
  }
}
async function gapi(url, opts) {
  const res = await gfetch(url, opts);
  return res.status === 204 ? null : res.json();
}

function driveUrl(path, params = {}) {
  const u = new URL(DRIVE + path);
  u.searchParams.set('supportsAllDrives', 'true');
  for (const [k, v] of Object.entries(params)) if (v != null) u.searchParams.set(k, v);
  return u.toString();
}

/** files.list,自動翻頁。driveId 有值代表來源在共用雲端硬碟。 */
async function listAll(q, fields, driveId, onPage) {
  const out = [];
  let pageToken;
  do {
    const j = await gapi(driveUrl('/files', {
      q, pageSize: 1000, pageToken, fields: `nextPageToken,files(${fields})`,
      includeItemsFromAllDrives: 'true',
      corpora: driveId ? 'drive' : 'user', driveId: driveId || null,
    }));
    out.push(...j.files);
    if (onPage) onPage(out.length);
    pageToken = j.nextPageToken;
  } while (pageToken);
  return out;
}
const chunks = (arr, n) => Array.from({ length: Math.ceil(arr.length / n) }, (_, i) => arr.slice(i * n, i * n + n));
const inParents = (ids) => '(' + ids.map((id) => `'${id}' in parents`).join(' or ') + ')';

// ====== 分類資料夾 / 紀錄試算表(每個來源資料夾只找或建一次) ======
const catFolderCache = new Map(); // `${src}:${cat}` -> Promise<folderId>

function catFolder(src, cat, driveId) {
  const key = src + ':' + cat;
  if (!catFolderCache.has(key)) {
    const p = (async () => {
      const name = CATEGORIES[cat];
      const found = await listAll(
        `'${src}' in parents and name='${name}' and mimeType='${FOLDER_MIME}' and trashed=false`, 'id', driveId);
      if (found.length) return found[0].id;
      const made = await gapi(driveUrl('/files', { fields: 'id' }), {
        method: 'POST', body: JSON.stringify({ name, mimeType: FOLDER_MIME, parents: [src] }),
      });
      return made.id;
    })();
    p.catch(() => catFolderCache.delete(key));
    catFolderCache.set(key, p);
  }
  return catFolderCache.get(key);
}

const logSheetCache = new Map(); // src -> Promise<{id, sheetId, title}>

function logSheet(src, driveId) {
  if (!logSheetCache.has(src)) {
    const p = (async () => {
      const found = await listAll(
        `'${src}' in parents and name='${LOG_SHEET_NAME}' and mimeType='${SHEET_MIME}' and trashed=false`, 'id', driveId);
      let id, created = false;
      if (found.length) id = found[0].id;
      else {
        id = (await gapi(driveUrl('/files', { fields: 'id' }), {
          method: 'POST', body: JSON.stringify({ name: LOG_SHEET_NAME, mimeType: SHEET_MIME, parents: [src] }),
        })).id;
        created = true;
      }
      const meta = await gapi(`${SHEETS}/${id}?fields=sheets.properties(sheetId,title)`);
      const { sheetId, title } = meta.sheets[0].properties;
      const sheet = { id, sheetId, title };
      if (created) {
        await gapi(`${SHEETS}/${id}/values/${rangeOf(sheet, 'A1:F1')}?valueInputOption=RAW`, {
          method: 'PUT', body: JSON.stringify({ values: [['時間', '分類', '檔名', '註解', '檔案ID', '連結']] }),
        });
        await gapi(`${SHEETS}/${id}:batchUpdate`, {
          method: 'POST', body: JSON.stringify({ requests: [
            { updateSheetProperties: { properties: { sheetId, gridProperties: { frozenRowCount: 1 } },
                                       fields: 'gridProperties.frozenRowCount' } },
            { updateDimensionProperties: { range: { sheetId, dimension: 'COLUMNS', startIndex: 3, endIndex: 4 },
                                           properties: { pixelSize: 320 }, fields: 'pixelSize' } },
          ] }),
        });
      }
      return sheet;
    })();
    p.catch(() => logSheetCache.delete(src));
    logSheetCache.set(src, p);
  }
  return logSheetCache.get(src);
}

const rangeOf = (sheet, a1) => encodeURIComponent(`'${sheet.title.replace(/'/g, "''")}'!${a1}`);
// 避免檔名/註解以 = + - @ 開頭時被試算表當成公式
const cellText = (s) => (/^[=+\-@]/.test(s || '') ? "'" + s : s || '');
function nowText() {
  const d = new Date(), z = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())} ${z(d.getHours())}:${z(d.getMinutes())}:${z(d.getSeconds())}`;
}

async function appendLog(op) {
  const sheet = await logSheet(op.src, op.driveId);
  await gapi(`${SHEETS}/${sheet.id}/values/${rangeOf(sheet, 'A:F')}:append` +
             '?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS', {
    method: 'POST',
    body: JSON.stringify({ values: [[
      op.time, LABELS[op.cat], cellText(op.name), cellText(op.note), op.id,
      `https://drive.google.com/file/d/${op.id}/view`,
    ]] }),
  });
}

async function deleteLogRow(op) {
  const sheet = await logSheet(op.src, op.driveId);
  const col = await gapi(`${SHEETS}/${sheet.id}/values/${rangeOf(sheet, 'E:E')}`);
  const rows = col.values || [];
  for (let r = rows.length - 1; r >= 1; r--) {
    if (rows[r] && rows[r][0] === op.id) {
      await gapi(`${SHEETS}/${sheet.id}:batchUpdate`, {
        method: 'POST', body: JSON.stringify({ requests: [{ deleteDimension: {
          range: { sheetId: sheet.sheetId, dimension: 'ROWS', startIndex: r, endIndex: r + 1 } } }] }),
      });
      return;
    }
  }
}

/** 把檔案從 from 搬到 to(Drive 的搬移 = 加新 parent、移除舊 parent)。 */
async function moveParents(fileId, from, to, body) {
  try {
    await gapi(driveUrl('/files/' + fileId, { addParents: to, removeParents: from, fields: 'id' }),
               { method: 'PATCH', body: JSON.stringify(body || {}) });
  } catch (e) {
    if (e instanceof AuthError) throw e;
    // 可能上次其實已經成功、只是沒收到回應 —— 檢查目前位置,已經到位就當作完成
    const f = await gapi(driveUrl('/files/' + fileId, { fields: 'parents' }));
    const parents = f.parents || [];
    if (!(parents.includes(to) && !parents.includes(from))) throw e;
  }
}

// ====== 待同步操作佇列 ======
let ops = store.get('ps.ops', []);
let working = false;
let syncError = null;

function saveOps() { store.set('ps.ops', ops); updateSync(); }
function enqueue(op) { ops.push(op); saveOps(); pump(); }

async function runOp(op) {
  const dest = await catFolder(op.src, op.cat, op.driveId);
  if (op.type === 'move') {
    if (!op.fileDone) {
      await moveParents(op.id, op.from, dest, op.note ? { description: op.note } : {});
      op.fileDone = true; saveOps();
    }
    if (!op.logDone) { await appendLog(op); op.logDone = true; saveOps(); }
  } else if (op.type === 'undo') {
    if (!op.fileDone) {
      // 只有當初寫了註解(改過描述)才還原描述,保留照片原本的描述
      await moveParents(op.id, dest, op.from, op.note ? { description: op.prevDesc || '' } : {});
      op.fileDone = true; saveOps();
    }
    if (!op.logDone) { await deleteLogRow(op); op.logDone = true; saveOps(); }
  }
}

async function pump() {
  if (working || authNeeded) return;
  working = true; updateSync();
  try {
    while (ops.length) {
      if (!navigator.onLine) { syncError = '離線中,恢復網路後會自動同步'; break; }
      const op = ops[0];
      try {
        await runOp(op);
        ops.shift(); syncError = null; saveOps();
      } catch (e) {
        if (e instanceof AuthError) break;
        op.tries = (op.tries || 0) + 1; saveOps();
        syncError = e.message;
        if (op.tries >= 4) {
          ops.shift(); saveOps();
          alert(`「${op.name}」${op.type === 'move' ? '搬移' : '復原'}失敗,已略過。\n` +
                `重新整理後它會回到正確的位置。\n\n${e.message}`);
        } else {
          await sleep(1500 * op.tries);
        }
      }
    }
  } finally {
    working = false; updateSync();
  }
}
window.addEventListener('online', () => { syncError = null; pump(); });

function updateSync() {
  const el = $('sync'), txt = $('syncText');
  el.classList.remove('pending', 'error');
  if (authNeeded && ops.length) { el.classList.add('error'); txt.textContent = `${ops.length} 筆等待登入後同步`; }
  else if (syncError) { el.classList.add('error'); txt.textContent = syncError; }
  else if (ops.length) { el.classList.add('pending'); txt.textContent = `同步中… ${ops.length} 筆`; }
  else txt.textContent = '已同步';
}

// ====== 狀態 ======
let folder = null;          // {id, name, driveId}
let queue = [];             // 還沒分類的照片 {id,name,parents,from,thumbnailLink,description}
let undoStack = [];         // {item, cat, note}
let tally = { reject: 0, reference: 0, product: 0 };
let busy = false;           // 動畫進行中,鎖定輸入
let lastCardTap = 0;

const folderKey = (k) => `ps.${folder.id}.${k}`;
const saveUndo  = () => store.set(folderKey('undo'), undoStack.map(({ item, cat, note }) =>
  ({ item: stripItem(item), cat, note })));
const saveTally = () => store.set(folderKey('tally'), tally);
const stripItem = ({ id, name, from, thumbnailLink, description }) => ({ id, name, from, thumbnailLink, description });

// ====== 讀取照片清單 ======
/** 掃描來源資料夾與所有子資料夾(跳過三個分類輸出夾),回傳所有未分類的照片。 */
async function listUnsorted(src) {
  const catNames = Object.values(CATEGORIES);
  const folders = [src.id];
  let level = [src.id];
  while (level.length) {
    const next = [];
    for (const c of chunks(level, 25)) {
      const subs = await listAll(`${inParents(c)} and mimeType='${FOLDER_MIME}' and trashed=false`,
                                 'id,name', src.driveId);
      for (const f of subs) if (!catNames.includes(f.name)) next.push(f.id);
    }
    folders.push(...next);
    level = next;
    showMsg(`正在掃描資料夾… ${folders.length}`);
  }
  const order = new Map(folders.map((id, i) => [id, i]));
  const seen = new Set();
  const imgs = [];
  for (const c of chunks(folders, 25)) {
    const got = await listAll(`${inParents(c)} and mimeType contains 'image/' and trashed=false`,
      'id,name,parents,thumbnailLink,description', src.driveId,
      (n) => showMsg(`正在讀取照片清單… ${imgs.length + n} 張`));
    for (const f of got) {
      if (seen.has(f.id)) continue;
      seen.add(f.id);
      f.from = (f.parents || []).find((p) => order.has(p)) || src.id; // 記住原本所在的資料夾,復原時搬回這裡
      imgs.push(f);
    }
  }
  imgs.sort((a, b) => order.get(a.from) - order.get(b.from) ||
                      a.name.localeCompare(b.name, undefined, { numeric: true }));
  return imgs;
}

async function start() {
  showMsg('載入中…');
  try {
    gapi(driveUrl('/about', { fields: 'user(emailAddress)' }))
      .then((a) => store.set('ps.account', a.user.emailAddress)).catch(() => {});
    const id = store.get('ps.folder');
    const f = await gapi(driveUrl('/files/' + id, { fields: 'id,name,mimeType,driveId' }));
    if (f.mimeType !== FOLDER_MIME) throw new Error('這個 ID 不是資料夾,請到設定重新貼上資料夾網址。');
    folder = { id: f.id, name: f.name, driveId: f.driveId || null };
    $('folderName').textContent = '📸 ' + f.name;
    tally = store.get(folderKey('tally'), tally);
    undoStack = store.get(folderKey('undo'), []);
    setTally();

    const all = await listUnsorted(folder);
    // 還在佇列裡沒送出的操作:最後一筆是搬移的先藏起來;最後一筆是復原的要放回來
    const last = new Map();
    for (const op of ops) if (op.src === folder.id) last.set(op.id, op);
    queue = all.filter((it) => !(last.get(it.id) && last.get(it.id).type === 'move'));
    for (const op of last.values()) {
      if (op.type === 'undo' && !queue.some((it) => it.id === op.id)) queue.unshift({ ...op.item });
    }
    render();
    pump();
  } catch (e) {
    if (e instanceof AuthError) return;
    const acct = store.get('ps.account');
    const hint = e.status === 404
      ? `目前登入的帳號${acct ? `(${acct})` : ''}看不到這個資料夾。請確認資料夾已共用給這個帳號,或到 ⚙︎ 設定切換帳號。`
      : e.message;
    showMsg('⚠️', '載入失敗', hint, ['重試', start]);
  }
}

// ====== 圖片 ======
const thumbUrl = (item, w) =>
  item.thumbnailLink ? item.thumbnailLink.replace(/=s\d+[^/]*$/, '') + '=w' + w : null;

/** 先試 Drive 的縮圖網址;縮圖不能用(過期、格式不支援)就改下載原檔。 */
function prepare(item) {
  if (!item.ready) {
    item.ready = new Promise((resolve) => {
      const url = thumbUrl(item, THUMB_W);
      if (!url) return resolve(null);
      const im = new Image();
      im.referrerPolicy = 'no-referrer';
      im.onload = () => resolve(url);
      im.onerror = () => resolve(null);
      im.src = url;
    }).then(async (url) => {
      if (url) return (item.src = url);
      try {
        const blob = await (await gfetch(driveUrl('/files/' + item.id, { alt: 'media' }))).blob();
        item.blob = true;
        return (item.src = URL.createObjectURL(blob));
      } catch { return (item.src = ''); }
    });
  }
  return item.ready;
}
function releaseImage(item) {
  if (item.blob && item.src) URL.revokeObjectURL(item.src);
  item.ready = null; item.src = null; item.blob = false;
}

// ====== 畫面 ======
const deck = $('deck');
const msgEl = $('msg');

function showMsg(...parts) {
  // showMsg(text) 或 showMsg(icon, title, detail, [buttonText, onClick])
  deck.replaceChildren();
  $('zoomBtn').style.display = 'none';
  msgEl.replaceChildren();
  msgEl.style.display = 'flex';
  if (parts.length === 1) { msgEl.textContent = parts[0]; return; }
  const [icon, title, detail, action] = parts;
  const add = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; n.textContent = text; msgEl.append(n); return n; };
  if (icon) add('div', 'big', icon);
  if (title) add('div', '', title);
  if (detail) add('div', 'err', detail);
  if (action) { const b = add('button', 'primary', action[0]); b.onclick = action[1]; }
}

function setRemain() { $('remain').textContent = folder ? queue.length : '…'; }
function setTally() { for (const k of Object.keys(CATEGORIES)) $('c-' + k).textContent = tally[k]; }

function render() {
  setRemain();
  if (authNeeded) return;
  if (!queue.length) {
    showMsg('🎉', '全部篩選完成!', '', ['重新讀取看看有沒有新照片', start]);
    return;
  }
  msgEl.style.display = 'none';
  const zb = $('zoomBtn');
  zb.style.display = 'flex';
  zb.onclick = () => openZoom(queue[0]);

  // DOM 只放最上面兩張(現在這張 + 下一張當背景)
  const want = queue.slice(0, 2).reverse();
  deck.replaceChildren();
  want.forEach((item, idx) => {
    const isTop = idx === want.length - 1;
    const card = document.createElement('div');
    card.className = 'card';
    card.style.zIndex = idx + 1;
    if (!isTop) { card.style.transform = 'scale(.96) translateY(10px)'; card.style.filter = 'brightness(.8)'; }
    const img = document.createElement('img');
    img.alt = ''; img.referrerPolicy = 'no-referrer';
    img.dataset.id = item.id;
    if (item.src) img.src = item.src;
    else prepare(item).then((src) => { if (img.isConnected) { if (src) img.src = src; else img.style.opacity = .15; } });
    card.append(img);
    for (const [cls, text] of [['stamp l', '沒用'], ['stamp r', '產品'], ['stamp u', '參考']]) {
      const s = document.createElement('div'); s.className = cls; s.textContent = text; card.append(s);
    }
    const nm = document.createElement('div'); nm.className = 'name'; nm.textContent = item.name; card.append(nm);
    deck.append(card);
    if (isTop) attachDrag(card, item);
  });
  queue.slice(0, 5).forEach(prepare); // 預先載入後面幾張
}

function requireLogin(reason) {
  if (authNeeded) return;
  authNeeded = true;
  updateSync();
  showMsg('🔑', reason || 'Google 登入已過期(每小時一次)', ops.length ? `還有 ${ops.length} 筆分類會在登入後自動同步。` : '',
          ['登入 Google', login]);
}

// ====== 拖曳 / 滑動 ======
function attachDrag(card, item) {
  let startX = 0, startY = 0, dx = 0, dy = 0, dragging = false;
  const sl = card.querySelector('.stamp.l'), sr = card.querySelector('.stamp.r'), su = card.querySelector('.stamp.u');
  const W = card.offsetWidth || 320;
  const THRESH = Math.max(90, W * 0.28);

  card.addEventListener('pointerdown', (e) => {
    if (busy) return;
    dragging = true; dx = dy = 0; card.style.transition = 'none';
    startX = e.clientX; startY = e.clientY;
    if (e.pointerId != null) card.setPointerCapture(e.pointerId);
  });
  card.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    dx = e.clientX - startX; dy = e.clientY - startY;
    card.style.transform = `translate(${dx}px,${dy}px) rotate(${dx / 18}deg)`;
    const up = dy < 0 && Math.abs(dy) > Math.abs(dx);
    sr.style.opacity = up ? 0 : Math.max(0, dx / THRESH);
    sl.style.opacity = up ? 0 : Math.max(0, -dx / THRESH);
    su.style.opacity = up ? Math.max(0, -dy / THRESH) : 0;
  });
  const end = () => {
    if (!dragging) return; dragging = false;
    if (Math.abs(dx) < 8 && Math.abs(dy) < 8) { // 點按;300ms 內連點兩下 → 放大檢視
      const now = Date.now();
      if (now - lastCardTap < 300) { lastCardTap = 0; openZoom(item); } else lastCardTap = now;
    }
    const upSwipe = dy < 0 && Math.abs(dy) > Math.abs(dx);
    if (upSwipe && -dy > THRESH) commit(item, 'reference', 0, -1);
    else if (dx > THRESH)        commit(item, 'product', 1, 0);
    else if (dx < -THRESH)       commit(item, 'reject', -1, 0);
    else {
      card.style.transition = 'transform .25s cubic-bezier(.2,.8,.3,1)';
      card.style.transform = ''; sl.style.opacity = sr.style.opacity = su.style.opacity = 0;
    }
  };
  card.addEventListener('pointerup', end);
  card.addEventListener('pointercancel', end);
}

// 分類:動畫飛出 + 排入待同步佇列
function commit(item, cat, dirX, dirY) {
  if (busy || authNeeded || queue[0] !== item) return;
  busy = true;
  const card = deck.lastElementChild;
  const fly = dirX * window.innerWidth * 1.4;
  const flyY = dirY * window.innerHeight * 1.2 || (dirX ? -40 : 0);
  card.style.transition = 'transform .35s ease-in, opacity .35s ease-in';
  card.style.transform = `translate(${fly}px,${flyY}px) rotate(${dirX * 25}deg)`;
  card.style.opacity = '0';

  const noteEl = $('note');
  const note = noteEl.value.trim();
  noteEl.value = '';

  queue.shift();
  tally[cat]++; setTally(); saveTally();
  undoStack.push({ item, cat, note });
  if (undoStack.length > UNDO_MAX) undoStack.shift();
  saveUndo();

  enqueue({
    type: 'move', id: item.id, name: item.name, src: folder.id, driveId: folder.driveId,
    from: item.from, cat, note, time: nowText(),
  });

  setTimeout(() => { busy = false; releaseImage(item); render(); }, 300);
}

function triggerBtn(cat) {
  if (busy || !queue.length) return;
  const dir = cat === 'product' ? [1, 0] : cat === 'reject' ? [-1, 0] : [0, -1];
  commit(queue[0], cat, dir[0], dir[1]);
}

// 復原:還沒送出的搬移直接取消;已送出的排一筆「搬回原資料夾」
function undo() {
  if (busy || authNeeded || !undoStack.length) return;
  const { item, cat, note } = undoStack.pop();
  saveUndo();
  tally[cat] = Math.max(0, tally[cat] - 1); setTally(); saveTally();
  $('note').value = note || '';

  const i = ops.findIndex((o) => o.type === 'move' && o.id === item.id && !o.fileDone);
  if (i > 0 || (i === 0 && !working)) {
    ops.splice(i, 1); saveOps();
  } else {
    // 佇列是依序執行的,這筆復原一定在對應的搬移(含寫紀錄)完成之後才跑
    enqueue({
      type: 'undo', id: item.id, name: item.name, src: folder.id, driveId: folder.driveId,
      from: item.from || folder.id, cat, note, prevDesc: item.description || '',
      item: stripItem(item),
    });
  }
  releaseImage(item);
  queue.unshift(item);
  render();
}

// ====== 全螢幕放大檢視 ======
const openZoom = (() => {
  const overlay = $('zoomOverlay'), img = $('zoomImg'), closeBtn = $('zoomClose');
  const MIN = 1, MAX = 6;
  let scale = 1, tx = 0, ty = 0;
  const pointers = new Map();
  let pinch = null, panStart = null;
  let lastTap = 0, lastTapX = 0, lastTapY = 0, moved = false, downT = 0;

  const W = () => overlay.clientWidth, H = () => overlay.clientHeight;
  const apply = () => { img.style.transform = `translate(${tx}px,${ty}px) scale(${scale})`; };
  function clamp() {
    if (scale <= 1) { scale = 1; tx = 0; ty = 0; return; }
    tx = Math.min(0, Math.max(-(scale - 1) * W(), tx));
    ty = Math.min(0, Math.max(-(scale - 1) * H(), ty));
  }
  const reset = () => { scale = 1; tx = 0; ty = 0; apply(); };
  function close() { overlay.classList.remove('on'); img.removeAttribute('src'); pointers.clear(); pinch = null; }

  const two = () => [...pointers.values()];
  const mid = () => { const p = two(); return { x: (p[0].x + p[1].x) / 2, y: (p[0].y + p[1].y) / 2 }; };
  const dist = () => { const p = two(); return Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y); };
  function zoomTo(ns, cx, cy) {
    ns = Math.max(MIN, Math.min(MAX, ns));
    const contentX = (cx - tx) / scale, contentY = (cy - ty) / scale;
    scale = ns; tx = cx - ns * contentX; ty = cy - ns * contentY;
    clamp(); apply();
  }

  overlay.addEventListener('pointerdown', (e) => {
    if (e.target === closeBtn) return;
    e.preventDefault();
    overlay.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    moved = false; downT = Date.now();
    if (pointers.size === 2) { pinch = { dist: dist(), scale, mid: mid(), t: { x: tx, y: ty } }; panStart = null; }
    else if (pointers.size === 1) panStart = { x: e.clientX, y: e.clientY, tx, ty };
  });
  overlay.addEventListener('pointermove', (e) => {
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size >= 2 && pinch) {
      const ns = pinch.scale * (dist() / pinch.dist);
      const cx0 = (pinch.mid.x - pinch.t.x) / pinch.scale, cy0 = (pinch.mid.y - pinch.t.y) / pinch.scale;
      const cm = mid();
      scale = Math.max(MIN, Math.min(MAX, ns));
      tx = cm.x - scale * cx0; ty = cm.y - scale * cy0;
      clamp(); apply(); moved = true;
    } else if (pointers.size === 1 && panStart) {
      const ddx = e.clientX - panStart.x, ddy = e.clientY - panStart.y;
      if (Math.abs(ddx) > 6 || Math.abs(ddy) > 6) moved = true;
      if (scale > 1) { tx = panStart.tx + ddx; ty = panStart.ty + ddy; clamp(); apply(); }
    }
  });
  function end(e) {
    if (!pointers.has(e.pointerId)) return;
    pointers.delete(e.pointerId);
    if (pointers.size < 2) pinch = null;
    if (pointers.size === 1) { const p = two()[0]; panStart = { x: p.x, y: p.y, tx, ty }; }
    if (pointers.size === 0 && !moved && Date.now() - downT < 250) {
      const now = Date.now();
      if (now - lastTap < 300 && Math.abs(e.clientX - lastTapX) < 30 && Math.abs(e.clientY - lastTapY) < 30) {
        lastTap = 0;
        if (scale > 1) reset(); else zoomTo(2.5, e.clientX, e.clientY);
      } else {
        lastTap = now; lastTapX = e.clientX; lastTapY = e.clientY;
        if (scale <= 1) setTimeout(() => { if (lastTap === now) close(); }, 300);
      }
    }
  }
  overlay.addEventListener('pointerup', end);
  overlay.addEventListener('pointercancel', end);
  closeBtn.addEventListener('click', close);
  window.addEventListener('keydown', (e) => {
    if (overlay.classList.contains('on') && e.key === 'Escape') { e.preventDefault(); close(); }
  });

  return (item) => {
    if (!item) return;
    reset();
    const hi = item.blob ? null : thumbUrl(item, ZOOM_W);
    img.onerror = () => { if (item.src && img.src !== item.src) img.src = item.src; };
    img.src = hi || item.src || '';
    overlay.classList.add('on');
  };
})();

// ====== 設定 ======
function parseFolderId(s) {
  s = (s || '').trim();
  const m = s.match(/\/folders\/([\w-]+)/) || s.match(/[?&]id=([\w-]+)/);
  const id = m ? m[1] : s;
  return /^[\w-]{10,}$/.test(id) ? id : null;
}
function openSettings(required) {
  $('folderInput').value = store.get('ps.folder') || '';
  $('settingsCancel').style.display = required ? 'none' : '';
  const signedIn = getToken() || store.get('ps.authed');
  $('signOutBtn').style.display = signedIn ? '' : 'none';
  $('accountInfo').textContent = signedIn && store.get('ps.account') ? '目前帳號:' + store.get('ps.account') : '';
  $('settings').classList.add('on');
  setTimeout(() => $('folderInput').focus(), 50);
}

let installPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault(); installPrompt = e; $('installBtn').style.display = '';
});

function bindUI() {
  document.querySelector('.btn.reject').onclick    = () => triggerBtn('reject');
  document.querySelector('.btn.reference').onclick = () => triggerBtn('reference');
  document.querySelector('.btn.product').onclick   = () => triggerBtn('product');
  $('undoBtn').onclick = undo;
  $('gearBtn').onclick = () => openSettings(false);
  $('settingsCancel').onclick = () => $('settings').classList.remove('on');
  $('settingsSave').onclick = () => {
    const id = parseFolderId($('folderInput').value);
    if (!id) { alert('看不懂這個資料夾網址/ID,請從 Google Drive 網址列整段複製貼上。'); return; }
    store.set('ps.folder', id);
    location.reload();
  };
  $('installBtn').onclick = async () => {
    if (!installPrompt) return;
    installPrompt.prompt();
    await installPrompt.userChoice;
    installPrompt = null; $('installBtn').style.display = 'none';
  };
  $('signOutBtn').onclick = () => {
    if (ops.length && !confirm(`還有 ${ops.length} 筆分類還沒同步到 Drive,登出後要等下次登入才會送出。確定登出?`)) return;
    const t = getToken();
    if (t) fetch('https://oauth2.googleapis.com/revoke?token=' + encodeURIComponent(t),
                 { method: 'POST', mode: 'no-cors' }).catch(() => {});
    store.del('ps.token'); store.del('ps.authed'); store.del('ps.account');
    location.reload();
  };

  // 鍵盤(電腦)—— 正在輸入時不攔截
  window.addEventListener('keydown', (e) => {
    if ($('zoomOverlay').classList.contains('on') || $('settings').classList.contains('on')) return;
    if (document.activeElement && document.activeElement.tagName === 'INPUT') return;
    if (e.key === 'ArrowLeft') triggerBtn('reject');
    else if (e.key === 'ArrowRight') triggerBtn('product');
    else if (e.key === 'ArrowUp') { e.preventDefault(); triggerBtn('reference'); }
    else if (e.key === 'z' || e.key === 'Z' || e.key === 'Backspace') { e.preventDefault(); undo(); }
  });
}

// ====== 啟動 ======
(function boot() {
  bindUI();
  updateSync();
  const authErr = consumeAuthRedirect();

  if (!CLIENT_ID || CLIENT_ID.startsWith('PUT_')) {
    showMsg('🛠', '還沒設定 Google Client ID', '請照 SETUP.md 把 Client ID 填進 config.js。');
    return;
  }
  if (!store.get('ps.folder')) {
    showMsg('📁', '先設定要篩選的照片資料夾', '', ['設定資料夾', () => openSettings(true)]);
    openSettings(true);
    return;
  }
  if (!getToken()) {
    // 登入過、而且不是剛失敗回來 → 直接跳去 Google(已授權過會自動秒回來)
    const recent = Date.now() - Number(sessionStorage.getItem('ps.autoLoginAt') || 0) < 30_000;
    if (!authErr && store.get('ps.authed') && !recent) { showMsg('登入中…'); login(); return; }
    authNeeded = true;
    updateSync();
    showMsg('🔑', authErr || '需要登入 Google 才能讀取 Drive 裡的照片', '', ['登入 Google', () => login(true)]);
    return;
  }
  start();
})();
