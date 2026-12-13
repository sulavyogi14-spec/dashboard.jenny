const {
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
  PermissionsBitField,
  MessageFlags,
  Events,
  SlashCommandBuilder
} = require('discord.js');
const { ID_PATTERN, HEX_COLOR_PATTERN, normalizeUrl } = require('./utils');

const DANGER_PERMISSIONS = [
  PermissionsBitField.Flags.Administrator,
  PermissionsBitField.Flags.ManageGuild,
  PermissionsBitField.Flags.ManageRoles,
  PermissionsBitField.Flags.BanMembers,
  PermissionsBitField.Flags.KickMembers,
  PermissionsBitField.Flags.ManageChannels,
  PermissionsBitField.Flags.ManageWebhooks,
  PermissionsBitField.Flags.ModerateMembers
];

function isSafeAssignableRole(role, botMember, adminMember = null) {
  if (!role || role.id === role.guild.id || role.managed) return false;
  if (botMember && role.position >= botMember.roles.highest.position) return false;
  if (adminMember && adminMember.id !== role.guild.ownerId && role.position >= adminMember.roles.highest.position) {
    return false;
  }
  for (const perm of DANGER_PERMISSIONS) {
    if (role.permissions.has(perm)) return false;
  }
  return true;
}

function sanitizeAutoReactPanel(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const style = ['reactions', 'buttons', 'dropdown'].includes(src.style) ? src.style : 'buttons';
  const pickRule = ['unlimited', 'max', 'single'].includes(src.pickRule) ? src.pickRule : 'unlimited';
  const maxChoices = Math.min(20, Math.max(1, Number(src.maxChoices || 1) || 1));

  const seenEmojis = new Set();
  const seenRoles = new Set();
  const choices = [];

  for (const item of Array.isArray(src.choices) ? src.choices.slice(0, 20) : []) {
    const emoji = String(item?.emoji || '').trim().slice(0, 64);
    const roleId = String(item?.roleId || '').trim();
    const label = String(item?.label || '').trim().slice(0, 80);
    if (!emoji || !ID_PATTERN.test(roleId)) continue;
    if (seenEmojis.has(emoji) || seenRoles.has(roleId)) continue;
    seenEmojis.add(emoji);
    seenRoles.add(roleId);
    choices.push({ emoji, roleId, label });
  }

  return {
    id: String(src.id || Date.now()).slice(0, 64),
    channelId: ID_PATTERN.test(String(src.channelId || '')) ? String(src.channelId) : '',
    messageId: ID_PATTERN.test(String(src.messageId || '')) ? String(src.messageId) : '',
    title: String(src.title || 'Role Selection').slice(0, 256),
    description: String(src.description || 'Pick your roles below.').slice(0, 4000),
    color: HEX_COLOR_PATTERN.test(String(src.color || '')) ? String(src.color) : '#5865f2',
    bannerUrl: normalizeUrl(src.bannerUrl),
    style,
    pickRule,
    maxChoices,
    requiredRoleId: ID_PATTERN.test(String(src.requiredRoleId || '')) ? String(src.requiredRoleId) : '',
    permanent: src.permanent === true,
    choices
  };
}

function buildPanelMessagePayload(panel, guild) {
  const embed = new EmbedBuilder()
    .setColor(panel.color || '#5865f2')
    .setTitle(panel.title || 'Role Selection')
    .setDescription(panel.description || 'Pick your roles below.');
  if (panel.bannerUrl) embed.setImage(panel.bannerUrl);

  const components = [];
  if (panel.style === 'buttons' && panel.choices.length) {
    for (let i = 0; i < panel.choices.length; i += 5) {
      const row = new ActionRowBuilder();
      for (const ch of panel.choices.slice(i, i + 5)) {
        const role = guild?.roles.cache.get(ch.roleId);
        row.addComponents(
          new ButtonBuilder()
            .setCustomId(`autoreact_btn:${panel.id}:${ch.roleId}`)
            .setLabel((ch.label || role?.name || 'Role').slice(0, 80))
            .setEmoji(ch.emoji)
            .setStyle(ButtonStyle.Secondary)
        );
      }
      components.push(row);
    }
  } else if (panel.style === 'dropdown' && panel.choices.length) {
    const maxValues = panel.pickRule === 'single'
      ? 1
      : (panel.pickRule === 'max' ? Math.min(panel.maxChoices, panel.choices.length) : panel.choices.length);
    const menu = new StringSelectMenuBuilder()
      .setCustomId(`autoreact_sel:${panel.id}`)
      .setPlaceholder('Select roles…')
      .setMinValues(0)
      .setMaxValues(maxValues)
      .addOptions(panel.choices.map(ch => {
        const role = guild?.roles.cache.get(ch.roleId);
        return {
          label: (ch.label || role?.name || 'Role').slice(0, 100),
          value: ch.roleId,
          emoji: ch.emoji
        };
      }));
    components.push(new ActionRowBuilder().addComponents(menu));
  }

  return { embeds: [embed], components };
}

