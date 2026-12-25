/* FocusApp · 前端逻辑
 * 所有数据都保存在学生自己的 Google 账号里：
 *   云端硬盘 / FocusApp / 「FocusApp 数据」表格（结构化数据）
 *   云端硬盘 / FocusApp / backgrounds（背景图）、notes（笔记文件）
 *   Google 日历（只读，用于显示近期日程）
 * 没有中央服务器，也没有老师的数据库。 */

const CFG = window.FOCUS_CONFIG;
const SCOPES = [
  'openid', 'email', 'profile',
  'https://www.googleapis.com/auth/drive.file',
  'https://www.googleapis.com/auth/spreadsheets',
  'https://www.googleapis.com/auth/calendar.readonly',
].join(' ');
const TABS = ['todos', 'goals', 'logs', 'exams', 'scores', 'notes', 'alarms', 'settings'];
const SUBJECTS = ['Bahasa Melayu', 'Bahasa Cina', 'English', 'Matematik', 'Science', 'Sejarah', 'Geografi'];
const A_LINE = 82;
const DEFAULT_POMO = { focus: 25, short: 5, long: 15 };
const DEFAULT_TOOLS = [
  { id: 'tool-gemini', name: 'Gemini', url: 'https://gemini.google.com' },
  { id: 'tool-chatgpt', name: 'ChatGPT', url: 'https://chatgpt.com' },
  { id: 'tool-drive', name: 'Google 云端硬盘', url: 'https://drive.google.com' },
  { id: 'tool-ytm', name: 'YouTube Music', url: 'https://music.youtube.com' },
];
const PHASE_NAME = { focus: '专注', short: '短休息', long: '长休息' };
const QUOTES = ['小步也是前进。', '先做五分钟，再决定要不要继续。', '复习不是看完，是能答出来。', '错题是最好的老师。'];
const JSON_H = { 'Content-Type': 'application/json' };
const SYNC_TEXT = { saving: '正在保存…', saved: '已保存到你的云端硬盘', error: '未能保存，网络恢复后会自动重试', '': '' };

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
const pad = (n) => String(n).padStart(2, '0');
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const safeUrl = (u) => (/^https:\/\/[^\s]+$/i.test(u || '') ? u : '');
const emptyState = (msg) => `<p class="empty">${esc(msg)}</p>`;

function todayISO() {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
function daysUntil(dateStr) {
  const t = new Date(); t.setHours(0, 0, 0, 0);
  const d = new Date(dateStr + 'T00:00:00');
  return Math.round((d - t) / 86400000);
}

const S = {
  token: null, expiresAt: 0, user: null,
  folderId: null, bgFolderId: null, thumbFolderId: null, notesFolderId: null, sheetId: null,
  data: Object.fromEntries(TABS.map((t) => [t, t === 'settings' ? {} : []])),
  dirty: new Set(), saveTimer: null, retryTimer: null,
  bgUrls: {}, thumbUrls: {}, bgFiles: [],
  pomo: { phase: 'focus', count: 0, running: false, left: DEFAULT_POMO.focus * 60, endAt: 0 },
  page: 'home',
};
let tokenClient = null;
let refreshing = null;
let lastAlarmMinute = '';

/* ================= 登录与令牌 ================= */

function initAuth() {
  if (!window.google?.accounts?.oauth2) {
    showLogin('无法加载 Google 登录，请检查网络后刷新页面。');
    return;
  }
  tokenClient = google.accounts.oauth2.initTokenClient({
    client_id: CFG.clientId,
    scope: SCOPES,
    callback: onToken,
    error_callback: (err) => {
      pendingReject?.(err);
      if (!S.user) showLogin('没有完成登录，请再试一次。');
    },
  });
  const saved = JSON.parse(localStorage.getItem('focusapp-token') || 'null');
  if (saved && saved.expiresAt > Date.now()) {
    S.token = saved.token;
    S.expiresAt = saved.expiresAt;
    showLoginMsg('正在打开你的学习空间…');
    start().catch(() => {
      localStorage.removeItem('focusapp-token');
      showLogin('登录已过期，请重新登录。');
    });
  } else if (localStorage.getItem('focusapp-known')) {
    ensureToken(false).catch(() => showLogin(''));
  } else {
    showLogin('');
  }
}

let pendingResolve = null;
let pendingReject = null;

function ensureToken(interactive = false) {
  if (S.token && Date.now() < S.expiresAt) return Promise.resolve();
  if (refreshing) return refreshing;
  refreshing = new Promise((res, rej) => {
    pendingResolve = res;
    pendingReject = rej;
    tokenClient.requestAccessToken({ prompt: interactive ? 'select_account' : '' });
  }).finally(() => { refreshing = null; });
  return refreshing;
}

async function onToken(resp) {
  if (resp.error) {
    pendingReject?.(new Error(resp.error));
    showLogin('登录没有完成，请再试一次。');
    return;
  }
  S.token = resp.access_token;
  S.expiresAt = Date.now() + (resp.expires_in - 60) * 1000;
  localStorage.setItem('focusapp-token', JSON.stringify({ token: S.token, expiresAt: S.expiresAt }));
  pendingResolve?.();
  if (!S.user) {
    showLoginMsg('正在打开你的学习空间…');
    try {
      await start();
    } catch (err) {
      console.error(err);
      showLogin('读取数据时出错，请检查网络后重新登录。');
    }
  }
}

async function api(url, opts = {}, retry = true) {
  await ensureToken();
  const res = await fetch(url, {
    ...opts,
    headers: { Authorization: `Bearer ${S.token}`, ...(opts.headers || {}) },
  });
  if (res.status === 401 && retry) {
    S.token = null;
    return api(url, opts, false);
  }
  if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 200)}`);
  return res.status === 204 ? null : res.json();
}

async function apiBlob(url) {
  await ensureToken();
  const res = await fetch(url, { headers: { Authorization: `Bearer ${S.token}` } });
  if (!res.ok) throw new Error(`${res.status}`);
  return res.blob();
}

/* ================= 初始化学生的空间 ================= */

async function start() {
  S.user = await api('https://www.googleapis.com/oauth2/v3/userinfo');
  localStorage.setItem('focusapp-known', '1');
  $('#user-name').textContent = S.user.given_name || S.user.name || '';
  loadCache();
  showApp();
  renderAll();
  setSync(S.dirty.size ? 'saving' : '');

  S.folderId = await findOrCreateFolder('FocusApp');
  [S.bgFolderId, S.notesFolderId] = await Promise.all([
    findOrCreateFolder('backgrounds', S.folderId),
    findOrCreateFolder('notes', S.folderId),
  ]);
  S.thumbFolderId = await findOrCreateFolder('thumbs', S.bgFolderId);
  S.sheetId = await findOrCreateSheet();

  await loadData();
  renderAll();
  applyBackground();
  if (S.dirty.size) flushSave(); else setSync('saved');
  loadBackgrounds();
  loadCalendar();
}

async function findOrCreateFolder(name, parent = 'root') {
  const q = `name='${name}' and mimeType='application/vnd.google-apps.folder' and '${parent}' in parents and trashed=false`;
  const r = await api(`https://www.googleapis.com/drive/v3/files?${new URLSearchParams({ q, fields: 'files(id)' })}`);
  if (r.files[0]) return r.files[0].id;
  const c = await api('https://www.googleapis.com/drive/v3/files?fields=id', {
    method: 'POST', headers: JSON_H,
    body: JSON.stringify({ name, mimeType: 'application/vnd.google-apps.folder', parents: [parent] }),
  });
  return c.id;
}

