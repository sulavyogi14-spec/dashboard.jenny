const fs = require('fs');
const path = require('path');
const { Events, EmbedBuilder, PermissionsBitField, AuditLogEvent, GuildVerificationLevel } = require('discord.js');

const BASE = path.resolve(__dirname, '..');
const CFG_FILE = path.join(BASE, 'antiraid-config.json');
const LOG_FILE = path.join(BASE, 'antiraid-activity.json');

const DANGER_PERMS = [
  PermissionsBitField.Flags.Administrator,
  PermissionsBitField.Flags.BanMembers,
  PermissionsBitField.Flags.KickMembers,
  PermissionsBitField.Flags.ManageGuild,
  PermissionsBitField.Flags.ManageRoles,
  PermissionsBitField.Flags.ManageWebhooks,
  PermissionsBitField.Flags.ManageChannels
];

function buildDefault(on = false) {
  return {
    on,
    log: null,
    trust_users: [],
    trust_roles: [],
    bypass: { admin: true, manage_guild: false, mods: false },
    spam: { on, mins: 10, action: 'timeout', limit: 6, seconds: 6, delete: true, allow_users: [], allow_roles: [] },
    mentions: { on, mins: 10, action: 'timeout', limit: 5, everyone: true, allow_users: [], allow_roles: [] },
    channels: { on, mins: 10, action: 'ban', limit: 3, seconds: 15, allow_users: [], allow_roles: [] },
    roles: { on, mins: 10, action: 'ban', limit: 3, seconds: 15, guard: true, allow_users: [], allow_roles: [] },
    raids: { on, mins: 10, action: 'kick', limit: 6, seconds: 20, age: 24, lock: true, allow_users: [], allow_roles: [] },
    bots: { on, mins: 10, action: 'kick', allow_users: [], allow_roles: [] },
    nsfw: { on, mins: 10, action: 'none', delete: true, level: 'normal', allow_users: [], allow_roles: [] }
  };
}

function loadJson(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function saveJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
}

// Settings now come from the SAME database the website saves to (via fetchSettings),
// so toggling Anti-Raid on the dashboard changes the bot's behaviour immediately.
let fetchSettingsRef = null;
const cfgCache = new Map(); // guildId -> { at, cfg }
const CFG_TTL_MS = 5000;

function mapDashboardConfig(ar) {
  const def = buildDefault(false);
  const src = ar && typeof ar === 'object' ? ar : {};
  const mods = src.mods && typeof src.mods === 'object' ? src.mods : {};
  const on = src.on === true || src.enabled === true;
  const pick = key => ({ ...def[key], ...(src[key] && typeof src[key] === 'object' ? src[key] : {}), ...(mods[key] || {}) });
  const cfg = {
    ...def,
    on,
    log: src.log || src.logChannelId || null,
    trust_users: Array.isArray(src.trust_users) ? src.trust_users.map(String) : [],
    trust_roles: [...new Set([...(src.trust_roles || []), ...(src.bypassRoleIds || [])].map(String))],
    bypass: { ...def.bypass, ...(src.bypass || {}) },
    spam: pick('spam'),
    mentions: pick('mentions'),
    channels: pick('channels'),
    roles: pick('roles'),
    raids: pick('raids'),
    bots: pick('bots'),
    nsfw: pick('nsfw')
  };
  // Dashboard "Join Flood" fields apply to the raid module unless it has its own values.
  if (src.joinLimit && !mods.raids?.limit) cfg.raids.limit = Number(src.joinLimit);
  if (src.timeWindowSec && !mods.raids?.seconds) cfg.raids.seconds = Number(src.timeWindowSec);
  if (src.minAccountAgeDays !== undefined && !mods.raids?.age) cfg.raids.age = Number(src.minAccountAgeDays) * 24;
  if (src.action && src.action !== 'lockdown' && !mods.raids?.action) cfg.raids.action = src.action;
  return cfg;
}

async function getAntiRaidConfig(guildId) {
  const gid = String(guildId);
  const hit = cfgCache.get(gid);
  if (hit && Date.now() - hit.at < CFG_TTL_MS) return hit.cfg;
  let cfg = buildDefault(false);
  try {
    if (fetchSettingsRef) {
      const settings = await fetchSettingsRef(gid);
      cfg = mapDashboardConfig(settings?.antiRaid);
    }
  } catch (e) {
    console.error('[antiraid] could not load settings:', e?.message || e);
    if (hit) return hit.cfg;
  }
  cfgCache.set(gid, { at: Date.now(), cfg });
  return cfg;
}

const hits = new Map();
const prevVerification = new Map();

