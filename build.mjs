// Call Memo 加密網站建置腳本（GitHub Actions 執行，也可以在本機跑）
// ------------------------------------------------------------
// 1. 用 EXPORT_TOKEN 向 Apps Script 拿全部 memo（明文只存在記憶體，不寫進 repo、不印進 log）
// 2. 依月份分檔：每月一個「索引檔」（公司、日期、投顧、開頭幾百字）＋ 一個「全文檔」
// 3. 每個檔案：gzip 壓縮 → AES-256-GCM 加密（金鑰 = PBKDF2-SHA256(密碼, salt, 600,000 次)）
// 4. 輸出到 dist/，由 workflow 部署到 GitHub Pages
//
// 需要的環境變數（GitHub → Settings → Secrets and variables → Actions）：
//   APPS_SCRIPT_URL  Apps Script 部署網址（結尾 /exec）
//   EXPORT_TOKEN     Apps Script 執行 makeExportToken() 產生的通關碼
//   SITE_PASSWORD    網站密碼（大家共用）

import { mkdir, rm, copyFile, writeFile } from 'node:fs/promises';
import crypto from 'node:crypto';
import zlib from 'node:zlib';

const ITERATIONS = 600000;     // PBKDF2 次數：越高越難暴力猜，瀏覽器第一次解鎖約 0.5～2 秒
const HEAD_CHARS = 300;        // 索引檔裡每份 memo 保留的開頭字數
const MIN_PASSWORD_LEN = 8;
const OUT = 'dist';

const { APPS_SCRIPT_URL, EXPORT_TOKEN, SITE_PASSWORD } = process.env;
const REPO = process.env.GITHUB_REPOSITORY || 'local/callmemo';

function fail(msg) { console.error('✗ ' + msg); process.exit(1); }

if (!APPS_SCRIPT_URL || !EXPORT_TOKEN || !SITE_PASSWORD) fail('缺少 Secrets：APPS_SCRIPT_URL / EXPORT_TOKEN / SITE_PASSWORD');
const password = SITE_PASSWORD.normalize('NFC').trim();
if ([...password].length < MIN_PASSWORD_LEN) fail(`SITE_PASSWORD 太短（至少 ${MIN_PASSWORD_LEN} 個字），請用 4～5 個隨機詞組合`);

/* ---------- 1. 拿資料 ---------- */
const url = APPS_SCRIPT_URL + (APPS_SCRIPT_URL.includes('?') ? '&' : '?') +
  'action=export&token=' + encodeURIComponent(EXPORT_TOKEN);
const res = await fetch(url, { redirect: 'follow' });
if (!res.ok) fail(`Apps Script 回應 HTTP ${res.status}（確認 APPS_SCRIPT_URL 是 /exec 網址、已部署新版本）`);
let data;
try { data = await res.json(); } catch { fail('Apps Script 回傳的不是 JSON（常見原因：部署存取權不是「所有人」，或還沒部署新版本）'); }
if (data.error) fail(`Apps Script 拒絕：${data.error}（確認 EXPORT_TOKEN 跟 Apps Script 指令碼屬性一致）`);
const memos = Array.isArray(data.memos) ? data.memos : [];

/* ---------- 2. 金鑰 ---------- */
const salt = crypto.createHash('sha256').update('callmemo-salt:' + REPO).digest().subarray(0, 16);
const key = crypto.pbkdf2Sync(password, salt, ITERATIONS, 32, 'sha256');
const ivKey = crypto.createHmac('sha256', key).update('iv-derivation').digest();

/** gzip → AES-GCM。IV 由內容決定，所以內容沒變的月份，加密結果也一模一樣（瀏覽器快取才會命中） */
function seal(obj) {
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify(obj), 'utf8'), { level: 9 });
  const iv = crypto.createHmac('sha256', ivKey).update(gz).digest().subarray(0, 12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  return Buffer.concat([iv, c.update(gz), c.final(), c.getAuthTag()]);
}
function sealCheck() {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  return Buffer.concat([iv, c.update('callmemo-ok', 'utf8'), c.final(), c.getAuthTag()]);
}

/* ---------- 3. 依月份分檔 ---------- */
const monthOf = (t) => new Date(t + 8 * 3600 * 1000).toISOString().slice(0, 7); // 台北時間
const byMonth = new Map();
for (const m of memos) {
  if (!m || !m.id || !m.t) continue;
  const k = monthOf(m.t);
  if (!byMonth.has(k)) byMonth.set(k, []);
  byMonth.get(k).push(m);
}

await rm(OUT, { recursive: true, force: true });
await mkdir(OUT + '/d', { recursive: true });

async function emit(month, kind, obj) {
  const buf = seal(obj);
  const h = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
  const f = `d/${month}.${kind}.${h}.bin`;
  await writeFile(`${OUT}/${f}`, buf);
  return { f, size: buf.length };
}

const months = [];
let totalBytes = 0;
for (const month of [...byMonth.keys()].sort().reverse()) {
  const list = byMonth.get(month).sort((a, b) => b.t - a.t);
  const idx = list.map((m) => ({
    id: m.id, t: m.t, d: m.d || m.t, type: m.type, c: m.companies || [], mn: !!m.manual, b: m.broker || '', s: m.source || '',
    n: m.note || '', fn: m.fileName || '', fu: m.fileUrl || '', h: String(m.content || '').slice(0, HEAD_CHARS),
    full: String(m.content || '').length > HEAD_CHARS,
  }));
  const full = {};
  for (const m of list) if (String(m.content || '').length > HEAD_CHARS) full[m.id] = m.content;
  const entry = { m: month, idx: await emit(month, 'idx', idx) };
  if (Object.keys(full).length) entry.full = await emit(month, 'full', full);
  totalBytes += entry.idx.size + (entry.full ? entry.full.size : 0);
  months.push(entry);
}

const manifest = {
  v: 1,
  built: data.builtAt || Date.now(),
  iter: ITERATIONS,
  salt: salt.toString('base64'),
  check: sealCheck().toString('base64'),
  months,
};
await writeFile(`${OUT}/manifest.json`, JSON.stringify(manifest));
await copyFile('site/index.html', `${OUT}/index.html`);
await writeFile(`${OUT}/.nojekyll`, '');

// 只印統計數字，不印任何內容（public repo 的 Actions log 任何人都看得到）
console.log(`✓ ${memos.length} 筆 memo，${months.length} 個月份，加密後共 ${(totalBytes / 1024 / 1024).toFixed(2)} MB`);
