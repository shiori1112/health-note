import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const store = new Map();
const localStorage = {
  get length() { return store.size; },
  key: i => [...store.keys()][i] ?? null,
  getItem: k => store.has(k) ? store.get(k) : null,
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: k => store.delete(k),
};
let fetchCalls = [];
let fetchHandler = async () => { throw new Error('fetch should not be called'); };
const sandbox = {
  console, setTimeout, clearTimeout, TextEncoder, URL, Date, JSON, Math, Number, String, Object, Array, Promise, Error, RegExp, Map, Set,
  localStorage,
  navigator: {},
  crypto: globalThis.crypto,
  confirm: () => false,
  fetch: async (url, opts={}) => { fetchCalls.push({url, method: opts.method||'GET', body: opts.body}); return fetchHandler(url, opts); },
  document: {
    readyState: 'complete',
    getElementById: () => null,
    querySelector: () => null,
    createElement: () => ({}),
    head: { appendChild: () => {} },
    addEventListener: () => {},
    visibilityState: 'visible',
  },
  addEventListener: () => {},
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(new URL('../health_note_drive_sync.js', import.meta.url), 'utf8'), sandbox);
await new Promise(r => setTimeout(r, 20));
const B = sandbox.HealthNoteBackup;
assert.ok(B, 'exports available');

// Pure guard tests
assert.equal(B.decideBackup({count:0, maxKnown:2, remoteMax:2}).ok, false);
assert.equal(B.decideBackup({count:0}).code, 'empty');
assert.equal(B.decideBackup({count:2, maxKnown:20}).code, 'sudden-drop');
assert.equal(B.decideBackup({count:19, maxKnown:20}).ok, true); // 1日削除は許可
assert.equal(B.decideBackup({count:2, remoteMax:20}).code, 'sudden-drop');
assert.equal(B.decideBackup({count:2, invalid:1}).code, 'invalid');
assert.equal(B.validateBackupData({format:'health-note-backup-v1', records:{}}).count, 0);
assert.equal(B.validateBackupData({format:'health-note-backup-v2', recordCount:2, records:{'2026-12-01':{}}}).ok, false);
const merge = B.mergeRecords({'2026-12-01':{notes:'local'}}, {'2026-12-01':{notes:'remote'}, '2026-12-02':{notes:'new'}});
assert.equal(merge.addedCount, 1); assert.equal(merge.conflicts, 1);
assert.equal(merge.added['2026-12-02'].notes, 'new');
assert.match(B.backupFileName(new Date(2026,11,23,1,2,3), 2, 'abcdef123456'), /^体調記録_バックアップ_20261223-010203_2日分_abcdef12\.json$/);
assert.equal(B.parseCountFromName('体調記録_バックアップ_20261223-010203_12日分_abcd1234.json'), 12);

// 0件では Drive に一切触れない
store.clear(); fetchCalls = [];
B._setAccessTokenForTest('token');
let result = await B.uploadBackup({manual:true});
assert.equal(result.code, 'empty');
assert.equal(fetchCalls.length, 0, 'zero records must not call Drive at all');

// 成功系: 新規POSTのみ、PATCHなし、読み戻し検証、2回目は変更なし
store.clear();
store.set('healthnote_2026-12-01', JSON.stringify({headache:true, notes:'a'}));
store.set('healthnote_2026-12-02', JSON.stringify({headache:false, notes:'b'}));
store.set('healthnote_drive_last_backup', '2026/12/2'); // 旧メタは記録に数えない
let uploadedPayload = null;
fetchHandler = async (url, opts={}) => {
  const method = opts.method || 'GET';
  const json = obj => ({ ok:true, status:200, json: async () => obj });
  if (url.includes('/drive/v3/files?q=') && url.includes('google-apps.folder')) return json({files:[{id:'folder1'}]});
  if (url.includes('/drive/v3/files?q=')) return json({files:[{id:'legacy', name:'体調記録_バックアップ.json', size:'86', modifiedTime:'2026-12-02T00:00:00Z'}]});
  if (url.includes('/upload/drive/v3/files') && method === 'POST') {
    const start = opts.body.indexOf('{"format"');
    uploadedPayload = JSON.parse(opts.body.slice(start, opts.body.lastIndexOf('\r\n--')));
    assert.equal(uploadedPayload.recordCount, 2);
    assert.equal(Object.keys(uploadedPayload.records).length, 2);
    return json({id:'newfile', name:'x', size:'123'});
  }
  if (url.includes('/files/newfile?alt=media')) return json(uploadedPayload);
  throw new Error('unexpected fetch ' + method + ' ' + url);
};
fetchCalls = [];
result = await B.uploadBackup({manual:true});
assert.equal(result.ok, true, JSON.stringify(result));
assert.equal(fetchCalls.filter(c=>c.method==='PATCH').length, 0, 'never PATCH existing backup');
assert.equal(fetchCalls.filter(c=>c.method==='POST').length, 1);
fetchCalls = [];
result = await B.uploadBackup({manual:true});
assert.equal(result.code, 'unchanged');
assert.equal(fetchCalls.filter(c=>c.method==='POST').length, 0);

