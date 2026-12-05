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

async function sendLogEvent(client, guild, settings, eventKey, { title, color = '#5865f2', fields = [], vars = {} }) {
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

    if (perms.has(PermissionsBitField.Flags.EmbedLinks)) {
      const embed = new EmbedBuilder()
        .setColor(color)
        .setTitle(title)
        .setDescription(description.slice(0, 4000))
        .setTimestamp();
      const extraFields = [...fields];
      const ts = Math.floor(Date.now() / 1000);
      if (vars.moderator || vars.userTag) {
        const whoName = vars.moderator || vars.userTag;
        const whoId = vars.moderatorId || vars.userId || '';
        extraFields.push({
          name: 'Who',
          value: whoId ? `${whoName} (\`${whoId}\`)` : String(whoName),
          inline: true
        });
      }
      if (vars.channel) {
        extraFields.push({ name: 'Where', value: String(vars.channel), inline: true });
      }
      extraFields.push({ name: 'When', value: `<t:${ts}:F> (<t:${ts}:R>)`, inline: true });

      if (extraFields.length) {
        embed.addFields(extraFields.slice(0, 10).map(f => ({
          name: String(f.name || '\u200b').slice(0, 256),
          value: String(f.value || '\u200b').slice(0, 1024),
          inline: f.inline === true
        })));
      }
      await channel.send({ embeds: [embed], allowedMentions: { parse: [] } });
    } else {
      await channel.send({ content: `**${title}**\n${description}`.slice(0, 2000), allowedMentions: { parse: [] } });
    }
    return true;
  } catch (err) {
    console.error(`Log event ${eventKey} failed in guild ${guild.id}:`, err.message);
    return false;
  }
}

async function fetchAuditActor(guild, type, targetId) {
  try {
    const me = guild.members.me;
    if (!me?.permissions.has(PermissionsBitField.Flags.ViewAuditLog)) return { moderator: 'Unknown', reason: 'None' };
    const logs = await guild.fetchAuditLogs({ type, limit: 5 });
    const entry = logs.entries.find(e => (!targetId || e.target?.id === targetId) && Date.now() - e.createdTimestamp < 10000);
    if (!entry) return { moderator: 'Unknown', reason: 'None' };
    return {
      moderator: entry.executor?.tag || 'Unknown',
      moderatorId: entry.executor?.id || '',
      reason: entry.reason || 'No reason provided'
    };
  } catch {
    return { moderator: 'Unknown', reason: 'None' };
  }
}

