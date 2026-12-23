/* わたしの体調ノート：安全な端末内保存 + Google Drive バックアップ
 *
 * 安全設計（最優先）:
 * - Drive 上の既存バックアップは、更新（PATCH）も削除も絶対にしない。
 *   バックアップのたびに日時付きの新しいファイルを作成するだけ。
 * - 端末内の記録が 0 件、形式不正、または件数が急減している場合は
 *   自動アップロードを必ず止める。空のバックアップは作らない。
 * - アップロード後は Drive から読み戻して件数と内容を検証し、
 *   検証できたときだけ「バックアップ成功」と表示する。
 * - 端末内では localStorage（既存形式）に加え IndexedDB にも複製し、
 *   片方が消えた場合はもう片方から補う。
 * - 復元は日付単位のマージのみ。同じ日付は端末側を優先し、上書きしない。
 */
(() => {
  'use strict';

  const CLIENT_ID = '674910211869-ukd8ea5nko5540a7jprhu0073oe1oj3a.apps.googleusercontent.com';
  const SCOPE = 'https://www.googleapis.com/auth/drive.file';
  const FOLDER_NAME = 'わたしの体調ノート';
  const LEGACY_FILE_NAME = '体調記録_バックアップ.json';
  const BACKUP_PREFIX = '体調記録_バックアップ_';
  const KEY_PREFIX = 'healthnote_';
  // メタ情報は記録キー（healthnote_YYYY-MM-DD）と衝突しない名前空間に置く。
  const META_KEY = 'healthNoteBackupMetaV2';
  const IDB_NAME = 'health-note-db';
  const IDB_VERSION = 1;
  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

  let tokenClient = null;
  let accessToken = null;
  let tokenExpiresAt = 0;
  let busy = false;
  let backupTimer = null;
  let retryTimer = null;
  let retryDelayMs = 30000;
  let folderIdCache = null;
  let remoteFiles = []; // 直近に取得した Drive バックアップ一覧
  let idbAvailable = false;
  let lastLocalCount = null;
  let lastIdbCount = null;
  let statusMessage = '';
  let statusIsError = false;
  let lastSavedEventAt = 0;

  const $ = id => document.getElementById(id);
  const isPlainObject = v => !!v && typeof v === 'object' && !Array.isArray(v);
  const isDateKey = k => DATE_RE.test(k) && !Number.isNaN(Date.parse(k + 'T12:00:00'));

  /* ---------- 純粋関数（テスト対象） ---------- */

  // records オブジェクトから「日付キー + オブジェクト値」だけを取り出す。
  function sanitizeRecords(input) {
    const records = {};
    let invalid = 0;
    if (!isPlainObject(input)) return { records, invalid: 1 };
    for (const [date, rec] of Object.entries(input)) {
      if (isDateKey(date) && isPlainObject(rec)) records[date] = rec;
      else invalid++;
    }
    return { records, invalid };
  }

  // バックアップ JSON 全体の形式・件数を検証する。
  function validateBackupData(data) {
    if (!isPlainObject(data)) return { ok: false, reason: 'バックアップ形式を確認できません' };
    if (data.format !== 'health-note-backup-v1' && data.format !== 'health-note-backup-v2') {
      return { ok: false, reason: 'バックアップ形式を確認できません' };
    }
    if (!isPlainObject(data.records)) return { ok: false, reason: '記録データがありません' };
    const { records, invalid } = sanitizeRecords(data.records);
    const count = Object.keys(records).length;
    if (invalid > 0) return { ok: false, reason: `形式が不正な記録が${invalid}件あります` };
    if (typeof data.recordCount === 'number' && data.recordCount !== count) {
      return { ok: false, reason: '記録件数が一致しません' };
    }
    return { ok: true, records, count };
  }

  // アップロードしてよいかの判定。ここが事故防止の要。
  // count: 今回送ろうとしている件数 / maxKnown: この端末で確認できた最大件数
  // remoteMax: Drive 上の既存バックアップの最大件数（不明なら null）
  function decideBackup({ count, maxKnown = 0, remoteMax = null, invalid = 0, manual = false, override = false }) {
    if (!Number.isInteger(count) || count <= 0) {
      return { ok: false, code: 'empty', reason: '端末内の記録が0件のため、バックアップを作成しません。過去のバックアップはそのまま残っています。' };
    }
    if (invalid > 0) {
      return { ok: false, code: 'invalid', reason: `形式が不正な記録が${invalid}件あるため、バックアップを停止しました。` };
    }
    const reference = Math.max(maxKnown || 0, remoteMax || 0);
    if (reference > count) {
      const missing = reference - count;
      const sudden = missing >= 3 || (reference >= 5 && count < reference * 0.8);
      if (sudden && !override) {
        return {
          ok: false, code: 'sudden-drop', reference,
          reason: `記録が以前の${reference}日分から${count}日分に大きく減っているため、自動バックアップを停止しました。先に復元を確認してください。`
        };
      }
    }
    return { ok: true, code: 'ok', manual: !!manual };
  }

  // 復元マージ: 端末に無い日付だけを追加する（同じ日付は端末優先）。
  function mergeRecords(local, remote) {
    const added = {};
    let conflicts = 0;
    for (const [date, rec] of Object.entries(remote)) {
      if (Object.prototype.hasOwnProperty.call(local, date)) conflicts++;
      else added[date] = rec;
    }
    return { added, addedCount: Object.keys(added).length, conflicts };
  }

  function canonicalStringify(value) {
    if (Array.isArray(value)) return '[' + value.map(canonicalStringify).join(',') + ']';
    if (isPlainObject(value)) {
      return '{' + Object.keys(value).sort()
        .map(k => JSON.stringify(k) + ':' + canonicalStringify(value[k])).join(',') + '}';
    }
    return JSON.stringify(value);
  }

  async function hashRecords(records) {
    const text = canonicalStringify(records);
    try {
      if (window.crypto?.subtle) {
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
        return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
      }
    } catch (_) { /* フォールバックへ */ }
    let h1 = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) { h1 ^= text.charCodeAt(i); h1 = Math.imul(h1, 0x01000193); }
    return 'fnv' + (h1 >>> 0).toString(16) + '-' + text.length;
  }

  function backupFileName(date, count, hash) {
    const p = n => String(n).padStart(2, '0');
    const stamp = `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
    return `${BACKUP_PREFIX}${stamp}_${count}日分_${String(hash).slice(0, 8)}.json`;
  }

  function parseCountFromName(name) {
    const m = /_(\d+)日分(?:_|\.json$)/.exec(name || '');
    return m ? Number(m[1]) : null;
  }

  const STALE_BACKUP_DAYS = 7;

  // バックアップ状況の警告判定（表示のみ。記録やバックアップは変更しない）。
  // 基準: 最終バックアップから7日以上で「古い」、端末内0件、
  // 以前の最大件数から3日分以上減った、または5日分以上あったのに8割未満で「急減」。
  function evaluateBackupHealth({ now = Date.now(), localCount = null, lastVerifiedAt = null, lastVerifiedCount = null, maxKnownCount = 0 } = {}) {
    const warnings = [];
    const lastTime = lastVerifiedAt ? new Date(lastVerifiedAt).getTime() : NaN;
    const hasBackup = Number.isFinite(lastTime);
    const ageDays = hasBackup ? Math.floor((now - lastTime) / 86400000) : null;
    if (localCount === 0) {
      warnings.push({ code: 'empty', message: '端末内の記録が0日分です。空のバックアップは作成しません。Googleに接続して、Driveの過去バックアップから復元してください。' });
    }
    if (!hasBackup) {
      warnings.push({ code: 'never', message: 'Driveへのバックアップ成功がまだ確認できていません。Googleアカウントに接続してバックアップしてください。' });
    } else if (ageDays >= STALE_BACKUP_DAYS) {
      warnings.push({ code: 'stale', message: `最終バックアップから${ageDays}日たっています（${STALE_BACKUP_DAYS}日以上で警告）。Googleに再接続してバックアップしてください。` });
    }
    const reference = Math.max(maxKnownCount || 0, lastVerifiedCount || 0);
    if (Number.isInteger(localCount) && localCount > 0 && reference > localCount) {
      const missing = reference - localCount;
      if (missing >= 3 || (reference >= 5 && localCount < reference * 0.8)) {
        warnings.push({ code: 'sudden-drop', message: `記録が以前の${reference}日分から${localCount}日分に大きく減っています（3日分以上の減少、または以前の8割未満で警告）。自動バックアップは停止します。先に復元を確認してください。` });
      }
    }
    return { warnings, hasBackup, ageDays, reference };
  }

  /* ---------- メタ情報 ---------- */

  function readMeta() {
    try {
      const raw = localStorage.getItem(META_KEY);
      const meta = raw ? JSON.parse(raw) : {};
      return isPlainObject(meta) ? meta : {};
    } catch (_) { return {}; }
  }
  function writeMeta(patch) {
    const meta = { ...readMeta(), ...patch };
    try { localStorage.setItem(META_KEY, JSON.stringify(meta)); } catch (_) { /* 保存できなくても記録自体には影響させない */ }
    return meta;
  }

  /* ---------- 端末内データ ---------- */

  // localStorage の既存形式（healthnote_YYYY-MM-DD）だけを読む。
  // 日付でないキーや壊れた JSON は記録として数えず、invalid として報告する。
  function readLocalRecords() {
    const records = {};
    let invalid = 0;
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith(KEY_PREFIX)) continue;
      const date = key.slice(KEY_PREFIX.length);
      if (!isDateKey(date)) continue; // メタ情報などの非記録キーは無視
      try {
        const value = JSON.parse(localStorage.getItem(key));
        if (isPlainObject(value)) records[date] = value;
        else invalid++;
      } catch (_) { invalid++; }
    }
    return { records, count: Object.keys(records).length, invalid };
  }

  function observeLocalCount(count) {
    lastLocalCount = count;
    const meta = readMeta();
    if (count > (meta.maxKnownCount || 0)) writeMeta({ maxKnownCount: count });
  }

  /* ---------- IndexedDB 複製 ---------- */

  function openIdb() {
    return new Promise((resolve, reject) => {
      if (!window.indexedDB) return reject(new Error('IndexedDB unavailable'));
      const req = indexedDB.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('records')) db.createObjectStore('records', { keyPath: 'date' });
        if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'key' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function idbTx(db, store, mode, fn) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(store, mode);
      const request = fn(tx.objectStore(store));
      tx.oncomplete = () => resolve(request?.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }

  async function readIdbRecords() {
    const db = await openIdb();
    try {
      const rows = await idbTx(db, 'records', 'readonly', s => s.getAll());
      const records = {};
      for (const row of rows || []) {
        if (row && isDateKey(row.date) && isPlainObject(row.record)) records[row.date] = row.record;
      }
      return records;
    } finally { db.close(); }
  }

  async function writeIdbRecords(records) {
    const db = await openIdb();
    try {
      await idbTx(db, 'records', 'readwrite', store => {
        for (const [date, record] of Object.entries(records)) {
          store.put({ date, record, updatedAt: new Date().toISOString() });
        }
      });
      lastIdbCount = Object.keys(records).length;
      idbAvailable = true;
    } finally { db.close(); }
  }

  async function deleteIdbRecord(date) {
    const db = await openIdb();
    try { await idbTx(db, 'records', 'readwrite', s => s.delete(date)); }
    finally { db.close(); }
  }

  // localStorage と IndexedDB を突き合わせ、欠けている側を補う。
  // 同じ日付は localStorage（アプリ本体の正）を優先する。
  // ユーザーが明示的に削除した日付（tombstone）は復活させない。
  async function reconcileLocalStores() {
    const local = readLocalRecords();
    let idbRecords = {};
    try {
      idbRecords = await readIdbRecords();
      idbAvailable = true;
    } catch (_) {
      idbAvailable = false;
      observeLocalCount(local.count);
      return local;
    }
    const meta = readMeta();
    const deleted = isPlainObject(meta.deletedDates) ? meta.deletedDates : {};
    const merged = { ...local.records };
    let recovered = 0;
    for (const [date, rec] of Object.entries(idbRecords)) {
      if (!Object.prototype.hasOwnProperty.call(merged, date) && !deleted[date]) {
        merged[date] = rec;
        try { localStorage.setItem(KEY_PREFIX + date, JSON.stringify(rec)); recovered++; } catch (_) {}
      }
    }
    try { await writeIdbRecords(merged); } catch (_) { idbAvailable = false; }
    const result = { records: merged, count: Object.keys(merged).length, invalid: local.invalid, recovered };
    observeLocalCount(result.count);
    if (recovered > 0) {
      if (typeof window.load === 'function') window.load();
      if (typeof window.renderAll === 'function') window.renderAll();
      setStatus(`IndexedDB から${recovered}日分の記録を端末内に復旧しました。`);
    }
    return result;
  }

  /* ---------- UI ---------- */

  function setStatus(message, isError = false) {
    statusMessage = message;
    statusIsError = isError;
    renderStatus();
  }

  function renderStatus() {
    const el = $('driveBackupStatus');
    if (!el) return;
    const meta = readMeta();
    const lines = [];
    if (lastLocalCount !== null) {
      lines.push(`端末内の記録：${lastLocalCount}日分${idbAvailable && lastIdbCount !== null ? `（IndexedDB複製：${lastIdbCount}日分）` : ''}`);
    }
    if (meta.lastVerifiedAt) {
      lines.push(`最終バックアップ：${meta.lastVerifiedAt}／${meta.lastVerifiedCount ?? '?'}日分`);
    } else {
      lines.push('最終バックアップ：まだ確認できていません');
    }
    if (meta.pendingBackup) lines.push('未送信の変更があります。接続でき次第バックアップします。');
    if (statusMessage) lines.push(statusMessage);
    el.textContent = lines.join('\n');
    el.style.color = statusIsError ? '#a33b54' : '#967d87';
    const warnEl = $('driveBackupWarning');
    if (warnEl) {
      const health = evaluateBackupHealth({
        localCount: lastLocalCount,
        lastVerifiedAt: meta.lastVerifiedAtIso || meta.lastVerifiedAt || null,
        lastVerifiedCount: meta.lastVerifiedCount ?? null,
        maxKnownCount: meta.maxKnownCount || 0
      });
      if (health.warnings.length) {
        warnEl.hidden = false;
        warnEl.textContent = health.warnings.map(w => `⚠️ ${w.message}`).join('\n');
      } else {
        warnEl.hidden = true;
        warnEl.textContent = '';
      }
    }
    const connectBtn = $('driveConnectBtn');
    if (connectBtn) {
      connectBtn.textContent = accessToken
        ? 'Google接続済み'
        : (meta.hasConnectedBefore ? 'Googleに再接続' : 'Googleアカウントに接続');
    }
  }

  function installUI() {
    const saveActions = document.querySelector('#daily .actions');
    if (!saveActions || $('driveBackupCard')) return;
    const card = document.createElement('div');
    card.id = 'driveBackupCard';
    card.className = 'card';
    card.innerHTML = `<h2>☁️ Google Drive バックアップ</h2>
      <p class="hint">記録はまず端末内（localStorage＋IndexedDB）に保存します。Driveへは日時付きの新しいファイルとして追加し、過去のバックアップは上書き・削除しません。記録が0件のときや件数が急に減ったときは、自動バックアップを止めます。</p>
      <div class="actions">
        <button class="primary" type="button" id="driveConnectBtn">Googleアカウントに接続</button>
        <button class="secondary" type="button" id="driveBackupBtn">今すぐバックアップ</button>
        <button class="secondary" type="button" id="driveListBtn">バックアップ一覧</button>
      </div>
      <div class="row" id="driveRestoreRow" hidden>
        <select id="driveBackupSelect" aria-label="復元するバックアップ" style="max-width:100%"></select>
        <button class="secondary" type="button" id="driveRestoreBtn">選んだバックアップから復元</button>
      </div>
      <div id="driveBackupWarning" role="alert" hidden style="white-space:pre-wrap;background:#fdf0f3;border:1px solid #e5a3b4;border-radius:10px;padding:10px 12px;margin:8px 0;color:#8c2f47;font-weight:600"></div>
      <div class="status" id="driveBackupStatus" aria-live="polite" style="white-space:pre-wrap"></div>
      <p class="hint">警告の基準：最終バックアップから7日以上、端末内の記録が0日分、または記録が以前より3日分以上減った（以前が5日分以上なら8割未満も含む）ときに表示します。</p>`;
    saveActions.insertAdjacentElement('afterend', card);
    $('driveConnectBtn').addEventListener('click', connect);
    $('driveBackupBtn').addEventListener('click', () => {
      if (!accessToken) { setStatus('先にGoogleアカウントに接続してください。端末内の記録は保存されています。', true); return; }
      uploadBackup({ manual: true });
    });
    $('driveListBtn').addEventListener('click', async () => {
      if (!accessToken) { setStatus('先にGoogleアカウントに接続してください。', true); return; }
      try { await refreshRemoteList(); setStatus(`Driveのバックアップ：${remoteFiles.length}件。下の一覧から選んで復元できます。`); }
      catch (e) { handleDriveError(e, 'バックアップ一覧を取得できませんでした。'); }
    });
    $('driveRestoreBtn').addEventListener('click', () => {
      if (!accessToken) { setStatus('先にGoogleアカウントに接続してください。', true); return; }
      const fileId = $('driveBackupSelect')?.value;
      if (fileId) restoreBackup(fileId);
    });
    renderStatus();
  }

  function renderRemoteOptions() {
    const row = $('driveRestoreRow');
    const select = $('driveBackupSelect');
    if (!row || !select) return;
    select.innerHTML = '';
    for (const file of remoteFiles) {
      const opt = document.createElement('option');
      opt.value = file.id;
      const when = file.modifiedTime ? new Date(file.modifiedTime).toLocaleString('ja-JP') : '日時不明';
      const count = file.recordCount !== null && file.recordCount !== undefined ? `${file.recordCount}日分` : '件数不明';
      opt.textContent = `${when}／${count}${file.legacy ? '（旧形式）' : ''}`;
      select.appendChild(opt);
    }
    row.hidden = remoteFiles.length === 0;
  }

  /* ---------- Google Drive API ---------- */

  async function api(url, options = {}) {
    const response = await fetch(url, {
      ...options,
      headers: { Authorization: `Bearer ${accessToken}`, ...(options.headers || {}) }
    });
    if (!response.ok) {
      const error = new Error(`Google Drive API (${response.status})`);
      error.status = response.status;
      throw error;
    }
    return response;
  }

  async function findOrCreateFolder() {
    if (folderIdCache) return folderIdCache;
    const q = encodeURIComponent(
      `name='${FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder' and trashed=false`);
    const found = await (await api(
      `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name,createdTime)&orderBy=createdTime&pageSize=100`)).json();
    if (found.files?.length) { folderIdCache = found.files[0].id; return folderIdCache; }
    const made = await (await api('https://www.googleapis.com/drive/v3/files?fields=id', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder' })
    })).json();
    folderIdCache = made.id;
    return folderIdCache;
  }

  // Drive 上のバックアップを列挙する（読み取りのみ。削除・更新はしない）。
  async function refreshRemoteList() {
    const folderId = await findOrCreateFolder();
    const q = encodeURIComponent(`'${folderId}' in parents and trashed=false and mimeType='application/json'`);
    const fields = encodeURIComponent('files(id,name,modifiedTime,size,appProperties)');
    const data = await (await api(
      `https://www.googleapis.com/drive/v3/files?q=${q}&fields=${fields}&orderBy=modifiedTime desc&pageSize=100`)).json();
    remoteFiles = (data.files || [])
      .filter(f => f.name === LEGACY_FILE_NAME || (typeof f.name === 'string' && f.name.startsWith(BACKUP_PREFIX)))
      .map(f => ({
        id: f.id,
        name: f.name,
        modifiedTime: f.modifiedTime,
        size: Number(f.size || 0),
        legacy: f.name === LEGACY_FILE_NAME,
        recordCount: f.appProperties?.healthNoteRecordCount !== undefined
          ? Number(f.appProperties.healthNoteRecordCount)
          : parseCountFromName(f.name)
      }));
    renderRemoteOptions();
    return remoteFiles;
  }

  // 既存バックアップの最大件数。件数不明の旧ファイルは中身を読んで確認する。
  async function remoteMaxCount() {
    let max = null;
    for (const file of remoteFiles) {
      if (typeof file.recordCount === 'number' && Number.isFinite(file.recordCount)) {
        max = Math.max(max ?? 0, file.recordCount);
      }
    }
    const unknown = remoteFiles.filter(f => f.recordCount === null || f.recordCount === undefined);
    for (const file of unknown.slice(0, 3)) {
      if (file.size <= 90) { file.recordCount = 0; continue; } // 空だった旧ファイル等
      try {
        const data = await (await api(`https://www.googleapis.com/drive/v3/files/${file.id}?alt=media`)).json();
        const v = validateBackupData(data);
        if (v.ok) { file.recordCount = v.count; max = Math.max(max ?? 0, v.count); }
      } catch (_) { /* 読めないファイルは件数不明のまま。アップロードは新規作成のみなので既存は壊れない */ }
    }
    return max;
  }

  function handleDriveError(error, prefix) {
    console.warn('Health-note Drive:', error);
    if (error?.status === 401 || error?.status === 403) {
      accessToken = null;
      tokenExpiresAt = 0;
      setStatus(`${prefix} Google接続の有効期限が切れた可能性があります。「Googleに再接続」を押してください。端末内の記録は保存されています。`, true);
    } else {
      setStatus(`${prefix} 端末内の記録は保存されています。通信が戻ったら自動で再試行します。`, true);
      scheduleRetry();
    }
    renderStatus();
  }

  function scheduleRetry() {
    if (!accessToken || retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      retryDelayMs = Math.min(retryDelayMs * 2, 10 * 60 * 1000);
      if (accessToken && readMeta().pendingBackup) uploadBackup({ reason: 'retry' });
    }, retryDelayMs);
  }

  /* ---------- バックアップ本体 ---------- */

  async function uploadBackup({ manual = false, reason = 'auto', override = false } = {}) {
    if (busy) { writeMeta({ pendingBackup: true }); return { ok: false, code: 'busy' }; }
    if (!accessToken) {
      writeMeta({ pendingBackup: true });
      setStatus('端末内に保存しました。Google Driveへのバックアップは未接続のため保留中です。');
      return { ok: false, code: 'not-connected' };
    }
    busy = true;
    try {
      const local = await reconcileLocalStores();
      const meta = readMeta();

      // 0件・形式不正は、Drive に一切触れる前に止める。
      const preCheck = decideBackup({
        count: local.count, maxKnown: 0, remoteMax: null, invalid: local.invalid, manual
      });
      if (!preCheck.ok) {
        writeMeta({ pendingBackup: false });
        setStatus(`⚠️ ${preCheck.reason}`, true);
        return { ok: false, code: preCheck.code };
      }

      // 既存バックアップを確認してから最終判定する（読み取りのみ）。
      await refreshRemoteList();
      const remoteMax = await remoteMaxCount();

      const decision = decideBackup({
        count: local.count,
        maxKnown: meta.maxKnownCount || 0,
        remoteMax,
        invalid: local.invalid,
        manual,
        override
      });
      if (!decision.ok) {
        writeMeta({ pendingBackup: local.count > 0 });
        if (decision.code === 'sudden-drop' && manual && !override) {
          const proceed = confirm(
            `${decision.reason}\n\n端末内：${local.count}日分／以前の最大：${decision.reference}日分\n\n` +
            '新しいバックアップを「追加」しても過去のバックアップは消えません。' +
            'それでも件数が少ない状態で新しいバックアップを追加しますか？');
          if (proceed) { busy = false; const r = await uploadBackup({ manual, reason, override: true }); return r; }
        }
        setStatus(`⚠️ ${decision.reason}`, true);
        return { ok: false, code: decision.code };
      }

      const hash = await hashRecords(local.records);
      if (!override && meta.lastVerifiedHash === hash && meta.lastVerifiedCount === local.count) {
        writeMeta({ pendingBackup: false });
        setStatus(`Google Driveにバックアップ済みです：${local.count}日分（変更なし）。`);
        return { ok: true, code: 'unchanged', count: local.count };
      }

      const now = new Date();
      const payload = {
        format: 'health-note-backup-v2',
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
        recordCount: local.count,
        recordsHash: hash,
        records: local.records
      };
      // 送る前に自分で検証（往復変換して件数が合うこと）。
      const selfCheck = validateBackupData(JSON.parse(JSON.stringify(payload)));
      if (!selfCheck.ok || selfCheck.count !== local.count) {
        setStatus('⚠️ バックアップデータの検証に失敗したため、アップロードを中止しました。端末内の記録はそのままです。', true);
        return { ok: false, code: 'self-check-failed' };
      }

      const folderId = await findOrCreateFolder();
      const fileName = backupFileName(now, local.count, hash);
      const metadata = {
        name: fileName,
        mimeType: 'application/json',
        parents: [folderId],
        appProperties: {
          healthNoteFormat: 'v2',
          healthNoteRecordCount: String(local.count),
          healthNoteRecordsHash: hash.slice(0, 64)
        }
      };
      const boundary = 'healthnote_' + Date.now().toString(36);
      const body =
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n` +
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(payload)}\r\n` +
        `--${boundary}--`;
      // 常に新規作成（POST）のみ。既存ファイルへの PATCH は行わない。
      const created = await (await api(
        'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,size', {
          method: 'POST',
          headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
          body
        })).json();

      // 読み戻して検証できたときだけ成功とする。
      const readBack = await (await api(
        `https://www.googleapis.com/drive/v3/files/${created.id}?alt=media`)).json();
      const verified = validateBackupData(readBack);
      const readBackHash = verified.ok ? await hashRecords(verified.records) : null;
      if (!verified.ok || verified.count !== local.count || readBackHash !== hash) {
        writeMeta({ pendingBackup: true });
        setStatus('⚠️ Driveへの保存後の検証に失敗しました。過去のバックアップは変更されていません。次回再試行します。', true);
        scheduleRetry();
        return { ok: false, code: 'verify-failed' };
      }

      const when = now.toLocaleString('ja-JP');
      writeMeta({
        pendingBackup: false,
        lastVerifiedAt: when,
        lastVerifiedAtIso: now.toISOString(),
        lastVerifiedCount: local.count,
        lastVerifiedHash: hash,
        lastVerifiedFileId: created.id,
        maxKnownCount: Math.max(meta.maxKnownCount || 0, local.count)
      });
      retryDelayMs = 30000;
      await refreshRemoteList().catch(() => {});
      setStatus(`☁️ Google Driveにバックアップ済み：${local.count}日分（${when}）。過去のバックアップも残しています。`);
      return { ok: true, code: 'uploaded', count: local.count, fileId: created.id };
    } catch (error) {
      writeMeta({ pendingBackup: true });
      handleDriveError(error, 'Driveへのバックアップは未完了です。');
      return { ok: false, code: 'error', error };
    } finally {
      busy = false;
      renderStatus();
    }
  }

  function scheduleBackup() {
    writeMeta({ pendingBackup: true });
    renderStatus();
    if (!accessToken) {
      setStatus('端末内に保存しました。Google Driveへのバックアップは、接続後に自動で行います。');
      return;
    }
    clearTimeout(backupTimer);
    backupTimer = setTimeout(() => uploadBackup({ reason: 'save' }), 2500);
  }

  /* ---------- 復元 ---------- */

  async function restoreBackup(fileId) {
    if (busy || !accessToken) return;
    busy = true;
    try {
      const data = await (await api(
        `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`)).json();
      const v = validateBackupData(data);
      if (!v.ok) {
        setStatus(`⚠️ このバックアップは復元できません（${v.reason}）。端末内の記録は変更していません。`, true);
        return;
      }
      const local = await reconcileLocalStores();
      const { added, addedCount, conflicts } = mergeRecords(local.records, v.records);
      const proceed = confirm(
        `Driveのバックアップ：${v.count}日分\n` +
        `端末内の記録：${local.count}日分\n` +
        `新しく追加する記録：${addedCount}日分\n` +
        `同じ日付の記録：${conflicts}日分（端末側を優先し、上書きしません）\n\n` +
        '復元を実行しますか？');
      if (!proceed) { setStatus('復元をキャンセルしました。端末内の記録は変更していません。'); return; }

      const meta = readMeta();
      const deleted = { ...(isPlainObject(meta.deletedDates) ? meta.deletedDates : {}) };
      for (const [date, rec] of Object.entries(added)) {
        localStorage.setItem(KEY_PREFIX + date, JSON.stringify(rec));
        delete deleted[date];
      }
      writeMeta({
        deletedDates: deleted,
        maxKnownCount: Math.max(meta.maxKnownCount || 0, local.count + addedCount),
        pendingBackup: addedCount > 0
      });
      await reconcileLocalStores();
      if (typeof window.load === 'function') window.load();
      if (typeof window.renderAll === 'function') window.renderAll();
      setStatus(`復元しました。新しく追加：${addedCount}日分／同じ日付の${conflicts}日分は端末側を保持しました。`);
      if (addedCount > 0) scheduleBackup();
    } catch (error) {
      handleDriveError(error, '復元できませんでした。');
    } finally {
      busy = false;
      renderStatus();
    }
  }

  /* ---------- Google 接続 ---------- */

  function ensureTokenClient() {
    if (!window.google?.accounts?.oauth2) return false;
    if (!tokenClient) {
      tokenClient = google.accounts.oauth2.initTokenClient({
        client_id: CLIENT_ID,
        scope: SCOPE,
        callback: async response => {
          if (response.error) {
            setStatus('Googleアカウントに接続できませんでした。端末内の記録は保存されています。', true);
            return;
          }
          accessToken = response.access_token;
          tokenExpiresAt = Date.now() + (Number(response.expires_in || 3600) * 1000);
          writeMeta({ hasConnectedBefore: true });
          setStatus('Googleアカウントに接続しました。バックアップ状況を確認しています…');
          renderStatus();
          try {
            await refreshRemoteList();
            const local = await reconcileLocalStores();
            if (local.count === 0) {
              // 0件では絶対にアップロードしない。復元候補だけ案内する。
              setStatus(remoteFiles.length
                ? `⚠️ 端末内の記録が0件です。空のバックアップは作成しません。Driveに${remoteFiles.length}件のバックアップがあります。「バックアップ一覧」から選んで復元してください。`
                : '⚠️ 端末内の記録が0件です。空のバックアップは作成しません。', true);
              return;
            }
            await uploadBackup({ reason: 'connect' });
          } catch (error) {
            handleDriveError(error, 'バックアップ状況を確認できませんでした。');
          }
        },
        error_callback: () => {
          setStatus('Google接続画面を完了できませんでした。もう一度「Googleに再接続」を押してください。', true);
        }
      });
    }
    return true;
  }

  function connect() {
    if (!ensureTokenClient()) {
      setStatus('Google認証ライブラリを読み込み中です。少し待ってから再度お試しください。', true);
      return;
    }
    // 初回だけ同意画面を出し、2回目以降は prompt:'' で同意を省略する。
    // （ブラウザの仕様上、接続自体はユーザーのタップが必要。トークンは保存しない。）
    const hasConnected = !!readMeta().hasConnectedBefore;
    tokenClient.requestAccessToken({ prompt: hasConnected ? '' : 'consent' });
  }

  /* ---------- 保存イベント連携 ---------- */

  async function onSaved(date) {
    try {
      const meta = readMeta();
      if (date && isPlainObject(meta.deletedDates) && meta.deletedDates[date]) {
        const deleted = { ...meta.deletedDates };
        delete deleted[date];
        writeMeta({ deletedDates: deleted });
      }
      const local = await reconcileLocalStores();
      renderStatus();
      if (local.count > 0) scheduleBackup();
      else setStatus('⚠️ 端末内の記録が0件です。空のバックアップは作成しません。', true);
    } catch (_) {
      // 端末内保存自体はアプリ本体で完了している。ここでの失敗で記録を消さない。
      writeMeta({ pendingBackup: true });
    }
  }

  async function onDeleted(date) {
    try {
      if (date && isDateKey(date)) {
        const meta = readMeta();
        const deleted = { ...(isPlainObject(meta.deletedDates) ? meta.deletedDates : {}) };
        deleted[date] = new Date().toISOString();
        const local = readLocalRecords();
        writeMeta({
          deletedDates: deleted,
          // 明示的な1日分の削除だけ、基準件数を1つ下げる。
          maxKnownCount: Math.max(local.count, (meta.maxKnownCount || 0) - 1),
          pendingBackup: local.count > 0
        });
        try { await deleteIdbRecord(date); } catch (_) {}
        await reconcileLocalStores();
      }
      renderStatus();
      if (accessToken) scheduleBackup();
    } catch (_) { /* 削除済みの記録を復活させないため、ここでは何もしない */ }
  }

  function wrapSaveFallback() {
    // index.html 側のイベントが無い古いキャッシュでも拾えるようにする。
    if (typeof window.save !== 'function' || window.save.__healthNoteWrapped) return;
    const original = window.save;
    const wrapped = function (...args) {
      const result = original.apply(this, args);
      const date = $('recordDate')?.value;
      const startedAt = Date.now();
      setTimeout(() => { if (lastSavedEventAt < startedAt) onSaved(date); }, 0);
      return result;
    };
    wrapped.__healthNoteWrapped = true;
    window.save = wrapped;
  }

  async function boot() {
    installUI();
    wrapSaveFallback();
    // ブラウザに「消さないで」と依頼（対応環境のみ。失敗しても通常動作）。
    try { await navigator.storage?.persist?.(); } catch (_) {}
    const local = await reconcileLocalStores().catch(() => readLocalRecords());
    observeLocalCount(local.count);
    const meta = readMeta();
    if (local.count === 0) {
      setStatus('⚠️ 端末内の記録が0件です。空のバックアップは作成しません。Googleに接続すると、Driveの過去バックアップから復元できます。', true);
    } else if (!accessToken) {
      setStatus(meta.hasConnectedBefore
        ? '「Googleに再接続」を押すと、Driveのバックアップ状況を確認して未送信分を送ります。'
        : 'Googleアカウントに接続すると、Driveへの自動バックアップが始まります。');
    }
    renderStatus();
  }

  window.addEventListener('healthnote:saved', e => { lastSavedEventAt = Date.now(); onSaved(e.detail?.date); });
  window.addEventListener('healthnote:deleted', e => onDeleted(e.detail?.date));
  window.addEventListener('online', () => {
    if (accessToken && readMeta().pendingBackup) uploadBackup({ reason: 'online' });
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && accessToken && readMeta().pendingBackup) {
      uploadBackup({ reason: 'visible' });
    }
  });

  const gis = document.createElement('script');
  gis.src = 'https://accounts.google.com/gsi/client';
  gis.async = true;
  gis.onload = () => { ensureTokenClient(); };
  gis.onerror = () => setStatus('Google認証ライブラリを読み込めませんでした。端末内の記録は保存されています。通信状態をご確認ください。', true);
  document.head.appendChild(gis);

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }

  // テスト・診断用（記録内容は含まない）
  window.HealthNoteBackup = {
    sanitizeRecords, validateBackupData, decideBackup, mergeRecords, evaluateBackupHealth,
    backupFileName, parseCountFromName, readLocalRecords, uploadBackup,
    _setAccessTokenForTest: token => { accessToken = token; }
  };
})();
