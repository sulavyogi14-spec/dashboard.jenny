const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { updateGuildData, readGuildData, recordMemberEvent, getMemberStats, DATA_FILE } = require('../src/dataStore');

test('server.js implements resolveEditBotAccess with blacklist priority and 403 protection', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
  assert.match(src, /async function resolveEditBotAccess/);
  assert.match(src, /isEditBotBlacklisted/);
  assert.match(src, /!isBlacklisted && \(isExplicitlyAllowed \|\| guildWideEnabled\)/);
  assert.match(src, /requireEditBotAccess/);
});

test('server.html hides .editbot-gated by default and implements applyEditBotAccessUI', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'Public', 'dashboard', 'html', 'server.html'), 'utf8');
  assert.match(html, /\.editbot-gated:not\(\[data-editbot-unlocked="true"\]\)/);
  assert.match(html, /function applyEditBotAccessUI/);
  assert.equal((html.match(/id="homeMemberStatsCard"/g) || []).length, 1);
});

test('dataStore.js tracks 7-bucket memberStats and merges module keys safely', () => {
  const backup = fs.existsSync(DATA_FILE) ? fs.readFileSync(DATA_FILE, 'utf8') : null;
  try {
    const testGid = '999999999999999999';
    updateGuildData(testGid, { welcome: { enabled: true }, logging: { enabled: false } });
    recordMemberEvent(testGid, 'join');
    recordMemberEvent(testGid, 'join');
    recordMemberEvent(testGid, 'leave');
    recordMemberEvent(testGid, 'invite');
    const stats = getMemberStats(testGid);
    assert.equal(stats.today.joins, 2);
    assert.equal(stats.today.leaves, 1);
    assert.equal(stats.today.net, 1);
    assert.equal(stats.today.invites, 1);
    assert.ok(stats['7days'] && stats.previousWeek && stats.thisMonth && stats.previousMonth && stats.total);
    assert.equal(readGuildData(testGid).welcome.enabled, true);
  } finally {
    if (backup !== null) fs.writeFileSync(DATA_FILE, backup, 'utf8');
    else if (fs.existsSync(DATA_FILE)) fs.unlinkSync(DATA_FILE);
  }
});