function registerLoggingHandlers(client, fetchSettings) {
  const inviteCache = new Map(); // guildId -> Map<code, uses>

  async function syncInvites(guild) {
    try {
      if (!guild.members.me?.permissions.has(PermissionsBitField.Flags.ManageGuild)) return;
      const invites = await guild.invites.fetch();
      inviteCache.set(guild.id, new Map(invites.map(i => [i.code, { uses: i.uses || 0, inviter: i.inviter?.tag || 'Unknown' }])));
    } catch {}
  }

  client.once(Events.ClientReady, async () => {
    for (const guild of client.guilds.cache.values()) {
      await syncInvites(guild);
    }
  });
  client.on(Events.InviteCreate, inv => inv.guild && syncInvites(inv.guild));
  client.on(Events.InviteDelete, inv => inv.guild && syncInvites(inv.guild));

  // Channels
  client.on(Events.ChannelCreate, async ch => {
    if (!ch.guild) return;
    const settings = await fetchSettings(ch.guild.id).catch(() => null);
    await sendLogEvent(client, ch.guild, settings, 'channelCreate', {
      title: 'Channel Created',
      color: '#91dbac',
      vars: { channel: `#${ch.name}` },
      fields: [{ name: 'Type', value: ChannelType[ch.type] || String(ch.type), inline: true }]
    });
  });

  client.on(Events.ChannelDelete, async ch => {
    if (!ch.guild) return;
    const settings = await fetchSettings(ch.guild.id).catch(() => null);
    await sendLogEvent(client, ch.guild, settings, 'channelDelete', {
      title: 'Channel Deleted',
      color: '#ffaaaa',
      vars: { channel: `#${ch.name}` },
      fields: [{ name: 'Type', value: ChannelType[ch.type] || String(ch.type), inline: true }]
    });
  });

  client.on(Events.ChannelUpdate, async (oldCh, newCh) => {
    if (!newCh.guild) return;
    const changes = [];
    if (oldCh.name !== newCh.name) changes.push(`Name: \`${oldCh.name}\` → \`${newCh.name}\``);
    if (oldCh.topic !== newCh.topic) changes.push('Topic updated');
    if (oldCh.nsfw !== newCh.nsfw) changes.push(`NSFW: \`${oldCh.nsfw}\` → \`${newCh.nsfw}\``);
    if (oldCh.parentId !== newCh.parentId) changes.push('Category changed');
    if (!changes.length) return;
    const settings = await fetchSettings(newCh.guild.id).catch(() => null);
    await sendLogEvent(client, newCh.guild, settings, 'channelUpdate', {
      title: 'Channel Updated',
      color: '#f5c542',
      vars: { channel: `#${newCh.name}` },
      fields: [{ name: 'Changes', value: changes.join('\n') }]
    });
  });

  // Invites (Join / Leave)
  client.on(Events.GuildMemberAdd, async member => {
    const settings = await fetchSettings(member.guild.id).catch(() => null);
    let inviteCode = 'Unknown';
    let inviter = 'Unknown';
    try {
      const oldMap = inviteCache.get(member.guild.id);
      if (oldMap && member.guild.members.me?.permissions.has(PermissionsBitField.Flags.ManageGuild)) {
        const fresh = await member.guild.invites.fetch();
        const used = fresh.find(i => (i.uses || 0) > (oldMap.get(i.code)?.uses || 0));
        if (used) {
          inviteCode = used.code;
          inviter = used.inviter?.tag || 'Unknown';
        }
        inviteCache.set(member.guild.id, new Map(fresh.map(i => [i.code, { uses: i.uses || 0, inviter: i.inviter?.tag || 'Unknown' }])));
      }
    } catch {}
    await sendLogEvent(client, member.guild, settings, 'memberJoin', {
      title: 'Member Joined',
      color: '#91dbac',
      vars: { user: `<@${member.id}>`, userTag: member.user.tag, userId: member.id, inviteCode, inviter }
    });
  });

  client.on(Events.GuildMemberRemove, async member => {
    const settings = await fetchSettings(member.guild.id).catch(() => null);
    await sendLogEvent(client, member.guild, settings, 'memberLeave', {
      title: 'Member Left',
      color: '#ffaaaa',
      vars: { user: member.user?.tag || member.id, userTag: member.user?.tag || member.id, userId: member.id }
    });
    const kickAudit = await fetchAuditActor(member.guild, AuditLogEvent.MemberKick, member.id);
    if (kickAudit.moderator !== 'Unknown') {
      await sendLogEvent(client, member.guild, settings, 'modKick', {
        title: 'Member Kicked',
        color: '#ff6b6b',
        vars: { userTag: member.user?.tag || member.id, moderator: kickAudit.moderator, reason: kickAudit.reason }
      });
    }
  });

  // Messages
  client.on(Events.MessageUpdate, async (oldMsg, newMsg) => {
    if (!newMsg.guild || newMsg.author?.id === client.user.id) return;
    if (oldMsg.content === newMsg.content) return;
    const settings = await fetchSettings(newMsg.guild.id).catch(() => null);
    if (settings?.logging?.ignoreBots !== false && newMsg.author?.bot) return;
    await sendLogEvent(client, newMsg.guild, settings, 'messageEdit', {
      title: 'Message Edited',
      color: '#f5c542',
      vars: { userTag: newMsg.author?.tag || 'Unknown', channel: `<#${newMsg.channel.id}>` },
      fields: [
        { name: 'Before', value: (oldMsg.content || '*Unavailable*').slice(0, 1000) },
        { name: 'After', value: (newMsg.content || '*Unavailable*').slice(0, 1000) }
      ]
    });
  });

  client.on(Events.MessageDelete, async msg => {
    if (!msg.guild || msg.author?.id === client.user.id) return;
    const settings = await fetchSettings(msg.guild.id).catch(() => null);
    if (settings?.logging?.ignoreBots !== false && msg.author?.bot) return;
    await sendLogEvent(client, msg.guild, settings, 'messageDelete', {
      title: 'Message Deleted',
      color: '#ffaaaa',
      vars: { userTag: msg.author?.tag || 'Unknown', channel: `<#${msg.channel.id}>` },
      fields: [{ name: 'Content', value: (msg.content || '*Unavailable / Uncached*').slice(0, 1000) }]
    });
  });

  client.on(Events.MessageBulkDelete, async (messages, channel) => {
    if (!channel?.guild) return;
    const settings = await fetchSettings(channel.guild.id).catch(() => null);
    await sendLogEvent(client, channel.guild, settings, 'messageBulkDelete', {
      title: 'Bulk Messages Deleted',
      color: '#ff6b6b',
      vars: { count: messages.size, channel: `<#${channel.id}>` }
    });
  });

  // Moderation (Ban / Unban / Timeout) & Member Roles
  client.on(Events.GuildBanAdd, async ban => {
    const settings = await fetchSettings(ban.guild.id).catch(() => null);
    const audit = await fetchAuditActor(ban.guild, AuditLogEvent.MemberBanAdd, ban.user.id);
    await sendLogEvent(client, ban.guild, settings, 'modBan', {
      title: 'Member Banned',
      color: '#ff6b6b',
      vars: { userTag: ban.user.tag, moderator: audit.moderator, reason: ban.reason || audit.reason }
    });
  });

  client.on(Events.GuildBanRemove, async ban => {
    const settings = await fetchSettings(ban.guild.id).catch(() => null);
    const audit = await fetchAuditActor(ban.guild, AuditLogEvent.MemberBanRemove, ban.user.id);
    await sendLogEvent(client, ban.guild, settings, 'modUnban', {
      title: 'Member Unbanned',
      color: '#91dbac',
      vars: { userTag: ban.user.tag, moderator: audit.moderator }
    });
  });

  client.on(Events.GuildMemberUpdate, async (oldM, newM) => {
    const settings = await fetchSettings(newM.guild.id).catch(() => null);
    if (oldM.communicationDisabledUntilTimestamp !== newM.communicationDisabledUntilTimestamp) {
      const action = newM.communicationDisabledUntilTimestamp ? 'applied' : 'removed';
      const audit = await fetchAuditActor(newM.guild, AuditLogEvent.MemberUpdate, newM.id);
      await sendLogEvent(client, newM.guild, settings, 'modTimeout', {
        title: 'Member Timeout Updated',
        color: '#f5c542',
        vars: { userTag: newM.user.tag, action, moderator: audit.moderator, reason: audit.reason }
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
          await sendLogEvent(client, newM.guild, settings, 'memberRoleUpdate', {
            title: 'Role Added to Member',
            color: '#91dbac',
            vars: { userTag: newM.user.tag, action: 'Added', role: `@${r.name}`, moderator: audit.moderator }
          });
        }
        for (const r of removed.values()) {
          await sendLogEvent(client, newM.guild, settings, 'memberRoleUpdate', {
            title: 'Role Removed from Member',
            color: '#ffaaaa',
            vars: { userTag: newM.user.tag, action: 'Removed', role: `@${r.name}`, moderator: audit.moderator }
          });
        }
      }
    }
  });

  // Roles
  client.on(Events.GuildRoleCreate, async role => {
    const settings = await fetchSettings(role.guild.id).catch(() => null);
    const audit = await fetchAuditActor(role.guild, AuditLogEvent.RoleCreate, role.id);
    await sendLogEvent(client, role.guild, settings, 'roleCreate', {
      title: 'Role Created',
      color: '#91dbac',
      vars: { role: `@${role.name}`, moderator: audit.moderator }
    });
  });

  client.on(Events.GuildRoleDelete, async role => {
    const settings = await fetchSettings(role.guild.id).catch(() => null);
    const audit = await fetchAuditActor(role.guild, AuditLogEvent.RoleDelete, role.id);
    await sendLogEvent(client, role.guild, settings, 'roleDelete', {
      title: 'Role Deleted',
      color: '#ffaaaa',
      vars: { role: `@${role.name}`, moderator: audit.moderator }
    });
  });

  client.on(Events.GuildRoleUpdate, async (oldRole, newRole) => {
    if (oldRole.name === newRole.name && oldRole.hexColor === newRole.hexColor && oldRole.permissions.bitfield === newRole.permissions.bitfield) return;
    const settings = await fetchSettings(newRole.guild.id).catch(() => null);
    const audit = await fetchAuditActor(newRole.guild, AuditLogEvent.RoleUpdate, newRole.id);
    await sendLogEvent(client, newRole.guild, settings, 'roleUpdate', {
      title: 'Role Updated',
      color: '#f5c542',
      vars: { role: `@${newRole.name}`, moderator: audit.moderator }
    });
  });
  client.on(Events.VoiceStateUpdate, async (oldState, newState) => {
    const guild = newState.guild || oldState.guild;
    if (!guild) return;
    const member = newState.member || oldState.member;
    if (member?.user?.bot) return;
    const userTag = member?.user?.tag || newState.id;

    if (!oldState.serverMute && newState.serverMute) {
      await emitLog(guild, 'modMute', {
        title: 'Member Muted',
        color: '#f5c542',
        vars: { userTag, server: guild.name }
      });
    } else if (oldState.serverMute && !newState.serverMute) {
      await emitLog(guild, 'modUnmute', {
        title: 'Member Unmuted',
        color: '#91dbac',
        vars: { userTag, server: guild.name }
      });
    }

    if (!oldState.channelId && newState.channelId) {
      await emitLog(guild, 'voiceJoin', {
        title: 'Voice Joined',
        color: '#91dbac',
        vars: { userTag, channel: `<#${newState.channelId}>`, server: guild.name }
      });
    } else if (oldState.channelId && !newState.channelId) {
      await emitLog(guild, 'voiceLeave', {
        title: 'Voice Left',
        color: '#ffaaaa',
        vars: { userTag, channel: `<#${oldState.channelId}>`, server: guild.name }
      });
    } else if (oldState.channelId && newState.channelId && oldState.channelId !== newState.channelId) {
      await emitLog(guild, 'voiceMove', {
        title: 'Voice Moved',
        color: '#f5c542',
        vars: { userTag, channel: `<#${oldState.channelId}> → <#${newState.channelId}>`, server: guild.name }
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