async function findOrCreateSheet() {
  const name = 'FocusApp 数据';
  const q = `name='${name}' and mimeType='application/vnd.google-apps.spreadsheet' and '${S.folderId}' in parents and trashed=false`;
  const r = await api(`https://www.googleapis.com/drive/v3/files?${new URLSearchParams({ q, fields: 'files(id)' })}`);
  if (r.files[0]) return r.files[0].id;

  const s = await api('https://sheets.googleapis.com/v4/spreadsheets', {
    method: 'POST', headers: JSON_H,
    body: JSON.stringify({ properties: { title: name }, sheets: TABS.map((t) => ({ properties: { title: t } })) }),
  });
  await api(`https://www.googleapis.com/drive/v3/files/${s.spreadsheetId}?addParents=${S.folderId}&removeParents=root&fields=id`, { method: 'PATCH' });
  await api(`https://sheets.googleapis.com/v4/spreadsheets/${s.spreadsheetId}/values:batchUpdate`, {
    method: 'POST', headers: JSON_H,
    body: JSON.stringify({
      valueInputOption: 'RAW',
      data: TABS.map((t) => ({ range: `${t}!A1`, values: [[t === 'settings' ? '{}' : '[]']] })),
    }),
  });
  return s.spreadsheetId;
}

/* ================= 数据读写与自动保存 ================= */

async function loadData() {
  const q = TABS.map((t) => `ranges=${encodeURIComponent(t + '!A1')}`).join('&');
  const r = await api(`https://sheets.googleapis.com/v4/spreadsheets/${S.sheetId}/values:batchGet?${q}`);
  r.valueRanges.forEach((vr, i) => {
    const t = TABS[i];
    if (S.dirty.has(t)) return; // 本地还有未同步的改动，先保留本地版本
    const raw = vr.values?.[0]?.[0];
    try {
      S.data[t] = raw ? JSON.parse(raw) : (t === 'settings' ? {} : []);
    } catch (err) {
      console.warn('无法读取表格中的数据：', t, err);
    }
  });
  saveCache();
}

function markDirty(tab) {
  S.dirty.add(tab);
  saveCache();
  setSync('saving');
  clearTimeout(S.saveTimer);
  S.saveTimer = setTimeout(flushSave, 800);
}

async function flushSave() {
  if (!S.dirty.size || !S.sheetId) return;
  const tabs = [...S.dirty];
  S.dirty.clear();
  try {
    await api(`https://sheets.googleapis.com/v4/spreadsheets/${S.sheetId}/values:batchUpdate`, {
      method: 'POST', headers: JSON_H,
      body: JSON.stringify({
        valueInputOption: 'RAW',
        data: tabs.map((t) => ({ range: `${t}!A1`, values: [[JSON.stringify(S.data[t])]] })),
      }),
    });
    setSync(S.dirty.size ? 'saving' : 'saved');
    saveCache();
  } catch (err) {
    console.error(err);
    tabs.forEach((t) => S.dirty.add(t));
    saveCache();
    setSync('error');
    clearTimeout(S.retryTimer);
    S.retryTimer = setTimeout(flushSave, 30000);
  }
}

function setSync(state) {
  const el = $('#sync');
  el.textContent = SYNC_TEXT[state] ?? '';
  el.dataset.state = state;
}

window.addEventListener('online', flushSave);

// 本地缓存：页面立即显示，断网时仍可查看和编辑
const cacheKey = () => `focusapp-cache-${S.user.sub}`;
function saveCache() {
  if (!S.user) return;
  localStorage.setItem(cacheKey(), JSON.stringify({ data: S.data, dirty: [...S.dirty] }));
}
function loadCache() {
  try {
    const c = JSON.parse(localStorage.getItem(cacheKey()) || 'null');
    if (c) {
      S.data = { ...S.data, ...c.data };
      c.dirty?.forEach((t) => S.dirty.add(t));
    }
  } catch { /* 缓存损坏就忽略 */ }
}

/* ================= 页面切换 ================= */

function showApp() {
  $('#view-login').hidden = true;
  $('#view-app').hidden = false;
  go(S.page);
}
function showLogin(msg) {
  $('#view-login').hidden = false;
  $('#view-app').hidden = true;
  showLoginMsg(msg || '');
}
function showLoginMsg(m) { $('#login-msg').textContent = m; }

const MODULE_KEYS = ['todo', 'goals', 'notes', 'calendar', 'tools', 'search'];

// 把模块卡片移入对应的独立页面；原位置留下一个隐藏的标记，关闭时放回去
function putModuleInPage(key) {
  const el = $('#' + key);
  const slot = $('#win-' + key + ' .slot');
  if (!el || !slot || el.closest('.win')) return;
  const marker = document.createElement('span');
  marker.hidden = true;
  marker.dataset.marker = key;
  el.replaceWith(marker);
  slot.append(el);
}

function returnModuleHome(key) {
  const el = $('#' + key);
  const marker = $(`[data-marker="${key}"]`);
  if (el && marker) marker.replaceWith(el);
}

function go(page) {
  S.page = page;
  $$('.page').forEach((p) => p.classList.toggle('is-active', p.id === `page-${page}`));
  $$('[data-page]').forEach((b) => {
    const on = b.dataset.page === page;
    b.classList.toggle('is-current', on);
    if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  });
  document.body.classList.toggle('mode-ambient', page === 'ambient');
  document.body.classList.toggle('mode-focus', page === 'focus');
  renderTimers();
  renderDockState();
}

function jump(id) {
  go('home');
  requestAnimationFrame(() => {
    const el = document.getElementById(id);
    if (!el) return;
    el.closest('details')?.setAttribute('open', '');
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.classList.remove('flash');
    void el.offsetWidth;
    el.classList.add('flash');
    el.querySelector('input, select, button')?.focus({ preventScroll: true });
  });
}

function toggleFullscreen() {
  if (!document.fullscreenElement) {
    document.documentElement.requestFullscreen?.().catch(() => toast('这个浏览器不支持全屏，可以按 F11 试试。'));
  } else {
    document.exitFullscreen();
  }
}

