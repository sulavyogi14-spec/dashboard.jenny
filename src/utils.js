const ID_PATTERN = /^\d{17,20}$/;
const HEX_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;

const WELCOME_PLACEHOLDERS = new Set([
  'mention', 'user', 'userName', 'userTag', 'server', 'count', 'memberCount', 'createdAt', 'role', 'action'
]);

const LOG_PLACEHOLDERS = new Set([
  'user', 'userTag', 'userId', 'server', 'memberCount', 'inviteCode', 'inviter',
  'channel', 'role', 'moderator', 'reason', 'before', 'after', 'count', 'action'
]);

function normalizeUrl(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  if (text.startsWith('/uploads/')) return text;
  try {
    const parsed = new URL(text);
    return ['https:', 'http:'].includes(parsed.protocol) ? parsed.toString() : '';
  } catch {
    return '';
  }
}

function escapeMassMentions(text) {
  return String(text || '')
    .replaceAll('@everyone', '@\u200beveryone')
    .replaceAll('@here', '@\u200bhere');
}

function findUnknownPlaceholders(text, allowedSet) {
  const matches = String(text || '').matchAll(/\{([a-zA-Z0-9_]+)\}/g);
  const unknown = [];
  for (const m of matches) {
    if (!allowedSet.has(m[1]) && !unknown.includes(m[1])) {
      unknown.push(m[1]);
    }
  }
  return unknown;
}

function interpolateTemplate(text, vars = {}) {
  let out = String(text || '');
  for (const [key, val] of Object.entries(vars)) {
    out = out.replaceAll(`{${key}}`, val == null ? '' : String(val));
  }
  return escapeMassMentions(out);
}

module.exports = {
  ID_PATTERN,
  HEX_COLOR_PATTERN,
  WELCOME_PLACEHOLDERS,
  LOG_PLACEHOLDERS,
  normalizeUrl,
  escapeMassMentions,
  findUnknownPlaceholders,
  interpolateTemplate
};
