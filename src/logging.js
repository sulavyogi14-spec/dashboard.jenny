const { EmbedBuilder, PermissionsBitField, AuditLogEvent, Events, ChannelType } = require('discord.js');
const { ID_PATTERN, interpolateTemplate } = require('./utils');

const LOG_EVENT_DEFS = {
  channelCreate: { category: 'channels', label: 'Channel Created', defaultTemplate: 'Channel {channel} was created.' },
  channelDelete: { category: 'channels', label: 'Channel Deleted', defaultTemplate: 'Channel {channel} was deleted.' },
  channelUpdate: { category: 'channels', label: 'Channel Updated', defaultTemplate: 'Channel {channel} was updated.' },
  memberJoin: { category: 'invites', label: 'Member Joined', defaultTemplate: '{userTag} joined {server} (Members: {memberCount}). Invite: {inviteCode} by {inviter}.' },
  memberLeave: { category: 'invites', label: 'Member Left', defaultTemplate: '{userTag} left {server} (Members: {memberCount}).' },
  messageEdit: { category: 'messages', label: 'Message Edited', defaultTemplate: 'Message by {userTag} edited in {channel}.' },
  messageDelete: { category: 'messages', label: 'Message Deleted', defaultTemplate: 'Message by {userTag} deleted in {channel}.' },
  messageBulkDelete: { category: 'messages', label: 'Bulk Message Delete', defaultTemplate: '{count} messages deleted in {channel}.' },
  modKick: { category: 'moderation', label: 'Member Kicked', defaultTemplate: '{userTag} was kicked by {moderator}. Reason: {reason}' },
  modBan: { category: 'moderation', label: 'Member Banned', defaultTemplate: '{userTag} was banned by {moderator}. Reason: {reason}' },
  modUnban: { category: 'moderation', label: 'Member Unbanned', defaultTemplate: '{userTag} was unbanned by {moderator}.' },
  modTimeout: { category: 'moderation', label: 'Member Timeout', defaultTemplate: '{userTag} was timed out by {moderator}. Reason: {reason}' },
  modUntimeout: { category: 'moderation', label: 'Member Untimeout', defaultTemplate: '{userTag} timeout was removed by {moderator}.' },
  modMute: { category: 'moderation', label: 'Member Muted', defaultTemplate: '{userTag} was server muted.' },
  modUnmute: { category: 'moderation', label: 'Member Unmuted', defaultTemplate: '{userTag} was server unmuted.' },
  roleCreate: { category: 'roles', label: 'Role Created', defaultTemplate: 'Role {role} was created by {moderator}.' },
  roleDelete: { category: 'roles', label: 'Role Deleted', defaultTemplate: 'Role {role} was deleted by {moderator}.' },
  roleUpdate: { category: 'roles', label: 'Role Updated', defaultTemplate: 'Role {role} was updated by {moderator}.' },
  memberRoleUpdate: { category: 'roles', label: 'Member Role Changed', defaultTemplate: '{userTag} roles updated ({action}: {role}) by {moderator}.' },
  voiceJoin: { category: 'voice', label: 'Voice Channel Joined', defaultTemplate: '{userTag} joined voice channel {channel}.' },
  voiceLeave: { category: 'voice', label: 'Voice Channel Left', defaultTemplate: '{userTag} left voice channel {channel}.' },
  voiceMove: { category: 'voice', label: 'Voice Channel Moved', defaultTemplate: '{userTag} moved voice channels ({channel}).' }
};

function defaultLoggingConfig() {
  const events = {};
  for (const [key, def] of Object.entries(LOG_EVENT_DEFS)) {
    events[key] = { enabled: false, channelId: '', template: def.defaultTemplate };
  }
  return {
    enabled: false,
    ignoreBots: true,
    categoryChannels: { channels: '', invites: '', messages: '', moderation: '', roles: '', voice: '' },
    events
  };
}

