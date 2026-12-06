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
  if (!key || !['join', 'leave', 'invite'].includes(type)) return;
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
  const startPrevWeek = start7 - 7 * 86400000;
  const startThisMonth = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
  const startPrevMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1).getTime();

  const tally = (from, to = Infinity) => {
    let joins = 0, leaves = 0, invites = 0;
    for (const ev of events) {
      if (ev.ts >= from && ev.ts < to) {
        if (ev.type === 'join') joins++;
        else if (ev.type === 'leave') leaves++;
        else if (ev.type === 'invite') invites++;
      }
    }
    return { joins, leaves, net: joins - leaves, invites };
  };

  return {
    today: tally(startOfToday),
    yesterday: tally(startOfYesterday, startOfToday),
    '7days': tally(start7),
    previousWeek: tally(startPrevWeek, start7),
    thisMonth: tally(startThisMonth),
    previousMonth: tally(startPrevMonth, startThisMonth),
    total: tally(0)
  };
}

module.exports = { DATA_FILE, readAllData, readGuildData, updateGuildData, recordMemberEvent, getMemberStats };