function recordHit(key, windowSec) {
  const now = Date.now();
  const arr = hits.get(key) || [];
  const filtered = arr.filter(t => now - t <= windowSec * 1000);
  filtered.push(now);
  hits.set(key, filtered);
  return filtered.length;
}

function isTrusted(member, c, checkPerms = true) {
  if (!member) return false;
  if (member.id === member.guild.ownerId || member.id === member.guild.members.me?.id) return true;
  if ((c.trust_users || []).includes(member.id)) return true;
  if (member.roles?.cache?.some(r => (c.trust_roles || []).includes(r.id))) return true;
  if (checkPerms && member.permissions) {
    if (member.permissions.has(PermissionsBitField.Flags.Administrator)) return Boolean(c.bypass?.admin);
    if (c.bypass?.manage_guild && member.permissions.has(PermissionsBitField.Flags.ManageGuild)) return true;
    if (c.bypass?.mods && (member.permissions.has(PermissionsBitField.Flags.BanMembers) || member.permissions.has(PermissionsBitField.Flags.KickMembers))) return true;
  }
  return false;
}

function isAllowed(member, c, modKey) {
  const s = c[modKey];
  if (!s) return false;
  if ((s.allow_users || []).includes(member.id)) return true;
  return Boolean(member.roles?.cache?.some(r => (s.allow_roles || []).includes(r.id)));
}

async function punish(member, action, reason, mins = 10) {
  try {
    if (action === 'timeout') await member.timeout(mins * 60 * 1000, reason);
    else if (action === 'kick') await member.kick(reason);
    else if (action === 'ban') await member.ban({ reason, deleteMessageSeconds: 300 });
  } catch {}
}

async function sendAlert(guild, title, who, why) {
  const log = loadJson(LOG_FILE, {});
  const gid = String(guild.id);
  const entries = Array.isArray(log[gid]) ? log[gid] : [];
  entries.push({ t: title, w: who ? `${who.user?.tag || who.tag || who.id} (${who.id})` : 'Unknown', y: why, at: Math.floor(Date.now() / 1000) });
  log[gid] = entries.slice(-15);
  saveJson(LOG_FILE, log);

  const c = await getAntiRaidConfig(guild.id);
  if (!c.log) return;
  const ch = guild.channels.cache.get(String(c.log));
  if (!ch?.isTextBased()) return;
  const embed = new EmbedBuilder().setTitle(title).setDescription(why).setColor('#ef4444').setTimestamp();
  if (who) embed.addFields({ name: 'Who', value: `<@${who.id}> (\`${who.id}\`)` });
  await ch.send({ embeds: [embed] }).catch(() => null);
}

async function findAuditActor(guild, type, targetId) {
  await new Promise(r => setTimeout(r, 1000));
  try {
    const logs = await guild.fetchAuditLogs({ type, limit: 6 });
    const entry = logs.entries.find(e => e.target?.id === targetId && Date.now() - e.createdTimestamp < 15000);
    return entry?.executor || null;
  } catch {
    return null;
  }
}