function sanitizeLoggingConfig(raw) {
  const defaults = defaultLoggingConfig();
  const src = raw && typeof raw === 'object' ? raw : {};
  const catSrc = src.categoryChannels && typeof src.categoryChannels === 'object' ? src.categoryChannels : {};
  const evSrc = src.events && typeof src.events === 'object' ? src.events : {};

  const categoryChannels = {};
  for (const cat of Object.keys(defaults.categoryChannels)) {
    const val = String(catSrc[cat] || '').trim();
    categoryChannels[cat] = ID_PATTERN.test(val) ? val : '';
  }

  const events = {};
  for (const [key, def] of Object.entries(LOG_EVENT_DEFS)) {
    const item = evSrc[key] && typeof evSrc[key] === 'object' ? evSrc[key] : {};
    const chId = String(item.channelId || '').trim();
    events[key] = {
      enabled: item.enabled === true,
      channelId: ID_PATTERN.test(chId) ? chId : '',
      template: String(item.template || def.defaultTemplate).slice(0, 1500)
    };
  }

  return {
    enabled: src.enabled === true,
    ignoreBots: src.ignoreBots !== false,
    categoryChannels,
    events
  };
}

function resolveLogChannelId(settings, eventKey) {
  const logging = settings?.logging;
  if (!logging?.enabled) return '';
  const ev = logging.events?.[eventKey];
  if (!ev?.enabled) return '';
  const cat = LOG_EVENT_DEFS[eventKey]?.category;
  return ev.channelId || (cat ? logging.categoryChannels?.[cat] : '') || settings.logChannelId || '';
}

// ---------------------------------------------------------------------------
// Log embed layout (every event):  Who · By · When · Before · After (+ Reason on moderation)
// Mentions inside embeds render like a mention but never ping anyone.
// ---------------------------------------------------------------------------
const clip = (v, n = 1000) => {
  const s = String(v ?? '');
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
};

// "@User (`123`)" – shows as a mention, no ping
function fmtUser(userOrId, fallback = 'Unknown') {
  const id = typeof userOrId === 'string' ? userOrId : userOrId?.id;
  return id ? `<@${id}> (\`${id}\`)` : fallback;
}
function fmtChannel(chOrId, fallbackName) {
  const id = typeof chOrId === 'string' ? chOrId : chOrId?.id;
  if (id) return `<#${id}> (\`${id}\`)`;
  return fallbackName ? String(fallbackName) : 'Unknown';
}
function fmtRole(roleOrId, fallbackName) {
  const id = typeof roleOrId === 'string' ? roleOrId : roleOrId?.id;
  if (id) return `<@&${id}> (\`${id}\`)`;
  return fallbackName ? String(fallbackName) : 'Unknown';
}
const fmtWhen = (ms = Date.now()) => {
  const ts = Math.floor(ms / 1000);
  return `<t:${ts}:F> (<t:${ts}:R>)`;
};