/* ================= 渲染：主页模块 ================= */

function renderAll() {
  renderGreeting();
  renderExams();
  renderAlarms();
  renderTodos();
  renderGoals();
  renderLogs();
  renderScores();
  renderNotes();
  renderTools();
  renderTimers();
  applyLayout();
  ['focus', 'short', 'long'].forEach((k) => {
    const el = $('#set-' + k);
    if (el && document.activeElement !== el) el.value = pomoMinutes(k);
  });
  if (!$('#log-date').value) $('#log-date').value = todayISO();
  if (!$('#score-date').value) $('#score-date').value = todayISO();
  if (!$('#exam-date').min) $('#exam-date').min = todayISO();
}

function renderGreeting() {
  const h = new Date().getHours();
  const part = h < 12 ? '早上好' : h < 18 ? '下午好' : '晚上好';
  const name = S.user?.given_name ? `，${S.user.given_name}` : '';
  $('#greet').textContent = part + name;
  $('#quote').textContent = QUOTES[new Date().getDate() % QUOTES.length];
}

function renderExams() {
  const list = S.data.exams.slice().sort((a, b) => a.date.localeCompare(b.date));
  $('#exam-list').innerHTML = list.length
    ? list.map((e) => {
        const d = daysUntil(e.date);
        const txt = d > 0 ? `还有 ${d} 天` : d === 0 ? '就是今天' : `已过 ${-d} 天`;
        return `<div class="item">
          <div class="grow"><strong>${esc(e.name)}</strong><span class="muted">${esc(e.type)} · ${esc(e.date)}</span></div>
          <span class="pill">${txt}</span>
          <button class="icon-btn" data-del="exams:${e.id}" aria-label="删除考试 ${esc(e.name)}">×</button>
        </div>`;
      }).join('')
    : emptyState('还没有考试。在下方添加你的第一场考试。');
}

function renderAlarms() {
  $('#alarm-list').innerHTML = S.data.alarms.length
    ? S.data.alarms.map((a) => `<div class="item">
        <label class="grow row"><input type="checkbox" data-alarm="${a.id}" ${a.on ? 'checked' : ''}>
          <span class="text">${esc(a.time)} ${esc(a.label)}</span></label>
        <button class="icon-btn" data-del="alarms:${a.id}" aria-label="删除闹钟 ${esc(a.time)}">×</button>
      </div>`).join('')
    : emptyState('还没有闹钟。');
}

function renderTodos() {
  $('#todo-list').innerHTML = S.data.todos.length
    ? S.data.todos.map((t) => `<div class="item ${t.done ? 'done' : ''}">
        <input type="checkbox" data-toggle="todos:${t.id}" ${t.done ? 'checked' : ''} aria-label="完成 ${esc(t.text)}">
        <span class="text">${esc(t.text)}</span>
        ${t.subject ? `<span class="pill">${esc(t.subject)}</span>` : ''}
        <button class="icon-btn" data-del="todos:${t.id}" aria-label="删除待办 ${esc(t.text)}">×</button>
      </div>`).join('')
    : emptyState('今天没有待办。');
}

function renderGoals() {
  $('#goal-list').innerHTML = S.data.goals.length
    ? S.data.goals.map((g) => `<div class="item">
        <div class="grow">
          <strong>${esc(g.title)}</strong>
          <span class="muted">${esc(g.type)} · 截止 ${esc(g.due)}</span>
          <div class="row">
            <input type="range" min="0" max="100" step="5" value="${g.progress}" data-progress="goals:${g.id}" aria-label="${esc(g.title)} 的进度">
            <span class="pill">${g.progress}%</span>
          </div>
        </div>
        <button class="icon-btn" data-del="goals:${g.id}" aria-label="删除目标 ${esc(g.title)}">×</button>
      </div>`).join('')
    : emptyState('还没有目标。设定一个达成日期，开始追踪。');
}

function renderLogs() {
  const logs = S.data.logs.slice().sort((a, b) => b.date.localeCompare(a.date));
  const week = logs.filter((l) => daysUntil(l.date) >= -6);
  const practice = week.reduce((s, l) => s + (+l.practice || 0), 0);
  $('#log-week').textContent = `近 7 天：${week.length} 条记录，练习 ${practice} 题`;
  $('#log-list').innerHTML = logs.length
    ? logs.slice(0, 8).map((l) => `<div class="item">
        <div class="grow">
          <strong>${esc(l.subject)} · ${esc(l.content)}</strong>
          <span class="muted">${esc(l.date)} · 进度 ${l.progress ?? 0}% · 掌握 ${l.mastery}/5 · 练习 ${l.practice ?? 0} 题</span>
        </div>
        <button class="icon-btn" data-del="logs:${l.id}" aria-label="删除记录">×</button>
      </div>`).join('')
    : emptyState('还没有学习记录。每学完一段，记下来。');
}

function renderScores() {
  $('#a-line').textContent = A_LINE;
  const targets = S.data.settings.targets || {};
  $('#score-list').innerHTML = SUBJECTS.map((subj) => {
    const mine = S.data.scores.filter((s) => s.subject === subj).sort((a, b) => b.date.localeCompare(a.date));
    const latest = mine[0]?.score;
    const target = targets[subj] ?? A_LINE;
    let status;
    if (latest == null) status = '<span class="pill">暂无成绩</span>';
    else if (latest >= target) status = '<span class="pill ok">已达目标</span>';
    else status = `<span class="pill">还差 ${Math.ceil(target - latest)} 分</span>`;
    return `<div class="item">
      <div class="grow">
        <strong>${esc(subj)}</strong>
        <span class="muted">最近 ${latest ?? '—'}% · 目标
          <input type="number" min="0" max="100" value="${target}" data-target="${esc(subj)}" aria-label="${esc(subj)} 的目标分数"
            style="flex:0 0 72px;padding:4px 8px;margin-left:4px">%
        </span>
      </div>
      ${status}
    </div>`;
  }).join('');
}

function renderNotes() {
  $('#note-list').innerHTML = S.data.notes.length
    ? S.data.notes.map((n) => `<div class="item">
        <div class="grow"><strong>${esc(n.title)}</strong><span class="muted">${n.kind === 'file' ? '云端硬盘文件' : '链接'}</span></div>
        <a class="btn btn-ghost" href="${esc(safeUrl(n.link))}" target="_blank" rel="noopener">打开</a>
        <button class="icon-btn" data-del="notes:${n.id}" aria-label="删除笔记 ${esc(n.title)}">×</button>
      </div>`).join('')
    : emptyState('还没有笔记。上传一个文件，或粘贴云端硬盘链接。');
}