function registerAntiRaidHandlers(client, fetchSettings) {
  fetchSettingsRef = fetchSettings;
  client.on(Events.MessageCreate, async message => {
    if (!message.guild || message.author.bot || !message.member) return;
    const c = await getAntiRaidConfig(message.guild.id);
    if (!c.on || isTrusted(message.member, c)) return;

    const s = c.spam;
    if (s.on && !isAllowed(message.member, c, 'spam')) {
      const cnt = recordHit(`spam:${message.guild.id}:${message.author.id}`, s.seconds);
      if (cnt > s.limit) {
        hits.delete(`spam:${message.guild.id}:${message.author.id}`);
        if (s.delete) {
          await message.channel.bulkDelete(Math.min(cnt + 2, 20), true).catch(() => null);
        }
        await punish(message.member, s.action, 'Anti-Raid: Spam', s.mins);
        await sendAlert(message.guild, '💬 Spam caught', message.author, `${cnt} messages within ${s.seconds}s`);
      }
    }

    const p = c.mentions;
    const pings = message.mentions.users.size + message.mentions.roles.size;
    if (p.on && !isAllowed(message.member, c, 'mentions') && (pings > p.limit || (p.everyone && message.mentions.everyone))) {
      await message.delete().catch(() => null);
      await punish(message.member, p.action, 'Anti-Raid: Mass pings', p.mins);
      await sendAlert(message.guild, '📢 Mass pings caught', message.author, `${pings} pings${message.mentions.everyone ? ' including @everyone/@here' : ''}`);
    }
  });

  async function handleBurst(guild, modKey, auditType, targetId, label) {
    const c = await getAntiRaidConfig(guild.id);
    const s = c[modKey];
    if (!c.on || !s?.on) return;
    const actor = await findAuditActor(guild, auditType, targetId);
    if (!actor || actor.id === guild.members.me?.id) return;
    const mem = await guild.members.fetch(actor.id).catch(() => null);
    if (mem && (isTrusted(mem, c) || isAllowed(mem, c, modKey))) return;
    const n = recordHit(`${modKey}:${guild.id}:${actor.id}`, s.seconds);
    if (n > s.limit) {
      hits.delete(`${modKey}:${guild.id}:${actor.id}`);
      if (mem) await punish(mem, s.action, `Anti-Raid: Too many ${label}`, s.mins);
      await sendAlert(guild, `🚨 Too many ${label}`, actor, `${n} within ${s.seconds}s`);
    }
  }

  client.on(Events.ChannelCreate, ch => ch.guild && handleBurst(ch.guild, 'channels', AuditLogEvent.ChannelCreate, ch.id, 'channel changes'));
  client.on(Events.ChannelDelete, ch => ch.guild && handleBurst(ch.guild, 'channels', AuditLogEvent.ChannelDelete, ch.id, 'channel changes'));
  client.on(Events.RoleCreate, r => handleBurst(r.guild, 'roles', AuditLogEvent.RoleCreate, r.id, 'role changes'));
  client.on(Events.RoleDelete, r => handleBurst(r.guild, 'roles', AuditLogEvent.RoleDelete, r.id, 'role changes'));

  client.on(Events.RoleUpdate, async (before, after) => {
    const c = await getAntiRaidConfig(after.guild.id);
    if (!c.on || !c.roles.on || !c.roles.guard) return;
    const gained = DANGER_PERMS.filter(p => after.permissions.has(p) && !before.permissions.has(p));
    if (!gained.length) return;
    const actor = await findAuditActor(after.guild, AuditLogEvent.RoleUpdate, after.id);
    if (!actor || actor.id === after.guild.members.me?.id) return;
    const mem = await after.guild.members.fetch(actor.id).catch(() => null);
    if (mem && (isTrusted(mem, c) || isAllowed(mem, c, 'roles'))) return;
    await after.setPermissions(before.permissions, 'Anti-Raid: undid dangerous role edit').catch(() => null);
    if (mem) await punish(mem, c.roles.action, 'Anti-Raid: Dangerous role edit', c.roles.mins);
    await sendAlert(after.guild, '🎭 Dangerous role edit undone', actor, `Role **${after.name}** gained dangerous permissions.`);
  });

  client.on(Events.GuildMemberAdd, async member => {
    const c = await getAntiRaidConfig(member.guild.id);
    if (!c.on || isTrusted(member, c, !member.user.bot)) return;

    if (member.user.bot) {
      if (c.bots.on && !isAllowed(member, c, 'bots')) {
        const actor = await findAuditActor(member.guild, AuditLogEvent.BotAdd, member.id);
        await punish(member, c.bots.action, 'Anti-Raid: Bot not on Trusted list', c.bots.mins);
        await sendAlert(member.guild, '🤖 Unknown bot caught', actor || member.user, `**${member.user.tag}** was added.`);
      }
      return;
    }

    const r = c.raids;
    if (!r.on || isAllowed(member, c, 'raids')) return;
    const n = recordHit(`raids:${member.guild.id}:0`, r.seconds);
    if (n <= r.limit) return;

    const ageHours = (Date.now() - member.user.createdTimestamp) / 3600000;
    if (ageHours < r.age) {
      await punish(member, r.action, 'Anti-Raid: Raid join', r.mins);
    }
    if (r.lock && !prevVerification.has(member.guild.id)) {
      prevVerification.set(member.guild.id, member.guild.verificationLevel);
      await member.guild.setVerificationLevel(GuildVerificationLevel.VeryHigh, 'Anti-Raid: Raid detected').catch(() => null);
      await sendAlert(member.guild, '🚨 Raid! Server locked', member.user, `${n} joins within ${r.seconds}s. Auto-unlocking in 10 minutes.`);
      setTimeout(async () => {
        const old = prevVerification.get(member.guild.id);
        if (old !== undefined) {
          prevVerification.delete(member.guild.id);
          await member.guild.setVerificationLevel(old, 'Anti-Raid: Auto-unlocked').catch(() => null);
        }
      }, 600000);
    }
  });
}

module.exports = { registerAntiRaidHandlers, getAntiRaidConfig };