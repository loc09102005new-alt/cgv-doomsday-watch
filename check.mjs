// Theo dõi suất chiếu Avengers: Doomsday tại CGV Vincom Mỹ Tho, báo về điện thoại qua ntfy.
// Chạy: node check.mjs                  -> kiểm tra 1 lần
//       node check.mjs --loop 340       -> lặp mỗi 5 phút trong 340 phút (dùng cho GitHub Actions)
// Cấu hình qua biến môi trường (có giá trị mặc định bên dưới). NTFY_TOPIC là bắt buộc.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { execSync } from 'node:child_process';

const CFG = {
  slug: process.env.MOVIE_SLUG || 'avengers-doomsday',
  movieName: process.env.MOVIE_NAME || 'Avengers: Doomsday',
  siteId: process.env.SITE_ID || '100',
  siteName: process.env.SITE_NAME || 'CGV Vincom Mỹ Tho',
  dates: (process.env.DATES || '20261216,20261217,20261218').split(',').map((s) => s.trim()),
  topic: process.env.NTFY_TOPIC,
  endTime: Date.parse(process.env.END_TIME || '2026-12-18T23:59:00+07:00'),
  stateFile: process.env.STATE_FILE || 'state.json',
  gitPersist: process.env.GIT_PERSIST === '1', // GitHub Actions: commit state.json để lần chạy sau đọc được
  everyMs: 5 * 60 * 1000,
};
if (!CFG.topic) throw new Error('Thiếu NTFY_TOPIC');

const CGV = 'https://www.cgv.vn/default';
const MOVIE_URL = `${CGV}/${CFG.slug}.html`;
const API_URL = `${CGV}/cinemas/product/ajaxschedule/`;
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const NO_SHOWS = 'không có suất chiếu';
const ERROR_ALERT_AFTER_MS = 30 * 60 * 1000;
const WEEKDAYS = ['Chủ Nhật', 'Thứ Hai', 'Thứ Ba', 'Thứ Tư', 'Thứ Năm', 'Thứ Sáu', 'Thứ Bảy'];

const log = (...a) => console.log(new Date().toISOString(), ...a);

// ---------- CGV ----------

