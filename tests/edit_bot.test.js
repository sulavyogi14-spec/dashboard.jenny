const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { updateGuildData, readGuildData, recordMemberEvent, getMemberStats, DATA_FILE } = require('../src/dataStore');

const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
const htmlSrc = fs.readFileSync(path.join(__dirname, '..', 'Public', 'dashboard', 'html', 'server.html'), 'utf8');

function extractFunctions() {
  const helpers = ['getDocField', 'getDocStringArray'].map(name => {
    const m = serverSrc.match(new RegExp(`function ${name}\\([\\s\\S]*?\\n\\}`));
    return m ? m[0] : '';
  }).join('\n');
  const match1 = serverSrc.match(/function resolveEditBotAccess\(guildDoc, userId\) \{[\s\S]*?\n\}/);
  assert.ok(match1, 'resolveEditBotAccess function not found in server.js');
  const fnBody1 = match1[0]
    .replace(/^function resolveEditBotAccess\(guildDoc, userId\) \{/, '')
    .replace(/\}$/, '');
  const match2 = serverSrc.match(/function resolveBlacklistAccess\(guildDoc, userId\) \{[\s\S]*?\n\}/);
  assert.ok(match2, 'resolveBlacklistAccess function not found in server.js');
  const fnBody2 = match2[0]
    .replace(/^function resolveBlacklistAccess\(guildDoc, userId\) \{/, '')
    .replace(/\}$/, '');
  return { resolveEditBotAccess: new Function('guildDoc', 'userId', helpers + '\n' + fnBody1), resolveBlacklistAccess: new Function('guildDoc', 'userId', helpers + '\n' + fnBody2) }
}
const { resolveEditBotAccess, resolveBlacklistAccess } = extractFunctions();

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

test('server.js implements resolveBlacklistAccess with dashboard and module blacklists', () => {
  assert.match(serverSrc, /function resolveBlacklistAccess\(guildDoc, userId\)/);
  assert.match(serverSrc, /dashboardBlacklisted/);
  assert.match(serverSrc, /moduleBlacklists/);
  assert.match(serverSrc, /moduleBlacklisted:/);
});

test('server.js implements requireDashboardAccess middleware with 403', () => {
  assert.match(serverSrc, /async function requireDashboardAccess\(req, res, next\)/);
  assert.match(serverSrc, /blacklisted: true/);
  assert.match(serverSrc, /scope: 'dashboard'/);
});

test('server.js GET settings returns dashboardBlacklist and moduleBlacklists', () => {
  assert.match(serverSrc, /dashboardBlacklist:/);
  assert.match(serverSrc, /moduleBlacklists:/);
});

test('resolveBlacklistAccess: dashboard blacklisted user returns dashboardBlacklisted true', () => {
  const guildDoc = {
    _dashboardBlacklist: { modules: [], reason: 'Spam', when: '2026-01-01' }
  };
  const result = resolveBlacklistAccess(guildDoc, '123456789012345678');
  assert.equal(result.dashboardBlacklisted, true);
  assert.equal(result.userDashboardBlacklist.reason, 'Spam');
});

test('resolveBlacklistAccess: per-module blacklist returns moduleBlacklisted true', () => {
  const guildDoc = {
    _moduleBlacklists: {
      welcomer: { reason: 'Abuse', when: '2026-02-01' },
      'anti-raid': { reason: 'Raiding', when: '2026-03-01' }
    }
  };
  const result = resolveBlacklistAccess(guildDoc, '123456789012345678');
  assert.equal(result.moduleBlacklisted('welcomer'), true);
  assert.equal(result.moduleBlacklisted('anti-raid'), true);
  assert.equal(result.moduleBlacklisted('edit-bot'), false);
});

test('resolveBlacklistAccess: not blacklisted returns false for everything', () => {
  const guildDoc = {};
  const result = resolveBlacklistAccess(guildDoc, '123456789012345678');
  assert.equal(result.dashboardBlacklisted, false);
  assert.equal(result.moduleBlacklisted('welcomer'), false);
  assert.equal(result.moduleBlacklisted('anti-raid'), false);
});

test('server.html has dashboard blacklist lock overlay', () => {
  assert.ok(htmlSrc.includes('id="dashboardBlacklistLock"'), 'missing dashboardBlacklistLock');
  assert.ok(htmlSrc.includes('lock-overlay'), 'missing lock-overlay');
  assert.ok(htmlSrc.includes('lock-card'), 'missing lock-card');
  assert.ok(htmlSrc.includes('lockReason'), 'missing lockReason');
  assert.ok(htmlSrc.includes('lockWhen'), 'missing lockWhen');
  assert.ok(htmlSrc.includes('lockSupportUrl'), 'missing lockSupportUrl');
});

test('server.html applies dashboard blacklist lock in applyEditBotAccessUI', () => {
  assert.match(htmlSrc, /window.__dashboardBlacklisted/);
  assert.match(htmlSrc, /dashboardBlacklist\.reason/);
  assert.match(htmlSrc, /dashboardBlacklist\.when/);
});

test('server.html has module blacklist banners', () => {
  assert.ok(htmlSrc.includes('modBlacklistBanner-welcome'), 'missing welcome blacklist banner');
  assert.ok(htmlSrc.includes('modBlacklistBanner-antiraid'), 'missing antiraid blacklist banner');
  assert.ok(htmlSrc.includes('modBlacklistBanner-embed-builder'), 'missing embed-builder blacklist banner');
  assert.ok(htmlSrc.includes('modBlacklistBanner-moderation'), 'missing moderation blacklist banner');
  assert.ok(htmlSrc.includes('modBlacklistBanner-auto-react'), 'missing auto-react blacklist banner');
  assert.ok(htmlSrc.includes('modBlacklistBanner-auto-role'), 'missing auto-role blacklist banner');
  assert.ok(htmlSrc.includes('modBlacklistBanner-logging'), 'missing logging blacklist banner');
});

test('server.html applies module blacklist states in applyEditBotAccessUI', () => {
  assert.match(htmlSrc, /window.__moduleBlacklists/);
  assert.match(htmlSrc, /modBlacklistReason-/);
  assert.match(htmlSrc, /modBlacklistWhen-/);
});

test('server.html has mobile menu toggle and drawer', () => {
  assert.ok(htmlSrc.includes('id="mobileMenuToggle"'), 'missing mobileMenuToggle');
  assert.ok(htmlSrc.includes('id="sidebarBackdrop"'), 'missing sidebarBackdrop');
  assert.ok(htmlSrc.includes('class="mobile-menu-toggle"'), 'missing mobile-menu-toggle class');
  assert.match(htmlSrc, /overflow-x: hidden/);
});

test('server.html applies mobile drawer styles', () => {
  assert.match(htmlSrc, /sidebar\.open/);
  assert.match(htmlSrc, /sidebar-drawer-backdrop\.open/);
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






test('server.html switches section visibility synchronously before animation cleanup', () => {
  assert.match(htmlSrc, /Change layout state synchronously/);
  assert.match(htmlSrc, /el\.hidden = !isTarget/);
  assert.match(htmlSrc, /targetEl\.classList\.add\('slide-panel-enter'\)/);
});

test('server.html keeps animation decorative rather than gating navigation', () => {
  const router = htmlSrc.match(/function switchSection\(sectionId\) \{[\s\S]*?\n    \}\n\n    function slidePanel/)?.[0] || '';
  assert.ok(router, 'switchSection router not found');
  assert.doesNotMatch(router, /addEventListener\('animationend', onLeaveEnd\)/);
  assert.match(router, /history\.replaceState/);
});
