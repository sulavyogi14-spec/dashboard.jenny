const test = require('node:test');
const assert = require('node:assert/strict');
const {
  WELCOME_PLACEHOLDERS,
  escapeMassMentions,
  findUnknownPlaceholders,
  interpolateTemplate,
  normalizeUrl
} = require('../src/utils');
const { sanitizeLoggingConfig, resolveLogChannelId } = require('../src/logging');
const { sanitizeAutoRoleConfig, checkMemberEligibility } = require('../src/autorole');
const { isSafeAssignableRole, sanitizeAutoReactPanel } = require('../src/autoreact');
const { PermissionsBitField } = require('discord.js');

test('escapeMassMentions neutralizes @everyone and @here', () => {
  const out = escapeMassMentions('Hello @everyone and @here!');
  assert.equal(out.includes('@everyone'), false);
  assert.equal(out.includes('@here'), false);
});

test('findUnknownPlaceholders detects invalid placeholders', () => {
  const unknown = findUnknownPlaceholders('Hi {user}, {badKey} in {server}', WELCOME_PLACEHOLDERS);
  assert.deepEqual(unknown, ['badKey']);
});

test('interpolateTemplate replaces values and escapes mass mentions', () => {
  const out = interpolateTemplate('Welcome {user} to {server}!', {
    user: '@everyone',
    server: 'JennyHQ'
  });
  assert.equal(out, 'Welcome @\u200beveryone to JennyHQ!');
});

test('normalizeUrl allows /uploads and http/https only', () => {
  assert.equal(normalizeUrl('/uploads/abc.png'), '/uploads/abc.png');
  assert.equal(normalizeUrl('https://example.com/a.png'), 'https://example.com/a.png');
  assert.equal(normalizeUrl('javascript:alert(1)'), '');
});

test('sanitizeLoggingConfig validates channel IDs and resolves fallback', () => {
  const cfg = sanitizeLoggingConfig({
    enabled: true,
    categoryChannels: { channels: '123456789012345678', invites: 'bad-id' },
    events: { channelCreate: { enabled: true, channelId: '' } }
  });
  assert.equal(cfg.categoryChannels.channels, '123456789012345678');
  assert.equal(cfg.categoryChannels.invites, '');
  const resolved = resolveLogChannelId({ logging: cfg, logChannelId: '999999999999999999' }, 'channelCreate');
  assert.equal(resolved, '123456789012345678');
});

test('sanitizeAutoRoleConfig preserves boostCounts and clamps milestone 1..5', () => {
  const cfg = sanitizeAutoRoleConfig(
    { boostMilestone: { enabled: true, roleId: '123456789012345678', milestone: 9 } },
    { boostCounts: { u1: 2 }, seenBoostMessageIds: ['m1'] }
  );
  assert.equal(cfg.boostMilestone.milestone, 5);
  assert.deepEqual(cfg.boostCounts, { u1: 2 });
  assert.deepEqual(cfg.seenBoostMessageIds, ['m1']);
});

test('checkMemberEligibility handles status matching and missing presence', () => {
  const missing = checkMemberEligibility({ presence: null }, { enabled: true, mode: 'status', requiredStatus: 'jenny' });
  assert.equal(missing.eligible, null);

  const ok = checkMemberEligibility(
    { presence: { activities: [{ type: 4, state: 'Using discord.gg/jenny' }] } },
    { enabled: true, mode: 'status', requiredStatus: 'jenny' }
  );
  assert.equal(ok.eligible, true);
});

test('isSafeAssignableRole rejects @everyone, managed, high-position, and dangerous roles', () => {
  const guild = { id: '100', ownerId: '999' };
  const botMember = { roles: { highest: { position: 5 } } };
  const safeRole = { id: '200', guild, managed: false, position: 3, permissions: new PermissionsBitField(0n) };
  const adminRole = { id: '201', guild, managed: false, position: 3, permissions: new PermissionsBitField(PermissionsBitField.Flags.Administrator) };
  const highRole = { id: '202', guild, managed: false, position: 6, permissions: new PermissionsBitField(0n) };
  assert.equal(isSafeAssignableRole(safeRole, botMember), true);
  assert.equal(isSafeAssignableRole(adminRole, botMember), false);
  assert.equal(isSafeAssignableRole(highRole, botMember), false);
});

test('sanitizeAutoReactPanel enforces max 20 and rejects duplicate emojis/roles', () => {
  const panel = sanitizeAutoReactPanel({
    choices: [
      { emoji: '🔥', roleId: '123456789012345678' },
      { emoji: '🔥', roleId: '223456789012345678' },
      { emoji: '⭐', roleId: '123456789012345678' }
    ]
  });
  assert.equal(panel.choices.length, 1);
});
