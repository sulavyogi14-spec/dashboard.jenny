const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { updateGuildData, readGuildData, recordMemberEvent, getMemberStats, DATA_FILE } = require('../src/dataStore');

const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
const htmlSrc = fs.readFileSync(path.join(__dirname, '..', 'Public', 'dashboard', 'html', 'server.html'), 'utf8');

function extractResolveEditBotAccess() {
  const helpers = ['getDocField', 'getDocStringArray'].map(name => {
    const m = serverSrc.match(new RegExp(`function ${name}\\([\\s\\S]*?\\n\\}`));
    return m ? m[0] : '';
  }).join('\n');
  const match = serverSrc.match(/function resolveEditBotAccess\(guildDoc, userId\) \{[\s\S]*?\n\}/);
  assert.ok(match, 'resolveEditBotAccess function not found in server.js');
  const fnBody = match[0]
    .replace(/^function resolveEditBotAccess\(guildDoc, userId\) \{/, '')
    .replace(/\}$/, '');
  return new Function('guildDoc', 'userId', helpers + '\n' + fnBody);
}
const resolveEditBotAccess = extractResolveEditBotAccess();

test('server.js implements resolveEditBotAccess with blacklist priority', () => {
  assert.match(serverSrc, /function resolveEditBotAccess\(guildDoc, userId\)/);
  assert.match(serverSrc, /const isBlacklisted = Boolean\(uid && blacklist\.includes\(uid\)\)/);
  assert.match(serverSrc, /const isExplicitlyAllowed = Boolean\(uid && allowed\.includes\(uid\)\)/);
  assert.match(serverSrc, /const guildWideEnabled = Boolean\(/);
  assert.match(serverSrc, /getDocField\(doc.*edit_bot.*editBot.*features\.edit_bot.*access\.edit_bot.*permissions\.edit_bot/);
  assert.match(serverSrc, /const canEditBot = !isBlacklisted && \(isExplicitlyAllowed \|\| guildWideEnabled\)/);
  assert.match(serverSrc, /return \{ canEditBot, isEditBotBlacklisted: isBlacklisted \}/);
});

test('server.js implements requireEditBotAccess middleware with 403', () => {
  assert.match(serverSrc, /async function requireEditBotAccess\(req, res, next\)/);
  assert.match(serverSrc, /return res\.status\(403\)\.json\(\{ error: 'Edit-Bot access denied' \}\)/);
});

test('server.js applies requireEditBotAccess to bot-profile and bot-status routes', () => {
  assert.match(serverSrc, /app\.post\('\/api\/guilds\/:guildId\/bot-profile', requireLogin, requireGuildAccess, requireEditBotAccess/);
  assert.match(serverSrc, /app\.put\('\/api\/bot-status', requireLogin, requireEditBotAccess/);
});

test('server.js checks edit-bot fields in PUT settings before saving', () => {
  assert.match(serverSrc, /botBio.*botNickname.*botAvatarUrl.*editBot.*botProfile.*botStatus/);
  assert.match(serverSrc, /editBotFields\.some\(field => req\.body\[field\] !== undefined\)/);
});

test('server.js GET settings returns canEditBot and isEditBotBlacklisted', () => {
  assert.match(serverSrc, /const \{ canEditBot, isEditBotBlacklisted \} = resolveEditBotAccess\(accessDoc, uid\)/);
  assert.ok(serverSrc.includes("console.log('[EditBotAccess]'"), 'missing [EditBotAccess] log line');
  assert.match(serverSrc, /canEditBot,/);
  assert.match(serverSrc, /isEditBotBlacklisted,/);
});

test('resolveEditBotAccess: default state returns canEditBot false and isEditBotBlacklisted false', () => {
  const result = resolveEditBotAccess({}, '123456789012345678');
  assert.equal(result.canEditBot, false);
  assert.equal(result.isEditBotBlacklisted, false);
});

test('resolveEditBotAccess: blacklisted user returns canEditBot false and isEditBotBlacklisted true even with edit_bot true and in allowed list', () => {
  const guildDoc = { edit_bot: true, editBotBlacklist: ['123456789012345678'], editBotAllowedUsers: ['123456789012345678'] };
  const result = resolveEditBotAccess(guildDoc, '123456789012345678');
  assert.equal(result.canEditBot, false);
  assert.equal(result.isEditBotBlacklisted, true);
});

test('resolveEditBotAccess: allowed user (not blacklisted) returns canEditBot true', () => {
  const guildDoc = { editBotAllowedUsers: ['123456789012345678'] };
  const result = resolveEditBotAccess(guildDoc, '123456789012345678');
  assert.equal(result.canEditBot, true);
  assert.equal(result.isEditBotBlacklisted, false);
});

test('resolveEditBotAccess: guild with edit_bot true (not blacklisted) returns canEditBot true', () => {
  const guildDoc = { edit_bot: true };
  const result = resolveEditBotAccess(guildDoc, '123456789012345678');
  assert.equal(result.canEditBot, true);
  assert.equal(result.isEditBotBlacklisted, false);
});

test('resolveEditBotAccess: guild with canEditBot true (not blacklisted) returns canEditBot true', () => {
  const guildDoc = { canEditBot: true };
  const result = resolveEditBotAccess(guildDoc, '123456789012345678');
  assert.equal(result.canEditBot, true);
  assert.equal(result.isEditBotBlacklisted, false);
});

test('resolveEditBotAccess: neither edit_bot nor allowedUsers grants access returns false', () => {
  const guildDoc = {};
  const result = resolveEditBotAccess(guildDoc, '123456789012345678');
  assert.equal(result.canEditBot, false);
  assert.equal(result.isEditBotBlacklisted, false);
});

test('resolveEditBotAccess: blacklist wins over guildWideEnabled', () => {
  const guildDoc = { edit_bot: true, editBotBlacklist: ['123456789012345678'] };
  const result = resolveEditBotAccess(guildDoc, '123456789012345678');
  assert.equal(result.canEditBot, false);
  assert.equal(result.isEditBotBlacklisted, true);
});

test('resolveEditBotAccess: snake_case fields (editBot, allowedUsers, blacklisted_users)', () => {
  const guildDoc = {
    editBot: true,
    allowedUsers: ['123456789012345678'],
    blacklisted_users: []
  };
  const result = resolveEditBotAccess(guildDoc, '123456789012345678');
  assert.equal(result.canEditBot, true);
  assert.equal(result.isEditBotBlacklisted, false);
});

test('resolveEditBotAccess: enabled === true grants guild-wide access', () => {
  const guildDoc = { enabled: true, editBotBlacklist: [] };
  const result = resolveEditBotAccess(guildDoc, '123456789012345678');
  assert.equal(result.canEditBot, true);
  assert.equal(result.isEditBotBlacklisted, false);
});

test('resolveEditBotAccess: snake_case blacklist wins over editBot true', () => {
  const guildDoc = {
    editBot: true,
    edit_bot_blacklist: ['123456789012345678'],
    edit_bot_allowed_users: ['123456789012345678']
  };
  const result = resolveEditBotAccess(guildDoc, '123456789012345678');
  assert.equal(result.canEditBot, false);
  assert.equal(result.isEditBotBlacklisted, true);
});

test('resolveEditBotAccess: nested features.edit_bot grants access', () => {
  const guildDoc = { features: { edit_bot: true } };
  const result = resolveEditBotAccess(guildDoc, '123456789012345678');
  assert.equal(result.canEditBot, true);
  assert.equal(result.isEditBotBlacklisted, false);
});

test('resolveEditBotAccess: nested access.edit_bot grants access', () => {
  const guildDoc = { access: { edit_bot: true } };
  const result = resolveEditBotAccess(guildDoc, '123456789012345678');
  assert.equal(result.canEditBot, true);
  assert.equal(result.isEditBotBlacklisted, false);
});

test('resolveEditBotAccess: nested permissions.edit_bot grants access', () => {
  const guildDoc = { permissions: { edit_bot: true } };
  const result = resolveEditBotAccess(guildDoc, '123456789012345678');
  assert.equal(result.canEditBot, true);
  assert.equal(result.isEditBotBlacklisted, false);
});

test('server.html has slide-panel CSS + slidePanel helper for sub-editors', () => {
  assert.ok(htmlSrc.includes('@keyframes slide-panel-enter'), 'missing slide-panel-enter keyframes');
  assert.ok(htmlSrc.includes('@keyframes slide-panel-leave'), 'missing slide-panel-leave keyframes');
  assert.ok(htmlSrc.includes('slide-panel-leave'), 'missing slide-panel-leave class');
  assert.match(htmlSrc, /function slidePanel\(parentId, panelId, direction\)/);
  assert.match(htmlSrc, /slidePanel\(parentId, panelId, direction\)/);
});

test('server.html marks Edit-Bot elements hidden and .editbot-gated by default', () => {
  assert.ok(htmlSrc.includes('.editbot-gated:not([data-editbot-unlocked="true"]) { display: none !important; }'), 'missing .editbot-gated CSS rule');
  assert.ok(htmlSrc.includes('class="nav-channel editbot-gated" data-section="editBot" hidden'), 'nav link not hidden/gated');
  assert.ok(htmlSrc.includes('class="section-view panel editbot-gated" id="section-editBot" hidden'), 'section not hidden/gated');
});

test('server.html implements applyEditBotAccessUI with boot call and settings call', () => {
  assert.match(htmlSrc, /function applyEditBotAccessUI\(settings\)/);
  assert.match(htmlSrc, /settings\?\.canEditBot === true \&\& settings\?\.isEditBotBlacklisted !== true/);
  assert.match(htmlSrc, /applyEditBotAccessUI\(null\)/);
  assert.match(htmlSrc, /applyEditBotAccessUI\(data\)/);
});

test('server.html redirects away from editBot when unauthorized', () => {
  assert.match(htmlSrc, /window\.location\.hash === '#editBot' \|\| window\.location\.hash === '#edit-bot' \|\| window\.location\.hash === '#section-editBot'/);
  assert.match(htmlSrc, /switchSection\('home'\)/);
});

test('server.html switchSection blocks editBot when not unlocked', () => {
  assert.match(htmlSrc, /window\.__editBotUnlocked !== true/);
  assert.match(htmlSrc, /if \(\(target === 'editBot' \|\| target === 'edit-bot'\) && window\.__editBotUnlocked !== true\)/);
});

test('server.html hashchange listener redirects editBot when not unlocked', () => {
  assert.match(htmlSrc, /window\.addEventListener\('hashchange'/);
  assert.match(htmlSrc, /window\.location\.hash = '#home'/);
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
