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

module.exports = { DATA_FILE, readAllData, readGuildData, updateGuildData };
