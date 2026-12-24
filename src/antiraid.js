'use strict';
/**
 * ANTI-RAID — how this file works (plain English)
 * ------------------------------------------------------------------
 *  1. A server admin turns Anti-Raid ON in the dashboard. That ONE switch protects the server.
 *  2. Jenny then watches for 6 things and punishes whoever causes them:
 *        spam        – too many messages too fast
 *        mentions    – mass pings / @everyone
 *        channels    – someone deleting or creating channels too fast   (ALWAYS on)
 *        roles       – someone deleting/creating roles too fast, or giving a role admin powers (ALWAYS on)
 *        raids       – a flood of people joining at once
 *        bots        – a bot added that is not on the Trusted list
 *  3. WHO IS SAFE ("trusted"): the server owner, Jenny, and anyone on the Trusted Users / Trusted Roles list.
 *     Administrators are NOT automatically safe for channel/role protection, because a hacked or
 *     "rage-baited" admin account is the most common way servers get nuked. Add real staff to Trusted Users.
 *  4. Every setting comes from the same database the dashboard saves to (cached for 5 seconds), so changes
 *     apply almost immediately — no restart.
 *
 * Deleting channels is ALSO handled by nukeguard.js, which recreates them. This file punishes, that one restores.
 */

const fs = require('fs');
const path = require('path');
const { Events, EmbedBuilder, PermissionsBitField, AuditLogEvent, GuildVerificationLevel } = require('discord.js');

const F = PermissionsBitField.Flags;
const LOG_FILE = path.join(path.resolve(__dirname, '..'), 'antiraid-activity.json');
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ============================================================
 * 1. SETTINGS
 * ============================================================ */

// What each protection does when the dashboard hasn't said otherwise.
const DEFAULTS = {
  spam:     { on: true, action: 'timeout', limit: 6, seconds: 6, mins: 10, delete: true, allow_users: [], allow_roles: [] },
  mentions: { on: true, action: 'timeout', limit: 5, mins: 10, everyone: true, allow_users: [], allow_roles: [] },
  channels: { on: true, action: 'ban', limit: 3, seconds: 15, mins: 10, allow_users: [], allow_roles: [] },
  roles:    { on: true, action: 'ban', limit: 3, seconds: 15, mins: 10, guard: true, allow_users: [], allow_roles: [] },
  raids:    { on: true, action: 'kick', limit: 6, seconds: 20, age: 24, mins: 10, lock: true, allow_users: [], allow_roles: [] },
  bots:     { on: true, action: 'kick', mins: 10, allow_users: [], allow_roles: [] }
};
const ALWAYS_ON = ['channels', 'roles'];   // nuke protection has no off-switch while Anti-Raid is on

const strings = list => (Array.isArray(list) ? list : []).map(String);

/** Turns what the dashboard saved (settings.antiRaid) into one simple config object. */
function readConfig(saved) {
  const src = saved && typeof saved === 'object' ? saved : {};
  const mods = src.mods && typeof src.mods === 'object' ? src.mods : {};

  const cfg = {
    on: src.on === true || src.enabled === true,
    log: src.log || src.logChannelId || null,
    trustedUsers: strings(src.trust_users),
    trustedRoles: [...new Set([...strings(src.trust_roles), ...strings(src.bypassRoleIds)])],
    bypass: { admin: true, manage_guild: false, mods: false, ...(src.bypass || {}) }   // only used by spam / pings / joins
  };
  for (const key of Object.keys(DEFAULTS)) {
    cfg[key] = { ...DEFAULTS[key], ...(src[key] || {}), ...(mods[key] || {}) };
    if (ALWAYS_ON.includes(key)) cfg[key].on = true;
  }
  // Older "Join Flood" fields still feed the raid rule unless it has its own values.
  if (src.joinLimit && !mods.raids?.limit) cfg.raids.limit = Number(src.joinLimit);
  if (src.timeWindowSec && !mods.raids?.seconds) cfg.raids.seconds = Number(src.timeWindowSec);
  if (src.minAccountAgeDays !== undefined && !mods.raids?.age) cfg.raids.age = Number(src.minAccountAgeDays) * 24;
  if (src.action && src.action !== 'lockdown' && !mods.raids?.action) cfg.raids.action = src.action;
  return cfg;
}