async function sendLogEvent(client, guild, settings, eventKey, opts) {
  const { title, color = '#5865f2', vars = {}, who, by, before, after, extra = [], fields = [] } = opts || {};
  const channelId = resolveLogChannelId(settings, eventKey);
  if (!channelId) return false;

  try {
    const channel = await guild.channels.fetch(channelId).catch(() => null);
    if (!channel?.isTextBased() || !channel.isSendable()) return false;
    const perms = channel.permissionsFor(guild.members.me || client.user);
    if (!perms?.has(PermissionsBitField.Flags.ViewChannel) || !perms?.has(PermissionsBitField.Flags.SendMessages)) {
      return false;
    }

    const template = settings.logging.events[eventKey]?.template || LOG_EVENT_DEFS[eventKey].defaultTemplate;
    const description = interpolateTemplate(template, { server: guild.name, memberCount: guild.memberCount, ...vars });

    const list = [];
    if (who) list.push({ name: 'Who', value: who, inline: true });
    if (by) list.push({ name: 'By', value: by, inline: true });
    list.push({ name: 'When', value: fmtWhen(), inline: true });
    if (before !== undefined && before !== null) list.push({ name: 'Before', value: before, inline: false });
    if (after !== undefined && after !== null) list.push({ name: 'After', value: after, inline: false });
    for (const f of [...extra, ...fields]) list.push({ name: f.name, value: f.value, inline: f.inline === true });

    if (perms.has(PermissionsBitField.Flags.EmbedLinks)) {
      const embed = new EmbedBuilder()
        .setColor(color)
        .setTitle(title)
        .setDescription(description.slice(0, 4000))
        .addFields(list.slice(0, 25).map(f => ({
          name: String(f.name || '\u200b').slice(0, 256),
          value: String(f.value || '\u200b').slice(0, 1024),
          inline: f.inline === true
        })));
      await channel.send({ embeds: [embed], allowedMentions: { parse: [] } });
    } else {
      const plain = list.map(f => `**${f.name}:** ${f.value}`).join('\n');
      await channel.send({ content: `**${title}**\n${description}\n${plain}`.slice(0, 2000), allowedMentions: { parse: [] } });
    }
    return true;
  } catch (err) {
    console.error(`Log event ${eventKey} failed in guild ${guild.id}:`, err.message);
    return false;
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Looks up who did something in the audit log. Entries can lag a moment, so retry once.
// Returns { available, found, moderator (tag), moderatorId, reason }
async function fetchAuditActor(guild, type, targetId, { channelId } = {}) {
  const none = { available: false, found: false, moderator: 'Unknown', moderatorId: '', reason: 'No reason provided' };
  try {
    const me = guild.members.me;
    if (!me?.permissions.has(PermissionsBitField.Flags.ViewAuditLog)) return none;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt) await sleep(800);
      const logs = await guild.fetchAuditLogs({ type, limit: 6 });
      const entry = logs.entries.find(e =>
        (!targetId || e.target?.id === targetId) &&
        (!channelId || e.extra?.channel?.id === channelId) &&
        Date.now() - e.createdTimestamp < 15000);
      if (entry) {
        return {
          available: true,
          found: true,
          moderator: entry.executor?.tag || 'Unknown',
          moderatorId: entry.executor?.id || '',
          reason: entry.reason || 'No reason provided'
        };
      }
    }
    return { ...none, available: true };
  } catch {
    return none;
  }
}
const byText = audit => (audit?.moderatorId ? fmtUser(audit.moderatorId) : 'Unknown');
const modVars = audit => ({ moderator: audit?.moderatorId ? `<@${audit.moderatorId}>` : 'Unknown', moderatorId: audit?.moderatorId || '' });

function parentName(guild, id) {
  return id ? (guild.channels.cache.get(id)?.name || id) : 'None';
}

