const fs = require('fs');
const path = require('path');

const DATA_FILE = path.resolve(__dirname, '..', 'data.json');

function readAllData() {
  try {
    if (!fs.existsSync(DATA_FILE)) return {};
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function readGuildData(guildId) {
  const all = readAllData();
  const key = String(guildId || '').trim();
  return key && all[key] && typeof all[key] === 'object' ? all[key] : {};
}

function updateGuildData(guildId, partialModules = {}) {
  const key = String(guildId || '').trim();
  if (!key) return {};
  const all = readAllData();
  const prev = all[key] && typeof all[key] === 'object' ? all[key] : {};
  const next = { ...prev };
  for (const [modKey, modVal] of Object.entries(partialModules)) {
    if (modVal !== undefined) {
      next[modKey] = modVal && typeof modVal === 'object' && !Array.isArray(modVal) && prev[modKey] && typeof prev[modKey] === 'object' && !Array.isArray(prev[modKey])
        ? { ...prev[modKey], ...modVal }
        : modVal;
    }
  }
  all[key] = next;
  fs.writeFileSync(DATA_FILE, JSON.stringify(all, null, 2), 'utf8');
  return next;
}

function recordMemberEvent(guildId, type) {
  const key = String(guildId || '').trim();
  if (!key || (type !== 'join' && type !== 'leave')) return;
  const g = readGuildData(key);
  const events = Array.isArray(g.memberEvents) ? g.memberEvents : [];
  events.push({ ts: Date.now(), type });
  updateGuildData(key, { memberEvents: events.slice(-5000) });
}

function getMemberStats(guildId) {
  const g = readGuildData(guildId);
  const events = Array.isArray(g.memberEvents) ? g.memberEvents : [];
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfYesterday = startOfToday - 86400000;
  const start7 = startOfToday - 6 * 86400000;
  const start30 = startOfToday - 29 * 86400000;

  const tally = (from, to = Infinity) => {
    let joins = 0, leaves = 0;
    for (const ev of events) {
      if (ev.ts >= from && ev.ts < to) {
        if (ev.type === 'join') joins++;
        else if (ev.type === 'leave') leaves++;
      }
    }
    return { joins, leaves, net: joins - leaves };
  };

  return {
    today: tally(startOfToday),
    yesterday: tally(startOfYesterday, startOfToday),
    last7Days: tally(start7),
    last30Days: tally(start30),
    total: tally(0)
  };
}

module.exports = { DATA_FILE, readAllData, readGuildData, updateGuildData, recordMemberEvent, getMemberStats };