let fetchSettingsRef = null;
const cache = new Map();   // guildId -> { at, cfg }

async function getAntiRaidConfig(guildId) {
  const id = String(guildId);
  const hit = cache.get(id);
  if (hit && Date.now() - hit.at < 5000) return hit.cfg;
  let cfg = readConfig(null);
  try {
    if (fetchSettingsRef) cfg = readConfig((await fetchSettingsRef(id))?.antiRaid);
  } catch (e) {
    console.error('[antiraid] could not load settings:', e?.message || e);
    if (hit) return hit.cfg;
  }
  cache.set(id, { at: Date.now(), cfg });
  return cfg;
}

/* ============================================================
 * 2. HELPERS
 * ============================================================ */

/**
 * Is this person safe from Anti-Raid?
 * `adminCounts` = whether the "Administrators bypass" option applies (spam/pings/joins only).
 */
function isTrusted(guild, userId, member, cfg, adminCounts) {
  if (userId === guild.ownerId || userId === guild.client.user.id) return true;
  if (cfg.trustedUsers.includes(userId)) return true;
  if (member?.roles?.cache?.some(r => cfg.trustedRoles.includes(r.id))) return true;
  if (adminCounts && member?.permissions) {
    if (cfg.bypass.admin && member.permissions.has(F.Administrator)) return true;
    if (cfg.bypass.manage_guild && member.permissions.has(F.ManageGuild)) return true;
    if (cfg.bypass.mods && (member.permissions.has(F.BanMembers) || member.permissions.has(F.KickMembers))) return true;
  }
  return false;
}

/** Per-rule exemption list set in the dashboard. */
function isExempt(member, rule) {
  if (!member) return false;
  if (rule.allow_users.includes(member.id)) return true;
  return Boolean(member.roles?.cache?.some(r => rule.allow_roles.includes(r.id)));
}

/** Counts how many times something happened inside a time window. */
const hits = new Map();
function countHit(key, seconds) {
  const now = Date.now();
  const recent = (hits.get(key) || []).filter(t => now - t <= seconds * 1000);
  recent.push(now);
  hits.set(key, recent);
  return recent.length;
}

/** Punish a user with Safe Punishment Fallback Ladder (Ban -> Strip Dangerous Roles -> Timeout -> DM Owner). */
async function punish(guild, userId, member, action, why, mins = 10) {
  try {
    if (action === 'ban') {
      if (!member || member.bannable) {
        await guild.members.ban(userId, { reason: why, deleteMessageSeconds: 300 });
        return;
      }
      // Fallback ladder when !member.bannable
      const DANGEROUS_FLAGS = [F.Administrator, F.ManageGuild, F.ManageChannels, F.ManageRoles, F.BanMembers, F.KickMembers, F.ManageWebhooks];
      const removable = member.roles.cache.filter(r => r.editable && !r.managed && DANGEROUS_FLAGS.some(flag => r.permissions.has(flag)));
      if (removable.size) await member.roles.remove(removable, `${why} (fallback: strip dangerous roles)`).catch(() => null);
      if (member.moderatable) await member.timeout(mins * 60 * 1000, `${why} (fallback: timeout)`).catch(() => null);
      await alert(guild, '🚨 High-Priority Anti-Raid Alert', member.user || { tag: userId, id: userId }, `Could not ban **${member.user?.tag || userId}** due to role hierarchy.\nReason: ${why}\nApplied fallback: stripped dangerous roles + timeout.`).catch(() => null);
      console.warn(`[antiraid] High-priority alert logged to guild ${guild.id} (owner DM disabled).`);
      return;
    }
    if (action === 'kick' && member) await member.kick(why);
    else if (action === 'timeout' && member) await member.timeout(mins * 60 * 1000, why);
  } catch (e) {
    console.warn(`[antiraid] could not ${action} ${userId} in ${guild.id}: ${e.message}`);
  }
}

/**
 * Finds WHO did something by reading the audit log.
 * The log can lag a second or two, so we try twice. One shared lookup per server per type
 * keeps us from hammering Discord during a big nuke.
 */
