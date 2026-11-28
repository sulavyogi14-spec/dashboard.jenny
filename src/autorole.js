const { PermissionsBitField, Events, MessageType } = require('discord.js');
const { ID_PATTERN } = require('./utils');

function defaultAutoRoleConfig() {
  return {
    joinRole: { enabled: false, roleId: '' },
    boostMilestone: { enabled: false, roleId: '', milestone: 1 },
    verification: { enabled: false, roleId: '', mode: 'status', requiredStatus: '', requiredTag: '' },
    boostEndedAlert: { enabled: false, channelId: '', pingType: 'none', pingTargetId: '' },
    boostCounts: {},
    seenBoostMessageIds: []
  };
}

function sanitizeAutoRoleConfig(raw, existing = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const def = defaultAutoRoleConfig();
  const jr = src.joinRole || {};
  const bm = src.boostMilestone || {};
  const vf = src.verification || {};
  const ba = src.boostEndedAlert || {};

  const milestone = Math.min(5, Math.max(1, Number(bm.milestone || 1) || 1));
  const mode = ['status', 'tag', 'both'].includes(vf.mode) ? vf.mode : 'status';
  const pingType = ['none', 'user', 'role'].includes(ba.pingType) ? ba.pingType : 'none';

  return {
    joinRole: {
      enabled: jr.enabled === true,
      roleId: ID_PATTERN.test(String(jr.roleId || '')) ? String(jr.roleId) : ''
    },
    boostMilestone: {
      enabled: bm.enabled === true,
      roleId: ID_PATTERN.test(String(bm.roleId || '')) ? String(bm.roleId) : '',
      milestone
    },
    verification: {
      enabled: vf.enabled === true,
      roleId: ID_PATTERN.test(String(vf.roleId || '')) ? String(vf.roleId) : '',
      mode,
      requiredStatus: String(vf.requiredStatus || '').slice(0, 128),
      requiredTag: String(vf.requiredTag || '').slice(0, 32)
    },
    boostEndedAlert: {
      enabled: ba.enabled === true,
      channelId: ID_PATTERN.test(String(ba.channelId || '')) ? String(ba.channelId) : '',
      pingType,
      pingTargetId: ID_PATTERN.test(String(ba.pingTargetId || '')) ? String(ba.pingTargetId) : ''
    },
    boostCounts: existing.boostCounts || src.boostCounts || def.boostCounts,
    seenBoostMessageIds: Array.isArray(existing.seenBoostMessageIds)
      ? existing.seenBoostMessageIds.slice(-200)
      : (Array.isArray(src.seenBoostMessageIds) ? src.seenBoostMessageIds.slice(-200) : [])
  };
}

function checkMemberEligibility(member, verifyCfg) {
  if (!verifyCfg?.enabled) return { eligible: false, reason: 'Verification role is disabled.' };
  const mode = verifyCfg.mode || 'status';
  const reqStatus = (verifyCfg.requiredStatus || '').trim().toLowerCase();
  const reqTag = (verifyCfg.requiredTag || '').trim().toLowerCase();

  let statusOk = true;
  if (mode === 'status' || mode === 'both') {
    const customActivity = member?.presence?.activities?.find(a => a.type === 4);
    const currentStatus = (customActivity?.state || '').toLowerCase();
    if (!member?.presence) {
      return { eligible: null, reason: 'Presence unavailable (member may be offline/invisible).' };
    }
    statusOk = Boolean(reqStatus) && currentStatus.includes(reqStatus);
  }

  let tagOk = true;
  if (mode === 'tag' || mode === 'both') {
    const primaryTag = (member?.user?.primaryGuild?.tag || '').toLowerCase();
    if (!primaryTag && !member?.user?.primaryGuild) {
      return { eligible: null, reason: 'Server tag data is unavailable from Discord for this account.' };
    }
    tagOk = Boolean(reqTag) && primaryTag === reqTag;
  }

  if (statusOk && tagOk) return { eligible: true, reason: 'All verification requirements matched.' };
  return { eligible: false, reason: 'Requirements not met.' };
}

