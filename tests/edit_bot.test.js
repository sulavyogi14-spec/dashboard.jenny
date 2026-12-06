const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { updateGuildData, readGuildData, recordMemberEvent, getMemberStats, DATA_FILE } = require('../src/dataStore');

test('server.js enforces edit_bot access, guildsettings, blacklist, and member-stats', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
  assert.match(src, /requireEditBotAccess/);
  assert.match(src, /editBotBlacklist/);
  assert.match(src, /editBotAllowedUsers/);
  assert.match(src, /\/api\/guilds\/:guildId\/member-stats/);
});

test('server.html hides Edit-Bot by default when locked and has #homeMemberStatsCard', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'Public', 'dashboard', 'html', 'server.html'), 'utf8');
  assert.doesNotMatch(html, /id="editBotLockBanner"/);
  assert.match(html, /function applyEditBotLockState/);
  assert.match(html, /id="homeMemberStatsCard"/);
  assert.equal((html.match(/id="homeMemberStatsCard"/g) || []).length, 1);
  assert.match(html, /function renderMemberStats/);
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