const auditCache = new Map();
async function whoDid(guild, type, targetId) {
  const find = entries => entries?.find(e => e.target?.id === targetId && Date.now() - e.createdTimestamp < 20000)?.executor || null;
  const fetchLogs = async wait => {
    await sleep(wait);
    try { return (await guild.fetchAuditLogs({ type, limit: 10 })).entries; } catch { return null; }
  };
  const key = `${guild.id}:${type}`;
  let shared = auditCache.get(key);
  if (!shared || Date.now() - shared.at > 1500) { shared = { at: Date.now(), p: fetchLogs(800) }; auditCache.set(key, shared); }
  return find(await shared.p) || find(await fetchLogs(1800));
}

/** Writes to the dashboard activity list and the server's log channel. */
async function alert(guild, title, user, why) {
  try {
    const all = fs.existsSync(LOG_FILE) ? JSON.parse(fs.readFileSync(LOG_FILE, 'utf8')) : {};
    const list = Array.isArray(all[guild.id]) ? all[guild.id] : [];
    list.push({ t: title, w: user ? `${user.tag || user.user?.tag || user.id} (${user.id})` : 'Unknown', y: why, at: Math.floor(Date.now() / 1000) });
    all[guild.id] = list.slice(-15);
    fs.writeFileSync(LOG_FILE, JSON.stringify(all, null, 2), 'utf8');
  } catch { /* activity list is optional */ }

  const cfg = await getAntiRaidConfig(guild.id);
  const channel = cfg.log && guild.channels.cache.get(String(cfg.log));
  if (!channel?.isTextBased?.()) return;
  const embed = new EmbedBuilder().setTitle(title).setDescription(why).setColor('#ef4444').setTimestamp();
  if (user) embed.addFields({ name: 'Who', value: `<@${user.id}> (\`${user.id}\`)` });
  await channel.send({ embeds: [embed], allowedMentions: { parse: [] } }).catch(() => null);
}

/* ============================================================
 * 3. WHAT JENNY NEEDS (and a warning if she loses it)
 * ============================================================ */

const NEEDED = {
  BanMembers: 'Ban Members', KickMembers: 'Kick Members', ModerateMembers: 'Timeout Members',
  ManageChannels: 'Manage Channels', ManageRoles: 'Manage Roles', ViewAuditLog: 'View Audit Log', ManageMessages: 'Manage Messages'
};

/** List of permissions Jenny is missing in this server (empty = all good). */
function botProblems(guild) {
  const me = guild.members.me;
  if (!me) return ['Jenny could not be found in this server'];
  if (me.permissions.has(F.Administrator)) return [];
  return Object.keys(NEEDED).filter(p => !me.permissions.has(F[p])).map(p => NEEDED[p]);
}

/* ============================================================
 * 4. THE WATCHERS
 * ============================================================ */

