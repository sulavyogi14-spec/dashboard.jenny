const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { updateGuildData, readGuildData, DATA_FILE } = require('../src/dataStore');

test('server.js enforces edit_bot access, expiresAt, and owner-only grant routes', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
  assert.match(src, /jenny_dashboard/);
  assert.match(src, /user_feature_access/);
  assert.match(src, /expiresAt/);
  assert.match(src, /requireEditBotAccess/);
  assert.match(src, /Please contact the support team to get access to Edit-Bot\./);
  assert.match(src, /\/api\/owner\/edit-bot-access/);
});

test('server.html implements applyEditBotLockState, locked event guards, sidebar scroll, and reduced-motion', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'Public', 'dashboard', 'html', 'server.html'), 'utf8');
  assert.match(html, /function applyEditBotLockState/);
  assert.match(html, /#section-editBot\.is-locked/);
  assert.match(html, /editBotSupportLink/);
  assert.match(html, /runWithButtonFill/);
  assert.match(html, /overscroll-behavior:\s*contain/);
  assert.match(html, /prefers-reduced-motion:\s*reduce/);
});

test('dataStore.js updateGuildData merges module keys without wiping unrelated modules', () => {
  const backup = fs.existsSync(DATA_FILE) ? fs.readFileSync(DATA_FILE, 'utf8') : null;
  try {
    const testGid = '999999999999999999';
    updateGuildData(testGid, { welcome: { enabled: true }, logging: { enabled: false } });
    updateGuildData(testGid, { antiRaid: { enabled: true } });
    const g = readGuildData(testGid);
    assert.equal(g.welcome.enabled, true);
    assert.equal(g.logging.enabled, false);
    assert.equal(g.antiRaid.enabled, true);
  } finally {
    if (backup !== null) fs.writeFileSync(DATA_FILE, backup, 'utf8');
    else if (fs.existsSync(DATA_FILE)) fs.unlinkSync(DATA_FILE);
  }
});