function renderTools() {
  const tools = S.data.settings.tools || DEFAULT_TOOLS;
  $('#tool-list').innerHTML = tools.map((t) => `<div class="item">
      <div class="grow"><strong>${esc(t.name)}</strong></div>
      <a class="btn btn-ghost" href="${esc(safeUrl(t.url))}" target="_blank" rel="noopener">打开</a>
      <button class="icon-btn" data-tool-del="${t.id}" aria-label="删除工具 ${esc(t.name)}">×</button>
    </div>`).join('');
}

// 手机端次要模块默认收起；电脑端始终展开
function applyLayout() {
  const grid = $('.grid');
  const btn = $('#more-toggle');
  if (!grid || !btn) return;
  const open = innerWidth >= 900 ? true : !!S.data.settings.moreOpen;
  grid.classList.toggle('more-collapsed', !open);
  btn.setAttribute('aria-expanded', String(open));
  btn.textContent = open ? '收起更多功能' : '更多功能（笔记、日历、工具、搜索）';
}

/* ================= 日历（只读） ================= */

async function loadCalendar() {
  const box = $('#cal-list');
  box.innerHTML = '<p class="muted">正在读取日历…</p>';
  try {
    const params = new URLSearchParams({
      timeMin: new Date().toISOString(), maxResults: '5', singleEvents: 'true', orderBy: 'startTime',
    });
    const r = await api(`https://www.googleapis.com/calendar/v3/calendars/primary/events?${params}`);
    box.innerHTML = r.items?.length
      ? r.items.map((ev) => `<div class="item"><div class="grow">
          <strong>${esc(ev.summary || '（无标题）')}</strong>
          <span class="muted">${esc(fmtEventTime(ev))}</span></div></div>`).join('')
      : emptyState('近期没有日程。');
  } catch (err) {
    console.error(err);
    box.innerHTML = '<p class="msg error">无法读取日历。请检查网络，或在设置中重新登录授权。</p>';
  }
}

function fmtEventTime(ev) {
  if (ev.start?.date) {
    return new Date(ev.start.date + 'T00:00:00').toLocaleDateString('zh-Hans-MY', { month: 'short', day: 'numeric', weekday: 'short' });
  }
  const s = ev.start?.dateTime;
  return s ? new Date(s).toLocaleString('zh-Hans-MY', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
}

/* ================= 考试倒数：翻页时钟（精确到秒） ================= */
// 考试默认从当天 08:00 开始计时
const EXAM_START_TIME = '08:00:00';

function flipGroup(label, digits) {
  const cells = Array.from({ length: digits }, () => '<div class="flip-card"><span>0</span></div>').join('');
  return `<div class="flip-group"><div class="flip-pair">${cells}</div><span class="flip-unit">${label}</span></div>`;
}

function renderExamHero() {
  const box = $('#exam-hero');
  if (!box) return;
  const now = Date.now();
  const next = S.data.exams
    .map((e) => ({ ...e, t: new Date(e.date + 'T' + EXAM_START_TIME).getTime() }))
    .filter((e) => e.t > now)
    .sort((a, b) => a.t - b.t)[0];

  if (!next) {
    if (box.dataset.exam !== '') {
      box.dataset.exam = '';
      box.innerHTML = emptyState('添加一场考试后，这里会显示精确到秒的倒计时。');
    }
    return;
  }

  // 第一次或换了考试时，先生成结构
  if (box.dataset.exam !== next.id) {
    box.dataset.exam = next.id;
    box.innerHTML = `
      <p class="exam-hero-name">${esc(next.name)} · ${esc(next.type)} · ${esc(next.date)} ${EXAM_START_TIME.slice(0, 5)}</p>
      <div class="flip-row">
        ${flipGroup('天', 3)}
        <span class="flip-sep" aria-hidden="true">:</span>
        ${flipGroup('小时', 2)}
        <span class="flip-sep" aria-hidden="true">:</span>
        ${flipGroup('分钟', 2)}
        <span class="flip-sep" aria-hidden="true">:</span>
        ${flipGroup('秒', 2)}
      </div>`;
  }

  // 计算剩余时间，拼成 3+2+2+2 位数字
  const diff = Math.max(0, Math.floor((next.t - now) / 1000));
  const days = Math.min(999, Math.floor(diff / 86400));
  const hh = Math.floor((diff % 86400) / 3600);
  const mm = Math.floor((diff % 3600) / 60);
  const ss = diff % 60;
  const digits = String(days).padStart(3, '0') + pad(hh) + pad(mm) + pad(ss);

  // 只有数字变化的那一格才翻转
  const cards = $$('.flip-card', box);
  cards.forEach((card, i) => {
    const span = card.querySelector('span');
    const ch = digits[i];
    if (span.textContent !== ch) {
      span.textContent = ch;
      card.classList.remove('flip');
      void card.offsetWidth;
      card.classList.add('flip');
    }
  });
}

/* ================= 番茄钟与闹钟 ================= */

const pomoMinutes = (phase) => (S.data.settings.pomo ?? DEFAULT_POMO)[phase];
const durationOf = (phase) => pomoMinutes(phase) * 60;

function remaining() {
  return S.pomo.running ? Math.max(0, Math.ceil((S.pomo.endAt - Date.now()) / 1000)) : S.pomo.left;
}

function pomoToggle() {
  if (S.pomo.running) {
    S.pomo.left = remaining();
    S.pomo.running = false;
    S.pomo.endAt = 0;
  } else {
    if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission();
    S.pomo.endAt = Date.now() + S.pomo.left * 1000;
    S.pomo.running = true;
  }
  renderTimers();
}

function pomoReset() {
  S.pomo.running = false;
  S.pomo.endAt = 0;
  S.pomo.left = durationOf(S.pomo.phase);
  renderTimers();
}

function pomoSetPhase(phase) {
  S.pomo.phase = phase;
  pomoReset();
}

function pomoFinish() {
  beep();
  notify(`${PHASE_NAME[S.pomo.phase]}结束了`);
  if (S.pomo.phase === 'focus') {
    S.pomo.count += 1;
    S.pomo.phase = S.pomo.count % 4 === 0 ? 'long' : 'short';
  } else {
    S.pomo.phase = 'focus';
  }
  S.pomo.running = false;
  S.pomo.endAt = 0;
  S.pomo.left = durationOf(S.pomo.phase);
  renderTimers();
}

function renderTimers() {
  const left = remaining();
  const txt = `${pad(Math.floor(left / 60))}:${pad(left % 60)}`;
  ['#mini-time', '#focus-time', '#amb-time'].forEach((s) => { const el = $(s); if (el) el.textContent = txt; });
  const name = PHASE_NAME[S.pomo.phase];
  ['#mini-phase', '#amb-phase'].forEach((s) => { const el = $(s); if (el) el.textContent = name; });
  $$('[data-pomo-toggle]').forEach((b) => { b.textContent = S.pomo.running ? '暂停' : '开始'; });
  $$('[data-phase]').forEach((b) => {
    const on = b.dataset.phase === S.pomo.phase;
    b.setAttribute('aria-checked', String(on));
    b.classList.toggle('is-on', on);
  });
  $('#dots').innerHTML = [0, 1, 2, 3].map((i) => `<span class="dot ${i < S.pomo.count % 4 ? 'on' : ''}"></span>`).join('');
  document.title = S.pomo.running ? `${txt} · FocusApp` : 'FocusApp';
  const total = durationOf(S.pomo.phase) || 1;
  const pct = ((1 - left / total) * 100).toFixed(2);
  $$('.progress-line').forEach((el) => el.style.setProperty('--p', pct));
}

function pomoTick() {
  if (S.pomo.running && remaining() === 0) pomoFinish();
}

function checkAlarms() {
  const now = new Date();
  const hm = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
  if (hm === lastAlarmMinute) return;
  lastAlarmMinute = hm;
  S.data.alarms.filter((a) => a.on && a.time === hm).forEach((a) => {
    beep();
    notify(a.label ? `闹钟：${a.label}` : '闹钟时间到了');
  });
}

function beep() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.frequency.value = 880;
    g.gain.setValueAtTime(0.2, ctx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 1.2);
    o.connect(g).connect(ctx.destination);
    o.start();
    o.stop(ctx.currentTime + 1.2);
  } catch { /* 浏览器不允许自动播放声音时忽略 */ }
}