function registerAntiRaidHandlers(client, fetchSettings) {
  fetchSettingsRef = fetchSettings;

  // ---- spam + mass pings ------------------------------------------------
  client.on(Events.MessageCreate, async message => {
    try {
      if (!message.guild || message.author.bot || !message.member) return;
      const cfg = await getAntiRaidConfig(message.guild.id);
      if (!cfg.on || isTrusted(message.guild, message.author.id, message.member, cfg, true)) return;

      const spam = cfg.spam;
      if (spam.on && !isExempt(message.member, spam)) {
        const key = `spam:${message.guild.id}:${message.author.id}`;
        const count = countHit(key, spam.seconds);
        if (count > spam.limit) {
          hits.delete(key);
          if (spam.delete) await message.channel.bulkDelete(Math.min(count + 2, 20), true).catch(() => null);
          await punish(message.guild, message.author.id, message.member, spam.action, 'Anti-Raid: spam', spam.mins);
          await alert(message.guild, '💬 Spam caught', message.author, `${count} messages in ${spam.seconds}s`);
        }
      }

      const pings = cfg.mentions;
      const total = message.mentions.users.size + message.mentions.roles.size;
      if (pings.on && !isExempt(message.member, pings) && (total > pings.limit || (pings.everyone && message.mentions.everyone))) {
        await message.delete().catch(() => null);
        await punish(message.guild, message.author.id, message.member, pings.action, 'Anti-Raid: mass pings', pings.mins);
        await alert(message.guild, '📢 Mass pings caught', message.author, `${total} pings${message.mentions.everyone ? ' (including @everyone/@here)' : ''}`);
      }
    } catch (e) { console.error('[antiraid] message handler:', e.message); }
  });

  // ---- channel + role nukes ---------------------------------------------
  // key = 'channels' | 'roles'. Triggers when the SAME person does `limit` of them within `seconds`.
  async function watchBurst(guild, key, auditType, targetId, label) {
    try {
      const cfg = await getAntiRaidConfig(guild.id);
      const rule = cfg[key];
      if (!cfg.on || !rule.on) return;

      const actor = await whoDid(guild, auditType, targetId);
      if (!actor) return;                                      // can't tell who -> don't punish a guess
      const member = await guild.members.fetch(actor.id).catch(() => null);
      if (isTrusted(guild, actor.id, member, cfg, false) || isExempt(member, rule)) return;

      const bucket = `${key}:${guild.id}:${actor.id}`;
      if (countHit(bucket, rule.seconds) >= rule.limit) {
        hits.delete(bucket);
        await punish(guild, actor.id, member, rule.action, `Anti-Raid: too many ${label}`, rule.mins);
        await alert(guild, `🚨 Too many ${label}`, actor, `${rule.limit}+ ${label} within ${rule.seconds}s. Action: ${rule.action}.`);
      }
    } catch (e) { console.error('[antiraid] burst watcher:', e.message); }
  }
  client.on(Events.ChannelCreate, ch => ch.guild && watchBurst(ch.guild, 'channels', AuditLogEvent.ChannelCreate, ch.id, 'channel changes'));
  client.on(Events.ChannelDelete, ch => ch.guild && watchBurst(ch.guild, 'channels', AuditLogEvent.ChannelDelete, ch.id, 'channel changes'));
  client.on(Events.GuildRoleCreate, r => watchBurst(r.guild, 'roles', AuditLogEvent.RoleCreate, r.id, 'role changes'));
  client.on(Events.GuildRoleDelete, r => watchBurst(r.guild, 'roles', AuditLogEvent.RoleDelete, r.id, 'role changes'));

  // ---- someone gives a role dangerous powers -> undo it ------------------
  const DANGEROUS = [F.Administrator, F.BanMembers, F.KickMembers, F.ManageGuild, F.ManageRoles, F.ManageWebhooks, F.ManageChannels];
  client.on(Events.GuildRoleUpdate, async (before, after) => {
    try {
      const cfg = await getAntiRaidConfig(after.guild.id);
      if (!cfg.on || !cfg.roles.guard) return;
      const gained = DANGEROUS.filter(p => after.permissions.has(p) && !before.permissions.has(p));
      if (!gained.length) return;

      const actor = await whoDid(after.guild, AuditLogEvent.RoleUpdate, after.id);
      if (!actor || actor.id === client.user.id) return;
      const member = await after.guild.members.fetch(actor.id).catch(() => null);
      if (isTrusted(after.guild, actor.id, member, cfg, false) || isExempt(member, cfg.roles)) return;

      await after.setPermissions(before.permissions, 'Anti-Raid: undid a dangerous role edit').catch(() => null);
      await punish(after.guild, actor.id, member, cfg.roles.action, 'Anti-Raid: dangerous role edit', cfg.roles.mins);
      await alert(after.guild, '🎭 Dangerous role edit undone', actor, `Role **${after.name}** was given dangerous permissions.`);
    } catch (e) { console.error('[antiraid] role guard:', e.message); }
  });

  // ---- joins: unknown bots + raid floods ---------------------------------
  client.on(Events.GuildMemberAdd, async member => {
    try {
      const guild = member.guild;
      const cfg = await getAntiRaidConfig(guild.id);
      if (!cfg.on || isTrusted(guild, member.id, member, cfg, !member.user.bot)) return;

      if (member.user.bot) {
        const adder = await whoDid(guild, AuditLogEvent.BotAdd, member.id);
        const inviterText = adder ? `${adder.tag || adder.username} (${adder.id})` : 'Unknown inviter';
        const whenStr = new Date().toISOString();
        const globalBl = Array.isArray(cfg.globalBlacklistedBots) ? cfg.globalBlacklistedBots : [];
        const guildBl = Array.isArray(cfg.blacklistedBots) ? cfg.blacklistedBots : [];
        const isGlobalBl = globalBl.some(b => String(b?.id || b) === member.id);
        const isGuildBl = guildBl.some(b => String(b?.id || b) === member.id);

        if ((isGlobalBl || isGuildBl) && cfg.autoBanBlacklistedBots !== false) {
          const action = cfg.on ? 'ban' : 'kick';
          const reason = isGlobalBl ? 'Owner-Verified Raider Bot (Auto-Ban)' : 'Guild-Blacklisted Raider Bot';
          await punish(guild, member.id, member, action, reason, cfg.bots.mins);
          const badge = isGlobalBl ? '🛡️ Owner-Verified Raider Bot' : '⚠️ Guild-Blacklisted Bot';
          await alert(guild, `🤖 Raider Bot ${action === 'ban' ? 'Banned' : 'Kicked'}`, adder || member.user,
            `**${member.user.tag}** (${member.id}) | **Badge:** ${badge} | **Inviter:** ${inviterText} | **When:** ${whenStr} | **Reason:** ${reason}`);
          return;
        }

        if (cfg.bots.on && !isExempt(member, cfg.bots)) {
          await punish(guild, member.id, member, cfg.bots.action, 'Anti-Raid: bot not on the Trusted list', cfg.bots.mins);
          await alert(guild, '🤖 Unknown bot caught', adder || member.user, `**${member.user.tag}** (${member.id}) was added by ${inviterText} at ${whenStr}.`);
        }
        return;
      }

      const raid = cfg.raids;
      if (!raid.on || isExempt(member, raid)) return;
      const joins = countHit(`raids:${guild.id}`, raid.seconds);
      if (joins < raid.limit) return;

      const ageHours = (Date.now() - member.user.createdTimestamp) / 3600000;
      if (ageHours < raid.age) await punish(guild, member.id, member, raid.action, 'Anti-Raid: raid join', raid.mins);
      if (raid.lock) await lockServer(guild, member.user, joins, raid.seconds);
    } catch (e) { console.error('[antiraid] join handler:', e.message); }
  });

  // Raise the verification level for 10 minutes, then put it back.
  const locked = new Map();   // guildId -> previous level
  async function lockServer(guild, who, joins, seconds) {
    if (locked.has(guild.id)) return;
    locked.set(guild.id, guild.verificationLevel);
    await guild.setVerificationLevel(GuildVerificationLevel.VeryHigh, 'Anti-Raid: raid detected').catch(() => null);
    await alert(guild, '🚨 Raid! Server locked', who, `${joins} joins within ${seconds}s. Unlocks automatically in 10 minutes.`);
    setTimeout(async () => {
      const old = locked.get(guild.id);
      locked.delete(guild.id);
      if (old !== undefined) await guild.setVerificationLevel(old, 'Anti-Raid: auto-unlock').catch(() => null);
    }, 10 * 60 * 1000).unref?.();
  }

  // ---- warn if Jenny loses the permissions she needs ---------------------
  // Fires when Jenny's roles change or a role she has is edited/deleted.
  const lastWarned = new Map();   // guildId -> "missing,perms" we already warned about
  async function checkJennyPermissions(guild) {
    try {
      const cfg = await getAntiRaidConfig(guild.id);
      if (!cfg.on) return;
      const missing = botProblems(guild);
      const sig = missing.join(',');
      if (lastWarned.get(guild.id) === sig) return;
      lastWarned.set(guild.id, sig);
      if (missing.length) {
        await alert(guild, '⚠️ Jenny lost permissions', null, `Anti-Raid may not work. Missing: **${missing.join(', ')}**. Give Jenny's role these permissions again (or Administrator).`);
      }
    } catch { /* ignore */ }
  }
  client.on(Events.GuildMemberUpdate, (_old, now) => { if (now.id === client.user.id) checkJennyPermissions(now.guild); });
  client.on(Events.GuildRoleUpdate, (_old, role) => { if (role.guild.members.me?.roles.cache.has(role.id)) checkJennyPermissions(role.guild); });
  client.on(Events.GuildRoleDelete, role => checkJennyPermissions(role.guild));
}

module.exports = { registerAntiRaidHandlers, getAntiRaidConfig, botProblems };