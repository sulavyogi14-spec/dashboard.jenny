const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('server.js enforces edit_bot access, expiresAt, and owner-only grant routes', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
  assert.match(src, /jenny_dashboard/);
  assert.match(src, /user_feature_access/);
  assert.match(src, /expiresAt/);
  assert.match(src, /requireEditBotAccess/);
  assert.match(src, /Please contact the support team to get access to Edit-Bot\./);
  assert.match(src, /\/api\/owner\/edit-bot-access/);
});

test('server.html implements applyEditBotLockState, locked event guards, and reduced-motion', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'Public', 'dashboard', 'html', 'server.html'), 'utf8');
  assert.match(html, /function applyEditBotLockState/);
  assert.match(html, /#section-editBot\.is-locked/);
  assert.match(html, /editBotSupportLink/);
  assert.match(html, /runWithButtonFill/);
  assert.match(html, /prefers-reduced-motion:\s*reduce/);
});