function notify(text) {
  toast(text);
  if ('Notification' in window && Notification.permission === 'granted') {
    new Notification('FocusApp', { body: text });
  }
}

function tick() {
  const now = new Date();
  const clock = $('#clock');
  if (clock) clock.textContent = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
  pomoTick();
  checkAlarms();
  renderTimers();
  renderExamHero();
}

/* ================= 背景与上传 ================= */

async function applyBackground() {
  const layer = $('#bg-layer');
  const id = S.data.settings.bg;
  if (!id) {
    $('#bg-img').removeAttribute('src');
    layer.classList.remove('has-image');
    lumData = null;
    tuneInk();
    return;
  }
  try {
    if (!S.bgUrls[id]) {
      S.bgUrls[id] = URL.createObjectURL(await apiBlob(`https://www.googleapis.com/drive/v3/files/${id}?alt=media`));
    }
    const img = $('#bg-img');
    img.onload = () => {
      buildLuminanceMap(img);
      tuneInk();
    };
    img.src = S.bgUrls[id];
    layer.classList.add('has-image');
  } catch (err) {
    console.error(err);
    toast('背景图读取失败，已换回默认背景。');
    S.data.settings.bg = null;
    markDirty('settings');
    applyBackground();
  }
}

async function loadBackgrounds() {
  const q = `'${S.bgFolderId}' in parents and trashed=false and mimeType contains 'image/'`;
  try {
    const r = await api(`https://www.googleapis.com/drive/v3/files?${new URLSearchParams({ q, fields: 'files(id,name)', orderBy: 'createdTime desc', pageSize: '200' })}`);
    S.bgFiles = r.files;
    renderBgGrid();
  } catch (err) {
    console.error(err);
    $('#bg-grid').innerHTML = '<p class="msg error">无法读取背景列表，请检查网络后重新打开背景面板。</p>';
  }
}

function renderBgGrid() {
  const grid = $('#bg-grid');
  if (!S.bgFiles.length) {
    grid.innerHTML = emptyState('还没有自定义背景。上传一张图片，就能用在氛围模式中。');
    return;
  }
  grid.innerHTML = S.bgFiles.map((f) => {
    const on = S.data.settings.bg === f.id;
    return `<div class="bg-item">
      <button class="bg-thumb" data-bg="${f.id}" aria-pressed="${on}" aria-label="使用背景 ${esc(f.name)}">
        <img alt="" data-thumb="${f.id}">
      </button>
      <button class="bg-del" data-bgdel="${f.id}" aria-label="删除背景 ${esc(f.name)}">×</button>
    </div>`;
  }).join('');
  S.bgFiles.forEach((f) => loadThumb(f.id));
}

async function loadThumb(id) {
  try {
    const tid = S.data.settings.bgThumbs?.[id] || id;
    if (!S.thumbUrls[id]) {
      S.thumbUrls[id] = URL.createObjectURL(await apiBlob(`https://www.googleapis.com/drive/v3/files/${tid}?alt=media`));
    }
    const img = $(`[data-thumb="${id}"]`);
    if (img) img.src = S.thumbUrls[id];
  } catch { /* 缩略图失败时保留空白占位 */ }
}

async function makeThumb(file) {
  const bmp = await createImageBitmap(file);
  const w = 480;
  const h = Math.round((bmp.height * w) / bmp.width);
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  c.getContext('2d').drawImage(bmp, 0, 0, w, h);
  bmp.close?.();
  return new Promise((res) => c.toBlob(res, 'image/jpeg', 0.8));
}

// 可续传上传：支持大文件，并显示进度
async function uploadFile(blob, parent, name, onProgress = () => {}) {
  await ensureToken();
  const type = blob.type || 'application/octet-stream';
  const init = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${S.token}`,
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Type': type,
      'X-Upload-Content-Length': String(blob.size),
    },
    body: JSON.stringify({ name, parents: [parent] }),
  });
  if (!init.ok) throw new Error(`init ${init.status}`);
  const location = init.headers.get('Location');
  return new Promise((res, rej) => {
    const x = new XMLHttpRequest();
    x.open('PUT', location);
    x.setRequestHeader('Content-Type', type);
    x.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
    x.onload = () => (x.status < 300 ? res(JSON.parse(x.responseText)) : rej(new Error(`upload ${x.status}`)));
    x.onerror = () => rej(new Error('network'));
    x.send(blob);
  });
}

async function handleBgUpload(file) {
  if (!file.type.startsWith('image/')) {
    toast('请选择图片文件（JPG、PNG、WebP 等）。');
    return;
  }
  const bar = $('#bg-progress');
  bar.hidden = false;
  bar.value = 0;
  try {
    const up = await uploadFile(file, S.bgFolderId, file.name, (p) => { bar.value = p * 0.9; });
    const thumb = await makeThumb(file);
    const tf = await uploadFile(thumb, S.thumbFolderId, `thumb_${up.id}.jpg`, (p) => { bar.value = 0.9 + p * 0.1; });
    S.data.settings.bgThumbs = { ...(S.data.settings.bgThumbs || {}), [up.id]: tf.id };
    S.data.settings.bg = up.id;
    markDirty('settings');
    await loadBackgrounds();
    applyBackground();
    toast('背景已添加并应用。');
  } catch (err) {
    console.error(err);
    toast('上传没有成功，请检查网络后再试。');
  } finally {
    bar.hidden = true;
  }
}

async function deleteBg(id) {
  try {
    await api(`https://www.googleapis.com/drive/v3/files/${id}`, { method: 'DELETE' });
    const tid = S.data.settings.bgThumbs?.[id];
    if (tid) api(`https://www.googleapis.com/drive/v3/files/${tid}`, { method: 'DELETE' }).catch(() => {});
    if (S.data.settings.bg === id) {
      S.data.settings.bg = null;
      markDirty('settings');
      applyBackground();
    }
    delete S.bgUrls[id];
    delete S.thumbUrls[id];
    await loadBackgrounds();
    toast('背景已删除。');
  } catch (err) {
    console.error(err);
    toast('删除没有成功，请再试一次。');
  }
}