async function applyRoleToggle(member, panel, roleId) {
  const botMember = member.guild.members.me || await member.guild.members.fetchMe().catch(() => null);
  if (!botMember?.permissions.has(PermissionsBitField.Flags.ManageRoles)) {
    return 'Jenny lacks Manage Roles permission.';
  }
  if (panel.requiredRoleId && !member.roles.cache.has(panel.requiredRoleId)) {
    return 'You do not have the required role to use this panel.';
  }
  const role = await member.guild.roles.fetch(roleId).catch(() => null);
  if (!isSafeAssignableRole(role, botMember, null)) {
    return 'This role cannot be assigned safely.';
  }

  const panelRoleIds = panel.choices.map(c => c.roleId);
  const currentPanelRoles = panelRoleIds.filter(id => member.roles.cache.has(id));
  const hasRole = member.roles.cache.has(roleId);

  if (hasRole) {
    if (panel.permanent) return 'Role picks on this panel are permanent.';
    await member.roles.remove(role).catch(() => null);
    return `Removed **${role.name}**.`;
  }

  if (panel.pickRule === 'single' && currentPanelRoles.length >= 1) {
    if (panel.permanent) return 'Role picks on this panel are permanent.';
    for (const oldId of currentPanelRoles) {
      await member.roles.remove(oldId).catch(() => null);
    }
  } else if (panel.pickRule === 'max' && currentPanelRoles.length >= panel.maxChoices) {
    return `You can pick at most ${panel.maxChoices} role(s) from this panel.`;
  }

  await member.roles.add(role).catch(() => null);
  return `Added **${role.name}**.`;
}

// Reply once; if something else already answered this interaction, follow up instead of crashing.
async function safeReply(interaction, options) {
  try {
    if (interaction.replied || interaction.deferred) return await interaction.followUp(options);
    return await interaction.reply(options);
  } catch (err) {
    // 40060 = already acknowledged (another handler or another running bot instance answered first)
    if (err?.code !== 40060 && err?.code !== 10062) console.error('[autoreact] reply failed:', err?.message || err);
    return null;
  }
}

function registerAutoReactHandlers(client, fetchSettings) {
  client.once(Events.ClientReady, async () => {
    try {
      await client.application?.commands.fetch().catch(() => null);
    } catch {}
  });

  client.on(Events.InteractionCreate, async interaction => {
    try {
      if (interaction.isChatInputCommand() && interaction.guild) {
        const settings = await fetchSettings(interaction.guild.id);
        if (interaction.commandName === 'help') {
          return safeReply(interaction, {
            content: '**Jenny Commands:** `/help`, `/autoreact`, `/about-bot`, `/ai-responder-config`, `/jenny-memory-reset` — manage everything in your web dashboard!',
            flags: MessageFlags.Ephemeral
          });
        }
        if (interaction.commandName === 'about-bot') {
          const bio = settings.botBio || 'Jenny — AI Companion, Welcomer, AutoRole & Moderator.';
          return safeReply(interaction, { content: bio, flags: MessageFlags.Ephemeral });
        }
        if (interaction.commandName === 'ai-responder-config') {
          const ai = settings.aiJenny || {};
          return safeReply(interaction, {
            content: `**AI Jenny:** ${ai.enabled ? 'ON' : 'OFF'} · Mode: \`${ai.replyMode || 'mention'}\` · Cooldown: \`${ai.cooldownSeconds || 5}s\` · Memory: ${ai.memoryEnabled ? 'ON' : 'OFF'}`,
            flags: MessageFlags.Ephemeral
          });
        }
        if (interaction.commandName === 'jenny-memory-reset') {
          const { resetGuildMemory } = require('./ai_jenny');
          resetGuildMemory(interaction.guild.id);
          return safeReply(interaction, { content: 'Jenny’s temporary conversation memory for this server has been reset.', flags: MessageFlags.Ephemeral });
        }
        if (interaction.commandName === 'autoreact') {
          const panels = settings.autoReactPanels || [];
          return safeReply(interaction, {
            content: panels.length
              ? `This server has **${panels.length}** Auto-React panel(s). Manage them in the web dashboard.`
              : 'No Auto-React panels configured yet. Create one in the web dashboard.',
            flags: MessageFlags.Ephemeral
          });
        }
      }

      if (interaction.isButton() && interaction.customId.startsWith('autoreact_btn:') && interaction.guild) {
        const [, panelId, roleId] = interaction.customId.split(':');
        const settings = await fetchSettings(interaction.guild.id);
        const panel = (settings.autoReactPanels || []).find(p => p.id === panelId);
        if (!panel) return safeReply(interaction, { content: 'This panel is no longer active.', flags: MessageFlags.Ephemeral });
        const msg = await applyRoleToggle(interaction.member, panel, roleId);
        return safeReply(interaction, { content: msg, flags: MessageFlags.Ephemeral });
      }

      if (interaction.isStringSelectMenu() && interaction.customId.startsWith('autoreact_sel:') && interaction.guild) {
        const [, panelId] = interaction.customId.split(':');
        const settings = await fetchSettings(interaction.guild.id);
        const panel = (settings.autoReactPanels || []).find(p => p.id === panelId);
        if (!panel) return safeReply(interaction, { content: 'This panel is no longer active.', flags: MessageFlags.Ephemeral });

        if (panel.requiredRoleId && !interaction.member.roles.cache.has(panel.requiredRoleId)) {
          return safeReply(interaction, { content: 'You do not have the required role.', flags: MessageFlags.Ephemeral });
        }

        const botMember = interaction.guild.members.me || await interaction.guild.members.fetchMe().catch(() => null);
        const selected = new Set(interaction.values);
        const panelRoleIds = panel.choices.map(c => c.roleId);

        for (const rId of panelRoleIds) {
          const role = await interaction.guild.roles.fetch(rId).catch(() => null);
          if (!isSafeAssignableRole(role, botMember, null)) continue;
          const has = interaction.member.roles.cache.has(rId);
          if (selected.has(rId) && !has) await interaction.member.roles.add(role).catch(() => null);
          if (!selected.has(rId) && has && !panel.permanent) await interaction.member.roles.remove(role).catch(() => null);
        }
        return safeReply(interaction, { content: 'Your roles have been updated.', flags: MessageFlags.Ephemeral });
      }
    } catch {}
  });
}

module.exports = {
  DANGER_PERMISSIONS,
  isSafeAssignableRole,
  sanitizeAutoReactPanel,
  buildPanelMessagePayload,
  registerAutoReactHandlers
};