async function fetchText(url, init = {}) {
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(45000),
    headers: { 'User-Agent': UA, 'Accept-Language': 'vi-VN,vi;q=0.9', ...(init.headers || {}) },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} tại ${url}`);
  const cookies = (res.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ');
  return { text, cookies };
}

async function findBookingCode() {
  const page = await fetchText(MOVIE_URL);
  if (!page.text.includes('ajaxschedule')) throw new Error('Trang phim CGV trả về nội dung lạ (có thể bị chặn bot)');
  let m = page.text.match(/Quickbooking\('(\d+)'\)/);
  if (m) return { code: m[1], cookies: page.cookies };
  for (const path of ['movies/now-showing.html', 'movies/coming-soon-1.html']) {
    const list = await fetchText(`${CGV}/${path}`);
    const i = list.text.indexOf(`/${CFG.slug}.html`);
    if (i < 0) continue;
    const end = list.text.indexOf('film-lists', i);
    m = list.text.slice(i, end > 0 ? end : i + 8000).match(/Quickbooking\('(\d+)'\)/);
    if (m) return { code: m[1], cookies: page.cookies };
  }
  return { code: null, cookies: page.cookies };
}

async function fetchSchedule(code, dy, cookies) {
  const { text } = await fetchText(API_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'X-Requested-With': 'XMLHttpRequest',
      Referer: MOVIE_URL,
      ...(cookies ? { Cookie: cookies } : {}),
    },
    body: `id=${encodeURIComponent(code)}&dy=${encodeURIComponent(dy)}`,
  });
  if (text.includes(NO_SHOWS)) return null;
  if (!text.includes('tabs-cgv-movie')) throw new Error(`API lịch chiếu trả về nội dung lạ (ngày ${dy})`);
  return text;
}

function parseShowtimes(html, dy) {
  const re = /<dt class="tab">\s*<span>([^<]+)<\/span>|<h3>([^<]+)<\/h3>|<a href="([^"]*\/site\/(\d+)\/seq\/(\d+)\/dy\/(\d+))">\s*<span>([^<]+)<\/span>/g;
  let format = '';
  const out = [];
  for (const m of html.matchAll(re)) {
    if (m[1]) format = m[1].trim();
    else if (m[3] && m[4] === CFG.siteId && m[6] === dy) out.push({ seq: m[5], dy, time: m[7].trim(), format, url: m[3] });
  }
  return out;
}

async function check() {
  const { code, cookies } = await findBookingCode();
  if (!code) return { saleOpen: false, shows: [] };
  const shows = [];
  for (const dy of CFG.dates) {
    const html = await fetchSchedule(code, dy, cookies);
    if (html) shows.push(...parseShowtimes(html, dy));
  }
  return { saleOpen: true, code, shows };
}

// ---------- ntfy ----------

async function notify(msg) {
  const res = await fetch('https://ntfy.sh/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ topic: CFG.topic, ...msg }),
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`ntfy lỗi HTTP ${res.status}: ${await res.text()}`);
  log('Đã gửi thông báo:', msg.title);
}

function dateLabel(dy) {
  const y = +dy.slice(0, 4), mo = +dy.slice(4, 6), d = +dy.slice(6, 8);
  return `${WEEKDAYS[new Date(Date.UTC(y, mo - 1, d)).getUTCDay()]} ${String(d).padStart(2, '0')}/${String(mo).padStart(2, '0')}`;
}

function formatShows(shows) {
  const byDate = new Map();
  for (const s of shows) {
    if (!byDate.has(s.dy)) byDate.set(s.dy, new Map());
    const byFmt = byDate.get(s.dy);
    if (!byFmt.has(s.format)) byFmt.set(s.format, []);
    byFmt.get(s.format).push(s.time);
  }
  const lines = [];
  for (const dy of [...byDate.keys()].sort()) {
    lines.push(`📅 ${dateLabel(dy)}`);
    for (const [fmt, times] of byDate.get(dy)) lines.push(`  • ${fmt || 'Suất chiếu'}: ${times.sort().join(', ')}`);
  }
  return lines.join('\n');
}

// ---------- Trạng thái ----------

function loadState() {
  if (existsSync(CFG.stateFile)) return JSON.parse(readFileSync(CFG.stateFile, 'utf8'));
  return { saleNotified: false, seen: [], errNotified: false };
}

function saveState(state) {
  writeFileSync(CFG.stateFile, JSON.stringify(state, null, 2) + '\n');
  if (!CFG.gitPersist) return;
  try {
    execSync(`git add ${CFG.stateFile} && git commit -q -m "Cập nhật trạng thái theo dõi" && git pull -q --rebase && git push -q`, { stdio: 'inherit' });
  } catch (e) {
    log('Không lưu được trạng thái lên git:', e.message);
  }
}

// ---------- Một lượt kiểm tra ----------

let lastOk = Date.now();

async function runOnce() {
  const state = loadState();
  let changed = false;
  let result;
  try {
    result = await check();
  } catch (err) {
    log('LỖI:', err.message);
    if (!state.errNotified && Date.now() - lastOk > ERROR_ALERT_AFTER_MS) {
      await notify({
        title: '⚠️ Bộ theo dõi vé CGV đang lỗi',
        message: `Hơn 30 phút không đọc được web CGV.\nLỗi: ${err.message}\nBạn nên tự vào web CGV kiểm tra.`,
        priority: 4, tags: ['warning'], click: MOVIE_URL,
      });
      state.errNotified = true;
      saveState(state);
    }
    return;
  }
  lastOk = Date.now();

  if (state.errNotified) {
    await notify({ title: '✅ Bộ theo dõi vé CGV chạy lại bình thường', message: 'Đã đọc được web CGV trở lại.', priority: 2 });
    state.errNotified = false;
    changed = true;
  }

  const seen = new Set(state.seen);
  const fresh = result.shows.filter((s) => !seen.has(s.seq));
  log(`Mở bán: ${result.saleOpen ? 'CÓ (mã ' + result.code + ')' : 'chưa'} | suất ở rạp: ${result.shows.length} | mới: ${fresh.length}`);

  if (fresh.length) {
    const first = state.seen.length === 0;
    fresh.sort((a, b) => (a.dy + a.time).localeCompare(b.dy + b.time));
    await notify({
      title: first ? `🎟️ ${CFG.movieName} đã có suất ở ${CFG.siteName}!` : `🎟️ Thêm suất ${CFG.movieName} ở ${CFG.siteName}`,
      message: `${formatShows(fresh)}\n\nBấm vào thông báo để mở trang đặt vé.`,
      priority: 5, tags: ['tada', 'movie_camera'], click: fresh[0].url,
      actions: [{ action: 'view', label: 'Trang phim CGV', url: MOVIE_URL, clear: false }],
    });
    for (const s of fresh) seen.add(s.seq);
    state.seen = [...seen];
    state.saleNotified = true;
    changed = true;
  } else if (result.saleOpen && !state.saleNotified) {
    await notify({
      title: `🔔 ${CFG.movieName} đã mở bán vé trên CGV`,
      message: `CGV đã mở bán, nhưng ${CFG.siteName} chưa có suất ngày ${CFG.dates.map((d) => d.slice(6) + '/' + d.slice(4, 6)).join(', ')}.\nSẽ báo tiếp ngay khi rạp có suất.`,
      priority: 4, tags: ['bell'], click: MOVIE_URL,
    });
    state.saleNotified = true;
    changed = true;
  }
  if (changed) saveState(state);
}

// ---------- Main ----------

const loopIdx = process.argv.indexOf('--loop');
const loopMinutes = loopIdx > 0 ? Number(process.argv[loopIdx + 1]) : 0;
const stopAt = Math.min(Date.now() + loopMinutes * 60 * 1000, CFG.endTime);

if (Date.now() > CFG.endTime) {
  log('Đã qua thời gian theo dõi, không làm gì.');
} else {
  do {
    const started = Date.now();
    try { await runOnce(); } catch (e) { log('LỖI không mong muốn:', e.message); }
    const wait = CFG.everyMs - (Date.now() - started);
    if (Date.now() + wait >= stopAt) break;
    await new Promise((r) => setTimeout(r, wait));
  } while (true);
  log('Kết thúc lượt chạy.');
}