/* ================= 媒体（Spotify / YouTube） ================= */

function setupMedia() {
  $$('[data-spotify]').forEach((slot) => {
    const h = +slot.dataset.h || 152;
    slot.innerHTML = CFG.spotifyPlaylistId
      ? `<iframe title="Spotify 播放器" height="${h}" loading="lazy" allow="autoplay; clipboard-write; encrypted-media; picture-in-picture"
           src="https://open.spotify.com/embed/playlist/${encodeURIComponent(CFG.spotifyPlaylistId)}?utm_source=generator"></iframe>`
      : '<p class="empty">在 config.js 中填入 Spotify 播放列表 ID 后，这里会显示播放器。</p>';
  });
  $$('[data-youtube]').forEach((slot) => {
    slot.innerHTML = CFG.youtubePlaylistId
      ? `<iframe title="YouTube 播放列表" height="152" loading="lazy" allow="accelerometer; autoplay; encrypted-media; picture-in-picture"
           src="https://www.youtube.com/embed/videoseries?list=${encodeURIComponent(CFG.youtubePlaylistId)}"></iframe>`
      : '<p class="empty">在 config.js 中填入 YouTube 播放列表 ID 后，这里会显示播放器。</p>';
  });
}

/* ================= 提示 ================= */

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove('show'), 3200);
}

/* ================= 设置 ================= */

function openSettings() {
  const current = S.data.settings.theme || 'auto';
  $$('#dlg-settings [data-theme]').forEach((b) => {
    const on = b.dataset.theme === current;
    b.setAttribute('aria-checked', String(on));
    b.classList.toggle('is-on', on);
  });
  const dlg = $('#dlg-settings');
  if (!dlg.open) dlg.showModal();
}

function signOut() {
  if (S.token) google.accounts.oauth2.revoke(S.token, () => {});
  if (S.user) localStorage.removeItem(cacheKey()); // 共用电脑时清掉本地缓存
  localStorage.removeItem('focusapp-known');
  localStorage.removeItem('focusapp-token');
  location.reload();
}

/* ================= 事件绑定 ================= */