// 急減時はアップロードしない（読み取りのみ）
store.set('healthNoteBackupMetaV2', JSON.stringify({maxKnownCount:20, hasConnectedBefore:true}));
fetchCalls = [];
result = await B.uploadBackup({manual:false});
assert.equal(result.code, 'sudden-drop');
assert.equal(fetchCalls.filter(c=>c.method==='POST'||c.method==='PATCH').length, 0);

// 通信失敗でも端末内記録は残り、pendingになる
store.set('healthNoteBackupMetaV2', JSON.stringify({maxKnownCount:2, hasConnectedBefore:true, lastVerifiedHash:'different'}));
store.set('healthnote_2026-12-03', JSON.stringify({notes:'c'}));
fetchHandler = async (url, opts={}) => {
  const json = obj => ({ ok:true, status:200, json: async () => obj });
  if (url.includes('/drive/v3/files?q=') && url.includes('google-apps.folder')) return json({files:[{id:'folder1'}]});
  if (url.includes('/drive/v3/files?q=')) return json({files:[]});
  throw new Error('network down');
};
result = await B.uploadBackup({manual:true});
assert.equal(result.ok, false);
assert.equal(B.readLocalRecords().count, 3, 'local records intact after network failure');
assert.equal(JSON.parse(store.get('healthNoteBackupMetaV2')).pendingBackup, true);

// バックアップ状況の警告判定（表示のみ）
const NOW = new Date('2026-12-24T12:00:00+09:00').getTime();
let health = B.evaluateBackupHealth({now:NOW, localCount:10, lastVerifiedAt:'2026-12-24T10:00:00+09:00', lastVerifiedCount:10, maxKnownCount:10});
assert.equal(health.warnings.length, 0, 'fresh backup: no warning');
health = B.evaluateBackupHealth({now:NOW, localCount:10, lastVerifiedAt:'2026-12-16T12:00:00+09:00', lastVerifiedCount:10, maxKnownCount:10});
assert.equal(health.warnings.map(w=>w.code).join(','), 'stale', '8 days old: stale warning');
health = B.evaluateBackupHealth({now:NOW, localCount:10, lastVerifiedAt:'2026-12-17T12:00:00+09:00', lastVerifiedCount:10, maxKnownCount:10});
assert.equal(health.warnings.map(w=>w.code).join(','), 'stale', 'exactly 7 days: stale warning');
health = B.evaluateBackupHealth({now:NOW, localCount:0, lastVerifiedAt:'2026-12-24T10:00:00+09:00', lastVerifiedCount:10, maxKnownCount:10});
assert.equal(health.warnings.map(w=>w.code).join(','), 'empty', 'zero records: empty warning');
health = B.evaluateBackupHealth({now:NOW, localCount:2, lastVerifiedAt:'2026-12-24T10:00:00+09:00', lastVerifiedCount:20, maxKnownCount:20});
assert.equal(health.warnings.map(w=>w.code).join(','), 'sudden-drop', '20 to 2: sudden-drop warning');
health = B.evaluateBackupHealth({now:NOW, localCount:19, lastVerifiedAt:'2026-12-24T10:00:00+09:00', lastVerifiedCount:20, maxKnownCount:20});
assert.equal(health.warnings.length, 0, 'one day deleted: no warning');
health = B.evaluateBackupHealth({now:NOW, localCount:3, lastVerifiedAt:null, lastVerifiedCount:null, maxKnownCount:3});
assert.equal(health.warnings.map(w=>w.code).join(','), 'never', 'no backup yet: warning');

console.log('ALL BACKUP SAFETY TESTS PASSED');

process.exit(0);
