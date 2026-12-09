/* わたしの体調ノート：Google Drive 自動バックアップ追加モジュール
   index.html の既存機能・保存形式を変更せず、追加スクリプトとして読み込みます。 */
(() => {
  'use strict';
  const CLIENT_ID = '674910211869-ukd8ea5nko5540a7jprhu0073oe1oj3a.apps.googleusercontent.com';
  const SCOPE = 'https://www.googleapis.com/auth/drive.file';
  const FOLDER_NAME = 'わたしの体調ノート';
  const FILE_NAME = '体調記録_バックアップ.json';
  const KEY_PREFIX = 'healthnote_';
  let tokenClient = null;
  let accessToken = null;
  let driveFileId = null;
  let busy = false;
  let retryTimer = null;

  const $ = id => document.getElementById(id);
  const status = (message, isError = false) => {
    const el = $('driveBackupStatus');
    if (el) {
      el.textContent = message;
      el.style.color = isError ? '#a33b54' : '#967d87';
    }
  };
  const localRecords = () => {
    const out = {};
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && key.startsWith(KEY_PREFIX)) {
        try { out[key.slice(KEY_PREFIX.length)] = JSON.parse(localStorage.getItem(key)); }
        catch (_) { /* 壊れた個別レコードはバックアップ対象から除外 */ }
      }
    }
    return out;
  };
  const api = async (url, options = {}) => {
    const response = await fetch(url, {
      ...options,
      headers: { Authorization: `Bearer ${accessToken}`, ...(options.headers || {}) }
    });
    if (!response.ok) throw new Error(`Google Drive API (${response.status})`);
    return response;
  };
  async function findOrCreateFolder() {
    const q = encodeURIComponent(`name='${FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder' and trashed=false`);
    const found = await (await api(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)&pageSize=100`)).json();
    if (found.files && found.files.length) return found.files[0].id;
    const made = await (await api('https://www.googleapis.com/drive/v3/files?fields=id', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder' })
    })).json();
    return made.id;
  }
  async function findBackupFile(folderId) {
    if (driveFileId) return driveFileId;
    const q = encodeURIComponent(`name='${FILE_NAME}' and '${folderId}' in parents and trashed=false`);
    const found = await (await api(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)&pageSize=100`)).json();
    driveFileId = found.files?.[0]?.id || null;
    return driveFileId;
  }
  async function uploadBackup() {
    if (!accessToken || busy) return;
    busy = true;
    try {
      const data = { format: 'health-note-backup-v1', updatedAt: new Date().toISOString(), records: localRecords() };
      const count = Object.keys(data.records).length;
      const folderId = await findOrCreateFolder();
      const fileId = await findBackupFile(folderId);
      const metadata = { name: FILE_NAME, mimeType: 'application/json' };
      let response;
      if (fileId) {
        response = await api(`https://www.googleapis.com/upload/drive/v3/files/${fileId}?uploadType=media`, {
          method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data)
        });
      } else {
        const boundary = 'healthnote_boundary';
        const body = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(data)}\r\n--${boundary}--`;
        response = await api('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id', {
          method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body
        });
        driveFileId = (await response.json()).id;
      }
      const when = new Date().toLocaleString('ja-JP');
      localStorage.setItem('healthnote_drive_last_backup', when);
      status(`☁️ Google Driveにバックアップ済み：${count}日分（${when}）`);
    } catch (error) {
      status('端末には保存されています。Driveへのバックアップは未完了です。次回接続時に再試行します。', true);
      console.warn('Health-note Drive backup:', error);
    } finally { busy = false; }
  }
  async function restoreBackup() {
    if (!accessToken || busy) return;
    busy = true;
    try {
      const folderId = await findOrCreateFolder();
      const fileId = await findBackupFile(folderId);
      if (!fileId) { status('Google Driveにバックアップファイルがありません。', true); return; }
      const data = await (await api(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`)).json();
      if (data.format !== 'health-note-backup-v1' || !data.records || typeof data.records !== 'object') {
        throw new Error('バックアップ形式が確認できません');
      }
      const remote = Object.entries(data.records).filter(([date, rec]) =>
        /^\d{4}-\d{2}-\d{2}$/.test(date) && rec && typeof rec === 'object'
      );
      const local = localRecords();
      const missing = remote.filter(([date]) => !Object.prototype.hasOwnProperty.call(local, date));
      if (!confirm(`Driveのバックアップ：${remote.length}日分\n端末の記録：${Object.keys(local).length}日分\n\n新しく追加する記録：${missing.length}日分\n\n同じ日付の記録は端末側を残して復元します。続けますか？`)) return;
      missing.forEach(([date, rec]) => localStorage.setItem(KEY_PREFIX + date, JSON.stringify(rec)));
      if (typeof window.load === 'function') window.load();
      if (typeof window.renderAll === 'function') window.renderAll();
      status(`復元しました。新しく追加：${missing.length}日分／既存の同日記録は端末側を保持しました。アプリを再読み込みすると反映されます。`);
    } catch (error) {
      status('復元できませんでした。バックアップファイルや通信状態をご確認ください。', true);
      console.warn('Health-note Drive restore:', error);
    } finally { busy = false; }
  }
  function connect() {
    if (!window.google?.accounts?.oauth2) {
      status('Google認証ライブラリを読み込み中です。少し待ってから再度お試しください。', true);
      return;
    }
    if (!tokenClient) {
      tokenClient = google.accounts.oauth2.initTokenClient({
        client_id: CLIENT_ID, scope: SCOPE,
        callback: async response => {
          if (response.error) { status('Googleアカウントに接続できませんでした。', true); return; }
          accessToken = response.access_token;
          $('driveConnectBtn').textContent = 'Google接続済み';
          status('Googleアカウントに接続しました。バックアップを確認しています…');
          await uploadBackup();
        }
      });
    }
    tokenClient.requestAccessToken({ prompt: accessToken ? '' : 'consent' });
  }
  function installUI() {
    const saveActions = document.querySelector('#daily .actions');
    if (!saveActions || $('driveBackupCard')) return;
    const card = document.createElement('div');
    card.id = 'driveBackupCard';
    card.className = 'card';
    card.innerHTML = `<h2>☁️ Google Drive バックアップ</h2>
      <p class="hint">端末への保存を優先し、接続中はGoogle Driveにもバックアップします。復元は端末側の同じ日付の記録を上書きしません。</p>
      <div class="actions">
        <button class="primary" type="button" id="driveConnectBtn">Googleアカウントに接続</button>
        <button class="secondary" type="button" id="driveBackupBtn">今すぐバックアップ</button>
        <button class="secondary" type="button" id="driveRestoreBtn">Driveから復元</button>
      </div><div class="status" id="driveBackupStatus" aria-live="polite">Googleアカウント未接続</div>`;
    saveActions.insertAdjacentElement('afterend', card);
    $('driveConnectBtn').addEventListener('click', connect);
    $('driveBackupBtn').addEventListener('click', () => accessToken ? uploadBackup() : status('先にGoogleアカウントに接続してください。', true));
    $('driveRestoreBtn').addEventListener('click', () => accessToken ? restoreBackup() : status('先にGoogleアカウントに接続してください。', true));
    const last = localStorage.getItem('healthnote_drive_last_backup');
    if (last) status(`前回のバックアップ：${last}（接続後に最新状態を同期します）`);
  }
  function wrapSave() {
    if (typeof window.save !== 'function' || window.save.__driveWrapped) return false;
    const original = window.save;
    const wrapped = function(...args) {
      const result = original.apply(this, args);
      if (accessToken) {
        clearTimeout(retryTimer);
        retryTimer = setTimeout(uploadBackup, 900);
      } else {
        status('端末に保存しました。Google Driveへの同期は未接続です。');
      }
      return result;
    };
    wrapped.__driveWrapped = true;
    window.save = wrapped;
    return true;
  }
  function boot() {
    installUI();
    if (!wrapSave()) setTimeout(wrapSave, 250);
    if (accessToken) uploadBackup();
  }
  const gis = document.createElement('script');
  gis.src = 'https://accounts.google.com/gsi/client';
  gis.async = true;
  gis.onload = boot;
  gis.onerror = () => status('Google認証ライブラリを読み込めませんでした。通信状態をご確認ください。', true);
  document.head.appendChild(gis);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();
})();