function bind() {
  $('#btn-login').addEventListener('click', () => {
    ensureToken(true).catch(() => showLogin('登录没有完成，请再试一次。'));
  });

  // 下拉框里的科目选项
  $$('select[data-subjects]').forEach((sel) => {
    const blank = sel.dataset.blank ? `<option value="">${esc(sel.dataset.blank)}</option>` : '';
    sel.innerHTML = blank + SUBJECTS.map((s) => `<option>${esc(s)}</option>`).join('');
  });

  $('#exam-form').addEventListener('submit', (e) => {
    e.preventDefault();
    S.data.exams.push({ id: uid(), name: $('#exam-name').value.trim(), type: $('#exam-type').value, date: $('#exam-date').value });
    markDirty('exams'); e.target.reset(); renderAll();
  });

  $('#alarm-form').addEventListener('submit', (e) => {
    e.preventDefault();
    S.data.alarms.push({ id: uid(), time: $('#alarm-time').value, label: $('#alarm-label').value.trim(), on: true });
    markDirty('alarms'); e.target.reset(); renderAll();
  });

  $('#todo-form').addEventListener('submit', (e) => {
    e.preventDefault();
    S.data.todos.push({ id: uid(), text: $('#todo-text').value.trim(), subject: $('#todo-subject').value, done: false });
    markDirty('todos'); e.target.reset(); renderAll();
  });

  $('#goal-form').addEventListener('submit', (e) => {
    e.preventDefault();
    S.data.goals.push({ id: uid(), title: $('#goal-title').value.trim(), type: $('#goal-type').value, due: $('#goal-due').value, progress: 0 });
    markDirty('goals'); e.target.reset(); renderAll();
  });

  $('#log-form').addEventListener('submit', (e) => {
    e.preventDefault();
    S.data.logs.push({
      id: uid(), date: $('#log-date').value, subject: $('#log-subject').value,
      content: $('#log-content').value.trim(),
      progress: clamp(+$('#log-progress').value || 0, 0, 100),
      mastery: +$('#log-mastery').value,
      practice: Math.max(0, +$('#log-practice').value || 0),
    });
    markDirty('logs'); e.target.reset(); renderAll();
  });

  $('#score-form').addEventListener('submit', (e) => {
    e.preventDefault();
    S.data.scores.push({ id: uid(), subject: $('#score-subject').value, score: clamp(+$('#score-value').value, 0, 100), date: $('#score-date').value });
    markDirty('scores'); e.target.reset(); renderAll();
  });

  $('#tool-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const url = safeUrl($('#tool-url').value.trim());
    if (!url) { toast('网址需要以 https:// 开头。'); return; }
    const tools = (S.data.settings.tools || DEFAULT_TOOLS).slice();
    tools.push({ id: uid(), name: $('#tool-name').value.trim(), url });
    S.data.settings.tools = tools;
    markDirty('settings'); e.target.reset(); renderAll();
  });

  $('#note-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const title = $('#note-title').value.trim();
    const link = $('#note-link').value.trim();
    const file = $('#note-file').files[0];
    try {
      if (file) {
        toast('正在上传…');
        const up = await uploadFile(file, S.notesFolderId, file.name);
        S.data.notes.push({ id: uid(), title: title || file.name, link: `https://drive.google.com/file/d/${up.id}/view`, kind: 'file' });
      } else if (safeUrl(link)) {
        S.data.notes.push({ id: uid(), title: title || '未命名笔记', link: safeUrl(link), kind: 'link' });
      } else {
        toast('请上传文件，或粘贴以 https:// 开头的链接。');
        return;
      }
      markDirty('notes');
      e.target.reset();
      renderAll();
      toast('笔记已保存。');
    } catch (err) {
      console.error(err);
      toast('上传没有成功，请检查网络后再试。');
    }
  });

  $('#search-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const q = $('#search-q').value.trim();
    if (!q) return;
    window.open(`https://www.google.com/search?q=${encodeURIComponent(q)}`, '_blank', 'noopener');
  });

  $('#bg-file').addEventListener('change', (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (file) handleBgUpload(file);
  });

  $('#bg-open').addEventListener('click', (e) => {
    const panel = $('#bg-panel');
    panel.hidden = !panel.hidden;
    e.currentTarget.setAttribute('aria-expanded', String(!panel.hidden));
    if (!panel.hidden) loadBackgrounds();
  });

  $('#set-save').addEventListener('click', () => {
    const v = (id, d, lo, hi) => clamp(+$(id).value || d, lo, hi);
    S.data.settings.pomo = {
      focus: v('#set-focus', DEFAULT_POMO.focus, 1, 90),
      short: v('#set-short', DEFAULT_POMO.short, 1, 30),
      long: v('#set-long', DEFAULT_POMO.long, 1, 60),
    };
    markDirty('settings');
    if (!S.pomo.running) pomoReset();
    $('#dlg-settings').close();
    toast('设置已保存。');
  });
  $('#set-cancel').addEventListener('click', () => $('#dlg-settings').close());
  $$('#dlg-settings [data-theme]').forEach((b) => {
    b.addEventListener('click', () => {
      S.data.settings.theme = b.dataset.theme;
      markDirty('settings');
      openSettings();
      tuneInk();
    });
  });
  $('#btn-signout').addEventListener('click', signOut);
  $('#btn-settings').addEventListener('click', openSettings);

  // 点击事件委托
  document.addEventListener('click', (e) => {
    const t = e.target;
    const winBtn = t.closest('[data-win-min], [data-win-max], [data-win-close]');
    if (winBtn) {
      const w = winBtn.closest('.win');
      const key = w.id.replace('win-', '');
      if (winBtn.hasAttribute('data-win-min')) minWin(key);
      else if (winBtn.hasAttribute('data-win-max')) w.classList.toggle('max');
      else closeWin(key);
      return;
    }
    const del = t.closest('[data-del]');
    if (del) {
      const [tab, id] = del.dataset.del.split(':');
      S.data[tab] = S.data[tab].filter((x) => x.id !== id);
      markDirty(tab);
      renderAll();
      return;
    }
    const toolDel = t.closest('[data-tool-del]');
    if (toolDel) {
      S.data.settings.tools = (S.data.settings.tools || DEFAULT_TOOLS).filter((x) => x.id !== toolDel.dataset.toolDel);
      markDirty('settings');
      renderAll();
      return;
    }
    const bgDel = t.closest('[data-bgdel]');
    if (bgDel) { e.stopPropagation(); deleteBg(bgDel.dataset.bgdel); return; }
    const bg = t.closest('[data-bg]');
    if (bg) {
      S.data.settings.bg = bg.dataset.bg;
      markDirty('settings');
      applyBackground();
      renderBgGrid();
      return;
    }
    const pg = t.closest('[data-page]');
    if (pg) {
      pg.classList.remove('bounce');
      void pg.offsetWidth;
      pg.classList.add('bounce');
      setTimeout(() => pg.classList.remove('bounce'), 600);
      if (MODULE_KEYS.includes(pg.dataset.page)) dockWindow(pg.dataset.page);
      else go(pg.dataset.page);
      return;
    }
    const jp = t.closest('[data-jump]');
    if (jp) { jump(jp.dataset.jump); return; }
    if (t.closest('[data-fullscreen]')) { toggleFullscreen(); return; }
    const ph = t.closest('#page-focus [data-phase]');
    if (ph) { pomoSetPhase(ph.dataset.phase); return; }
    if (t.closest('[data-pomo-toggle]')) { pomoToggle(); return; }
    if (t.closest('[data-pomo-reset]')) { pomoReset(); return; }
  });

  document.addEventListener('change', (e) => {
    const t = e.target;
    if (t.dataset.toggle) {
      const [tab, id] = t.dataset.toggle.split(':');
      const it = S.data[tab].find((x) => x.id === id);
      if (it) { it.done = t.checked; markDirty(tab); renderAll(); }
    }
    if (t.dataset.progress) {
      const id = t.dataset.progress.split(':')[1];
      const g = S.data.goals.find((x) => x.id === id);
      if (g) { g.progress = +t.value; markDirty('goals'); renderGoals(); }
    }
    if (t.dataset.target) {
      S.data.settings.targets = { ...(S.data.settings.targets || {}), [t.dataset.target]: clamp(+t.value || 0, 0, 100) };
      markDirty('settings');
      renderScores();
    }
    if (t.dataset.alarm) {
      const a = S.data.alarms.find((x) => x.id === t.dataset.alarm);
      if (a) { a.on = t.checked; markDirty('alarms'); }
    }
  });

  // 手机端“更多功能”按钮：记住展开状态
  $('#more-toggle').addEventListener('click', () => {
    S.data.settings.moreOpen = !S.data.settings.moreOpen;
    markDirty('settings');
    applyLayout();
  });

  window.addEventListener('resize', () => {
    applyLayout();
    const img = $('#bg-img');
    if (img && img.complete && img.naturalWidth) buildLuminanceMap(img);
    tuneInk();
  });
}

/* ================= 独立窗口：像 Windows 一样管理多个应用窗口 ================= */
// 每个窗口的状态：closed（关闭，模块在主页）/ open（打开）/ min（最小化，模块仍在窗口里）
let winZ = 40;
let winCount = 0;

const winEl = (key) => $('#win-' + key);
const winState = (key) => winEl(key)?.dataset.state || 'closed';

function focusWin(key) {
  const w = winEl(key);
  if (!w) return;
  w.style.zIndex = ++winZ;
  $$('.win').forEach((x) => x.classList.toggle('active', x === w));
  renderDockState();
}

function openWin(key) {
  const w = winEl(key);
  if (!w) return;
  putModuleInPage(key);
  if (!w.dataset.placed) {
    // 新窗口依次错开位置，像 Windows 一样不会完全重叠
    const off = (winCount++ % 6) * 34;
    const left = Math.max(40, (innerWidth - 780) / 2) + off;
    w.style.left = Math.round(left) + 'px';
    w.style.top = 120 + off + 'px';
    w.dataset.placed = '1';
  }
  w.dataset.state = 'open';
  w.hidden = false;
  w.classList.remove('opening');
  void w.offsetWidth;
  w.classList.add('opening');
  focusWin(key);
}

function closeWin(key) {
  const w = winEl(key);
  if (!w) return;
  w.dataset.state = 'closed';
  w.hidden = true;
  w.classList.remove('active', 'max');
  returnModuleHome(key);
  renderDockState();
}

function minWin(key) {
  const w = winEl(key);
  if (!w) return;
  w.dataset.state = 'min';
  w.hidden = true;
  w.classList.remove('active');
  renderDockState();
}

// 任务栏图标：关闭则打开；最小化则恢复；已在最前则最小化；否则置于最前
function dockWindow(key) {
  const state = winState(key);
  if (state === 'closed') openWin(key);
  else if (state === 'min') openWin(key);
  else if (winEl(key).classList.contains('active')) minWin(key);
  else focusWin(key);
}