function registerLoggingHandlers(client, fetchSettings) {
  const inviteCache = new Map(); // guildId -> Map<code, { uses, inviter, inviterId }>

  const snapshotInvites = invites => new Map(invites.map(i => [i.code, {
    uses: i.uses || 0,
    inviter: i.inviter?.tag || 'Unknown',
    inviterId: i.inviter?.id || ''
  }]));

  async function syncInvites(guild) {
    try {
      if (!guild.members.me?.permissions.has(PermissionsBitField.Flags.ManageGuild)) return;
      inviteCache.set(guild.id, snapshotInvites(await guild.invites.fetch()));
    } catch {}
  }

  // Fetch settings + send (used by every handler)
  async function emitLog(guild, eventKey, payload) {
    const settings = await fetchSettings(guild.id).catch(() => null);
    return sendLogEvent(client, guild, settings, eventKey, payload);
  }

  client.once(Events.ClientReady, async () => {
    for (const guild of client.guilds.cache.values()) {
      await syncInvites(guild);
    }
  });
  client.on(Events.InviteCreate, inv => inv.guild && syncInvites(inv.guild));
  client.on(Events.InviteDelete, inv => inv.guild && syncInvites(inv.guild));

  // ---------------- Channels ----------------
  client.on(Events.ChannelCreate, async ch => {
    if (!ch.guild) return;
    const audit = await fetchAuditActor(ch.guild, AuditLogEvent.ChannelCreate, ch.id);
    await emitLog(ch.guild, 'channelCreate', {
      title: 'Channel Created',
      color: '#91dbac',
      vars: { channel: `<#${ch.id}>`, ...modVars(audit) },
      who: fmtChannel(ch),
      by: byText(audit),
      after: `Name: ${ch.name}\nType: ${ChannelType[ch.type] || ch.type}`
    });
  });

  client.on(Events.ChannelDelete, async ch => {
    if (!ch.guild) return;
    const audit = await fetchAuditActor(ch.guild, AuditLogEvent.ChannelDelete, ch.id);
    await emitLog(ch.guild, 'channelDelete', {
      title: 'Channel Deleted',
      color: '#ffaaaa',
      vars: { channel: `#${ch.name}`, ...modVars(audit) },
      who: `#${ch.name} (\`${ch.id}\`)`,
      by: byText(audit),
      before: `Name: ${ch.name}\nType: ${ChannelType[ch.type] || ch.type}`,
      after: 'Deleted'
    });
  });

  client.on(Events.ChannelUpdate, async (oldCh, newCh) => {
    if (!newCh.guild) return;
    const before = [];
    const after = [];
    const diff = (label, o, n) => { before.push(`${label}: ${o}`); after.push(`${label}: ${n}`); };
    if (oldCh.name !== newCh.name) diff('Name', oldCh.name, newCh.name);
    if (oldCh.topic !== newCh.topic) diff('Topic', clip(oldCh.topic || '(none)', 400), clip(newCh.topic || '(none)', 400));
    if (oldCh.nsfw !== newCh.nsfw) diff('NSFW', oldCh.nsfw, newCh.nsfw);
    if (oldCh.parentId !== newCh.parentId) diff('Category', parentName(newCh.guild, oldCh.parentId), parentName(newCh.guild, newCh.parentId));
    if (oldCh.rateLimitPerUser !== newCh.rateLimitPerUser) diff('Slowmode', `${oldCh.rateLimitPerUser || 0}s`, `${newCh.rateLimitPerUser || 0}s`);
    if (!before.length) return;
    const audit = await fetchAuditActor(newCh.guild, AuditLogEvent.ChannelUpdate, newCh.id);
    await emitLog(newCh.guild, 'channelUpdate', {
      title: 'Channel Updated',
      color: '#f5c542',
      vars: { channel: `<#${newCh.id}>`, ...modVars(audit) },
      who: fmtChannel(newCh),
      by: byText(audit),
      before: clip(before.join('\n')),
      after: clip(after.join('\n'))
    });
  });

  // ---------------- Invites (Join / Leave) ----------------
  client.on(Events.GuildMemberAdd, async member => {
    let inviteCode = 'Unknown';
    let inviterTag = 'Unknown';
    let inviterId = '';
    try {
      const oldMap = inviteCache.get(member.guild.id);
      if (oldMap && member.guild.members.me?.permissions.has(PermissionsBitField.Flags.ManageGuild)) {
        const fresh = await member.guild.invites.fetch();
        const used = fresh.find(i => (i.uses || 0) > (oldMap.get(i.code)?.uses || 0));
        if (used) {
          inviteCode = used.code;
          inviterTag = used.inviter?.tag || 'Unknown';
          inviterId = used.inviter?.id || '';
        }
        inviteCache.set(member.guild.id, snapshotInvites(fresh));
      }
    } catch {}
    await emitLog(member.guild, 'memberJoin', {
      title: 'Member Joined',
      color: '#91dbac',
      vars: {
        user: `<@${member.id}>`, userTag: member.user.tag, userId: member.id,
        inviteCode, inviter: inviterId ? `<@${inviterId}>` : inviterTag
      },
      who: fmtUser(member.id),
      by: inviterId ? fmtUser(inviterId) : 'Unknown (invite)',
      after: `Joined with invite: ${inviteCode}`
    });
  });

  client.on(Events.GuildMemberRemove, async member => {
    const tag = member.user?.tag || member.id;
    await emitLog(member.guild, 'memberLeave', {
      title: 'Member Left',
      color: '#ffaaaa',
      vars: { user: `<@${member.id}>`, userTag: tag, userId: member.id },
      who: fmtUser(member.id),
      before: 'In server',
      after: 'Left'
    });
    const kickAudit = await fetchAuditActor(member.guild, AuditLogEvent.MemberKick, member.id);
    if (kickAudit.found) {
      await emitLog(member.guild, 'modKick', {
        title: 'Member Kicked',
        color: '#ff6b6b',
        vars: { user: `<@${member.id}>`, userTag: tag, userId: member.id, ...modVars(kickAudit), reason: kickAudit.reason },
        who: fmtUser(member.id),
        by: byText(kickAudit),
        before: 'In server',
        after: 'Kicked',
        extra: [{ name: 'Reason', value: clip(kickAudit.reason, 500) }]
      });
    }
  });

  // ---------------- Messages ----------------
  client.on(Events.MessageUpdate, async (oldMsg, newMsg) => {
    if (!newMsg.guild || newMsg.author?.id === client.user.id) return;
    if (oldMsg.content === newMsg.content) return;
    const settings = await fetchSettings(newMsg.guild.id).catch(() => null);
    if (settings?.logging?.ignoreBots !== false && newMsg.author?.bot) return;
    await sendLogEvent(client, newMsg.guild, settings, 'messageEdit', {
      title: 'Message Edited',
      color: '#f5c542',
      vars: { userTag: newMsg.author?.tag || 'Unknown', user: newMsg.author ? `<@${newMsg.author.id}>` : 'Unknown', channel: `<#${newMsg.channel.id}>` },
      who: fmtUser(newMsg.author),
      by: fmtUser(newMsg.author),
      before: clip(oldMsg.content || '*Unavailable*'),
      after: clip(newMsg.content || '*Unavailable*'),
      extra: [{ name: 'Where', value: `<#${newMsg.channel.id}> ([jump](${newMsg.url}))` }]
    });
  });

  client.on(Events.MessageDelete, async msg => {
    if (!msg.guild || msg.author?.id === client.user.id) return;
    const settings = await fetchSettings(msg.guild.id).catch(() => null);
    if (settings?.logging?.ignoreBots !== false && msg.author?.bot) return;
    const audit = msg.author
      ? await fetchAuditActor(msg.guild, AuditLogEvent.MessageDelete, msg.author.id, { channelId: msg.channel.id })
      : { available: false, found: false };
    // No audit entry usually means the author deleted their own message
    const by = audit.found ? byText(audit) : (audit.available && msg.author ? fmtUser(msg.author) : 'Unknown');
    await sendLogEvent(client, msg.guild, settings, 'messageDelete', {
      title: 'Message Deleted',
      color: '#ffaaaa',
      vars: { userTag: msg.author?.tag || 'Unknown', user: msg.author ? `<@${msg.author.id}>` : 'Unknown', channel: `<#${msg.channel.id}>` },
      who: fmtUser(msg.author),
      by,
      before: clip(msg.content || '*Unavailable / Uncached*'),
      after: 'Deleted',
      extra: [{ name: 'Where', value: `<#${msg.channel.id}>` }]
    });
  });

  client.on(Events.MessageBulkDelete, async (messages, channel) => {
    if (!channel?.guild) return;
    const audit = await fetchAuditActor(channel.guild, AuditLogEvent.MessageBulkDelete, channel.id);
    await emitLog(channel.guild, 'messageBulkDelete', {
      title: 'Bulk Messages Deleted',
      color: '#ff6b6b',
      vars: { count: messages.size, channel: `<#${channel.id}>`, ...modVars(audit) },
      who: fmtChannel(channel),
      by: byText(audit),
      before: `${messages.size} messages`,
      after: 'Deleted'
    });
  });

  // ---------------- Moderation & member roles ----------------
  client.on(Events.GuildBanAdd, async ban => {
    const audit = await fetchAuditActor(ban.guild, AuditLogEvent.MemberBanAdd, ban.user.id);
    const reason = ban.reason || audit.reason;
    await emitLog(ban.guild, 'modBan', {
      title: 'Member Banned',
      color: '#ff6b6b',
      vars: { user: `<@${ban.user.id}>`, userTag: ban.user.tag, userId: ban.user.id, ...modVars(audit), reason },
      who: fmtUser(ban.user),
      by: byText(audit),
      before: 'Member',
      after: 'Banned',
      extra: [{ name: 'Reason', value: clip(reason, 500) }]
    });
  });

  client.on(Events.GuildBanRemove, async ban => {
    const audit = await fetchAuditActor(ban.guild, AuditLogEvent.MemberBanRemove, ban.user.id);
    await emitLog(ban.guild, 'modUnban', {
      title: 'Member Unbanned',
      color: '#91dbac',
      vars: { user: `<@${ban.user.id}>`, userTag: ban.user.tag, userId: ban.user.id, ...modVars(audit) },
      who: fmtUser(ban.user),
      by: byText(audit),
      before: 'Banned',
      after: 'Unbanned'
    });
  });

  client.on(Events.GuildMemberUpdate, async (oldM, newM) => {
    if (oldM.communicationDisabledUntilTimestamp !== newM.communicationDisabledUntilTimestamp) {
      const applied = !!newM.communicationDisabledUntilTimestamp;
      const audit = await fetchAuditActor(newM.guild, AuditLogEvent.MemberUpdate, newM.id);
      const until = ms => `Until ${fmtWhen(ms)}`;
      await emitLog(newM.guild, applied ? 'modTimeout' : 'modUntimeout', {
        title: applied ? 'Member Timed Out' : 'Member Timeout Removed',
        color: applied ? '#f5c542' : '#91dbac',
        vars: {
          user: `<@${newM.id}>`, userTag: newM.user.tag, userId: newM.id,
          action: applied ? 'applied' : 'removed', ...modVars(audit), reason: audit.reason
        },
        who: fmtUser(newM.user),
        by: byText(audit),
        before: oldM.communicationDisabledUntilTimestamp && oldM.communicationDisabledUntilTimestamp > Date.now()
          ? until(oldM.communicationDisabledUntilTimestamp) : 'Not timed out',
        after: applied ? until(newM.communicationDisabledUntilTimestamp) : 'Timeout removed',
        extra: [{ name: 'Reason', value: clip(audit.reason, 500) }]
      });
    }

    const oldRoles = oldM.roles?.cache;
    const newRoles = newM.roles?.cache;
    if (oldRoles && newRoles) {
      const added = newRoles.filter(r => !oldRoles.has(r.id) && r.id !== newM.guild.id);
      const removed = oldRoles.filter(r => !newRoles.has(r.id) && r.id !== newM.guild.id);
      if (added.size || removed.size) {
        const audit = await fetchAuditActor(newM.guild, AuditLogEvent.MemberRoleUpdate, newM.id);
        for (const r of added.values()) {
          await emitLog(newM.guild, 'memberRoleUpdate', {
            title: 'Role Added to Member',
            color: '#91dbac',
            vars: { user: `<@${newM.id}>`, userTag: newM.user.tag, action: 'Added', role: `<@&${r.id}>`, ...modVars(audit) },
            who: fmtUser(newM.user),
            by: byText(audit),
            before: 'Did not have this role',
            after: fmtRole(r)
          });
        }
        for (const r of removed.values()) {
          await emitLog(newM.guild, 'memberRoleUpdate', {
            title: 'Role Removed from Member',
            color: '#ffaaaa',
            vars: { user: `<@${newM.id}>`, userTag: newM.user.tag, action: 'Removed', role: `<@&${r.id}>`, ...modVars(audit) },
            who: fmtUser(newM.user),
            by: byText(audit),
            before: fmtRole(r),
            after: 'Role removed'
          });
        }
      }
    }
  });

  // ---------------- Roles ----------------
  client.on(Events.GuildRoleCreate, async role => {
    const audit = await fetchAuditActor(role.guild, AuditLogEvent.RoleCreate, role.id);
    await emitLog(role.guild, 'roleCreate', {
      title: 'Role Created',
      color: '#91dbac',
      vars: { role: `<@&${role.id}>`, ...modVars(audit) },
      who: fmtRole(role),
      by: byText(audit),
      after: `Name: ${role.name}\nColor: ${role.hexColor}`
    });
  });

  client.on(Events.GuildRoleDelete, async role => {
    const audit = await fetchAuditActor(role.guild, AuditLogEvent.RoleDelete, role.id);
    await emitLog(role.guild, 'roleDelete', {
      title: 'Role Deleted',
      color: '#ffaaaa',
      vars: { role: `@${role.name}`, ...modVars(audit) },
      who: `@${role.name} (\`${role.id}\`)`,
      by: byText(audit),
      before: `Name: ${role.name}\nColor: ${role.hexColor}`,
      after: 'Deleted'
    });
  });

  client.on(Events.GuildRoleUpdate, async (oldRole, newRole) => {
    const before = [];
    const after = [];
    const diff = (label, o, n) => { before.push(`${label}: ${o}`); after.push(`${label}: ${n}`); };
    if (oldRole.name !== newRole.name) diff('Name', oldRole.name, newRole.name);
    if (oldRole.hexColor !== newRole.hexColor) diff('Color', oldRole.hexColor, newRole.hexColor);
    if (oldRole.hoist !== newRole.hoist) diff('Hoisted', oldRole.hoist, newRole.hoist);
    if (oldRole.mentionable !== newRole.mentionable) diff('Mentionable', oldRole.mentionable, newRole.mentionable);
    if (oldRole.permissions.bitfield !== newRole.permissions.bitfield) {
      const addedPerms = oldRole.permissions.missing(newRole.permissions);   // in new, not in old
      const removedPerms = newRole.permissions.missing(oldRole.permissions); // in old, not in new
      if (addedPerms.length) after.push(`Permissions added: ${addedPerms.join(', ')}`);
      if (removedPerms.length) after.push(`Permissions removed: ${removedPerms.join(', ')}`);
      before.push('Permissions: previous set');
    }
    if (!before.length) return;
    const audit = await fetchAuditActor(newRole.guild, AuditLogEvent.RoleUpdate, newRole.id);
    await emitLog(newRole.guild, 'roleUpdate', {
      title: 'Role Updated',
      color: '#f5c542',
      vars: { role: `<@&${newRole.id}>`, ...modVars(audit) },
      who: fmtRole(newRole),
      by: byText(audit),
      before: clip(before.join('\n')),
      after: clip(after.join('\n'))
    });
  });

  // ---------------- Voice ----------------
  client.on(Events.VoiceStateUpdate, async (oldState, newState) => {
    const guild = newState.guild || oldState.guild;
    if (!guild) return;
    const member = newState.member || oldState.member;
    if (member?.user?.bot) return;
    const userTag = member?.user?.tag || newState.id;
    const who = fmtUser(member?.user || newState.id);
    const userVars = { userTag, user: `<@${newState.id}>`, userId: newState.id, server: guild.name };

    if (!oldState.serverMute && newState.serverMute) {
      const audit = await fetchAuditActor(guild, AuditLogEvent.MemberUpdate, newState.id);
      await emitLog(guild, 'modMute', {
        title: 'Member Muted', color: '#f5c542',
        vars: { ...userVars, ...modVars(audit) },
        who, by: byText(audit), before: 'Not server muted', after: 'Server muted'
      });
    } else if (oldState.serverMute && !newState.serverMute) {
      const audit = await fetchAuditActor(guild, AuditLogEvent.MemberUpdate, newState.id);
      await emitLog(guild, 'modUnmute', {
        title: 'Member Unmuted', color: '#91dbac',
        vars: { ...userVars, ...modVars(audit) },
        who, by: byText(audit), before: 'Server muted', after: 'Not server muted'
      });
    }

    if (!oldState.channelId && newState.channelId) {
      await emitLog(guild, 'voiceJoin', {
        title: 'Voice Joined', color: '#91dbac',
        vars: { ...userVars, channel: `<#${newState.channelId}>` },
        who, by: who,
        before: 'Not in a voice channel', after: fmtChannel(newState.channelId)
      });
    } else if (oldState.channelId && !newState.channelId) {
      await emitLog(guild, 'voiceLeave', {
        title: 'Voice Left', color: '#ffaaaa',
        vars: { ...userVars, channel: `<#${oldState.channelId}>` },
        who, by: who,
        before: fmtChannel(oldState.channelId), after: 'Left voice'
      });
    } else if (oldState.channelId && newState.channelId && oldState.channelId !== newState.channelId) {
      await emitLog(guild, 'voiceMove', {
        title: 'Voice Moved', color: '#f5c542',
        vars: { ...userVars, channel: `<#${oldState.channelId}> → <#${newState.channelId}>` },
        who, by: who,
        before: fmtChannel(oldState.channelId), after: fmtChannel(newState.channelId)
      });
    }
  });
}

module.exports = {
  LOG_EVENT_DEFS,
  defaultLoggingConfig,
  sanitizeLoggingConfig,
  resolveLogChannelId,
  sendLogEvent,
  registerLoggingHandlers
};