async function safeAssignRole(guild, member, roleId) {
  if (!roleId) return;
  try {
    const me = guild.members.me || await guild.members.fetchMe().catch(() => null);
    if (!me?.permissions.has(PermissionsBitField.Flags.ManageRoles)) return;
    const role = await guild.roles.fetch(roleId).catch(() => null);
    if (!role || role.managed || role.position >= me.roles.highest.position) return;
    if (!member.roles.cache.has(role.id)) {
      await member.roles.add(role).catch(() => null);
    }
  } catch {}
}

function registerAutoRoleHandlers(client, fetchSettings, saveAutoRoleState) {
  client.on(Events.GuildMemberAdd, async member => {
    if (member.user?.bot) return;
    const settings = await fetchSettings(member.guild.id).catch(() => null);
    const jr = settings?.autoRole?.joinRole;
    if (jr?.enabled && jr.roleId) {
      await safeAssignRole(member.guild, member, jr.roleId);
    }
  });

  client.on(Events.MessageCreate, async message => {
    if (!message.guild || !message.author || message.author.bot) return;
    const boostTypes = new Set([
      MessageType.UserPremiumGuildSubscription,
      MessageType.UserPremiumGuildSubscriptionTier1,
      MessageType.UserPremiumGuildSubscriptionTier2,
      MessageType.UserPremiumGuildSubscriptionTier3
    ]);
    if (!boostTypes.has(message.type)) return;

    const settings = await fetchSettings(message.guild.id).catch(() => null);
    const ar = settings?.autoRole;
    if (!ar?.boostMilestone?.enabled || !ar.boostMilestone.roleId) return;
    if (ar.seenBoostMessageIds.includes(message.id)) return;

    ar.seenBoostMessageIds.push(message.id);
    if (ar.seenBoostMessageIds.length > 200) ar.seenBoostMessageIds.shift();
    const nextCount = (ar.boostCounts[message.author.id] || 0) + 1;
    ar.boostCounts[message.author.id] = nextCount;
    await saveAutoRoleState(message.guild.id, ar).catch(() => null);

    if (nextCount >= ar.boostMilestone.milestone && message.member) {
      await safeAssignRole(message.guild, message.member, ar.boostMilestone.roleId);
    }
  });

  client.on(Events.GuildMemberUpdate, async (oldMember, newMember) => {
    if (!oldMember.premiumSince || newMember.premiumSince) return;
    const settings = await fetchSettings(newMember.guild.id).catch(() => null);
    const alert = settings?.autoRole?.boostEndedAlert;
    if (!alert?.enabled || !alert.channelId) return;

    try {
      const channel = await newMember.guild.channels.fetch(alert.channelId).catch(() => null);
      if (!channel?.isTextBased() || !channel.isSendable()) return;
      const perms = channel.permissionsFor(newMember.guild.members.me || client.user);
      if (!perms?.has(PermissionsBitField.Flags.SendMessages)) return;

      let prefix = '';
      const allowedMentions = { parse: [] };
      if (alert.pingType === 'user' && alert.pingTargetId) {
        prefix = `<@${alert.pingTargetId}> `;
        allowedMentions.users = [alert.pingTargetId];
      } else if (alert.pingType === 'role' && alert.pingTargetId) {
        prefix = `<@&${alert.pingTargetId}> `;
        allowedMentions.roles = [alert.pingTargetId];
      }

      await channel.send({
        content: `${prefix}**${newMember.user.tag}**'s server boost has ended.`,
        allowedMentions
      });
    } catch {}
  });
}

module.exports = {
  defaultAutoRoleConfig,
  sanitizeAutoRoleConfig,
  checkMemberEligibility,
  safeAssignRole,
  registerAutoRoleHandlers
};