function renderDockState() {
  $$('.dock [data-page]').forEach((b) => {
    const key = b.dataset.page;
    if (!MODULE_KEYS.includes(key)) return;
    const state = winState(key);
    b.classList.toggle('open', state === 'open');
    b.classList.toggle('min', state === 'min');
    b.classList.toggle('is-current', state === 'open' && !!winEl(key).classList.contains('active'));
  });
}

function initWindows() {
  $$('.win').forEach((w) => {
    const key = w.id.replace('win-', '');
    const bar = w.querySelector('.win-bar');
    const grip = w.querySelector('.win-resize');

    // 点击窗口任何地方，都会把它置于最前
    w.addEventListener('pointerdown', () => focusWin(key));

    // 拖动标题栏
    bar.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button') || w.classList.contains('max') || innerWidth < 700) return;
      const r = w.getBoundingClientRect();
      const dx = e.clientX - r.left;
      const dy = e.clientY - r.top;
      const move = (ev) => {
        w.style.left = clamp(ev.clientX - dx, -r.width + 120, innerWidth - 120) + 'px';
        w.style.top = clamp(ev.clientY - dy, 40, innerHeight - 80) + 'px';
      };
      const up = () => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
    });

    // 拖动右下角调整大小
    grip.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      const r = w.getBoundingClientRect();
      const sx = e.clientX;
      const sy = e.clientY;
      const move = (ev) => {
        w.style.width = Math.max(340, r.width + ev.clientX - sx) + 'px';
        w.style.height = Math.max(260, r.height + ev.clientY - sy) + 'px';
      };
      const up = () => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
    });
  });
  renderDockState();
}

// ===== 自适应文字颜色：根据背景图每个区域的亮度，决定文字用深色还是浅色 =====
let lumData = null;
let lumW = 0;
let lumH = 0;

// 把背景图按“铺满屏幕”的方式缩小成一张低分辨率图，用来取样亮度
function buildLuminanceMap(img) {
  if (!img.naturalWidth) return;
  const W = 96;
  const H = Math.max(54, Math.round((W * innerHeight) / innerWidth));
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const cx = c.getContext('2d', { willReadFrequently: true });
  const imgRatio = img.naturalWidth / img.naturalHeight;
  const boxRatio = W / H;
  let sx = 0, sy = 0, sw = img.naturalWidth, sh = img.naturalHeight;
  if (imgRatio > boxRatio) {
    sw = sh * boxRatio;
    sx = (img.naturalWidth - sw) / 2;
  } else {
    sh = sw / boxRatio;
    sy = (img.naturalHeight - sh) / 2;
  }
  cx.drawImage(img, sx, sy, sw, sh, 0, 0, W, H);
  lumData = cx.getImageData(0, 0, W, H).data;
  lumW = W;
  lumH = H;
}

// 计算屏幕上某个矩形区域的平均亮度（0 = 黑，1 = 白）
function luminanceIn(rect) {
  if (!lumData) return 0;
  const sx = innerWidth / lumW;
  const sy = innerHeight / lumH;
  const x0 = clamp(Math.floor(rect.left / sx), 0, lumW - 1);
  const x1 = clamp(Math.ceil(rect.right / sx), 0, lumW - 1);
  const y0 = clamp(Math.floor(rect.top / sy), 0, lumH - 1);
  const y1 = clamp(Math.ceil(rect.bottom / sy), 0, lumH - 1);
  let sum = 0;
  let n = 0;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const i = (y * lumW + x) * 4;
      sum += (0.2126 * lumData[i] + 0.7152 * lumData[i + 1] + 0.0722 * lumData[i + 2]) / 255;
      n++;
    }
  }
  return n ? sum / n : 0;
}

// 对每个区域设置文字颜色；主题选“深色/浅色”时强制使用
function tuneInk() {
  const mode = S.data.settings.theme || 'auto';
  const hasImage = $('#bg-layer').classList.contains('has-image');
  const targets = $$('.topbar, .greeting, .amb-tools, .amb-card, .card, .dock, .focus-wrap, .amb-music, .media, .bg-panel, .toast');

  targets.forEach((el) => {
    let light; // true = 文字用深色（背景亮）
    if (mode === 'light') light = true;
    else if (mode === 'dark') light = false;
    else if (hasImage && lumData) light = luminanceIn(el.getBoundingClientRect()) > 0.55;
    else {
      el.style.removeProperty('--ink');
      el.style.removeProperty('--ink-soft');
      el.style.removeProperty('--muted');
      el.style.color = '';
      return;
    }
    const ink = light ? '#17130D' : '#F4F1EA';
    el.style.setProperty('--ink', ink);
    el.style.setProperty('--ink-soft', light ? 'rgba(23, 19, 13, .8)' : 'rgba(244, 241, 234, .72)');
    el.style.setProperty('--muted', light ? 'rgba(23, 19, 13, .6)' : 'rgba(244, 241, 234, .5)');
    el.style.color = ink;
  });
}

// 漂浮光点：在 canvas 上缓慢上升、闪烁，营造有生命感的背景
function startBgParticles() {
  const canvas = $('#bg-canvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const parts = [];
  let w = 0, h = 0, dpr = 1;

  const resize = () => {
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    w = canvas.width = Math.floor(innerWidth * dpr);
    h = canvas.height = Math.floor(innerHeight * dpr);
  };
  const make = (anywhere) => ({
    x: Math.random() * w,
    y: anywhere ? Math.random() * h : h + 20 * dpr,
    r: (Math.random() * 1.8 + 0.8) * dpr,
    vx: (Math.random() - 0.5) * 0.18 * dpr,
    vy: -(Math.random() * 0.22 + 0.05) * dpr,
    a: Math.random() * 0.5 + 0.25,
    phase: Math.random() * Math.PI * 2,
  });

  resize();
  for (let i = 0; i < 70; i++) parts.push(make(true));
  window.addEventListener('resize', resize);

  const frame = () => {
    ctx.clearRect(0, 0, w, h);
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      p.x += p.vx;
      p.y += p.vy;
      p.phase += 0.012;
      if (p.y < -20 * dpr) parts[i] = make(false);
      if (p.x < 0) p.x = w;
      if (p.x > w) p.x = 0;
      const alpha = p.a * (0.55 + 0.45 * Math.sin(p.phase));
      const glow = p.r * 5;
      const g = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, glow);
      g.addColorStop(0, `rgba(255, 226, 180, ${alpha})`);
      g.addColorStop(1, 'rgba(255, 226, 180, 0)');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(p.x, p.y, glow, 0, Math.PI * 2);
      ctx.fill();
    }
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

window.addEventListener('load', () => {
  setupMedia();
  startBgParticles();
  initWindows();
  bind();
  initAuth();
  tick();
  setInterval(tick, 500);
});
