require('dotenv').config({
  path: require('node:path').resolve(__dirname, '..', '.env')
});

const path = require('node:path');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const crypto = require('node:crypto');
const express = require('express');
const session = require('express-session');
const MongoStore = require('connect-mongo');
const mongoose = require('mongoose');
const multer = require('multer');
const {
  Client,
  GatewayIntentBits,
  Partials,
  EmbedBuilder,
  PermissionsBitField,
  ChannelType,
  Events
} = require('discord.js');
const {
  ID_PATTERN,
  HEX_COLOR_PATTERN,
  WELCOME_PLACEHOLDERS,
  LOG_PLACEHOLDERS,
  normalizeUrl,
  findUnknownPlaceholders
} = require('./utils');
const {
  defaultLoggingConfig,
  sanitizeLoggingConfig,
  registerLoggingHandlers
} = require('./logging');
const {
  defaultAutoRoleConfig,
  sanitizeAutoRoleConfig,
  checkMemberEligibility,
  safeAssignRole,
  registerAutoRoleHandlers
} = require('./autorole');
const {
  isSafeAssignableRole,
  sanitizeAutoReactPanel,
  buildPanelMessagePayload,
  registerAutoReactHandlers
} = require('./autoreact');
const {
  defaultAiJennyConfig,
  sanitizeAiJennyConfig,
  resetGuildMemory,
  registerAiJennyHandlers
} = require('./ai_jenny');
const { registerAntiRaidHandlers, botProblems } = require('./antiraid');
const { registerSetupRoutes } = require('./setup_clone');
const { registerNukeGuard } = require('./nukeguard');
let buildWelcomeBanner = null;
try {
  ({ buildWelcomeBanner } = require('./welcomeBanner'));
  console.log('[WelcomeBanner] PNG banner module loaded.');
} catch (err) {
  console.error('[WelcomeBanner] Could not load ./welcomeBanner (run: npm i @napi-rs/canvas):', err.message);
}

const requiredEnv = [
  'DISCORD_BOT_TOKEN',
  'DISCORD_CLIENT_ID',
  'DISCORD_CLIENT_SECRET',
  'DISCORD_REDIRECT_URI',
  'MONGODB_URL',
  'SESSION_SECRET'
];

for (const name of requiredEnv) {
  if (!process.env[name]) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
}

const port = Number(process.env.PORT || 3000);
const app = express();

// Fast, zero-DB / zero-Discord health check for uptime monitors (placed before auth/session middleware)
app.get('/health', (_req, res) => {
  res.status(200).json({
    ok: true,
    uptime: process.uptime(),
    botReady: Boolean(typeof client !== 'undefined' && client?.isReady?.()),
    ts: Date.now()
  });
});
const publicFolder = path.resolve(__dirname, '..', 'Public');
const dashboardFolder = path.join(publicFolder, 'dashboard');
const uploadFolder = path.join(publicFolder, 'uploads');

app.set('trust proxy', 1);
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
app.use((err, req, res, next) => {
  if (err?.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Payload too large. Please keep uploaded images under 10 MB.' });
  }
  return next(err);
});

const sessionOptions = {
  secret: process.env.SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  store: MongoStore.create({
    mongoUrl: process.env.MONGODB_URL,
    collectionName: 'web_sessions'
  }),
  cookie: {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    maxAge: 24 * 60 * 60 * 1000
  }
};

app.use(session(sessionOptions));

const welcomeMessageItemSchema = new mongoose.Schema({
  id: { type: String, required: true },
  enabled: { type: Boolean, default: true },
  destination: { type: String, enum: ['server', 'dm'], default: 'server' },
  channelId: { type: String, default: '' },
  channelName: { type: String, default: '' },
  messageMode: { type: String, enum: ['embed', 'text'], default: 'embed' },
  visualMode: { type: String, enum: ['banner', 'media', 'none'], default: 'banner' },
  color: { type: String, default: '#0c0b10' },
  theme: { type: String, default: 'default' },
  textContent: { type: String, default: 'Welcome {mention} to {server}!' },
  embedContent: { type: String, default: '' },
  bannerText: { type: String, default: '' },
  showAvatar: { type: Boolean, default: true },
  showRing: { type: Boolean, default: true },
  mediaUrl: { type: String, default: '' },
  bannerTitle: { type: String, default: 'WELCOME' },
  bannerName: { type: String, default: '{user}' },
  bannerBgUrl: { type: String, default: '' },
  bannerBgColor: { type: String, default: '#111216' },
  bgDim: { type: Number, default: 25 },
  bannerHeight: { type: Number, default: 420 },
  bgZoom: { type: Number, default: 100 },
  bgPosX: { type: Number, default: 50 },
  bgPosY: { type: Number, default: 50 },
  bannerLayout: { type: mongoose.Schema.Types.Mixed, default: {} },
  roleAction: { type: String, enum: ['both', 'added', 'removed'], default: 'both' },
  roleFilterId: { type: String, default: '' },
  embed: {
    title: { type: String, default: 'Welcome To Our Server' },
    description: { type: String, default: 'Welcome to {server}, {user}!' },
    thumbnailUrl: { type: String, default: '' },
    imageUrl: { type: String, default: '' },
    authorName: { type: String, default: '' },
    authorIconUrl: { type: String, default: '' },
    footerText: { type: String, default: '' },
    footerIconUrl: { type: String, default: '' },
    fields: { type: [mongoose.Schema.Types.Mixed], default: [] }
  }
}, { _id: false });

const welcomeGroupSchema = new mongoose.Schema({
  id: { type: String, required: true },
  name: { type: String, default: 'Random Group' },
  messages: { type: [welcomeMessageItemSchema], default: [] }
}, { _id: false });

const welcomeEventConfigSchema = new mongoose.Schema({
  enabled: { type: Boolean, default: true },
  messages: { type: [welcomeMessageItemSchema], default: [] },
  groups: { type: [welcomeGroupSchema], default: [] }
}, { _id: false });

const settingsSchema = new mongoose.Schema({
  guildId: { type: String, unique: true, required: true, index: true },

  welcomeEnabled: { type: Boolean, default: false },
  welcomeChannelId: { type: String, default: '' },
  welcomeMessage: {
    type: String,
    default: 'Welcome {mention} to {server}!'
  },
  welcomeMessageMode: { type: String, default: 'embed' },
  welcomeVisualMode: { type: String, default: 'banner' },
  welcomeColor: { type: String, default: '#0c0b10' },
  welcomeTheme: { type: String, default: 'default' },
  welcomeBannerText: { type: String, default: '' },
  welcomeMediaUrl: { type: String, default: '' },

  welcomeEmbed: {
    title: { type: String, default: '' },
    description: { type: String, default: '' },
    thumbnailUrl: { type: String, default: '' },
    imageUrl: { type: String, default: '' },
    authorName: { type: String, default: '' },
    authorIconUrl: { type: String, default: '' },
    footerText: { type: String, default: '' },
    footerIconUrl: { type: String, default: '' },
    fields: { type: [mongoose.Schema.Types.Mixed], default: [] }
  },

  welcomeEvents: {
    join: { type: welcomeEventConfigSchema, default: () => ({ enabled: true, messages: [], groups: [] }) },
    leave: { type: welcomeEventConfigSchema, default: () => ({ enabled: false, messages: [], groups: [] }) },
    boost: { type: welcomeEventConfigSchema, default: () => ({ enabled: false, messages: [], groups: [] }) },
    role: { type: welcomeEventConfigSchema, default: () => ({ enabled: false, messages: [], groups: [] }) }
  },

  moderationEnabled: { type: Boolean, default: false },
  automodLinksEnabled: { type: Boolean, default: false },
  logChannelId: { type: String, default: '' },
  logging: { type: mongoose.Schema.Types.Mixed, default: () => defaultLoggingConfig() },
  loggingHistory: { type: [mongoose.Schema.Types.Mixed], default: [] },
  autoRole: { type: mongoose.Schema.Types.Mixed, default: () => defaultAutoRoleConfig() },
  autoReactPanels: { type: [mongoose.Schema.Types.Mixed], default: [] },
  botBio: { type: String, default: '' },
  botNickname: { type: String, default: '' },
  botAvatarUrl: { type: String, default: '' },
  botBanner: { type: String, default: '' },
  diagnostics: { type: [mongoose.Schema.Types.Mixed], default: [] },
  serverSnapshot: { type: mongoose.Schema.Types.Mixed, default: null },
  aiJenny: { type: mongoose.Schema.Types.Mixed, default: () => defaultAiJennyConfig() },
  customCommands: { type: [mongoose.Schema.Types.Mixed], default: [] },
  commandPrefix: { type: String, default: '!' },
  antiRaid: { type: mongoose.Schema.Types.Mixed, default: () => ({ enabled: false, joinLimit: 5, timeWindowSec: 10, minAccountAgeDays: 3, action: 'kick', logChannelId: '', bypassRoleIds: [] }) },
  inviteTracker: { type: mongoose.Schema.Types.Mixed, default: () => ({ enabled: false, channelId: '', joinMessage: '{user} joined! Invited by {inviter} ({invites} invites).', leaveMessage: '{user} left. Invited by {inviter} ({invites} invites).' }) },
  messagesConfig: { type: mongoose.Schema.Types.Mixed, default: () => ({ sticky: [], triggers: [], templates: [] }) },
  communityBoost: { type: mongoose.Schema.Types.Mixed, default: () => ({ lastBoostAt: 0, expiresAt: 0, reminderSent: false, remindChannelId: '', remindPingId: '' }) },

  updatedAt: { type: Date, default: Date.now }
}, {
  minimize: false
});

const GuildSettings = mongoose.model('GuildSettings', settingsSchema);

const GlobalConfig = mongoose.model('GlobalConfig', new mongoose.Schema({
  key: { type: String, unique: true, required: true },
  thoughts: { type: [mongoose.Schema.Types.Mixed], default: [{ text: 'Watching over your server', type: 3 }] }
}));

const intents = [
  GatewayIntentBits.Guilds,
  GatewayIntentBits.GuildMembers,
  GatewayIntentBits.GuildMessages,
  GatewayIntentBits.MessageContent,
  GatewayIntentBits.GuildModeration,
  GatewayIntentBits.GuildInvites,
  GatewayIntentBits.GuildMessageReactions
];
if (process.env.ENABLE_PRESENCE_INTENT === 'true') {
  intents.push(GatewayIntentBits.GuildPresences);
}

const client = new Client({ intents, partials: [Partials.Message, Partials.Channel, Partials.Reaction] });

function defaultEventConfig(enabled = false) {
  return { enabled, messages: [], groups: [] };
}

function defaultSettings() {
  return {
    welcomeEnabled: false,
    welcomeChannelId: '',
    welcomeMessage: 'Welcome {mention} to {server}!',
    welcomeMessageMode: 'embed',
    welcomeVisualMode: 'banner',
    welcomeColor: '#0c0b10',
    welcomeTheme: 'default',
    welcomeBannerText: '',
    welcomeMediaUrl: '',
    welcomeEmbed: {
      title: 'Welcome To Our Server',
      description: 'Welcome to {server}, {user}!',
      thumbnailUrl: '',
      imageUrl: '',
      authorName: '',
      authorIconUrl: '',
      footerText: '',
      footerIconUrl: '',
      fields: []
    },
    welcomeEvents: {
      join: defaultEventConfig(true),
      leave: defaultEventConfig(false),
      boost: defaultEventConfig(false),
      role: defaultEventConfig(false)
    },
    moderationEnabled: false,
    automodLinksEnabled: false,
    logChannelId: '',
    logging: defaultLoggingConfig(),
    loggingHistory: [],
    autoRole: defaultAutoRoleConfig(),
    autoReactPanels: [],
    botBio: '',
    aiJenny: defaultAiJennyConfig()
  };
}

function requireLogin(req, res, next) {
  if (!req.session.user) {
    return res.status(401).json({ error: 'Please sign in with Discord.' });
  }
  next();
}

function findManagedServer(req, guildId) {
  return (req.session.servers || []).find(server => server.id === guildId);
}

function getBotInviteUrl(guildId) {
  const invite = new URL('https://discord.com/oauth2/authorize');
  invite.searchParams.set('client_id', process.env.DISCORD_CLIENT_ID);
  invite.searchParams.set(
    'permissions',
    process.env.BOT_PERMISSIONS || '268443712'
  );
  invite.searchParams.set('scope', 'bot applications.commands');
  if (guildId) {
    invite.searchParams.set('guild_id', guildId);
    invite.searchParams.set('disable_guild_select', 'true');
  }
  return invite.toString();
}

function isManageableGuild(guild) {
  const permissions = BigInt(guild.permissions || '0');
  const administrator = 8n;
  const manageGuild = 32n;
  return guild.owner === true ||
    (permissions & (administrator | manageGuild)) !== 0n;
}

// ---- Live permission re-check -------------------------------------------------------------
// The dashboard used to trust the permissions captured when the user LOGGED IN. If someone lost
// Administrator/Manage Server afterwards (demoted, or a hacked account that got cleaned up) they could keep
// editing Anti-Raid from an open tab. Now every dashboard request re-checks them against Discord (cached 15s,
// and the cache is cleared the moment their roles change).
const manageCache = new Map();   // "guildId:userId" -> { at, ok }
const MANAGE_TTL_MS = 15000;

async function userStillManages(guild, userId) {
  if (!userId) return false;
  if (guild.ownerId === userId) return true;
  const key = `${guild.id}:${userId}`;
  const hit = manageCache.get(key);
  if (hit && Date.now() - hit.at < MANAGE_TTL_MS) return hit.ok;
  let ok;
  try {
    const member = await guild.members.fetch(userId);
    ok = member.permissions.has(PermissionsBitField.Flags.Administrator) || member.permissions.has(PermissionsBitField.Flags.ManageGuild);
  } catch (err) {
    if (err?.code === 10007 || err?.code === 10013) ok = false;   // no longer in the server
    else return hit ? hit.ok : true;                              // Discord hiccup: keep the last known answer
  }
  if (manageCache.size > 5000) manageCache.clear();
  manageCache.set(key, { at: Date.now(), ok });
  return ok;
}
const forgetManage = (guildId, userId) => {
  if (userId) manageCache.delete(`${guildId}:${userId}`);
  else for (const k of [...manageCache.keys()]) if (k.startsWith(`${guildId}:`)) manageCache.delete(k);
};
client.on(Events.GuildMemberUpdate, (_old, now) => forgetManage(now.guild.id, now.id));
client.on(Events.GuildMemberRemove, member => forgetManage(member.guild.id, member.id));
client.on(Events.GuildRoleUpdate, role => forgetManage(role.guild.id));
client.on(Events.GuildRoleDelete, role => forgetManage(role.guild.id));

async function requireGuildAccess(req, res, next) {
  const guildId = req.params.guildId;

  if (!ID_PATTERN.test(guildId)) {
    return res.status(400).json({ error: 'Invalid server ID.' });
  }

  const server = findManagedServer(req, guildId);
  if (!server) {
    return res.status(403).json({
      error: 'You cannot manage this Discord server.'
    });
  }

  if (!client.isReady()) {
    return res.status(503).json({ error: 'The Discord bot is not ready yet.' });
  }

  const guild = client.guilds.cache.get(guildId);
  if (!guild) {
    return res.status(409).json({
      error: 'Jenny is not in this server yet.',
      inviteUrl: getBotInviteUrl(guildId)
    });
  }

  if (!(await userStillManages(guild, String(req.session?.user?.id || '')))) {
    req.session.servers = (req.session.servers || []).filter(srv => srv.id !== guildId);
    return res.status(403).json({
      error: 'Your permissions in this server changed. Refreshing your dashboard…',
      code: 'PERMISSION_LOST',
      refresh: true
    });
  }

  req.managedServer = server;
  req.guild = guild;
  try {
    const bl = await getRequestBlacklist(req);
    if (bl.dashboardBlacklisted) {
      return sendBlacklistDenied(res, 'dashboard', bl.userDashboardBlacklist || bl.guildDashboardBlacklist);
    }
  } catch (err) {
    console.error('[Blacklist] dashboard check failed:', err.message);
  }
  next();
}

// normalizeUrl imported from ./utils

function clampNum(v, min, max, def) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
}

function sanitizeBannerLayout(raw) {
  const out = {};
  const src = raw && typeof raw === 'object' ? raw : {};
  const limits = { avatar: [40, 420], title: [16, 180], name: [12, 140], sub: [10, 100] };
  for (const key of Object.keys(limits)) {
    const l = src[key];
    if (!l || typeof l !== 'object') continue;
    out[key] = {
      x: clampNum(l.x, 0, 100, 50),
      y: clampNum(l.y, 0, 100, 50),
      size: clampNum(l.size, limits[key][0], limits[key][1], limits[key][0]),
      color: HEX_COLOR_PATTERN.test(String(l.color || '')) ? String(l.color) : ''
    };
  }
  return out;
}

function sanitizeMessageItem(raw) {
  const item = raw && typeof raw === 'object' ? raw : {};
  const rawEmbed = item.embed && typeof item.embed === 'object' ? item.embed : {};
  const channelId = String(item.channelId || '').trim();
  const roleFilterId = String(item.roleFilterId || '').trim();

  const fields = Array.isArray(rawEmbed.fields)
    ? rawEmbed.fields.slice(0, 25).map(field => ({
        name: String(field?.name || '').slice(0, 256),
        value: String(field?.value || '').slice(0, 1024),
        inline: field?.inline === true
      })).filter(field => field.name && field.value)
    : [];

  return {
    id: String(item.id || crypto.randomUUID()).slice(0, 64),
    enabled: item.enabled !== false,
    destination: item.destination === 'dm' ? 'dm' : 'server',
    channelId: ID_PATTERN.test(channelId) ? channelId : '',
    channelName: String(item.channelName || '').slice(0, 100),
    messageMode: item.messageMode === 'text' ? 'text' : 'embed',
    visualMode: ['banner', 'media', 'none'].includes(item.visualMode) ? item.visualMode : 'banner',
    color: HEX_COLOR_PATTERN.test(String(item.color || '')) ? String(item.color) : '#0c0b10',
    theme: String(item.theme || 'default').slice(0, 32),
    showAvatar: item.showAvatar !== false,
    showRing: item.showRing !== false,
    textContent: String(item.textContent ?? 'Welcome {mention} to {server}!').slice(0, 2000),
    embedContent: String(item.embedContent || '').slice(0, 2000),
    bannerText: String(item.bannerText || '').slice(0, 120),
    mediaUrl: normalizeUrl(item.mediaUrl),
    bannerTitle: String(item.bannerTitle || '').slice(0, 40),
    bannerName: String(item.bannerName || '').slice(0, 60),
    bannerBgUrl: normalizeUrl(item.bannerBgUrl),
    bannerBgColor: HEX_COLOR_PATTERN.test(String(item.bannerBgColor || '')) ? String(item.bannerBgColor) : '#111216',
    bgDim: clampNum(item.bgDim, 0, 80, 25),
    bannerHeight: clampNum(item.bannerHeight, 200, 700, 420),
    bgZoom: clampNum(item.bgZoom, 100, 300, 100),
    bgPosX: clampNum(item.bgPosX, 0, 100, 50),
    bgPosY: clampNum(item.bgPosY, 0, 100, 50),
    bannerLayout: sanitizeBannerLayout(item.bannerLayout),
    roleAction: ['both', 'added', 'removed'].includes(item.roleAction) ? item.roleAction : 'both',
    roleFilterId: ID_PATTERN.test(roleFilterId) ? roleFilterId : '',
    embed: {
      title: String(rawEmbed.title || '').slice(0, 256),
      description: String(rawEmbed.description || '').slice(0, 4000),
      thumbnailUrl: normalizeUrl(rawEmbed.thumbnailUrl),
      imageUrl: normalizeUrl(rawEmbed.imageUrl),
      authorName: String(rawEmbed.authorName || '').slice(0, 256),
      authorIconUrl: normalizeUrl(rawEmbed.authorIconUrl),
      footerText: String(rawEmbed.footerText || '').slice(0, 2048),
      footerIconUrl: normalizeUrl(rawEmbed.footerIconUrl),
      fields
    }
  };
}

function sanitizeEventConfig(raw, defaultEnabled = false) {
  const ev = raw && typeof raw === 'object' ? raw : {};
  const messages = Array.isArray(ev.messages)
    ? ev.messages.slice(0, 10).map(sanitizeMessageItem)
    : [];
  const groups = Array.isArray(ev.groups)
    ? ev.groups.slice(0, 10).map(group => ({
        id: String(group?.id || crypto.randomUUID()).slice(0, 64),
        name: String(group?.name || 'Random Group').slice(0, 80),
        messages: Array.isArray(group?.messages)
          ? group.messages.slice(0, 10).map(sanitizeMessageItem)
          : []
      }))
    : [];

  return {
    enabled: typeof ev.enabled === 'boolean' ? ev.enabled : defaultEnabled,
    messages,
    groups
  };
}

function validateSettings(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { error: 'Settings must be a JSON object.' };
  }

  const welcomeChannelId = String(input.welcomeChannelId || '').trim();
  const logChannelId = String(input.logChannelId || '').trim();

  for (const [label, value] of [
    ['Welcome channel', welcomeChannelId],
    ['Log channel', logChannelId]
  ]) {
    if (value && !ID_PATTERN.test(value)) {
      return { error: `${label} ID is invalid.` };
    }
  }

  const messageMode = input.welcomeMessageMode === 'text' ? 'text' : 'embed';
  const visualMode = ['banner', 'media', 'none'].includes(input.welcomeVisualMode)
    ? input.welcomeVisualMode
    : 'banner';
  const color = HEX_COLOR_PATTERN.test(String(input.welcomeColor || ''))
    ? String(input.welcomeColor)
    : '#00e5ff';

  const rawEmbed = input.welcomeEmbed || {};
  const fields = Array.isArray(rawEmbed.fields)
    ? rawEmbed.fields.slice(0, 25).map(field => ({
        name: String(field?.name || '').slice(0, 256),
        value: String(field?.value || '').slice(0, 1024),
        inline: field?.inline === true
      })).filter(field => field.name && field.value)
    : [];

  const rawEvents = input.welcomeEvents || {};
  const welcomeEvents = {
    join: sanitizeEventConfig(rawEvents.join, true),
    leave: sanitizeEventConfig(rawEvents.leave, false),
    boost: sanitizeEventConfig(rawEvents.boost, false),
    role: sanitizeEventConfig(rawEvents.role, false)
  };

  return {
    value: {
      welcomeEnabled: input.welcomeEnabled === true,
      welcomeChannelId,
      welcomeMessage: String(
        input.welcomeMessage || 'Welcome {mention} to {server}!'
      ).slice(0, 1000),
      welcomeMessageMode: messageMode,
      welcomeVisualMode: visualMode,
      welcomeColor: color,
      welcomeTheme: String(input.welcomeTheme || 'default').slice(0, 32),
      welcomeBannerText: String(input.welcomeBannerText || '').slice(0, 120),
      welcomeMediaUrl: normalizeUrl(input.welcomeMediaUrl),
      welcomeEmbed: {
        title: String(rawEmbed.title || '').slice(0, 256),
        description: String(rawEmbed.description || '').slice(0, 4000),
        thumbnailUrl: normalizeUrl(rawEmbed.thumbnailUrl),
        imageUrl: normalizeUrl(rawEmbed.imageUrl),
        authorName: String(rawEmbed.authorName || '').slice(0, 256),
        authorIconUrl: normalizeUrl(rawEmbed.authorIconUrl),
        footerText: String(rawEmbed.footerText || '').slice(0, 2048),
        footerIconUrl: normalizeUrl(rawEmbed.footerIconUrl),
        fields
      },
      welcomeEvents,
      moderationEnabled: input.moderationEnabled === true,
      automodLinksEnabled: input.automodLinksEnabled === true,
      logChannelId,
      logging: input.logging ? sanitizeLoggingConfig(input.logging) : undefined,
      autoRole: input.autoRole ? sanitizeAutoRoleConfig(input.autoRole) : undefined,
      aiJenny: input.aiJenny ? sanitizeAiJennyConfig(input.aiJenny) : undefined,
      antiRaid: input.antiRaid && typeof input.antiRaid === 'object' ? {
        ...input.antiRaid,
        enabled: input.antiRaid.enabled === true || input.antiRaid.on === true,
        on: input.antiRaid.enabled === true || input.antiRaid.on === true,
        joinLimit: Math.max(2, Math.min(50, Number(input.antiRaid.joinLimit) || 5)),
        timeWindowSec: Math.max(3, Math.min(120, Number(input.antiRaid.timeWindowSec) || 10)),
        minAccountAgeDays: Math.max(0, Math.min(365, Number(input.antiRaid.minAccountAgeDays) || 0)),
        action: ['kick', 'ban', 'timeout', 'lockdown', 'none'].includes(input.antiRaid.action) ? input.antiRaid.action : 'kick',
        logChannelId: ID_PATTERN.test(String(input.antiRaid.logChannelId || input.antiRaid.log || '')) ? String(input.antiRaid.logChannelId || input.antiRaid.log) : '',
        bypassRoleIds: Array.isArray(input.antiRaid.bypassRoleIds) ? input.antiRaid.bypassRoleIds.filter(id => ID_PATTERN.test(String(id))).slice(0, 25) : []
      } : undefined,
      inviteTracker: input.inviteTracker && typeof input.inviteTracker === 'object' ? {
        enabled: input.inviteTracker.enabled === true,
        channelId: ID_PATTERN.test(String(input.inviteTracker.channelId || '')) ? String(input.inviteTracker.channelId) : '',
        joinMessage: String(input.inviteTracker.joinMessage || '{user} joined! Invited by {inviter} ({invites} invites).').slice(0, 1000),
        leaveMessage: String(input.inviteTracker.leaveMessage || '{user} left. Invited by {inviter} ({invites} invites).').slice(0, 1000)
      } : undefined,
      messagesConfig: input.messagesConfig && typeof input.messagesConfig === 'object' ? {
        sticky: Array.isArray(input.messagesConfig.sticky) ? input.messagesConfig.sticky.slice(0, 20) : [],
        triggers: Array.isArray(input.messagesConfig.triggers) ? input.messagesConfig.triggers.slice(0, 50) : [],
        templates: Array.isArray(input.messagesConfig.templates) ? input.messagesConfig.templates.slice(0, 50) : []
      } : undefined
    }
  };
}

const EMOJI_FALLBACK_MAP = {
  kenjihypersquad: '<:kenjihypersquad:PUT_REAL_ID_HERE>',
  kenji_bluedot: '<:kenji_bluedot:PUT_REAL_ID_HERE>',
  kenji_arrow_rights: '<:kenji_Arrow_Rights:PUT_REAL_ID_HERE>',
  kenji_arrow_white: '<:kenji_arrow_white:PUT_REAL_ID_HERE>'
};

const SHORTCODE_REGEX = /(?<!<a?:[\w-]+:):([\w-]+):(?!\d+>)/gi;

function resolveGuildEmojis(text, guild) {
  const str = String(text || '');
  if (!str.includes(':')) return str;
  const guildEmojis = guild?.emojis?.cache;
  const allEmojis = client?.emojis?.cache;
  const unresolved = new Set();
  const externalWarned = new Set();
  const out = str.replace(SHORTCODE_REGEX, (full, name) => {
    const lower = name.toLowerCase();
    const localEmoji = guildEmojis?.find(e => e.name?.toLowerCase() === lower);
    if (localEmoji) {
      return `<${localEmoji.animated ? 'a' : ''}:${localEmoji.name}:${localEmoji.id}>`;
    }
    const globalEmoji = allEmojis?.find(e => e.name?.toLowerCase() === lower);
    if (globalEmoji) {
      externalWarned.add(globalEmoji.name);
      return `<${globalEmoji.animated ? 'a' : ''}:${globalEmoji.name}:${globalEmoji.id}>`;
    }
    const fb = EMOJI_FALLBACK_MAP[lower];
    if (fb && !fb.includes('PUT_REAL_ID_HERE')) {
      return fb;
    }
    unresolved.add(name);
    return full;
  });
  if (externalWarned.size) {
    console.warn(`[EmojiEngine] EXTERNAL emojis (${[...externalWarned].join(', ')}) are not local to guild ${guild?.id || 'unknown'} — Discord will strip animated emojis from embeds unless Boost Lv2+ or uploaded locally.`);
  }
  if (unresolved.size) {
    console.warn(`[EmojiEngine] Guild ${guild?.id || 'unknown'} - UNRESOLVED EMOJIS: ${[...unresolved].join(', ')}`);
  }
  return out;
}

function interpolate(text, member, extra = {}) {
  const username = member?.user?.username || member?.username || 'Member';
  const nickname = member?.displayName || member?.nickname || username;
  const userId = member?.id || member?.user?.id || '0';
  const guildName = member?.guild?.name || extra.guildName || 'Server';
  const memberCount = member?.guild?.memberCount ?? extra.memberCount ?? 1;

  const replaced = String(text || '')
    .replaceAll('{mention}', `<@${userId}>`)
    .replaceAll('${usermention}', `<@${userId}>`)
    .replaceAll('{user}', username)
    .replaceAll('${username}', username)
    .replaceAll('${usernickname}', nickname)
    .replaceAll('{server}', guildName)
    .replaceAll('${servername}', guildName)
    .replaceAll('{count}', String(memberCount))
    .replaceAll('${guildmembercount}', String(memberCount))
    .replaceAll('${membercount}', String(memberCount))
    .replaceAll('{role}', extra.roleName || '@Role')
    .replaceAll('{action}', extra.action || 'updated');

  return resolveGuildEmojis(replaced, member?.guild);
}

function buildEmbedFromItem(item, member, extra = {}) {
  const config = item.embed || {};
  const description = interpolate(
    config.description || item.textContent || 'Welcome {mention} to {server}!',
    member,
    extra
  );

  const embed = new EmbedBuilder()
    .setColor(HEX_COLOR_PATTERN.test(item.color || '') ? item.color : '#0c0b10')
    .setDescription(description.slice(0, 4000));

  const title = interpolate(config.title || item.bannerText || '', member, extra);
  const titleHasEmoji = /<a?:[a-zA-Z0-9_]+:\d+>|:[\w-]+:/.test(title);
  if (title && titleHasEmoji) {
    embed.setDescription(`**${title.slice(0, 256)}**\n${description}`.slice(0, 4000));
  } else if (title) {
    embed.setTitle(title.slice(0, 256));
  }

  if (config.authorName) {
    embed.setAuthor({
      name: interpolate(config.authorName, member, extra).slice(0, 256),
      ...(config.authorIconUrl ? { iconURL: config.authorIconUrl } : {})
    });
  }

  if (item.showAvatar !== false) {
    if (config.thumbnailUrl) embed.setThumbnail(config.thumbnailUrl);
    else if (member?.user?.displayAvatarURL) {
      embed.setThumbnail(member.user.displayAvatarURL({ extension: 'png', size: 256 }));
    }
  }
  if (config.imageUrl) embed.setImage(config.imageUrl);

  if (config.footerText) {
    embed.setFooter({
      text: interpolate(config.footerText, member, extra).slice(0, 2048),
      ...(config.footerIconUrl ? { iconURL: config.footerIconUrl } : {})
    });
  }

  if (Array.isArray(config.fields) && config.fields.length) {
    embed.addFields(config.fields.slice(0, 25).map(field => ({
      name: interpolate(field.name, member, extra).slice(0, 256),
      value: interpolate(field.value, member, extra).slice(0, 1024),
      inline: field.inline === true
    })));
  }

  if (item.theme === 'minimal') {
    embed.setTimestamp(null);
  } else if (item.theme === 'neon') {
    embed.setTimestamp();
  }

  return embed;
}

const pythonBotDir = process.env.PYTHON_BOT_DIR || 'c:\\Users\\Nirmal\\OneDrive\\Desktop\\python series\\Bot named Jenny';

function loadPythonBotGuildData(guildId) {
  try {
    const dataPath = path.join(pythonBotDir, 'data.json');
    if (!fsSync.existsSync(dataPath)) return null;
    const all = JSON.parse(fsSync.readFileSync(dataPath, 'utf8'));
    return all && typeof all === 'object' ? all[String(guildId)] || null : null;
  } catch {
    return null;
  }
}

async function fetchSettings(guildId) {
  const stored = await GuildSettings.findOne({ guildId }).lean();
  const defaults = defaultSettings();
  const merged = { ...defaults, ...(stored || {}) };
  const pyData = loadPythonBotGuildData(guildId);
  if (pyData && !stored?.welcomeChannelId && !(stored?.welcomeEvents?.join?.messages?.length)) {
    merged.welcomeEnabled = pyData.enabled !== false;
    merged.welcomeChannelId = String(pyData.welcome_channel || '');
    merged.welcomeMessageMode = pyData.mode === 'text' ? 'text' : 'embed';
    merged.welcomeVisualMode = pyData.banner_enabled === false ? 'none' : 'banner';
    merged.welcomeMessage = String(pyData.text_plain || pyData.text || merged.welcomeMessage);
    merged.welcomeBannerText = String(pyData.card_line1 || pyData.banner_line1 || '');
    merged.welcomeEmbed = {
      ...(merged.welcomeEmbed || {}),
      title: String(pyData.title || merged.welcomeEmbed?.title || 'Welcome To Our Server'),
      description: String(pyData.text || merged.welcomeEmbed?.description || 'Welcome to {server}, {user}!')
    };
  }
  merged.welcomeEvents = {
    join: sanitizeEventConfig(stored?.welcomeEvents?.join, true),
    leave: sanitizeEventConfig(stored?.welcomeEvents?.leave, false),
    boost: sanitizeEventConfig(stored?.welcomeEvents?.boost, false),
    role: sanitizeEventConfig(stored?.welcomeEvents?.role, false)
  };
  if (
    merged.welcomeEvents.join.messages.length === 0 &&
    (merged.welcomeEnabled || merged.welcomeChannelId)
  ) {
    merged.welcomeEvents.join.enabled = Boolean(merged.welcomeEnabled);
    merged.welcomeEvents.join.messages = [
      {
        id: 'legacy-join-1',
        enabled: true,
        destination: 'server',
        channelId: String(merged.welcomeChannelId || ''),
        channelName: '',
        messageMode: merged.welcomeMessageMode === 'text' ? 'text' : 'embed',
        visualMode: ['banner', 'media', 'none'].includes(merged.welcomeVisualMode)
          ? merged.welcomeVisualMode
          : 'banner',
        color: String(merged.welcomeColor || '#00e5ff'),
        theme: String(merged.welcomeTheme || 'default'),
        textContent: String(merged.welcomeMessage || 'Welcome {mention} to {server}!'),
        bannerText: String(merged.welcomeBannerText || ''),
        mediaUrl: String(merged.welcomeMediaUrl || ''),
        roleAction: 'both',
        roleFilterId: '',
        embed: {
          title: String(merged.welcomeEmbed?.title || 'Welcome To Our Server'),
          description: String(merged.welcomeEmbed?.description || merged.welcomeMessage || 'Welcome to {server}, {user}!'),
          thumbnailUrl: String(merged.welcomeEmbed?.thumbnailUrl || ''),
          imageUrl: String(merged.welcomeEmbed?.imageUrl || ''),
          authorName: String(merged.welcomeEmbed?.authorName || ''),
          authorIconUrl: String(merged.welcomeEmbed?.authorIconUrl || ''),
          footerText: String(merged.welcomeEmbed?.footerText || ''),
          footerIconUrl: String(merged.welcomeEmbed?.footerIconUrl || ''),
          fields: Array.isArray(merged.welcomeEmbed?.fields) ? merged.welcomeEmbed.fields : []
        }
      }
    ];
  }
  merged.logging = sanitizeLoggingConfig(stored?.logging);
  merged.loggingHistory = Array.isArray(stored?.loggingHistory) ? stored.loggingHistory : [];
  merged.autoRole = sanitizeAutoRoleConfig(stored?.autoRole, stored?.autoRole);
  merged.autoReactPanels = Array.isArray(stored?.autoReactPanels)
    ? stored.autoReactPanels.map(sanitizeAutoReactPanel)
    : [];
  merged.botBio = String(stored?.botBio || '');
  merged.botNickname = String(stored?.botNickname || '');
  merged.botAvatarUrl = String(stored?.botAvatarUrl || '');
  merged.botBanner = String(stored?.botBanner || '');
  merged.aiJenny = sanitizeAiJennyConfig(stored?.aiJenny);
  merged.messagesConfig = stored?.messagesConfig && typeof stored.messagesConfig === 'object'
    ? {
        sticky: Array.isArray(stored.messagesConfig.sticky) ? stored.messagesConfig.sticky : [],
        triggers: Array.isArray(stored.messagesConfig.triggers) ? stored.messagesConfig.triggers : [],
        templates: Array.isArray(stored.messagesConfig.templates) ? stored.messagesConfig.templates : []
      }
    : { sticky: [], triggers: [], templates: [] };
  return merged;
}

function getDocField(doc, ...candidates) {
  for (const c of candidates) {
    // Support dot-notation for nested paths like 'features.edit_bot', 'access.edit_bot', 'permissions.edit_bot'
    if (c.includes('.')) {
      const parts = c.split('.');
      let val = doc;
      for (const p of parts) {
        if (val == null || typeof val !== 'object') { val = undefined; break; }
        val = val[p];
      }
      if (val !== undefined) return val;
    } else if (doc[c] !== undefined) {
      return doc[c];
    }
  }
  return undefined;
}

function getDocStringArray(doc, ...candidates) {
  const val = getDocField(doc, ...candidates);
  return Array.isArray(val) ? val.map(String).map(s => String(s).trim()) : [];
}

function isEnabledAccessValue(value) {
  if (value === true) return true;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return value.enabled === true || value.allowed === true || value.granted === true || value.value === true;
}

const BLACKLIST_MODULE_KEYS = ['welcomer', 'anti-raid', 'edit-bot', 'embed-builder', 'auto-react', 'auto-role', 'moderation', 'logging', 'ai-jenny', 'messages'];
const BLACKLIST_ALIASES = {
  welcomer: 'welcomer', welcome: 'welcomer', welcomegreeting: 'welcomer', greeting: 'welcomer',
  antiraid: 'anti-raid', raid: 'anti-raid',
  editbot: 'edit-bot', botprofile: 'edit-bot',
  embedbuilder: 'embed-builder', embed: 'embed-builder', embeds: 'embed-builder',
  autoreact: 'auto-react', autoreactroles: 'auto-react', reactionroles: 'auto-react', autoreaction: 'auto-react',
  autorole: 'auto-role', autoroles: 'auto-role',
  moderation: 'moderation', mod: 'moderation',
  logging: 'logging', logs: 'logging', log: 'logging', serverlogging: 'logging',
  aijenny: 'ai-jenny', ai: 'ai-jenny', jennyai: 'ai-jenny', aiassistant: 'ai-jenny', airesponder: 'ai-jenny',
  messages: 'messages', message: 'messages', messagechannel: 'messages', stickymessages: 'messages', sticky: 'messages', autotriggers: 'messages', triggers: 'messages', automessages: 'messages'
};
function normalizeBlacklistModule(m) {
  const flat = String(m || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return BLACKLIST_ALIASES[flat] || String(m || '').toLowerCase().trim().replace(/[\s_]+/g, '-');
}

async function fetchEditBotGuildDoc(guildId, userId) {
  const gid = String(guildId || '').trim();
  const uid = String(userId || '').trim();
  let merged = {};

  // 1. Guild settings from MongoDB guildsettings (primary)
  try {
    const stored = await GuildSettings.findOne({ guildId: gid }).lean();
    if (stored) merged = { ...stored };
  } catch {}

  // 2. Alias collections / keys used by Jenny-Owner-Panel
  if (!merged || Object.keys(merged).length === 0) {
    try {
      const db = mongoose.connection?.db;
      if (db) {
        for (const col of ['guild_settings', 'editbot_access', 'owner_settings']) {
          const d = await db.collection(col).findOne({ $or: [
            { guildId: gid }, { guild_id: gid }, { _id: gid }
          ] });
          if (d) { merged = { ...d, _matchedCollection: col }; break; }
        }
      }
    } catch {}
  }

  // 3. Global / user-level Owner Panel access (edit_bot granted per userId)
  if (uid) {
    try {
      const db = mongoose.connection?.db;
      if (db) {
        for (const col of ['user_feature_access', 'featureaccesses', 'editbot_access', 'owner_settings']) {
          const d = await db.collection(col).findOne({ $or: [
            { userId: uid }, { discordId: uid }, { id: uid }, { user_id: uid }
          ] });
          if (d) {
            // Merge global user access into guildDoc (check top-level and nested paths)
            const editBotVal = getDocField(d, 'edit_bot', 'editBot', 'enabled', 'features.edit_bot', 'access.edit_bot', 'permissions.edit_bot', 'editBotAccess.edit_bot');
            if (isEnabledAccessValue(editBotVal)) merged.edit_bot = true;
            const gAllow = getDocStringArray(d, 'editBotAllowedUsers', 'edit_bot_allowed_users', 'allowedUsers', 'allowed_users', 'features.allowedUsers', 'access.allowedUsers');
            if (gAllow.length) {
              const existing = getDocStringArray(merged, 'editBotAllowedUsers', 'edit_bot_allowed_users', 'allowedUsers', 'allowed_users');
              merged.editBotAllowedUsers = [...new Set([...existing, ...gAllow])];
            }
            const gBlack = getDocStringArray(d, 'editBotBlacklist', 'edit_bot_blacklist', 'blacklistedUsers', 'blacklisted_users', 'features.blacklistedUsers', 'access.blacklistedUsers');
            if (gBlack.length) {
              const existing = getDocStringArray(merged, 'editBotBlacklist', 'edit_bot_blacklist', 'blacklistedUsers', 'blacklisted_users');
              merged.editBotBlacklist = [...new Set([...existing, ...gBlack])];
            }
            merged._matchedGlobalCollection = col;
            break;
          }
        }
      }
    } catch {}
  }

  // 4. Dashboard blacklist collection (full dashboard + per-module blacklists)
  try {
    const db = mongoose.connection?.db;
    if (db) {
      if (uid) {
        const userBlacklist = await db.collection('dashboard_blacklists').findOne({
          $or: [
            { scope: 'dashboard', userId: uid },
            { scope: 'dashboard', discordId: uid },
            { scope: 'dashboard', id: uid },
            { scope: 'dashboard', user_id: uid }
          ]
        });
        if (userBlacklist) {
          merged._dashboardBlacklist = {
            scope: userBlacklist.scope || 'dashboard',
            reason: userBlacklist.reason || 'You have been blacklisted from the dashboard.',
            when: userBlacklist.when || userBlacklist.createdAt || userBlacklist.updatedAt || null,
            supportInviteUrl: userBlacklist.supportInviteUrl || process.env.SUPPORT_SERVER_URL || 'https://discord.gg/support',
            blacklistedBy: userBlacklist.blacklistedBy || null,
            blacklistedAt: userBlacklist.blacklistedAt || userBlacklist.when || null,
            modules: Array.isArray(userBlacklist.modules) ? userBlacklist.modules : []
          };
        }
      }
      if (gid) {
        const guildBlacklist = await db.collection('dashboard_blacklists').findOne({
          $or: [
            { scope: 'dashboard', guildId: gid },
            { scope: 'dashboard', guild_id: gid },
            { scope: 'dashboard', _id: gid }
          ]
        });
        if (guildBlacklist) {
          merged._guildDashboardBlacklist = {
            scope: guildBlacklist.scope || 'dashboard',
            reason: guildBlacklist.reason || 'This server has been blacklisted from the dashboard.',
            when: guildBlacklist.when || guildBlacklist.createdAt || guildBlacklist.updatedAt || null,
            supportInviteUrl: guildBlacklist.supportInviteUrl || process.env.SUPPORT_SERVER_URL || 'https://discord.gg/support',
            blacklistedBy: guildBlacklist.blacklistedBy || null,
            blacklistedAt: guildBlacklist.blacklistedAt || guildBlacklist.when || null,
            modules: Array.isArray(guildBlacklist.modules) ? guildBlacklist.modules : []
          };
        }
      }
      const moduleBlacklists = {};
      const moduleKeys = BLACKLIST_MODULE_KEYS;
      if (uid || gid) {
        for (const modKey of moduleKeys) {
          const modBlacklist = await db.collection('dashboard_blacklists').findOne({
            scope: modKey,
            $or: [
              ...(uid ? [{ userId: uid }, { discordId: uid }, { id: uid }, { user_id: uid }] : []),
              ...(gid ? [{ guildId: gid }, { guild_id: gid }, { _id: gid }] : [])
            ]
          });
          if (modBlacklist) {
            moduleBlacklists[modKey] = {
              scope: modBlacklist.scope || modKey,
              reason: modBlacklist.reason || `You have been blacklisted from the ${modKey} module.`,
              when: modBlacklist.when || modBlacklist.createdAt || modBlacklist.updatedAt || null,
              supportInviteUrl: modBlacklist.supportInviteUrl || process.env.SUPPORT_SERVER_URL || 'https://discord.gg/support',
              blacklistedBy: modBlacklist.blacklistedBy || null,
              blacklistedAt: modBlacklist.blacklistedAt || modBlacklist.when || null
            };
          }
        }
      }
      // Owner panel entries: match ANY field holding this user/guild id, then read the modules from that entry
      try {
        const normMod = normalizeBlacklistModule;
        const all = await db.collection('dashboard_blacklists').find({}).limit(1000).toArray();
        const mine = all.filter(d => Object.values(d).some(v => v !== '' && v !== null && typeof v !== 'object' && (String(v) === uid || String(v) === gid)));
        for (const d of mine) {
          const raw = [];
          for (const key of ['modules', 'scope', 'scopes', 'module', 'moduleKey', 'moduleKeys']) {
            const v = d[key];
            if (Array.isArray(v)) raw.push(...v); else if (typeof v === 'string') raw.push(v);
          }
          for (const m of raw) {
            const k = normMod(m);
            if (!moduleKeys.includes(k) || moduleBlacklists[k]) continue;
            moduleBlacklists[k] = {
              scope: k,
              reason: d.reason || `You have been blacklisted from the ${k} module.`,
              when: d.when || d.createdAt || d.updatedAt || null,
              supportInviteUrl: d.supportInviteUrl || process.env.SUPPORT_SERVER_URL || 'https://discord.gg/support',
              blacklistedBy: d.blacklistedBy || null,
              blacklistedAt: d.blacklistedAt || d.when || null
            };
          }
        }
        global.__blDebug = global.__blDebug || new Set();
        const dk = `${uid}:${gid}`;
        if (!global.__blDebug.has(dk)) {
          global.__blDebug.add(dk);
          console.log('[Blacklist] entries in collection:', all.length, '| matched this user/guild:', mine.length, mine[0] ? JSON.stringify(mine[0]) : '');
        }
      } catch (err) {
        console.error('[Blacklist] module lookup failed:', err.message);
      }
      if (Object.keys(moduleBlacklists).length > 0) {
        merged._moduleBlacklists = moduleBlacklists;
      }
    }
  } catch {}

  // 5. Fallback to data.json
  try {
    const { readGuildData } = require('./dataStore');
    const fallback = readGuildData(gid);
    if (fallback && Object.keys(fallback).length) {
      for (const k of Object.keys(fallback)) {
        if (merged[k] === undefined) merged[k] = fallback[k];
      }
    }
  } catch {}

  return merged;
}

function resolveEditBotAccess(guildDoc, userId) {
  const uid = String(userId || '').trim();
  const doc = guildDoc || {};
  const blacklist = getDocStringArray(doc, 'editBotBlacklist', 'edit_bot_blacklist', 'blacklistedUsers', 'blacklisted_users');
  const allowed = getDocStringArray(doc, 'editBotAllowedUsers', 'edit_bot_allowed_users', 'allowedUsers', 'allowed_users');
  const isBlacklisted = Boolean(uid && blacklist.includes(uid));
  const isExplicitlyAllowed = Boolean(uid && allowed.includes(uid));
  const accessValue = getDocField(doc, 'edit_bot', 'editBot', 'canEditBot', 'enabled', 'features.edit_bot', 'access.edit_bot', 'permissions.edit_bot', 'editBotAccess.edit_bot');
  const guildWideEnabled = Boolean(
    accessValue === true ||
    (accessValue && typeof accessValue === 'object' && !Array.isArray(accessValue) &&
      (accessValue.enabled === true || accessValue.allowed === true || accessValue.granted === true || accessValue.value === true))
  );
  const canEditBot = !isBlacklisted && (isExplicitlyAllowed || guildWideEnabled);
  return { canEditBot, isEditBotBlacklisted: isBlacklisted };
}

function resolveBlacklistAccess(guildDoc, userId) {
  const uid = String(userId || '').trim();
  const doc = guildDoc || {};

  // Full dashboard blacklist check
  const userDashboardBlacklist = doc._dashboardBlacklist;
  const guildDashboardBlacklist = doc._guildDashboardBlacklist;
  const dashboardBlacklisted = Boolean(
    (userDashboardBlacklist && userDashboardBlacklist.modules.length === 0) ||
    (guildDashboardBlacklist && guildDashboardBlacklist.modules.length === 0)
  );

  // Per-module blacklists
  const moduleBlacklists = doc._moduleBlacklists || {};

  return {
    dashboardBlacklisted,
    userDashboardBlacklist,
    guildDashboardBlacklist,
    moduleBlacklists,
    moduleBlacklisted: (modKey) => Boolean(moduleBlacklists[modKey])
  };
}

const __blCache = new Map();
async function getRequestBlacklist(req) {
  const uid = String(req.session?.user?.id || req.session?.user?.userId || '').trim();
  const gid = String(req.guild?.id || req.params?.guildId || '').trim();
  const key = `${uid}:${gid}`;
  const hit = __blCache.get(key);
  if (hit && Date.now() - hit.at < 3000) return hit.bl;
  const doc = await fetchEditBotGuildDoc(gid, uid);
  const bl = resolveBlacklistAccess(doc, uid);
  __blCache.set(key, { at: Date.now(), bl });
  if (__blCache.size > 500) __blCache.clear();
  return bl;
}
function sendBlacklistDenied(res, scope, info) {
  return res.status(403).json({
    blacklisted: true,
    scope,
    reason: info?.reason || (scope === 'dashboard' ? 'You have been blacklisted from the dashboard.' : `You have been blacklisted from the ${scope} module.`),
    when: info?.when || null,
    supportInviteUrl: info?.supportInviteUrl || process.env.SUPPORT_SERVER_URL || 'https://discord.gg/support'
  });
}
// Blocks an action route when the logged-in user is blacklisted from the module(s)
function requireModuleAccess(...mods) {
  return async (req, res, next) => {
    try {
      const bl = await getRequestBlacklist(req);
      for (const m of mods) {
        if (bl.moduleBlacklisted(m)) return sendBlacklistDenied(res, m, bl.moduleBlacklists[m]);
      }
    } catch (err) {
      console.error('[Blacklist] module check failed:', err.message);
    }
    next();
  };
}

async function requireDashboardAccess(req, res, next) {
  const uid = String(req.session?.user?.id || req.session?.user?.userId || '').trim();
  const gid = String(req.params?.guildId || '').trim();
  const accessDoc = gid ? await fetchEditBotGuildDoc(gid, uid) : null;
  const bl = resolveBlacklistAccess(accessDoc, uid);
  if (bl.dashboardBlacklisted) {
    const blInfo = bl.userDashboardBlacklist || bl.guildDashboardBlacklist || {};
    return res.status(403).json({
      blacklisted: true,
      scope: 'dashboard',
      reason: blInfo.reason || 'You have been blacklisted from the dashboard.',
      when: blInfo.when || null,
      supportInviteUrl: blInfo.supportInviteUrl || process.env.SUPPORT_SERVER_URL || 'https://discord.gg/support'
    });
  }
  next();
}

async function saveAutoRoleState(guildId, autoRole) {
  await GuildSettings.findOneAndUpdate(
    { guildId },
    { $set: { autoRole, updatedAt: new Date() } },
    { upsert: true }
  );
}

// Hosts that point at THIS dashboard (so /uploads/ URLs can be attached straight from disk).
function ownUploadHosts() {
  const hosts = new Set(['localhost', '127.0.0.1', '::1']);
  for (const v of [process.env.PUBLIC_BASE_URL, process.env.RENDER_EXTERNAL_URL, process.env.APP_URL]) {
    try { if (v) hosts.add(new URL(v).hostname.toLowerCase()); } catch { /* ignore */ }
  }
  if (process.env.RENDER_EXTERNAL_HOSTNAME) hosts.add(String(process.env.RENDER_EXTERNAL_HOSTNAME).toLowerCase());
  return hosts;
}

// '/uploads/x.gif' or 'https://<this dashboard>/uploads/x.gif' -> absolute file path on disk (or null)
function toLocalUploadPath(raw) {
  const val = String(raw || '').trim();
  if (!val) return null;
  let pathname = null;
  if (val.startsWith('/uploads/')) {
    pathname = val;
  } else if (/^https?:\/\//i.test(val)) {
    try {
      const u = new URL(val);
      if (u.pathname.startsWith('/uploads/') && ownUploadHosts().has(u.hostname.toLowerCase())) pathname = u.pathname;
    } catch { /* ignore */ }
  }
  if (!pathname) return null;
  let name;
  try { name = path.basename(decodeURIComponent(pathname)); } catch { name = path.basename(pathname); }
  const full = path.join(uploadFolder, name);
  return fsSync.existsSync(full) ? full : null;
}

// Downloads a remote GIF / image so it can be attached above the embed (Discohook style).
async function fetchRemoteImage(url) {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    const res = await fetch(url, { signal: ctrl.signal, redirect: 'follow' });
    clearTimeout(timer);
    if (!res.ok) return null;
    const type = String(res.headers.get('content-type') || '').toLowerCase();
    if (!type.startsWith('image/')) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length || buf.length > 8 * 1024 * 1024) return null;
    const ext = type.includes('gif') ? 'gif' : type.includes('png') ? 'png' : type.includes('webp') ? 'webp' : 'jpg';
    return { attachment: buf, name: `welcome-media.${ext}` };
  } catch {
    return null;
  }
}

function resolveMediaAttachment(rawMedia) {
  const val = String(rawMedia || '').trim();
  if (!val) return null;
  // Our own uploads are attached directly, so Discord never has to fetch them from
  // localhost / a sleeping Render server (that is what made GIFs show as a black "GIF" tile).
  const localFile = toLocalUploadPath(val);
  if (localFile) {
    return { attachment: localFile, name: path.basename(localFile).replace(/[^A-Za-z0-9._-]/g, '_'), isLocal: true };
  }
  if (val.startsWith('/uploads/')) return null;
  const url = normalizeUrl(val);
  return url ? { attachment: url, name: 'welcome-media.png', isLocal: false } : null;
}

// Returns a discord.js AttachmentBuilder (PNG) or null if the banner could not be drawn.
async function makeBannerFile(item, member) {
  if (typeof buildWelcomeBanner !== 'function') return null;
  await ensureUploadsOnDisk([item.bannerBgUrl, item.mediaUrl]);
  try {
    return await buildWelcomeBanner({
      member,
      guild: member?.guild,
      item,
      uploadsDir: uploadFolder,
      resolveLocal: toLocalUploadPath
    });
  } catch (err) {
    console.error('[WelcomeBanner] Failed to build banner:', err);
    return null;
  }
}

async function sendItemPayload(target, item, member, extra = {}) {
  await ensureUploadsOnDisk([item.mediaUrl]);
  const plainText = interpolate(item.textContent || item.embed?.description || '', member, extra);

  if (item.messageMode === 'text') {
    const files = [];
    if (item.visualMode === 'media' && item.mediaUrl) {
      const resolved = resolveMediaAttachment(item.mediaUrl);
      if (resolved) files.push(resolved.isLocal ? { attachment: resolved.attachment, name: resolved.name } : resolved.attachment);
    } else if (item.visualMode === 'banner') {
      const bannerFile = await makeBannerFile(item, member);
      if (bannerFile) files.push(bannerFile);
    }
    console.log('[DEBUG-SEND] sending to channel =', target?.id, target?.name, '| title =', embed.data?.title, '| description =', embed.data?.description?.slice(0, 300));
  return target.send({
      content: plainText || `Welcome ${member.user?.username || 'member'}!`,
      ...(files.length ? { files } : {}),
      allowedMentions: { users: member?.id ? [member.id] : [] }
    });
  }

  const isGuildChannel = typeof target.permissionsFor === 'function';
  const canEmbed = !isGuildChannel ||
    target.permissionsFor(client.user)?.has(PermissionsBitField.Flags.EmbedLinks);

  if (!canEmbed) {
    console.log('[DEBUG-SEND] sending to channel =', target?.id, target?.name, '| title =', embed.data?.title, '| description =', embed.data?.description?.slice(0, 300));
  return target.send({
      content: plainText,
      allowedMentions: { users: member?.id ? [member.id] : [] }
    });
  }

  // The banner / GIF / image goes inside the embed, like it always did.
  const embed = buildEmbedFromItem(item, member, extra);
  const files = [];
  if (item.visualMode === 'banner' && !item.embed?.imageUrl) {
    const bannerFile = await makeBannerFile(item, member);
    if (bannerFile) {
      files.push(bannerFile);
      embed.setImage('attachment://welcome-banner.png');
    }
  } else if (item.visualMode !== 'none') {
    const resolved = resolveMediaAttachment(item.mediaUrl || item.embed?.imageUrl);
    if (resolved) {
      if (resolved.isLocal) {
        files.push({ attachment: resolved.attachment, name: resolved.name });
        embed.setImage(`attachment://${resolved.name}`);
      } else {
        embed.setImage(resolved.attachment);
      }
    }
  }

  const aboveText = interpolate(item.embedContent || '', member, extra).trim().slice(0, 2000);
  const content = aboveText || (member?.id ? `<@${member.id}>` : '');

  return target.send({
    ...(content ? { content } : {}),
    embeds: [embed],
    ...(files.length ? { files } : {}),
    allowedMentions: { users: member?.id ? [member.id] : [] }
  });
}

async function dispatchEventMessages(guild, member, eventKey, settings, extra = {}) {
  if (!settings.welcomeEnabled) return;

  const eventConfig = settings.welcomeEvents?.[eventKey];
  const itemsToSend = [];

  if (eventConfig && eventConfig.enabled) {
    for (const msg of eventConfig.messages || []) {
      if (msg.enabled !== false) itemsToSend.push(msg);
    }
    for (const group of eventConfig.groups || []) {
      const enabledInGroup = (group.messages || []).filter(m => m.enabled !== false);
      if (enabledInGroup.length > 0) {
        const pick = enabledInGroup[Math.floor(Math.random() * enabledInGroup.length)];
        itemsToSend.push(pick);
      }
    }
  }

  // Fallback to legacy join fields if no join messages are configured in welcomeEvents.join
  if (eventKey === 'join' && itemsToSend.length === 0 && settings.welcomeChannelId) {
    itemsToSend.push(sanitizeMessageItem({
      id: 'legacy-join',
      enabled: true,
      destination: 'server',
      channelId: settings.welcomeChannelId,
      messageMode: settings.welcomeMessageMode,
      visualMode: settings.welcomeVisualMode,
      color: settings.welcomeColor,
      theme: settings.welcomeTheme,
      textContent: settings.welcomeMessage,
      bannerText: settings.welcomeBannerText,
      mediaUrl: settings.welcomeMediaUrl,
      embed: {
        ...settings.welcomeEmbed,
        description: settings.welcomeEmbed?.description || settings.welcomeMessage
      }
    }));
  }

  if (itemsToSend.length > 0) {
    console.log(`[Welcome] ${eventKey} in ${guild.id}: ${itemsToSend.length} message(s) queued (process ${process.pid})`);
  }
  const sentSignatures = new Set();
  for (const item of itemsToSend) {
    const signature = [
      item.destination, item.channelId || settings.welcomeChannelId, item.messageMode, item.visualMode,
      item.textContent, item.embedContent, item.embed?.title, item.embed?.description, item.mediaUrl, item.bannerText
    ].join('|');
    if (sentSignatures.has(signature)) continue;
    sentSignatures.add(signature);

    if (eventKey === 'role') {
      if (item.roleAction !== 'both' && extra.action && item.roleAction !== extra.action) {
        continue;
      }
      if (item.roleFilterId && extra.roleId && item.roleFilterId !== extra.roleId) {
        continue;
      }
    }

    try {
      if (item.destination === 'dm') {
        if (!member?.user || member.user.bot) continue;
        const dm = await member.user.createDM().catch(() => null);
        if (dm) await sendItemPayload(dm, item, member, extra);
        continue;
      }

      const targetChannelId = item.channelId || settings.welcomeChannelId;
      if (!targetChannelId) continue;

      const channel = await guild.channels.fetch(targetChannelId).catch(() => null);
      if (!channel?.isTextBased() || !channel.isSendable()) continue;

      const permissions = channel.permissionsFor(client.user);
      if (!permissions?.has(PermissionsBitField.Flags.SendMessages)) continue;

      await sendItemPayload(channel, item, member, extra);
    } catch (err) {
      console.error(`Failed sending ${eventKey} message in guild ${guild.id}:`, err);
    }
  }
}

async function sendLog(guild, settings, title, description, color = '#c6b0fa') {
  if (!settings?.logChannelId) return;
  try {
    const channel = await guild.channels.fetch(settings.logChannelId).catch(() => null);
    if (!channel?.isTextBased() || !channel.isSendable()) return;
    const perms = channel.permissionsFor(client.user);
    if (!perms?.has(PermissionsBitField.Flags.SendMessages)) return;

    if (perms.has(PermissionsBitField.Flags.EmbedLinks)) {
      await channel.send({
        embeds: [new EmbedBuilder().setColor(color).setTitle(title).setDescription(description).setTimestamp()]
      });
    } else {
      await channel.send(`**${title}**\n${description}`);
    }
  } catch (err) {
    console.error('Log send failed:', err);
  }
}

client.once(Events.ClientReady, async readyClient => {
  (async () => {
    for (const guild of client.guilds.cache.values()) {
      try { await guild.emojis.fetch(); } catch {}
    }
    console.log(`[EmojiEngine] Cached ${client.emojis.cache.size} emojis across ${client.guilds.cache.size} guilds.`);
  })();
  console.log(`Jenny logged in as ${readyClient.user.tag}`);
});

const guildInvitesCache = new Map(); // guildId -> Map<code, { uses, inviterId }>
const memberInviterMap = new Map(); // `${guildId}:${userId}` -> inviterId
const inviterCounts = new Map(); // `${guildId}:${inviterId}` -> number

async function refreshGuildInvites(guild) {
  try {
    const invites = await guild.invites.fetch().catch(() => null);
    if (!invites) return;
    const map = new Map();
    for (const inv of invites.values()) {
      map.set(inv.code, { uses: inv.uses || 0, inviterId: inv.inviter?.id || null });
    }
    guildInvitesCache.set(guild.id, map);
  } catch {}
}

client.on(Events.InviteCreate, invite => {
  if (!invite.guild) return;
  const map = guildInvitesCache.get(invite.guild.id) || new Map();
  map.set(invite.code, { uses: invite.uses || 0, inviterId: invite.inviter?.id || null });
  guildInvitesCache.set(invite.guild.id, map);
});

client.on(Events.InviteDelete, invite => {
  if (!invite.guild) return;
  const map = guildInvitesCache.get(invite.guild.id);
  if (map) map.delete(invite.code);
});

function formatInviteMsg(tpl, { userTag, userMention, inviterTag, inviterMention, invites, serverName }) {
  return String(tpl || '')
    .replace(/\{user\}/gi, userMention || userTag || 'Member')
    .replace(/\{inviter\}/gi, inviterMention || inviterTag || 'Unknown')
    .replace(/\{invites\}/gi, String(invites ?? 0))
    .replace(/\{server\}/gi, serverName || 'Server');
}

// ---- Duplicate-event guard -------------------------------------------------
// If two copies of the bot are running with the same token (e.g. `npm start` on your PC AND the
// Render deployment) every gateway event is handled twice. The first copy to "claim" an event key in
// MongoDB wins; the others skip it. It also drops repeated deliveries inside one process.
const localEventClaims = new Map();
const EventClaim = mongoose.models.EventClaim || mongoose.model('EventClaim', new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  createdAt: { type: Date, default: Date.now, expires: 600 }
}));
async function claimEvent(key) {
  const now = Date.now();
  for (const [k, t] of localEventClaims) if (now - t > 600000) localEventClaims.delete(k);
  if (localEventClaims.has(key)) return false;
  localEventClaims.set(key, now);
  try {
    await EventClaim.create({ key });
    return true;
  } catch (err) {
    if (err && err.code === 11000) return false;
    console.error('[EventClaim] DB claim failed, continuing without it:', err.message);
    return true;
  }
}

client.on(Events.GuildMemberAdd, async member => {
  try {
    if (!(await claimEvent(`join:${member.guild.id}:${member.id}:${member.joinedTimestamp || 0}`))) return;
    const { recordMemberEvent } = require('./dataStore');
    recordMemberEvent(member.guild.id, 'join');
    const settings = await fetchSettings(member.guild.id);
    await dispatchEventMessages(member.guild, member, 'join', settings);
    if (!(settings.logging?.enabled && settings.logging?.events?.memberJoin?.enabled)) await sendLog(member.guild, settings, 'Member Joined', `<@${member.id}> (${member.user.tag}) joined the server.`, '#91dbac');

    // Invite Tracker (Join)
    const oldMap = guildInvitesCache.get(member.guild.id) || new Map();
    const freshInvites = await member.guild.invites.fetch().catch(() => null);
    let usedInvite = null;
    if (freshInvites) {
      const nextMap = new Map();
      for (const inv of freshInvites.values()) {
        const prev = oldMap.get(inv.code);
        if (prev && (inv.uses || 0) > prev.uses) {
          usedInvite = inv;
        }
        nextMap.set(inv.code, { uses: inv.uses || 0, inviterId: inv.inviter?.id || null });
      }
      guildInvitesCache.set(member.guild.id, nextMap);
    }

    const inviterId = usedInvite?.inviter?.id || null;
    if (inviterId) {
      memberInviterMap.set(`${member.guild.id}:${member.id}`, inviterId);
      const cKey = `${member.guild.id}:${inviterId}`;
      inviterCounts.set(cKey, (inviterCounts.get(cKey) || 0) + 1);
    }

    const it = settings?.inviteTracker;
    if (it?.enabled && it.channelId) {
      const ch = await member.guild.channels.fetch(it.channelId).catch(() => null);
      if (ch?.isTextBased() && ch.isSendable()) {
        const count = inviterId ? (inviterCounts.get(`${member.guild.id}:${inviterId}`) || usedInvite?.uses || 1) : 0;
        const msg = formatInviteMsg(it.joinMessage || '{user} joined! Invited by {inviter} ({invites} invites).', {
          userTag: member.user.tag,
          userMention: `<@${member.id}>`,
          inviterTag: usedInvite?.inviter?.tag || 'Unknown',
          inviterMention: inviterId ? `<@${inviterId}>` : 'Unknown',
          invites: count,
          serverName: member.guild.name
        });
        await ch.send({ content: msg.slice(0, 1900), allowedMentions: { parse: [] } }).catch(() => null);
      }
    }
  } catch (error) {
    console.error('Welcome join failed:', error);
  }
});

client.on(Events.GuildMemberRemove, async member => {
  try {
    if (!(await claimEvent(`leave:${member.guild.id}:${member.id}:${Math.floor(Date.now() / 15000)}`))) return;
    const { recordMemberEvent } = require('./dataStore');
    recordMemberEvent(member.guild.id, 'leave');
    const settings = await fetchSettings(member.guild.id);
    await dispatchEventMessages(member.guild, member, 'leave', settings);
    if (!(settings.logging?.enabled && settings.logging?.events?.memberLeave?.enabled)) await sendLog(member.guild, settings, 'Member Left', `${member.user?.tag || member.id} left the server.`, '#ffaaaa');

    const inviterId = memberInviterMap.get(`${member.guild.id}:${member.id}`) || null;
    memberInviterMap.delete(`${member.guild.id}:${member.id}`);
    if (inviterId) {
      const cKey = `${member.guild.id}:${inviterId}`;
      inviterCounts.set(cKey, Math.max(0, (inviterCounts.get(cKey) || 1) - 1));
    }

    const it = settings?.inviteTracker;
    if (it?.enabled && it.channelId) {
      const ch = await member.guild.channels.fetch(it.channelId).catch(() => null);
      if (ch?.isTextBased() && ch.isSendable()) {
        const count = inviterId ? (inviterCounts.get(`${member.guild.id}:${inviterId}`) || 0) : 0;
        const msg = formatInviteMsg(it.leaveMessage || '{user} left. Invited by {inviter} ({invites} invites).', {
          userTag: member.user?.tag || member.id,
          userMention: member.user?.tag || `<@${member.id}>`,
          inviterTag: inviterId ? `<@${inviterId}>` : 'Unknown',
          inviterMention: inviterId ? `<@${inviterId}>` : 'Unknown',
          invites: count,
          serverName: member.guild.name
        });
        await ch.send({ content: msg.slice(0, 1900), allowedMentions: { parse: [] } }).catch(() => null);
      }
    }
  } catch (error) {
    console.error('Welcome leave failed:', error);
  }
});

client.on(Events.GuildMemberUpdate, async (oldMember, newMember) => {
  try {
    const settings = await fetchSettings(newMember.guild.id);

    // Server Boost detection
    if (!oldMember.premiumSince && newMember.premiumSince) {
      await dispatchEventMessages(newMember.guild, newMember, 'boost', settings);
      await sendLog(newMember.guild, settings, 'Server Boosted', `<@${newMember.id}> just boosted the server!`, '#f47fff');
    }

    // Role assignment / removal detection
    const oldRoles = oldMember.roles?.cache;
    const newRoles = newMember.roles?.cache;
    if (oldRoles && newRoles) {
      const added = newRoles.filter(role => !oldRoles.has(role.id) && role.id !== newMember.guild.id);
      const removed = oldRoles.filter(role => !newRoles.has(role.id) && role.id !== newMember.guild.id);

      for (const role of added.values()) {
        await dispatchEventMessages(newMember.guild, newMember, 'role', settings, {
          roleId: role.id,
          roleName: role.name,
          action: 'added'
        });
      }
      for (const role of removed.values()) {
        await dispatchEventMessages(newMember.guild, newMember, 'role', settings, {
          roleId: role.id,
          roleName: role.name,
          action: 'removed'
        });
      }
    }
  } catch (error) {
    console.error('GuildMemberUpdate handler failed:', error);
  }
});

const LINK_REGEX = /(https?:\/\/[^\s]+|discord\.gg\/[a-zA-Z0-9-]+)/i;

client.on(Events.MessageCreate, async message => {
  try {
    if (!message.guild || message.author.bot) return;
    const settings = await fetchSettings(message.guild.id);
    if (!settings.moderationEnabled || !settings.automodLinksEnabled) return;

    const member = message.member;
    if (member?.permissions.has(PermissionsBitField.Flags.ManageMessages)) return;

    if (LINK_REGEX.test(message.content || '')) {
      const canDelete = message.channel
        .permissionsFor(client.user)
        ?.has(PermissionsBitField.Flags.ManageMessages);
      if (canDelete) {
        await message.delete().catch(() => null);
        await sendLog(
          message.guild,
          settings,
          'AutoMod: Link Blocked',
          `Deleted a link message from <@${message.author.id}> in <#${message.channel.id}>.`,
          '#ffaaaa'
        );
      }
    }
  } catch (error) {
    console.error('Automod failed:', error);
  }
});

const diskStore = multer.diskStorage({
  destination: async (_req, _file, callback) => {
    try {
      await fs.mkdir(uploadFolder, { recursive: true });
      callback(null, uploadFolder);
    } catch (error) {
      callback(error);
    }
  },
  filename: (_req, file, callback) => {
    const extension = path.extname(file.originalname).toLowerCase();
    callback(null, `${crypto.randomUUID()}${extension}`);
  }
});

// Uploads are also saved in MongoDB (Render's disk is wiped on every redeploy). The disk copy is just a cache.
const UploadedFile = mongoose.models.UploadedFile || mongoose.model('UploadedFile', new mongoose.Schema({
  name: { type: String, required: true, unique: true },
  mime: { type: String, default: 'application/octet-stream' },
  size: { type: Number, default: 0 },
  guildId: { type: String, default: '' },
  data: { type: Buffer, required: true },
  createdAt: { type: Date, default: Date.now }
}));

const storage = {
  _handleFile(req, file, cb) {
    diskStore._handleFile(req, file, async (err, info) => {
      if (err) return cb(err);
      try {
        const data = await fs.readFile(info.path);
        await UploadedFile.updateOne(
          { name: info.filename },
          { $set: { name: info.filename, mime: file.mimetype, size: data.length, guildId: String(req.params?.guildId || ''), data } },
          { upsert: true }
        );
        cb(null, info);
      } catch (e) {
        console.error('[Upload] could not store file in MongoDB:', e.message);
        cb(e);
      }
    });
  },
  _removeFile(req, file, cb) { diskStore._removeFile(req, file, cb); }
};

// Copies a stored upload from MongoDB back onto disk if the disk copy is missing.
async function restoreUploadToDisk(name) {
  const safe = path.basename(String(name || ''));
  if (!safe) return null;
  const full = path.join(uploadFolder, safe);
  if (fsSync.existsSync(full)) return full;
  try {
    const doc = await UploadedFile.findOne({ name: safe });
    if (!doc) return null;
    await fs.mkdir(uploadFolder, { recursive: true });
    await fs.writeFile(full, doc.data);
    return full;
  } catch (e) {
    console.error('[Upload] restore failed:', e.message);
    return null;
  }
}

// Makes sure every /uploads/ file mentioned in these values exists on disk before it is attached.
async function ensureUploadsOnDisk(values) {
  for (const raw of values) {
    const val = String(raw || '').trim();
    if (!val) continue;
    let pathname = '';
    if (val.startsWith('/uploads/')) pathname = val;
    else if (/^https?:\/\//i.test(val)) { try { pathname = new URL(val).pathname; } catch { /* ignore */ } }
    if (!pathname.startsWith('/uploads/')) continue;
    let name;
    try { name = path.basename(decodeURIComponent(pathname)); } catch { name = path.basename(pathname); }
    await restoreUploadToDisk(name);
  }
}

const upload = multer({
  storage,
  limits: { fileSize: 8 * 1024 * 1024 },
  fileFilter: (_req, file, callback) => {
    const allowed = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
    if (!allowed.has(file.mimetype)) {
      return callback(new Error('Upload PNG, JPEG, WEBP, or GIF files only.'));
    }
    callback(null, true);
  }
});

// Static assets (supports both /... and /dashboard/... paths)
app.use('/uploads', express.static(uploadFolder, { fallthrough: true, maxAge: '1d' }));
app.get('/uploads/:name', async (req, res) => {
  try {
    const name = path.basename(String(req.params.name || ''));
    const doc = await UploadedFile.findOne({ name });
    if (!doc) return res.status(404).send('Not found');
    restoreUploadToDisk(name).catch(() => {});
    res.set('Content-Type', doc.mime || 'application/octet-stream');
    res.set('Cache-Control', 'public, max-age=86400');
    res.send(doc.data);
  } catch (e) {
    res.status(500).send('Could not load file.');
  }
});
app.use('/images', express.static(path.join(dashboardFolder, 'images')));
app.use('/js', express.static(path.join(dashboardFolder, 'js')));
app.use('/html', express.static(path.join(dashboardFolder, 'html')));
app.use('/dashboard', express.static(dashboardFolder));

// Page routes
app.get('/', (_req, res) => {
  res.sendFile(path.join(dashboardFolder, 'html', 'index.html'));
});

for (const route of ['/dashboard', '/dashboard.html', '/html/dashboard.html', '/dashboard/html/dashboard.html']) {
  app.get(route, (_req, res) => {
    const file = path.join(dashboardFolder, 'html', 'dashboard.html');
    res.sendFile(file, err => {
      if (err) res.sendFile(path.join(dashboardFolder, 'html', 'guild-dashboard.html'));
    });
  });
}

for (const route of ['/server.html', '/html/server.html', '/dashboard/html/server.html']) {
  app.get(route, (_req, res) => {
    res.sendFile(path.join(dashboardFolder, 'html', 'server.html'));
  });
}

// Public bot stats used by index.html & dashboard
app.get('/api/stats', (_req, res) => {
  if (!client.isReady()) {
    return res.json({ online: false, servers: null, members: null, approximate: true });
  }
  let members = 0;
  for (const guild of client.guilds.cache.values()) {
    members += guild.memberCount || 0;
  }
  res.json({
    online: true,
    servers: client.guilds.cache.size,
    members,
    approximate: true
  });
});

app.get('/api/me', (req, res) => {
  res.json({ user: req.session?.user || null });
});

app.get('/api/public-servers', async (_req, res) => {
  if (!client.isReady()) return res.json({ servers: [] });
  const sixHoursAgo = Date.now() - 6 * 60 * 60 * 1000;
  const docs = await GuildSettings.find({ 'communityBoost.lastBoostAt': { $gte: sixHoursAgo } }).lean().catch(() => []);
  const boostedMap = new Map(docs.map(d => [d.guildId, d.communityBoost]));

  const servers = [...client.guilds.cache.values()]
    .filter(g => (g.memberCount || 0) >= 100 && boostedMap.has(g.id))
    .sort((a, b) => {
      const aExp = boostedMap.get(a.id)?.expiresAt || 0;
      const bExp = boostedMap.get(b.id)?.expiresAt || 0;
      const aActive = aExp > Date.now() ? 1 : 0;
      const bActive = bExp > Date.now() ? 1 : 0;
      if (aActive !== bActive) return bActive - aActive;
      return (b.memberCount || 0) - (a.memberCount || 0);
    })
    .map(g => ({
      id: g.id,
      name: g.name,
      description: g.description || '',
      memberCount: g.memberCount || 0,
      icon: g.icon ? `https://cdn.discordapp.com/icons/${g.id}/${g.icon}.png?size=128` : null,
      banner: g.banner ? `https://cdn.discordapp.com/banners/${g.id}/${g.banner}.png?size=512` : null,
      inviteUrl: g.vanityURLCode ? `https://discord.gg/${g.vanityURLCode}` : `/api/public-servers/${g.id}/join`
    }));
  res.json({ servers });
});

app.get('/api/public-servers/:guildId/join', async (req, res) => {
  const guild = client.isReady() ? client.guilds.cache.get(req.params.guildId) : null;
  if (!guild) return res.status(404).send('Server not found.');
  if (guild.vanityURLCode) return res.redirect(`https://discord.gg/${guild.vanityURLCode}`);
  try {
    const me = guild.members.me || await guild.members.fetchMe().catch(() => null);
    const ch = guild.systemChannel || guild.channels.cache.find(c =>
      c.isTextBased() && c.type !== ChannelType.GuildCategory &&
      c.permissionsFor(me || client.user)?.has(PermissionsBitField.Flags.CreateInstantInvite)
    );
    if (!ch) return res.status(403).send('No invite available for this server.');
    const inv = await ch.createInvite({ maxAge: 86400, unique: false });
    return res.redirect(inv.url);
  } catch {
    return res.status(500).send('Could not create invite for this server.');
  }
});

// Begin OAuth login.
app.get('/auth/discord', (req, res) => {
  if (req.session?.user && req.query.switch !== '1') {
    return res.redirect('/html/dashboard.html');
  }
  const state = crypto.randomBytes(24).toString('hex');
  req.session.oauthState = state;
  req.session.oauthNext = req.query.next === 'dashboard' ? '/html/dashboard.html' : '/html/dashboard.html';

  const url = new URL('https://discord.com/oauth2/authorize');
  url.searchParams.set('client_id', process.env.DISCORD_CLIENT_ID);
  url.searchParams.set('redirect_uri', process.env.DISCORD_REDIRECT_URI);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', 'identify guilds');
  url.searchParams.set('state', state);
  if (req.query.auto === '1') {
    url.searchParams.set('prompt', 'none');
  }

  req.session.save(() => res.redirect(url.toString()));
});

// OAuth callback.
app.get('/auth/callback', async (req, res) => {
  const { code, state, error } = req.query;

  // Returning from the "Add Jenny" invite started in Setup Your Server -> go back to that setup screen.
  const inv = req.session.botInvite;
  if (inv && state && state === inv.state) {
    delete req.session.botInvite;
    const back = (inv.returnTo === 'nukeguard' || inv.returnTo === 'antiraid')
      ? `/html/server.html?guild_id=${encodeURIComponent(inv.source)}#${inv.returnTo}`
      : `/html/server.html?guild_id=${encodeURIComponent(inv.source)}&setupTarget=${encodeURIComponent(inv.target)}${error ? '&setupInvite=cancelled' : ''}#setup`;
    return req.session.save(() => res.redirect(back));
  }

  if (error === 'interaction_required' || error === 'login_required' || error === 'consent_required') {
    return res.redirect('/auth/discord');
  }

  if (error || !code) {
    return res.redirect('/dashboard/index.html?auth_error=cancelled');
  }

  if (!state || state !== req.session.oauthState) {
    return res.redirect('/dashboard/index.html?auth_error=state_mismatch');
  }

  const nextUrl = req.session.oauthNext || '/html/dashboard.html';
  delete req.session.oauthState;
  delete req.session.oauthNext;

  try {
    const tokenResponse = await fetch('https://discord.com/api/v10/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: process.env.DISCORD_CLIENT_ID,
        client_secret: process.env.DISCORD_CLIENT_SECRET,
        grant_type: 'authorization_code',
        code: String(code),
        redirect_uri: process.env.DISCORD_REDIRECT_URI
      })
    });

    const tokenData = await tokenResponse.json().catch(() => ({}));
    if (!tokenResponse.ok) {
      const retryAfter = tokenResponse.headers.get('retry-after');
      console.error('Discord token exchange failed:', tokenResponse.status, retryAfter ? `Retry-After=${retryAfter}` : '', tokenData);
      if (tokenResponse.status === 429 || tokenData?.code === 0) {
        return res.redirect('/dashboard/index.html?auth_error=rate_limited');
      }
      return res.redirect('/dashboard/index.html?auth_error=token_failed');
    }

    const userResponse = await fetch('https://discord.com/api/v10/users/@me', {
      headers: { Authorization: `Bearer ${tokenData.access_token}` }
    });
    const guildResponse = await fetch('https://discord.com/api/v10/users/@me/guilds', {
      headers: { Authorization: `Bearer ${tokenData.access_token}` }
    });

    if (!userResponse.ok || !guildResponse.ok) {
      return res.status(401).send('Could not load your Discord account.');
    }

    const user = await userResponse.json();
    const guilds = await guildResponse.json();
    const servers = guilds.filter(isManageableGuild).map(guild => ({
      id: guild.id,
      name: guild.name,
      icon: guild.icon,
      botInGuild: client.isReady() ? client.guilds.cache.has(guild.id) : false
    }));

    req.session.user = {
      id: user.id,
      username: user.username,
      globalName: user.global_name || user.username,
      avatar: user.avatar
        ? `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png`
        : null
    };
    req.session.servers = servers;

    req.session.save(saveError => {
      if (saveError) {
        console.error('Session save failed:', saveError);
        return res.status(500).send('Could not save your login session.');
      }
      res.redirect(nextUrl);
    });
  } catch (error) {
    console.error('Discord OAuth callback failed:', error);
    res.status(500).send('Sign-in failed.');
  }
});

app.get('/auth/logout', (req, res, next) => {
  const isSwitch = req.query.switch === '1';
  req.session.destroy(error => {
    if (error) return next(error);
    res.clearCookie('connect.sid');
    res.redirect(isSwitch ? '/auth/discord?next=dashboard' : '/');
  });
});

app.get('/api/dashboard', requireLogin, (req, res) => {
  const servers = (req.session.servers || []).map(server => {
    const guild = client.isReady() ? client.guilds.cache.get(server.id) : null;
    return {
      ...server,
      botInGuild: Boolean(guild),
      memberCount: guild?.memberCount ?? null,
      inviteUrl: getBotInviteUrl(server.id)
    };
  }).sort((a, b) => {
    if (a.botInGuild !== b.botInGuild) return a.botInGuild ? -1 : 1;
    const diff = (b.memberCount || 0) - (a.memberCount || 0);
    if (diff !== 0) return diff;
    return String(a.name || '').localeCompare(String(b.name || ''));
  });
  res.set('Cache-Control', 'no-store');
  res.json({ user: req.session.user, servers });
});

app.get('/api/dashboard/server/:guildId', requireLogin, requireGuildAccess, (req, res) => {
  res.json({
    server: {
      id: req.guild.id,
      name: req.guild.name,
      icon: req.guild.icon
    }
  });
});

// List channels grouped by Discord categories.
app.get('/api/guilds/:guildId/channels', requireLogin, requireGuildAccess, async (req, res) => {
  try {
    const [channels, me] = await Promise.all([
      req.guild.channels.fetch(),
      req.guild.members.me ? Promise.resolve(req.guild.members.me) : req.guild.members.fetchMe().catch(() => null)
    ]);
    const botPrincipal = me || client.user;
    const categories = new Map();

    for (const ch of channels.values()) {
      if (ch && ch.type === ChannelType.GuildCategory) {
        categories.set(ch.id, { id: ch.id, name: ch.name, position: ch.rawPosition ?? 0 });
      }
    }

    const usable = [];
    for (const channel of channels.values()) {
      const perms = channel?.isTextBased() && channel.isSendable() && channel.type !== ChannelType.GuildCategory
        ? channel.permissionsFor(botPrincipal)
        : null;
      if (
        perms?.has(PermissionsBitField.Flags.ViewChannel) &&
        perms?.has(PermissionsBitField.Flags.SendMessages)
      ) {
        const parent = channel.parentId ? categories.get(channel.parentId) : null;
        usable.push({
          id: channel.id,
          name: channel.name,
          parentId: channel.parentId || null,
          parentName: parent?.name || 'Uncategorized',
          parentPosition: parent?.position ?? -1,
          position: channel.rawPosition ?? 0
        });
      }
    }

    usable.sort((a, b) =>
      a.parentPosition - b.parentPosition || a.position - b.position || a.name.localeCompare(b.name)
    );

    res.set('Cache-Control', 'no-store');
    res.json({ channels: usable });
  } catch (error) {
    console.error('Channel list failed:', error);
    res.status(500).json({ error: 'Could not load server channels.' });
  }
});

// List roles for Role Assignment messages.
app.get('/api/guilds/:guildId/roles', requireLogin, requireGuildAccess, async (req, res) => {
  try {
    const roles = await req.guild.roles.fetch();
    const me = req.guild.members.me || await req.guild.members.fetchMe().catch(() => null);
    const botTop = me ? me.roles.highest.position : -1;
    const canManageRoles = Boolean(me && me.permissions.has(PermissionsBitField.Flags.ManageRoles));
    // Same order as Discord: highest role first. botCanAssign is false for roles at/above the bot's top role.
    const list = roles
      .filter(role => role.id !== req.guild.id && !role.managed)
      .map(role => ({ id: role.id, name: role.name, color: role.hexColor, position: role.position, botCanAssign: canManageRoles && role.position < botTop }))
      .sort((a, b) => b.position - a.position);

    res.set('Cache-Control', 'no-store');
    res.json({ roles: list });
  } catch (error) {
    console.error('Role list failed:', error);
    res.status(500).json({ error: 'Could not load server roles.' });
  }
});

app.get('/api/guilds/:guildId/member-stats', requireLogin, requireGuildAccess, (req, res) => {
  const { getMemberStats } = require('./dataStore');
  res.json({ memberStats: getMemberStats(req.params.guildId) });
});

app.get('/api/guilds/:guildId/settings', requireLogin, requireGuildAccess, async (req, res) => {
  try {
    const settings = await fetchSettings(req.params.guildId);
    const freshGuild = client.isReady()
      ? await client.guilds.fetch({ guild: req.params.guildId, force: true }).catch(() => null)
      : null;
    const g = freshGuild || req.guild;
    const { getMemberStats } = require('./dataStore');
    const uid = String(req.session?.user?.id || req.session?.user?.userId || '').trim();
    const accessDoc = await fetchEditBotGuildDoc(req.params.guildId, uid);
    const bl = resolveBlacklistAccess(accessDoc, uid);
    if (bl.dashboardBlacklisted) {
      const blInfo = bl.userDashboardBlacklist || bl.guildDashboardBlacklist || {};
      console.log('[EditBotAccess] DASHBOARD BLACKLISTED', {
        sessionUserId: uid,
        guildId: req.params.guildId,
        reason: blInfo.reason,
        when: blInfo.when
      });
      return res.status(403).json({
        blacklisted: true,
        scope: 'dashboard',
        reason: blInfo.reason || 'You have been blacklisted from the dashboard.',
        when: blInfo.when || null,
        supportInviteUrl: blInfo.supportInviteUrl || process.env.SUPPORT_SERVER_URL || 'https://discord.gg/support'
      });
    }
    const { canEditBot, isEditBotBlacklisted } = resolveEditBotAccess(accessDoc, uid);
    console.log('[EditBotAccess]', {
      sessionUserId: uid,
      guildId: req.params.guildId,
      matchedCollection: accessDoc._matchedCollection || accessDoc._matchedGlobalCollection || 'guildsettings',
      hasDoc: Boolean(accessDoc && Object.keys(accessDoc).length > 0),
      edit_bot: accessDoc.edit_bot,
      editBot: accessDoc.editBot,
      enabled: accessDoc.enabled,
      featuresEditBot: accessDoc.features?.edit_bot,
      accessEditBot: accessDoc.access?.edit_bot,
      permissionsEditBot: accessDoc.permissions?.edit_bot,
      editBotAllowedUsers: accessDoc.editBotAllowedUsers,
      editBotBlacklist: accessDoc.editBotBlacklist,
      canEditBot,
      isBlacklisted: isEditBotBlacklisted,
      dashboardBlacklist: bl.userDashboardBlacklist || bl.guildDashboardBlacklist || null,
      moduleBlacklists: bl.moduleBlacklists || {}
    });
    res.set('Cache-Control', 'no-store');
    res.json({
      user: req.session.user,
      canEditBot,
      isEditBotBlacklisted,
      dashboardBlacklist: bl.userDashboardBlacklist || bl.guildDashboardBlacklist || null,
      moduleBlacklists: bl.moduleBlacklists || {},
      memberStats: getMemberStats(req.params.guildId),
      guild: {
        id: g.id,
        name: g.name,
        icon: g.icon
          ? `https://cdn.discordapp.com/icons/${g.id}/${g.icon}.png?size=256`
          : null,
        banner: g.banner
          ? `https://cdn.discordapp.com/banners/${g.id}/${g.banner}.png?size=1024`
          : null,
        memberCount: g.memberCount ?? null,
        onlineCount: g.members.cache.filter(m => m.presence?.status && m.presence.status !== 'offline').size || null,
        createdAt: g.createdAt ? g.createdAt.toISOString() : null
      },
      settings
    });
  } catch (error) {
    console.error('Settings read failed:', error);
    res.status(500).json({ error: 'Could not read server settings.' });
  }
});

function syncSavedSettings(guildId, saved) {
    try {
      const { updateGuildData } = require('./dataStore');
      updateGuildData(guildId, {
        ...saved,
        welcome: {
          enabled: saved.welcomeEnabled === true,
          channel_id: String(saved.welcomeChannelId || ''),
          message_mode: saved.welcomeMessageMode || 'embed',
          visual_mode: saved.welcomeVisualMode || 'banner',
          theme_color: saved.welcomeTheme || 'Cyan',
          embed_title: saved.welcomeEmbed?.title || '',
          embed_description: saved.welcomeEmbed?.description || saved.welcomeMessage || '',
          text_message: saved.welcomeMessage || '',
          banner_url: saved.welcomeMediaUrl || ''
        }
      });
    } catch (djErr) {
      console.warn('data.json sync skipped:', djErr.message);
    }

    if (saved?.aiJenny) {
      try {
        const cfgDir = path.join(__dirname, '..', 'jenny_configs');
        fsSync.mkdirSync(cfgDir, { recursive: true });
        const cfgPath = path.join(cfgDir, `${guildId}.json`);
        let existingPy = {};
        if (fsSync.existsSync(cfgPath)) {
          existingPy = JSON.parse(fsSync.readFileSync(cfgPath, 'utf8'));
        }
        const ai = saved.aiJenny;
        const modeMap = { mention: 'mention_only', channels: 'selected_channel', both: 'both' };
        const updatedPy = {
          ...existingPy,
          ai_enabled: ai.enabled !== false,
          auto_reply_enabled: Boolean(ai.autoReplyEnabled),
          reply_mode: modeMap[ai.replyMode] || 'mention_only',
          auto_reply_channels: (ai.autoReplyChannelIds || []).map(id => Number(id)).filter(Boolean),
          excluded_channels: (ai.excludedChannelIds || []).map(id => Number(id)).filter(Boolean),
          memory_enabled: Boolean(ai.memoryEnabled),
          personality: ai.personality || existingPy.personality || 'friendly and helpful'
        };
        fsSync.writeFileSync(cfgPath, JSON.stringify(updatedPy, null, 2), 'utf8');
      } catch (syncErr) {
        console.warn('AI Jenny config file sync skipped:', syncErr.message);
      }
    }
}

app.put('/api/guilds/:guildId/settings', requireLogin, requireGuildAccess, async (req, res) => {
  const validation = validateSettings(req.body);
  if (validation.error) {
    return res.status(400).json({ error: validation.error });
  }

  const channelsToCheck = new Set();
  if (validation.value.welcomeChannelId) channelsToCheck.add(validation.value.welcomeChannelId);
  if (validation.value.logChannelId) channelsToCheck.add(validation.value.logChannelId);

  for (const eventKey of ['join', 'leave', 'boost', 'role']) {
    const ev = validation.value.welcomeEvents[eventKey];
    for (const msg of ev.messages) {
      if (msg.destination === 'server' && msg.channelId) channelsToCheck.add(msg.channelId);
    }
    for (const grp of ev.groups) {
      for (const msg of grp.messages) {
        if (msg.destination === 'server' && msg.channelId) channelsToCheck.add(msg.channelId);
      }
    }
  }

  for (const channelId of channelsToCheck) {
    const channel = await req.guild.channels.fetch(channelId).catch(() => null);
    if (!channel || !channel.isTextBased() || !channel.isSendable()) {
      return res.status(400).json({
        error: `Channel ${channelId} is not a usable text channel in this server.`
      });
    }
  }

  const editBotFields = ['botBio', 'botNickname', 'botAvatarUrl', 'editBot', 'botProfile', 'botStatus'];
  if (editBotFields.some(field => req.body[field] !== undefined)) {
    const uid = String(req.session?.user?.id || req.session?.user?.userId || '').trim();
    const guildDoc = await fetchEditBotGuildDoc(req.guild.id, uid);
    const bl = resolveBlacklistAccess(guildDoc, uid);
    const { canEditBot } = resolveEditBotAccess(guildDoc, uid);
    if (!canEditBot || bl.moduleBlacklisted('edit-bot')) {
      const modBl = bl.moduleBlacklists['edit-bot'];
      return res.status(403).json({
        blacklisted: true,
        scope: 'edit-bot',
        reason: modBl?.reason || 'Edit-Bot access denied',
        when: modBl?.when || null,
        supportInviteUrl: modBl?.supportInviteUrl || process.env.SUPPORT_SERVER_URL || 'https://discord.gg/support'
      });
    }
  }

  // Per-module blacklist: settings that belong to a module this user is blacklisted from are ignored
  // (the stored values are kept), so the user can still save the modules they are allowed to use.
  const moduleWriteMap = {
    welcomer: ['welcomeEnabled', 'welcomeChannelId', 'welcomeMessage', 'welcomeMessageMode', 'welcomeVisualMode', 'welcomeColor', 'welcomeTheme', 'welcomeBannerText', 'welcomeMediaUrl', 'welcomeEvents'],
    'anti-raid': ['antiRaid'],
    'embed-builder': ['welcomeEmbed'],
    'auto-react': ['autoReactPanels'],
    'auto-role': ['autoRole'],
    moderation: ['moderationEnabled', 'automodLinksEnabled', 'messagesConfig'],
    logging: ['logChannelId', 'logging', 'inviteTracker'],
    'ai-jenny': ['aiJenny'],
    messages: ['messagesConfig']
  };
  const writeMods = Object.keys(moduleWriteMap).filter(mod =>
    moduleWriteMap[mod].some(field => req.body[field] !== undefined)
  );
  const blockedModules = [];
  if (writeMods.length > 0) {
    const uid = String(req.session?.user?.id || req.session?.user?.userId || '').trim();
    const guildDoc = await fetchEditBotGuildDoc(String(req.guild.id), uid);
    const bl = resolveBlacklistAccess(guildDoc, uid);
    for (const mod of writeMods) {
      if (!bl.moduleBlacklisted(mod)) continue;
      blockedModules.push(mod);
      for (const field of moduleWriteMap[mod]) delete validation.value[field];
    }
    if (blockedModules.length > 0) {
      console.log(`[Blacklist] Ignored changes to blocked modules for user ${uid}: ${blockedModules.join(', ')}`);
    }
  }

  try {
    const existing = await GuildSettings.findOne({ guildId: req.guild.id }).lean();
    const setPayload = {
      ...validation.value,
      guildId: req.guild.id,
      updatedAt: new Date()
    };


    if (validation.value.autoRole) {
      setPayload.autoRole = sanitizeAutoRoleConfig(validation.value.autoRole, existing?.autoRole || {});
    } else {
      delete setPayload.autoRole;
    }

    if (validation.value.logging) {
      const history = Array.isArray(existing?.loggingHistory) ? [...existing.loggingHistory] : [];
      history.unshift({
        at: new Date().toISOString(),
        user: req.session.user?.username || 'Admin',
        summary: `Updated logging (${validation.value.logging.enabled ? 'ON' : 'OFF'})`
      });
      setPayload.loggingHistory = history.slice(0, 50);
    } else {
      delete setPayload.logging;
    }

    const saved = await GuildSettings.findOneAndUpdate(
      { guildId: req.guild.id },
      { $set: setPayload },
      { upsert: true, new: true, runValidators: true }
    ).lean();

    syncSavedSettings(req.guild.id, saved);

    res.json({ success: true, settings: saved, blockedModules: typeof blockedModules !== 'undefined' ? blockedModules : [] });
  } catch (error) {
    console.error('Settings save failed:', error);
    res.status(500).json({ error: 'Could not save server settings.' });
  }
});

app.post('/api/guilds/:guildId/autorole/verify', requireLogin, requireGuildAccess, requireModuleAccess('auto-role'), async (req, res) => {
  try {
    const settings = await fetchSettings(req.guild.id);
    const vf = settings.autoRole?.verification;
    if (!vf?.enabled || !vf?.roleId) {
      return res.status(400).json({ error: 'Verification role is not enabled or configured.' });
    }
    const member = await req.guild.members.fetch(req.session.user.id).catch(() => null);
    if (!member) {
      return res.status(404).json({ error: 'You are not a member of this server.' });
    }
    const result = checkMemberEligibility(member, vf);
    if (result.eligible === true) {
      await safeAssignRole(req.guild, member, vf.roleId);
    }
    res.json(result);
  } catch (error) {
    console.error('AutoRole verify failed:', error);
    res.status(500).json({ error: 'Could not check eligibility.' });
  }
});

app.post(
  '/api/guilds/:guildId/welcome-media',
  requireLogin,
  requireGuildAccess,
  (req, res, next) => upload.single('media')(req, res, error => {
    if (error) return res.status(400).json({ error: error.message });
    next();
  }),
  (req, res) => {
    if (!req.file) {
      return res.status(400).json({ error: 'Choose a media file first.' });
    }
    const baseUrl = process.env.PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`;
    res.json({
      mediaUrl: `${baseUrl}/uploads/${encodeURIComponent(req.file.filename)}`
    });
  }
);

// Preview/test either a passed message item (live before saving) or saved settings.
app.post('/api/guilds/:guildId/welcome/test', requireLogin, requireGuildAccess, requireModuleAccess('welcomer'), async (req, res) => {
  try {
    const settings = await fetchSettings(req.guild.id);
    const realMember = await req.guild.members.fetch(req.session.user.id).catch(() => null);
    const fakeMember = realMember || {
      id: req.session.user.id,
      user: { username: req.session.user.username },
      guild: req.guild
    };

    if (req.body.item) {
      const item = sanitizeMessageItem(req.body.item);
      if (item.destination === 'dm') {
        const user = await client.users.fetch(req.session.user.id).catch(() => null);
        if (!user) return res.status(400).json({ error: 'Could not open your DM.' });
        await sendItemPayload(user, item, fakeMember, { roleName: '@Member', action: 'added' });
        return res.json({ success: true });
      }
      const targetId = item.channelId || settings.welcomeChannelId;
      if (!ID_PATTERN.test(targetId)) {
        return res.status(400).json({ error: 'Select a channel first.' });
      }
      const channel = await req.guild.channels.fetch(targetId).catch(() => null);
      if (!channel?.isTextBased() || !channel.isSendable()) {
        return res.status(400).json({ error: 'Selected channel is unavailable.' });
      }
      await sendItemPayload(channel, item, fakeMember, { roleName: '@Member', action: 'added' });
      return res.json({ success: true });
    }

    const channelId = String(req.body.channelId || settings.welcomeChannelId);
    if (!ID_PATTERN.test(channelId)) {
      return res.status(400).json({ error: 'Select a welcome channel first.' });
    }
    const channel = await req.guild.channels.fetch(channelId).catch(() => null);
    if (!channel?.isTextBased() || !channel.isSendable()) {
      return res.status(400).json({ error: 'Welcome channel is unavailable.' });
    }

    await dispatchEventMessages(req.guild, fakeMember, 'join', { ...settings, welcomeEnabled: true });
    res.json({ success: true });
  } catch (error) {
    console.error('Welcome test failed:', error);
    res.status(500).json({ error: 'Could not send test welcome.' });
  }
});

app.post('/api/guilds/:guildId/embed/send', requireLogin, requireGuildAccess, requireModuleAccess('embed-builder'), async (req, res) => {
  try {
    const raw = req.body.embed || {};
    const baseColor = HEX_COLOR_PATTERN.test(String(raw.color || '')) ? raw.color : '#5865f2';
    const MAX_IMAGES = 40;
    const MAX_TOTAL_BYTES = 50 * 1024 * 1024;
    // 'above' = images are sent as pictures before the embed (above its title); 'below' = inside the embed, under the description.
    const imagePosition = raw.imagePosition === 'above' ? 'above' : 'below';

    // ---- Normal message text (outside the embed) ----
    const content = typeof req.body.content === 'string' ? req.body.content.trim().slice(0, 2000) : '';

    // ---- Images: main image first, then gallery images ----
    const rawImages = [raw.imageUrl, ...(Array.isArray(raw.images) ? raw.images : [])]
      .map(v => String(v || '').trim())
      .filter(Boolean)
      .slice(0, MAX_IMAGES);

    await ensureUploadsOnDisk(rawImages);

    // If the dashboard has a real public address, Discord loads uploads from there.
    // On localhost, uploads are attached straight from disk instead.
    let publicBase = '';
    try {
      const u = new URL(process.env.PUBLIC_BASE_URL || '');
      if (!['localhost', '127.0.0.1', '::1'].includes(u.hostname)) publicBase = u.origin;
    } catch { /* no public base */ }

    // items: { ref: url or attachment://name, file?: { attachment, name } }
    const items = [];
    const aboveFiles = []; // { attachment: path | Buffer, name, size }
    let totalBytes = 0;
    for (const [idx, src] of rawImages.entries()) {
      const localFile = toLocalUploadPath(src);
      if (imagePosition === 'above') {
        const safeName = n => `img-${idx + 1}-${String(n).replace(/[^A-Za-z0-9._-]/g, '_')}`;
        if (localFile) {
          let size = 0;
          try { size = fsSync.statSync(localFile).size; } catch { /* ignore */ }
          totalBytes += size;
          if (totalBytes > MAX_TOTAL_BYTES) {
            return res.status(400).json({ error: 'Uploaded images are over the 50 MB total limit.' });
          }
          aboveFiles.push({ attachment: localFile, name: safeName(path.basename(localFile)), size });
          continue;
        }
        const remote = normalizeUrl(src);
        if (remote && !remote.startsWith('/uploads/')) {
          const fetched = await fetchRemoteImage(remote);
          if (fetched) aboveFiles.push({ attachment: fetched.attachment, name: safeName(fetched.name), size: fetched.attachment.length });
          else items.push({ ref: remote }); // could not download: Discord shows it inside the embed instead
        }
        continue;
      }
      if (localFile) {
        try { totalBytes += fsSync.statSync(localFile).size; } catch { /* ignore */ }
        if (totalBytes > MAX_TOTAL_BYTES) {
          return res.status(400).json({ error: 'Uploaded images are over the 50 MB total limit.' });
        }
        if (publicBase) {
          items.push({ ref: `${publicBase}/uploads/${encodeURIComponent(path.basename(localFile))}` });
        } else {
          const name = `img-${idx + 1}-${path.basename(localFile).replace(/[^A-Za-z0-9._-]/g, '_')}`;
          items.push({ ref: `attachment://${name}`, file: { attachment: localFile, name } });
        }
        continue;
      }
      const url = normalizeUrl(src);
      if (url && !url.startsWith('/uploads/')) items.push({ ref: url });
    }

    // ---- Main embed ----
    const embed = new EmbedBuilder().setColor(baseColor);
    if (raw.title) embed.setTitle(String(raw.title).slice(0, 256));
    if (raw.description) embed.setDescription(String(raw.description).slice(0, 4000));

    const thumbnailUrl = normalizeUrl(raw.thumbnailUrl);
    if (thumbnailUrl) embed.setThumbnail(thumbnailUrl);

    if (raw.authorName) {
      const authorIconUrl = normalizeUrl(raw.authorIconUrl);
      embed.setAuthor({
        name: String(raw.authorName).slice(0, 256),
        ...(authorIconUrl ? { iconURL: authorIconUrl } : {})
      });
    }

    if (raw.footerText) {
      const footerIconUrl = normalizeUrl(raw.footerIconUrl);
      embed.setFooter({
        text: String(raw.footerText).slice(0, 2048),
        ...(footerIconUrl ? { iconURL: footerIconUrl } : {})
      });
    }

    if (Array.isArray(raw.fields)) {
      const fields = raw.fields.slice(0, 25)
        .filter(field => field?.name && field?.value)
        .map(field => ({
          name: String(field.name).slice(0, 256),
          value: String(field.value).slice(0, 1024),
          inline: field.inline === true
        }));
      if (fields.length) embed.addFields(fields);
    }

    const embedIsEmpty = !raw.title && !raw.description && !raw.authorName && !raw.footerText &&
      !thumbnailUrl && !items.length && !aboveFiles.length && !(embed.data.fields || []).length;
    if (embedIsEmpty && !content) {
      return res.status(400).json({ error: 'Add some message text, an embed, or an image first.' });
    }

    // ---- Build messages. Discord shows 4 pictures per grid, so every further
    //      group of 4 goes out as its own message right after the first. ----
    const groupUrl = publicBase || 'https://discord.com';
    const chunks = [];
    for (let i = 0; i < items.length; i += 4) chunks.push(items.slice(i, i + 4));
    if (!chunks.length) chunks.push([]);

    const messages = chunks.map((chunk, ci) => {
      const embeds = [];
      const files = chunk.map(it => it.file).filter(Boolean);
      if (ci === 0) {
        if (chunk[0]) embed.setImage(chunk[0].ref);
        if (chunk.length > 1) embed.setURL(groupUrl);
        if (!embedIsEmpty) embeds.push(embed);
        chunk.slice(1).forEach(it => embeds.push(new EmbedBuilder().setColor(baseColor).setURL(groupUrl).setImage(it.ref)));
        return { content, embeds, files };
      }
      chunk.forEach((it, i) => {
        const e = new EmbedBuilder().setColor(baseColor).setImage(it.ref);
        if (chunk.length > 1) e.setURL(groupUrl);
        embeds.push(e);
      });
      return { content: '', embeds, files };
    });

    // 'Above' pictures: attached to the first message (up to 10 per message), shown under the text and above the embed.
    if (aboveFiles.length) {
      const groups = [];
      let cur = [];
      let curBytes = 0;
      for (const f of aboveFiles) {
        if (cur.length && (cur.length >= 10 || curBytes + f.size > 8 * 1024 * 1024)) { groups.push(cur); cur = []; curBytes = 0; }
        cur.push({ attachment: f.attachment, name: f.name });
        curBytes += f.size;
      }
      if (cur.length) groups.push(cur);
      messages[0].files = [...messages[0].files, ...groups[0]];
      const extra = groups.slice(1).map(files => ({ content: '', embeds: [], files }));
      messages.splice(1, 0, ...extra);
    }

    // @everyone / @here / roles / users in the normal message text really ping.
    const allowedMentions = { parse: ['everyone', 'roles', 'users'] };

    const webhookUrl = String(req.body.webhookUrl || '').trim();
    if (webhookUrl) {
      let parsed;
      try {
        parsed = new URL(webhookUrl);
      } catch {
        return res.status(400).json({ error: 'Enter a valid Discord Webhook URL.' });
      }
      const isDiscordWebhook =
        parsed.protocol === 'https:' &&
        ['discord.com', 'discordapp.com'].includes(parsed.hostname) &&
        /^\/api\/webhooks\/\d{17,20}\/[A-Za-z0-9._-]+$/.test(parsed.pathname);
      if (!isDiscordWebhook) {
        return res.status(400).json({ error: 'Webhook URL must be an official Discord webhook URL.' });
      }

      for (const msg of messages) {
        const payloadJson = {
          ...(msg.content ? { content: msg.content } : {}),
          embeds: msg.embeds.map(e => e.toJSON()),
          allowed_mentions: allowedMentions
        };
        let fetchOptions;
        if (msg.files.length) {
          const form = new FormData();
          payloadJson.attachments = msg.files.map((f, i) => ({ id: i, filename: f.name }));
          form.append('payload_json', JSON.stringify(payloadJson));
          msg.files.forEach((f, i) => {
            form.append(`files[${i}]`, new Blob([Buffer.isBuffer(f.attachment) ? f.attachment : fsSync.readFileSync(f.attachment)]), f.name);
          });
          fetchOptions = { method: 'POST', body: form };
        } else {
          fetchOptions = {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payloadJson)
          };
        }
        const whRes = await fetch(parsed.toString(), fetchOptions);
        if (!whRes.ok) {
          const errText = await whRes.text().catch(() => '');
          return res.status(400).json({
            error: `Discord webhook rejected the embed (${whRes.status})${errText ? `: ${errText.slice(0, 140)}` : ''}`
          });
        }
      }
      return res.json({ success: true });
    }

    const channelId = String(req.body.channelId || '');
    if (!ID_PATTERN.test(channelId)) {
      return res.status(400).json({ error: 'Select a valid channel or enter a Webhook URL.' });
    }

    const channel = await req.guild.channels.fetch(channelId).catch(() => null);
    if (!channel?.isTextBased() || !channel.isSendable()) {
      return res.status(400).json({ error: 'Channel is unavailable.' });
    }

    const permissions = channel.permissionsFor(client.user);
    if (
      !permissions?.has(PermissionsBitField.Flags.SendMessages) ||
      !permissions?.has(PermissionsBitField.Flags.EmbedLinks)
    ) {
      return res.status(403).json({
        error: 'Jenny needs Send Messages and Embed Links permissions.'
      });
    }
    if (messages.some(m => m.files.length) && !permissions.has(PermissionsBitField.Flags.AttachFiles)) {
      return res.status(403).json({
        error: 'Jenny needs the Attach Files permission to send uploaded images.'
      });
    }

    for (const msg of messages) {
      await channel.send({
        ...(msg.content ? { content: msg.content } : {}),
        embeds: msg.embeds,
        ...(msg.files.length ? { files: msg.files } : {}),
        allowedMentions
      });
    }
    res.json({ success: true });
  } catch (error) {
    console.error('Embed send failed:', error);
    res.status(400).json({
      error: 'Could not send embed. Check the embed fields and permissions.'
    });
  }
});

app.get('/api/user-info', requireLogin, (req, res) => {
  res.json(req.session.user);
});

app.get('/invite', (_req, res) => {
  res.redirect(getBotInviteUrl());
});

registerSetupRoutes({
  app, client, mongoose, GuildSettings, PermissionsBitField,
  requireLogin, requireGuildAccess, ID_PATTERN,
  fetchSettings, validateSettings, fetchEditBotGuildDoc, resolveBlacklistAccess,
  syncSavedSettings
});

// Lightweight check the dashboard calls every ~20s: confirms the user still has access
// (requireGuildAccess does that) and tells the page if Jenny lost permissions she needs.
app.get('/api/guilds/:guildId/access-check', requireLogin, requireGuildAccess, (req, res) => {
  const missing = botProblems(req.guild);
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true, bot: { ok: missing.length === 0, missing } });
});

// ---- Member lookup for the "Trusted Users" picker (type a name OR paste an ID) ----
const memberLookupLog = new Map();   // userId -> recent request timestamps (simple throttle)
function memberLookupAllowed(userId) {
  const now = Date.now();
  const recent = (memberLookupLog.get(userId) || []).filter(t => now - t < 60000);
  if (recent.length >= 40) { memberLookupLog.set(userId, recent); return false; }
  recent.push(now);
  memberLookupLog.set(userId, recent);
  return true;
}
const memberCard = (m, user) => ({
  id: (m?.id || user.id),
  name: m?.displayName || user.globalName || user.username,
  username: user.username,
  avatar: (m || user).displayAvatarURL({ extension: 'png', size: 64 }),
  bot: Boolean(user.bot),
  inServer: Boolean(m)
});

app.get('/api/guilds/:guildId/members/search', requireLogin, requireGuildAccess, async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 32);
  if (q.length < 2) return res.json({ members: [] });
  if (!memberLookupAllowed(String(req.session.user.id))) return res.status(429).json({ error: 'Slow down a little.' });
  try {
    const found = await req.guild.members.search({ query: q, limit: 8 });
    res.json({ members: [...found.values()].map(m => memberCard(m, m.user)) });
  } catch (err) {
    res.status(500).json({ error: 'Could not search members.' });
  }
});

app.post('/api/guilds/:guildId/members/resolve', requireLogin, requireGuildAccess, async (req, res) => {
  const ids = [...new Set((Array.isArray(req.body?.ids) ? req.body.ids : []).map(String).filter(id => ID_PATTERN.test(id)))].slice(0, 25);
  if (!ids.length) return res.json({ members: [] });
  if (!memberLookupAllowed(String(req.session.user.id))) return res.status(429).json({ error: 'Slow down a little.' });
  const out = await Promise.all(ids.map(async id => {
    const m = req.guild.members.cache.get(id) || await req.guild.members.fetch(id).catch(() => null);
    if (m) return memberCard(m, m.user);
    const u = await client.users.fetch(id).catch(() => null);
    return u ? memberCard(null, u) : { id, name: null, username: null, avatar: null, bot: false, inServer: false };
  }));
  res.json({ members: out });
});

registerNukeGuard({
  app, client, mongoose, requireLogin, requireGuildAccess, ID_PATTERN,
  fetchSettings, fetchEditBotGuildDoc, resolveBlacklistAccess,
  saveChannelRule: async (guildId, limit, seconds) => {
    const current = (await fetchSettings(guildId)).antiRaid || {};
    const rule = { ...(current.channels || {}), ...(current.mods?.channels || {}), limit, seconds };
    const saved = await GuildSettings.findOneAndUpdate(
      { guildId },
      { $set: { antiRaid: { ...current, channels: rule, mods: { ...(current.mods || {}), channels: rule } }, updatedAt: new Date() } },
      { upsert: true, new: true }
    ).lean();
    syncSavedSettings(guildId, saved);
  }
});

app.use((error, _req, res, _next) => {
  console.error('Unhandled server error:', error);
  if (res.headersSent) return;
  res.status(500).json({ error: 'Internal server error.' });
});

// Never let one failed Discord reply or stray promise crash the whole bot + dashboard.
client.on(Events.Error, err => console.error('[discord client error]', err?.message || err));
process.on('unhandledRejection', err => console.error('[unhandledRejection]', err?.message || err));

registerLoggingHandlers(client, fetchSettings);
registerAutoRoleHandlers(client, fetchSettings, saveAutoRoleState);
registerAutoReactHandlers(client, fetchSettings);

// Reaction-style Auto-React panels: react = get role, un-react = lose role
async function handlePanelReaction(reaction, user, adding) {
  try {
    if (user.bot) return;
    if (reaction.partial) reaction = await reaction.fetch().catch(() => null);
    if (!reaction) return;
    const msg = reaction.message.partial ? await reaction.message.fetch().catch(() => null) : reaction.message;
    const guild = msg?.guild;
    if (!guild) return;
    const settings = await fetchSettings(guild.id);
    const panel = (settings.autoReactPanels || []).find(p => p.messageId === msg.id && p.style === 'reactions');
    if (!panel) return;
    const key = emojiKey(reaction.emoji.id ? `<:${reaction.emoji.name}:${reaction.emoji.id}>` : reaction.emoji.name);
    const choice = panel.choices.find(c => emojiKey(c.emoji) === key);
    if (!choice) return;
    const member = await guild.members.fetch(user.id).catch(() => null);
    const botMember = guild.members.me || await guild.members.fetchMe().catch(() => null);
    if (!member || !botMember?.permissions.has(PermissionsBitField.Flags.ManageRoles)) return;
    const role = await guild.roles.fetch(choice.roleId).catch(() => null);
    if (!isSafeAssignableRole(role, botMember, null)) return;
    if (adding) {
      if (panel.requiredRoleId && !member.roles.cache.has(panel.requiredRoleId)) { await reaction.users.remove(user.id).catch(() => null); return; }
      const mine = panel.choices.map(c => c.roleId).filter(id => member.roles.cache.has(id));
      if (panel.pickRule === 'max' && mine.length >= panel.maxChoices && !mine.includes(role.id)) { await reaction.users.remove(user.id).catch(() => null); return; }
      if (panel.pickRule === 'single' && mine.length && !panel.permanent) {
        for (const id of mine) if (id !== role.id) await member.roles.remove(id).catch(() => null);
        for (const [, r] of msg.reactions.cache) {
          if (r.emoji.name === reaction.emoji.name && r.emoji.id === reaction.emoji.id) continue;
          await r.users.remove(user.id).catch(() => null);
        }
      } else if (panel.pickRule === 'single' && mine.length && !mine.includes(role.id)) { await reaction.users.remove(user.id).catch(() => null); return; }
      await member.roles.add(role).catch(() => null);
    } else if (!panel.permanent) {
      await member.roles.remove(role).catch(() => null);
    }
  } catch (err) {
    console.error('[autoreact] reaction handler failed:', err.message);
  }
}
client.on(Events.MessageReactionAdd, (r, u) => handlePanelReaction(r, u, true));
client.on(Events.MessageReactionRemove, (r, u) => handlePanelReaction(r, u, false));
registerAiJennyHandlers(client, fetchSettings);
registerAntiRaidHandlers(client, fetchSettings);

const lastStickyMsgIds = new Map(); // channelId -> messageId
const stickyTimers = new Map(); // channelId -> timeoutId

async function deletePreviousSticky(channel) {
  const prevId = lastStickyMsgIds.get(channel.id);
  if (!prevId) return;
  lastStickyMsgIds.delete(channel.id);
  const prev = await channel.messages.fetch(prevId).catch(() => null);
  if (prev) await prev.delete().catch(() => null);
}

async function sendStickyMessage(channel, sticky) {
  const rawImg = String(sticky.imageUrl || '').trim();
  await ensureUploadsOnDisk([rawImg]);
  let fileArg = '';
  if (rawImg.startsWith('/uploads/')) {
    const localPath = path.join(uploadFolder, path.basename(rawImg));
    if (fsSync.existsSync(localPath)) fileArg = localPath;
  } else if (rawImg) {
    fileArg = normalizeUrl(rawImg);
  }

  const stickerId = ID_PATTERN.test(String(sticky.stickerId || '').trim())
    ? String(sticky.stickerId).trim()
    : '';

  const text = String(sticky.content || '').trim();
  const payload = {
    ...(text ? { content: text.slice(0, 1900) } : {}),
    ...(fileArg ? { files: [fileArg] } : {}),
    ...(stickerId ? { stickers: [stickerId] } : {}),
    allowedMentions: sticky.pingMentions === true ? { parse: ['users', 'roles'] } : { parse: [] }
  };

  if (!payload.content && !payload.files && !payload.stickers) return;
  const sent = await channel.send(payload).catch(() => null);
  if (sent) lastStickyMsgIds.set(channel.id, sent.id);
}

client.on(Events.MessageCreate, async message => {
  if (!message.guild || message.author?.id === client.user?.id) return;
  const settings = await fetchSettings(message.guild.id).catch(() => null);
  const mc = settings?.messagesConfig;
  if (!mc) return;

  if (!message.author.bot) {
    const lower = (message.content || '').toLowerCase();
    for (const tr of mc.triggers || []) {
      // The dashboard saves { word, reply }; older data used { trigger, response }. Accept both.
      const word = String(tr.word ?? tr.trigger ?? '').trim();
      const replyText = String(tr.reply ?? tr.response ?? '');
      const imageRaw = String(tr.imageUrl || '').trim();
      if (!word || (!replyText && !imageRaw)) continue;
      if (Array.isArray(tr.channelIds) && tr.channelIds.length > 0 && !tr.channelIds.map(String).includes(message.channel.id)) {
        continue;
      }
      if (!lower.includes(word.toLowerCase())) continue;

      await ensureUploadsOnDisk([imageRaw]);
      let fileArg = '';
      if (imageRaw.startsWith('/uploads/')) {
        const localPath = path.join(uploadFolder, path.basename(imageRaw));
        if (fsSync.existsSync(localPath)) fileArg = localPath;
      } else if (imageRaw) {
        try {
          const u = new URL(imageRaw);
          if (u.pathname.startsWith('/uploads/')) {
            const localPath = path.join(uploadFolder, path.basename(decodeURIComponent(u.pathname)));
            fileArg = fsSync.existsSync(localPath) ? localPath : normalizeUrl(imageRaw);
          } else {
            fileArg = normalizeUrl(imageRaw);
          }
        } catch { fileArg = ''; }
      }
      const text = interpolate(replyText, message.member, { guildName: message.guild.name, memberCount: message.guild.memberCount })
        .replaceAll('{channel}', `<#${message.channel.id}>`)
        .slice(0, 1900);
      const msgPayload = {
        ...(text ? { content: text } : {}),
        ...(fileArg ? { files: [fileArg] } : {}),
        allowedMentions: tr.pingMentions === false ? { parse: [], users: [message.author.id] } : { parse: ['users', 'roles'] }
      };
      if (!msgPayload.content && !msgPayload.files) continue;
      const targetCh = tr.replyChannelId && String(tr.replyChannelId) !== message.channel.id
        ? message.guild.channels.cache.get(String(tr.replyChannelId))
        : null;
      try {
        if (targetCh && targetCh.isTextBased()) await targetCh.send(msgPayload);
        else await message.reply(msgPayload);
      } catch (err) {
        console.error(`[trigger] could not reply to "${word}" in ${message.channel.id}:`, err?.message || err);
      }
      break;
    }
  }

  const sticky = (mc.sticky || []).find(
    s => s.channelId === message.channel.id && (s.content || s.imageUrl || s.stickerId)
  );
  if (sticky) {
    if (message.author.bot && !sticky.includeBots) return;

    const existingTimer = stickyTimers.get(message.channel.id);
    if (existingTimer) clearTimeout(existingTimer);

    const behavior = sticky.detectionBehavior || 'immediate';
    const delayMs = behavior === 'delay' ? Math.max(0, Math.min(300, Number(sticky.delaySeconds) || 0)) * 1000 : 0;
    const convMs = Math.max(0, Math.min(300, Number(sticky.conversationDuration) || 0)) * 1000;
    const deleteBehavior = sticky.deleteBehavior || 'with_start';

    if (deleteBehavior === 'with_start') {
      await deletePreviousSticky(message.channel);
    }

    const totalWaitMs = deleteBehavior === 'after_end' ? Math.max(delayMs, convMs) : delayMs;
    if (totalWaitMs <= 0) {
      if (deleteBehavior !== 'with_start') await deletePreviousSticky(message.channel);
      await sendStickyMessage(message.channel, sticky);
    } else {
      const t = setTimeout(async () => {
        stickyTimers.delete(message.channel.id);
        await deletePreviousSticky(message.channel);
        await sendStickyMessage(message.channel, sticky);
      }, totalWaitMs);
      stickyTimers.set(message.channel.id, t);
    }
  }
});

app.get('/api/commands', async (_req, res) => {
  if (client.isReady() && client.application?.commands) {
    await client.application.commands.fetch().catch(() => null);
  }
  const cmds = client.isReady() && client.application?.commands?.cache?.size
    ? [...client.application.commands.cache.values()].map(c => ({
        name: `/${c.name}`,
        description: c.description || 'Discord slash command',
        global: true,
        isNew: ['ai-responder-config', 'jenny-memory-reset', 'autoreact'].includes(c.name)
      }))
    : [
        { name: '/help', description: 'Show Jenny commands and dashboard link', global: true, isNew: false },
        { name: '/autoreact', description: 'View Auto-React role panels', global: true, isNew: true },
        { name: '/about-bot', description: 'Show Jenny bio in this server', global: true, isNew: false },
        { name: '/ai-responder-config', description: 'View AI Jenny status', global: true, isNew: true },
        { name: '/jenny-memory-reset', description: 'Reset AI Jenny memory', global: true, isNew: true }
      ];
  res.json({ commands: [...cmds, { name: '<prefix>customcommands', description: 'Show the custom commands this server has built.', global: false, isNew: true }] });
});

// =====================================================================
// Custom commands (created in the dashboard: Commands > Custom Commands)
// =====================================================================
const CC_LIMIT = 50;
const CC_NAME = /^[a-z0-9_-]{1,32}$/;
const CC_ACTION_TYPES = ['send_message', 'send_channel_message', 'dm_user', 'add_roles', 'remove_roles', 'toggle_roles'];
const CC_PERMS = {
  Administrator: PermissionsBitField.Flags.Administrator,
  ManageGuild: PermissionsBitField.Flags.ManageGuild,
  ManageRoles: PermissionsBitField.Flags.ManageRoles,
  ManageChannels: PermissionsBitField.Flags.ManageChannels,
  ManageMessages: PermissionsBitField.Flags.ManageMessages,
  KickMembers: PermissionsBitField.Flags.KickMembers,
  BanMembers: PermissionsBitField.Flags.BanMembers,
  ModerateMembers: PermissionsBitField.Flags.ModerateMembers
};
const ccCache = new Map();
const ccCooldowns = new Map();

const ccIds = (arr, max = 25) =>
  Array.isArray(arr) ? [...new Set(arr.map(String).filter(id => ID_PATTERN.test(id)))].slice(0, max) : [];

function sanitizeCustomCommands(list) {
  const used = new Set();
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    if (out.length >= CC_LIMIT) break;
    const c = raw && typeof raw === 'object' ? raw : {};
    const name = String(c.name || '').toLowerCase().trim();
    if (!CC_NAME.test(name) || used.has(name)) continue;
    used.add(name);

    const aliases = [];
    for (const a of Array.isArray(c.aliases) ? c.aliases : []) {
      const alias = String(a || '').toLowerCase().trim();
      if (CC_NAME.test(alias) && !used.has(alias) && aliases.length < 10) { used.add(alias); aliases.push(alias); }
    }

    const slashName = String(c.slash?.name || name).toLowerCase().trim();
    const actions = [];
    for (const a of Array.isArray(c.actions) ? c.actions : []) {
      if (!a || !CC_ACTION_TYPES.includes(a.type) || actions.length >= 10) continue;
      actions.push({
        type: a.type,
        content: String(a.content || '').slice(0, 2000),
        channelId: ID_PATTERN.test(String(a.channelId || '')) ? String(a.channelId) : '',
        roleIds: ccIds(a.roleIds, 10)
      });
    }

    out.push({
      id: String(c.id || crypto.randomUUID()).slice(0, 64),
      name,
      enabled: c.enabled !== false,
      prefixEnabled: c.prefixEnabled !== false,
      slash: {
        enabled: c.slash?.enabled === true && CC_NAME.test(slashName),
        name: CC_NAME.test(slashName) ? slashName : name,
        description: String(c.slash?.description || 'Custom command').trim().slice(0, 100) || 'Custom command',
        ephemeral: c.slash?.ephemeral === true
      },
      slashId: /^\d{5,25}$/.test(String(c.slashId || '')) ? String(c.slashId) : '',
      actions,
      aliases,
      permissions: {
        roleIds: ccIds(c.permissions?.roleIds),
        channelIds: ccIds(c.permissions?.channelIds),
        discordPerms: (Array.isArray(c.permissions?.discordPerms) ? c.permissions.discordPerms : []).filter(p => CC_PERMS[p]).slice(0, 8)
      },
      autoDelete: c.autoDelete === true,
      autoReply: c.autoReply === true,
      cooldownSec: Math.max(0, Math.min(3600, Math.round(Number(c.cooldownSec) || 0)))
    });
  }
  return out;
}

async function getCustomCommands(guildId) {
  const hit = ccCache.get(guildId);
  if (hit && Date.now() - hit.at < 30000) return hit;
  const doc = await GuildSettings.findOne({ guildId }).select('customCommands commandPrefix').lean();
  const val = {
    at: Date.now(),
    prefix: String(doc?.commandPrefix || '!').slice(0, 5) || '!',
    commands: Array.isArray(doc?.customCommands) ? doc.customCommands : []
  };
  ccCache.set(guildId, val);
  return val;
}

async function syncCustomSlash(guild, commands, previous) {
  const existing = await guild.commands.fetch().catch(() => null);
  const keepIds = new Set(commands.map(c => c.id));
  for (const old of previous) {
    if (old.slashId && !keepIds.has(old.id)) await guild.commands.delete(old.slashId).catch(() => {});
  }
  for (const c of commands) {
    if (c.enabled && c.slash.enabled) {
      const data = { name: c.slash.name, description: c.slash.description };
      try {
        if (c.slashId && existing?.get(c.slashId)) {
          await guild.commands.edit(c.slashId, data);
        } else {
          const created = await guild.commands.create(data);
          c.slashId = created.id;
        }
      } catch (err) {
        console.error('[CustomCommands] slash sync failed:', err.message);
        c.slash.enabled = false;
        c.slashError = err.message;
      }
    } else if (c.slashId) {
      await guild.commands.delete(c.slashId).catch(() => {});
      c.slashId = '';
    }
  }
  return commands;
}

app.get('/api/guilds/:guildId/custom-commands', requireLogin, requireGuildAccess, async (req, res) => {
  try {
    ccCache.delete(req.guild.id);
    const { prefix, commands } = await getCustomCommands(req.guild.id);
    res.set('Cache-Control', 'no-store');
    res.json({ commands, prefix, limit: CC_LIMIT });
  } catch (err) {
    console.error('[CustomCommands] read failed:', err);
    res.status(500).json({ error: 'Could not load custom commands.' });
  }
});

app.put('/api/guilds/:guildId/custom-commands', requireLogin, requireGuildAccess, async (req, res) => {
  try {
    const commands = sanitizeCustomCommands(req.body?.commands);
    const prefix = String(req.body?.prefix || '!').trim().slice(0, 5) || '!';
    ccCache.delete(req.guild.id);
    const previous = (await getCustomCommands(req.guild.id)).commands;
    await syncCustomSlash(req.guild, commands, previous);
    await GuildSettings.findOneAndUpdate(
      { guildId: req.guild.id },
      { $set: { customCommands: commands, commandPrefix: prefix, updatedAt: new Date() } },
      { upsert: true }
    );
    ccCache.delete(req.guild.id);
    res.json({ commands, prefix, limit: CC_LIMIT });
  } catch (err) {
    console.error('[CustomCommands] save failed:', err);
    res.status(500).json({ error: 'Could not save custom commands.' });
  }
});

client.on('messageCreate', async message => {
  try {
    if (!message.guild || message.author.bot) return;
    const { prefix: curPrefix } = await getCustomCommands(message.guild.id);
    if (message.content.trim().toLowerCase() !== `${curPrefix}customcommands`.toLowerCase()) return;
    if (!message.member?.permissions?.has(PermissionsBitField.Flags.Administrator)) {
      return message.reply({ content: 'Administrator permission is required to view custom commands.', allowedMentions: { repliedUser: false } });
    }
    ccCache.delete(message.guild.id);
    const { prefix, commands } = await getCustomCommands(message.guild.id);
    const slashCmds = commands.filter(c => c.slash?.enabled && c.slash?.name);
    const prefixCmds = commands;
    const fmt = (arr, mapFn) => {
      if (!arr.length) return '_None_';
      const out = [];
      let len = 0;
      for (let i = 0; i < arr.length; i++) {
        const line = mapFn(arr[i]);
        if (len + line.length + 1 > 1600) {
          out.push(`... +${arr.length - i} more`);
          break;
        }
        out.push(line);
        len += line.length + 1;
      }
      return out.join('\n');
    };
    const slashText = fmt(slashCmds, c => `${c.enabled ? '🟢' : '⚪'} \`/${c.slash.name}\``);
    const prefixText = fmt(prefixCmds, c => `${c.enabled ? '🟢' : '⚪'} \`${prefix}${c.name}\``);
    await message.reply({
      embeds: [{
        title: `Custom Commands (${commands.length}/${CC_LIMIT})`,
        description: `**Slash Commands (${slashCmds.length})**\n${slashText}\n\n**Prefix Commands (${prefixCmds.length})**\n${prefixText}`.slice(0, 4000),
        color: 0x0c0b10,
        footer: { text: `Prefix: ${prefix} • Total: ${commands.length}/${CC_LIMIT}` }
      }],
      allowedMentions: { repliedUser: false }
    });
  } catch (err) {
    console.error('[CustomCommands] list failed:', err.message);
  }
});

function ccCheck(cmd, member, channelId) {
  if (member.permissions.has(PermissionsBitField.Flags.Administrator)) return true;
  const p = cmd.permissions || {};
  if (p.channelIds?.length && !p.channelIds.includes(channelId)) return false;
  if (p.roleIds?.length && !p.roleIds.some(id => member.roles.cache.has(id))) return false;
  if (p.discordPerms?.length && !p.discordPerms.every(k => CC_PERMS[k] && member.permissions.has(CC_PERMS[k]))) return false;
  return true;
}

function ccCooldownLeft(cmd, guildId, userId) {
  if (!cmd.cooldownSec) return 0;
  const key = `${guildId}:${cmd.id}:${userId}`;
  const now = Date.now();
  const until = ccCooldowns.get(key) || 0;
  if (until > now) return Math.ceil((until - now) / 1000);
  ccCooldowns.set(key, now + cmd.cooldownSec * 1000);
  return 0;
}

function ccRoleProblem(guild, id) {
  const role = guild.roles.cache.get(id);
  if (!role) return `a selected role (${id}) no longer exists`;
  const me = guild.members.me;
  if (!me || !me.permissions.has(PermissionsBitField.Flags.ManageRoles)) return 'I need the Manage Roles permission to give roles';
  if (role.managed) return `"${role.name}" is managed by an integration, so I cannot give it`;
  if (role.position >= me.roles.highest.position) return `I can't give "${role.name}" because it is above my highest role. Move my role above it in Server Settings > Roles`;
  return '';
}

async function ccRun(cmd, ctx) {
  const { guild, member, user, channel, message, interaction } = ctx;
  let replied = false;
  const errors = [];
  const fill = text => String(text || '')
    .replace(/\{mention\}/gi, `<@${user.id}>`)
    .replace(/\{user\}/gi, member.displayName || user.username)
    .replace(/\{server\}/gi, guild.name)
    .replace(/\{channel\}/gi, `<#${channel.id}>`)
    .replace(/\{count\}/gi, String(guild.memberCount ?? ''));

  const say = async content => {
    if (!content) return;
    if (interaction) {
      const opts = { content, ephemeral: cmd.slash?.ephemeral === true, allowedMentions: { parse: ['users'] } };
      if (!replied) { await interaction.reply(opts); replied = true; } else await interaction.followUp(opts);
    } else if (cmd.autoReply) {
      await message.reply({ content, allowedMentions: { parse: ['users'], repliedUser: false } });
    } else {
      await channel.send({ content, allowedMentions: { parse: ['users'] } });
    }
  };

  for (const a of cmd.actions || []) {
    try {
      if (a.type === 'send_message') {
        await say(fill(a.content));
      } else if (a.type === 'send_channel_message') {
        const ch = await guild.channels.fetch(a.channelId).catch(() => null);
        if (ch?.isTextBased() && ch.isSendable()) await ch.send({ content: fill(a.content), allowedMentions: { parse: ['users'] } });
        else errors.push('target channel unavailable');
      } else if (a.type === 'dm_user') {
        await user.send(fill(a.content)).catch(() => errors.push('could not DM the user'));
      } else if (['add_roles', 'remove_roles', 'toggle_roles'].includes(a.type)) {
        const ids = [];
        for (const rid of (a.roleIds || [])) {
          const problem = ccRoleProblem(guild, rid);
          if (problem) errors.push(problem); else ids.push(rid);
        }
        if (!ids.length) continue;
        if (a.type === 'add_roles') await member.roles.add(ids, 'Custom command');
        else if (a.type === 'remove_roles') await member.roles.remove(ids, 'Custom command');
        else {
          const meTop = guild.members.me?.roles.highest;
          const okIds = ids.filter(id => {
            const r = guild.roles.cache.get(id);
            const ok = Boolean(r && meTop && r.position < meTop.position);
            if (!ok) errors.push(`I can't give "${r?.name || id}" because it is above my highest role.`);
            return ok;
          });
          const add = okIds.filter(id => !member.roles.cache.has(id));
          const remove = okIds.filter(id => member.roles.cache.has(id));
          if (add.length) await member.roles.add(add, 'Custom command');
          if (remove.length) await member.roles.remove(remove, 'Custom command');
        }
      }
    } catch (err) {
      errors.push(err.message);
    }
  }

  if (interaction && !replied) {
    await interaction.reply({ content: errors.length ? `⚠️ Done with problems: ${errors[0]}` : '✅ Done.', ephemeral: true }).catch(() => {});
  } else if (errors.length) {
    console.error(`[CustomCommands] ${cmd.name} had problems in ${guild.id}:`, errors.join('; '));
    if (message) await channel.send({ content: `⚠️ ${errors[0]}.`, allowedMentions: { parse: [] } }).catch(() => {});
  }
  if (cmd.autoDelete && message) message.delete().catch(() => {});
}

client.on(Events.MessageCreate, async message => {
  try {
    if (!message.guild || message.author.bot || !message.content) return;
    const { prefix, commands } = await getCustomCommands(message.guild.id);
    if (!commands.length || !message.content.startsWith(prefix)) return;
    const token = message.content.slice(prefix.length).trim().split(/\s+/)[0]?.toLowerCase();
    if (!token) return;
    const cmd = commands.find(c => c.enabled && c.prefixEnabled !== false && (c.name === token || (c.aliases || []).includes(token)));
    if (!cmd) return;
    const member = message.member || await message.guild.members.fetch(message.author.id).catch(() => null);
    if (!member || !ccCheck(cmd, member, message.channel.id)) return;
    if (ccCooldownLeft(cmd, message.guild.id, message.author.id)) { message.react('⏳').catch(() => {}); return; }
    await ccRun(cmd, { guild: message.guild, member, user: message.author, channel: message.channel, message });
  } catch (err) {
    console.error('[CustomCommands] prefix handler error:', err);
  }
});

client.on(Events.InteractionCreate, async interaction => {
  try {
    if (!interaction.isChatInputCommand() || !interaction.guild) return;
    const { commands } = await getCustomCommands(interaction.guild.id);
    const cmd = commands.find(c => c.enabled && c.slash?.enabled && c.slash.name === interaction.commandName && (!c.slashId || c.slashId === interaction.commandId));
    if (!cmd) return;
    const member = interaction.member?.roles?.cache ? interaction.member : await interaction.guild.members.fetch(interaction.user.id).catch(() => null);
    if (!member || !ccCheck(cmd, member, interaction.channelId)) {
      return interaction.reply({ content: "You can't use this command here.", ephemeral: true });
    }
    const wait = ccCooldownLeft(cmd, interaction.guild.id, interaction.user.id);
    if (wait) return interaction.reply({ content: `Please wait ${wait}s before using this again.`, ephemeral: true });
    await ccRun(cmd, { guild: interaction.guild, member, user: interaction.user, channel: interaction.channel, interaction });
  } catch (err) {
    console.error('[CustomCommands] slash handler error:', err);
  }
});

app.get('/api/guilds/:guildId/audit-logs', requireLogin, requireGuildAccess, async (req, res) => {
  try {
    const me = req.guild.members.me || await req.guild.members.fetchMe().catch(() => null);
    if (!me?.permissions.has(PermissionsBitField.Flags.ViewAuditLog)) {
      return res.json({ available: false, entries: [], reason: 'Jenny needs View Audit Log permission.' });
    }
    const logs = await req.guild.fetchAuditLogs({ limit: 8 });
    const entries = [...logs.entries.values()].map(e => ({
      action: String(e.action),
      executor: e.executor?.tag || 'Unknown',
      target: e.target?.tag || e.target?.name || e.target?.id || 'Server',
      reason: e.reason || '',
      at: e.createdAt.toISOString()
    }));
    res.json({ available: true, entries });
  } catch {
    res.json({ available: false, entries: [], reason: 'Could not load audit logs.' });
  }
});

app.post('/api/guilds/:guildId/ai-jenny/reset-memory', requireLogin, requireGuildAccess, requireModuleAccess('ai-jenny'), (req, res) => {
  resetGuildMemory(req.guild.id);
  res.json({ success: true });
});

// Bot Status 60-second rotating presence
let statusIdx = 0;
async function applyRotatingStatus() {
  if (!client.isReady()) return;
  try {
    const doc = await GlobalConfig.findOne({ key: 'bot_status' }).lean();
    const thoughts = Array.isArray(doc?.thoughts) && doc.thoughts.length
      ? doc.thoughts
      : [{ text: 'Watching over your server', type: 3 }];
    const item = thoughts[statusIdx % thoughts.length];
    statusIdx += 1;
    client.user.setPresence({
      activities: [{ name: String(item.text || 'Jenny').slice(0, 128), type: Number(item.type ?? 3) }],
      status: 'online'
    });
  } catch {}
}
client.once(Events.ClientReady, () => {
  applyRotatingStatus();
  setInterval(applyRotatingStatus, 60 * 1000);
});

function isBotOwner(req) {
  const ownerId = process.env.BOT_OWNER_ID;
  return !ownerId || req.session?.user?.id === ownerId;
}

async function requireEditBotAccess(req, res, next) {
  if (isBotOwner(req)) return next();
  const userId = String(req.session?.user?.id || req.session?.user?.userId || '').trim();
  const guildId = String(req.params?.guildId || '').trim();
  const guildDoc = guildId ? await fetchEditBotGuildDoc(guildId, userId) : null;
  const { canEditBot } = resolveEditBotAccess(guildDoc, userId);
  if (!canEditBot) {
    return res.status(403).json({ error: 'Edit-Bot access denied' });
  }
  next();
}

app.get('/api/bot-status', requireLogin, async (req, res) => {
  const doc = await GlobalConfig.findOne({ key: 'bot_status' }).lean();
  res.json({
    canEdit: isBotOwner(req),
    thoughts: doc?.thoughts?.length ? doc.thoughts : [{ text: 'Watching over your server', type: 3 }]
  });
});

app.put('/api/bot-status', requireLogin, requireEditBotAccess, async (req, res) => {
  if (!isBotOwner(req)) {
    return res.status(403).json({ error: 'Only the bot owner can edit global bot status.' });
  }
  const raw = Array.isArray(req.body?.thoughts) ? req.body.thoughts.slice(0, 20) : [];
  const allowedTypes = new Set([0, 2, 3, 5]); // Playing, Listening, Watching, Competing
  const thoughts = raw
    .map(t => ({
      text: String(t?.text || '').trim().slice(0, 128),
      type: allowedTypes.has(Number(t?.type)) ? Number(t.type) : 3
    }))
    .filter(t => t.text.length > 0);

  if (!thoughts.length) {
    return res.status(400).json({ error: 'Provide at least one non-empty status thought.' });
  }
  await GlobalConfig.findOneAndUpdate(
    { key: 'bot_status' },
    { $set: { key: 'bot_status', thoughts } },
    { upsert: true }
  );
  await applyRotatingStatus();
  res.json({ success: true, thoughts });
});

// Turns "1" into the keycap emoji, accepts real unicode emoji and <:name:id> server emoji; '' = invalid
function normalizePanelEmoji(raw) {
  const e = String(raw || '').trim();
  if (!e) return '';
  if (/^[0-9#*]$/.test(e)) return e + '\uFE0F\u20E3';
  if (/^[0-9#*]\uFE0F?\u20E3$/.test(e)) return e;
  if (/^<a?:\w{2,32}:\d{15,25}>$/.test(e)) return e;
  if (/^[\p{Extended_Pictographic}\p{Regional_Indicator}\u20E3\uFE0F\u200D]+$/u.test(e) && /[\p{Extended_Pictographic}\p{Regional_Indicator}\u20E3]/u.test(e)) return e;
  return '';
}
function emojiKey(e) {
  const m = String(e || '').match(/^<a?:\w+:(\d+)>$/);
  return m ? m[1] : String(e || '').replace(/\uFE0F/g, '');
}

app.post('/api/guilds/:guildId/autoreact/publish', requireLogin, requireGuildAccess, requireModuleAccess('auto-react'), async (req, res) => {
  try {
    const panel = sanitizeAutoReactPanel(req.body?.panel);
    if (!panel.channelId) return res.status(400).json({ error: 'Select a destination channel.' });
    if (!panel.choices.length) return res.status(400).json({ error: 'Add at least one emoji-to-role choice.' });

    const badEmoji = [];
    for (const ch of panel.choices) {
      const fixed = normalizePanelEmoji(ch.emoji);
      if (!fixed) badEmoji.push(ch.emoji); else ch.emoji = fixed;
    }
    if (badEmoji.length) {
      return res.status(400).json({ error: `These are not valid emojis: ${badEmoji.join(' ')}. Use a real emoji (like 🔵 or 1️⃣) or a server emoji.` });
    }

    const botMember = req.guild.members.me || await req.guild.members.fetchMe().catch(() => null);
    const adminMember = await req.guild.members.fetch(req.session.user.id).catch(() => null);

    for (const ch of panel.choices) {
      const role = await req.guild.roles.fetch(ch.roleId).catch(() => null);
      if (!isSafeAssignableRole(role, botMember, adminMember)) {
        return res.status(400).json({ error: `Role ${role?.name || ch.roleId} is ineligible or unsafe to assign.` });
      }
    }

    const channel = await req.guild.channels.fetch(panel.channelId).catch(() => null);
    if (!channel?.isTextBased() || !channel.isSendable()) {
      return res.status(400).json({ error: 'Selected channel is unavailable.' });
    }

    const payload = buildPanelMessagePayload(panel, req.guild);
    let sentMsg = null;
    if (panel.messageId) {
      const existingMsg = await channel.messages.fetch(panel.messageId).catch(() => null);
      if (existingMsg) {
        sentMsg = await existingMsg.edit(payload).catch(err => { console.error('AutoReact edit failed, sending a new panel:', err.message); return null; });
        if (sentMsg && panel.style === 'reactions') await sentMsg.reactions.removeAll().catch(() => null);
      }
    }
    const failedReactions = [];
    if (!sentMsg) {
      try {
        sentMsg = await channel.send(payload);
      } catch (err) {
        console.error('AutoReact send failed:', err);
        const msg = err.code === 50013 ? `Jenny is missing permissions in #${channel.name}. Give her View Channel, Send Messages, Embed Links, Add Reactions and Read Message History.`
          : err.code === 50001 ? `Jenny cannot access #${channel.name}.`
          : err.code === 50035 ? 'Discord rejected the panel (check the emojis, title and description).'
          : 'Discord would not accept the panel message.';
        return res.status(400).json({ error: msg });
      }
      panel.messageId = sentMsg.id;
    }
    if (panel.style === 'reactions') {
      for (const ch of panel.choices) {
        try { await sentMsg.react(ch.emoji); } catch { failedReactions.push(ch.emoji); }
      }
    }

    const settings = await fetchSettings(req.guild.id);
    const panels = (settings.autoReactPanels || []).filter(p => p.id !== panel.id);
    panels.push(panel);
    await GuildSettings.findOneAndUpdate(
      { guildId: req.guild.id },
      { $set: { autoReactPanels: panels, updatedAt: new Date() } },
      { upsert: true }
    );
    res.json({ success: true, panel, panels, warning: failedReactions.length ? `Published, but Jenny could not add these reactions: ${failedReactions.join(' ')}` : '' });
  } catch (error) {
    console.error('AutoReact publish failed:', error);
    res.status(500).json({ error: 'Could not publish Auto-React panel.' });
  }
});

app.delete('/api/guilds/:guildId/autoreact/:panelId', requireLogin, requireGuildAccess, requireModuleAccess('auto-react'), async (req, res) => {
  const settings = await fetchSettings(req.guild.id);
  const panels = (settings.autoReactPanels || []).filter(p => p.id !== req.params.panelId);
  await GuildSettings.findOneAndUpdate(
    { guildId: req.guild.id },
    { $set: { autoReactPanels: panels, updatedAt: new Date() } },
    { upsert: true }
  );
  res.json({ success: true, panels });
});

app.post('/api/guilds/:guildId/bot-profile', requireLogin, requireGuildAccess, requireEditBotAccess, async (req, res) => {
  try {
    const hasNick = Object.prototype.hasOwnProperty.call(req.body || {}, 'nickname');
    const hasAvatar = Object.prototype.hasOwnProperty.call(req.body || {}, 'avatarUrl');
    const hasBanner = Object.prototype.hasOwnProperty.call(req.body || {}, 'banner');

    const nickname = hasNick ? String(req.body?.nickname || '').trim().slice(0, 32) : undefined;
    const rawAvatarInput = hasAvatar ? String(req.body?.avatarUrl || '').trim() : '';
    const avatarUrl = hasAvatar ? normalizeUrl(rawAvatarInput) : undefined;
    const rawBanner = req.body?.banner;
    let bannerPayload = undefined;
    if (hasBanner) {
      if (rawBanner === null) {
        bannerPayload = null;
      } else if (typeof rawBanner === 'string' && rawBanner.length > 0) {
        const m = rawBanner.match(/^data:image\/(png|jpeg|jpg|gif|webp);base64,([A-Za-z0-9+/=]+)$/i);
        if (!m) return res.status(400).json({ error: 'Invalid banner format. Use PNG, JPG, GIF, or WebP.' });
        const decodedBytes = Buffer.from(m[2], 'base64').length;
        if (decodedBytes > 8 * 1024 * 1024) {
          return res.status(400).json({ error: "Banner exceeds Discord's 8 MB limit." });
        }
        bannerPayload = rawBanner;
      }
    }

    const updated = [];
    const warnings = [];

    const dbPatch = { updatedAt: new Date() };
    if (hasNick && nicknameUpdated) dbPatch.botNickname = nickname;
    if (hasAvatar && avatarUpdated) dbPatch.botAvatarUrl = rawAvatarInput || avatarUrl;
    if (bannerUpdated) dbPatch.botBanner = bannerPayload || '';
    if (Object.keys(dbPatch).length > 1) {
      await GuildSettings.findOneAndUpdate(
        { guildId: req.guild.id },
        { $set: dbPatch },
        { upsert: true }
      );
    }

    let nicknameUpdated = false;
    if (hasNick) {
      const me = req.guild.members.me || await req.guild.members.fetchMe().catch(() => null);
      if (me?.permissions.has(PermissionsBitField.Flags.ChangeNickname) || me?.permissions.has(PermissionsBitField.Flags.ManageNicknames)) {
        try {
          await me.setNickname(nickname || null);
          nicknameUpdated = true;
          updated.push('nickname');
        } catch (e) {
          warnings.push(`Nickname update failed: ${e?.rawError?.message || e?.message || 'Missing permissions'}`);
        }
      } else {
        warnings.push('Bot is missing "Change Nickname" permission in this server.');
      }
    }

    let avatarUpdated = false;
    if (hasAvatar && (avatarUrl || rawAvatarInput.startsWith('/uploads/'))) {
      try {
        let dataUri = '';
        const localPath = toLocalUploadPath(rawAvatarInput || avatarUrl);
        if (localPath) {
          try {
            const buf = await fs.readFile(localPath);
            const ext = path.extname(localPath).toLowerCase().replace('.', '') || 'png';
            const mime = ext === 'jpg' ? 'image/jpeg' : `image/${ext}`;
            dataUri = `data:${mime};base64,${buf.toString('base64')}`;
          } catch {}
        }
        if (!dataUri) {
          const targetUrl = rawAvatarInput.startsWith('/uploads/')
            ? `${req.protocol || 'https'}://${req.get('host')}${rawAvatarInput}`
            : avatarUrl;
          const imgRes = await fetch(targetUrl);
          if (!imgRes.ok) {
            warnings.push(`Could not fetch avatar image (HTTP ${imgRes.status}).`);
          } else {
            const contentType = imgRes.headers.get('content-type') || 'image/png';
            const buf = Buffer.from(await imgRes.arrayBuffer());
            dataUri = `data:${contentType};base64,${buf.toString('base64')}`;
          }
        }
        if (dataUri) {
          await client.rest.patch(`/guilds/${req.guild.id}/members/@me`, {
            body: { avatar: dataUri }
          });
          avatarUpdated = true;
          updated.push('avatar');
        }
      } catch (avErr) {
        warnings.push(`Per-guild avatar update failed: ${avErr?.rawError?.message || avErr?.message || 'Unknown Discord error'}`);
      }
    }

    let bannerUpdated = false;
    if (bannerPayload !== undefined) {
      try {
        await client.rest.patch(`/guilds/${req.guild.id}/members/@me`, {
          body: { banner: bannerPayload }
        });
        bannerUpdated = true;
        updated.push('banner');
      } catch (banErr) {
        const msg = banErr?.rawError?.message || banErr?.message || 'Discord rejected the banner update.';
        console.error('[EditBot] Discord rejected banner update:', banErr?.status, msg);
        recordGuildDiagnostic(req.guild.id, 'Edit Bot (Banner)', msg);
        return res.status(400).json({ error: msg });
      }
    }

    const summary = updated.length ? `Per-server ${updated.join(', ')} updated!` : 'No changes detected.';
    res.json({
      success: true,
      updated,
      ...(nicknameUpdated ? { botNickname: nickname } : {}),
      ...(avatarUpdated ? { botAvatarUrl: rawAvatarInput || avatarUrl } : {}),
      ...(bannerUpdated ? { botBanner: bannerPayload || '' } : {}),
      nicknameUpdated,
      avatarUpdated,
      bannerUpdated,
      warnings,
      note: warnings.length ? `Saved with warnings: ${warnings.join(' ')}` : summary
    });
  } catch (error) {
    console.error('Bot profile update failed:', error);
    res.status(500).json({ error: 'Could not update bot profile.' });
  }
});

async function recordGuildDiagnostic(guildId, source, message) {
  if (!guildId) return;
  try {
    await GuildSettings.findOneAndUpdate(
      { guildId },
      {
        $push: {
          diagnostics: {
            $each: [{ timestamp: new Date().toISOString(), source: String(source || 'system'), message: String(message || 'Unknown error').slice(0, 300) }],
            $slice: -15
          }
        }
      },
      { upsert: true }
    );
  } catch {}
}

// Batch-create / reuse all standard log channels in one action
app.post('/api/guilds/:guildId/logging/setup-all', requireLogin, requireGuildAccess, async (req, res) => {
  try {
    const channels = await req.guild.channels.fetch();
    const specs = [
      { key: 'messages', name: 'message-logs' },
      { key: 'members', name: 'member-logs' },
      { key: 'moderation', name: 'mod-logs' },
      { key: 'channels', name: 'channel-logs' },
      { key: 'roles', name: 'role-logs' },
      { key: 'invites', name: 'invite-logs' }
    ];
    const mapped = {};
    const created = [];
    const reused = [];
    for (const spec of specs) {
      let ch = channels.find(c => c && c.isTextBased?.() && c.name === spec.name);
      if (ch) {
        reused.push(spec.name);
      } else {
        ch = await req.guild.channels.create({
          name: spec.name,
          type: ChannelType.GuildText,
          permissionOverwrites: [
            { id: req.guild.id, deny: [PermissionsBitField.Flags.ViewChannel] }
          ]
        });
        created.push(spec.name);
      }
      mapped[spec.key] = ch.id;
    }
    const existing = await GuildSettings.findOne({ guildId: req.guild.id }).lean();
    const logging = sanitizeLoggingConfig(existing?.logging);
    logging.enabled = true;
    logging.categories = logging.categories || {};
    for (const [k, cid] of Object.entries(mapped)) {
      logging.categories[k] = { ...(logging.categories[k] || {}), enabled: true, channelId: cid };
    }
    await GuildSettings.findOneAndUpdate(
      { guildId: req.guild.id },
      { $set: { logging, updatedAt: new Date() } },
      { upsert: true }
    );
    res.json({ success: true, mapped, created, reused });
  } catch (err) {
    console.error('Batch log channel setup failed:', err);
    res.status(500).json({ error: err?.message || 'Could not setup log channels.' });
  }
});

const FeaturedServer = mongoose.models.FeaturedServer || mongoose.model('FeaturedServer', new mongoose.Schema({
  guildId: { type: String, unique: true, required: true },
  description: { type: String, default: '' },
  inviteUrl: { type: String, default: '' },
  tags: { type: [String], default: [] },
  featured: { type: Boolean, default: true }
}));

const ServerVote = mongoose.models.ServerVote || mongoose.model('ServerVote', new mongoose.Schema({
  guildId: { type: String, required: true, index: true },
  userId: { type: String, required: true, index: true },
  month: { type: String, required: true, index: true },
  createdAt: { type: Date, default: Date.now }
}));

function autoCategorizeGuild(name, description, savedTags) {
  if (Array.isArray(savedTags) && savedTags.length) return savedTags;
  const text = `${name || ''} ${description || ''}`.toLowerCase();
  const tags = [];
  if (/(chill|hangout|chat|lounge|vibe|adda|talk)/.test(text)) tags.push('Chill');
  if (/(game|gaming|roblox|valorant|minecraft|scrim|esports|guild)/.test(text)) tags.push('Gaming');
  if (/(anime|manga|weeb)/.test(text)) tags.push('Anime');
  if (!tags.length) tags.push('Community');
  return tags;
}

const inviteCache = new Map();
const INVITE_TTL_MS = 30 * 60 * 1000;

async function resolveGuildInviteUrl(guild, entry = {}) {
  if (!guild) return null;
  if (guild.vanityURLCode) return `https://discord.gg/${guild.vanityURLCode}`;
  const cached = inviteCache.get(guild.id);
  if (cached && cached.expiresAt > Date.now()) return cached.url;

  const saved = String(entry.inviteUrl || '').trim();
  if (/^https:\/\/(?:discord\.gg|discord\.com\/invite)\//i.test(saved)) {
    try {
      await client.fetchInvite(saved);
      inviteCache.set(guild.id, { url: saved, expiresAt: Date.now() + INVITE_TTL_MS });
      return saved;
    } catch {}
  }

  try {
    const me = guild.members.me || await guild.members.fetchMe().catch(() => null);
    if (me) {
      const ch = guild.channels.cache.find(c =>
        c &&
        (c.type === ChannelType.GuildText || c.type === ChannelType.GuildAnnouncement || c.type === ChannelType.GuildForum) &&
        c.permissionsFor?.(me)?.has(PermissionsBitField.Flags.CreateInstantInvite)
      );
      if (ch) {
        const inv = await ch.createInvite({ maxAge: 0, maxUses: 0, reason: 'Jenny public server directory' });
        const url = `https://discord.gg/${inv.code}`;
        inviteCache.set(guild.id, { url, expiresAt: Date.now() + INVITE_TTL_MS });
        await FeaturedServer.findOneAndUpdate(
          { guildId: guild.id },
          { $set: { inviteUrl: url } },
          { upsert: true }
        ).catch(() => {});
        return url;
      }
    }
  } catch (err) {
    console.warn(`[PublicServers] invite create failed for ${guild.id}:`, err?.message || err);
  }
  inviteCache.set(guild.id, { url: null, expiresAt: Date.now() + 5 * 60 * 1000 });
  return null;
}

const previewCache = new Map();
const PREVIEW_TTL_MS = 15 * 60 * 1000;

async function resolveGuildMetaBio(guild, entry = {}) {
  const clean = v => {
    const s = String(v || '').trim();
    if (!s || s.toLowerCase() === String(guild?.name || '').trim().toLowerCase()) return '';
    return s;
  };
  const direct = clean(guild?.description) || clean(entry?.description);
  if (direct) return direct;

  const cached = previewCache.get(guild.id);
  if (cached && cached.expiresAt > Date.now()) return cached.bio;

  let bio = '';
  try {
    const pv = await guild.fetchPreview?.().catch(() => null);
    bio = clean(pv?.description);
  } catch {}
  if (!bio && guild?.name) {
    const parts = String(guild.name).split(/\s*(?:\|\||\|+|•|✦|★|—|-)\s*/).map(p => p.replace(/™|®|©/g, '').trim()).filter(Boolean);
    if (parts.length > 1) bio = clean(parts.slice(1).join(' • '));
  }
  previewCache.set(guild.id, { bio, expiresAt: Date.now() + PREVIEW_TTL_MS });
  return bio;
}

app.get('/api/public/servers', async (req, res) => {
  try {
    const docs = await FeaturedServer.find({}).lean().catch(() => []);
    const overrides = new Map();
    for (const d of docs) {
      const gid = String(d.guildId || d.guild_id || '');
      if (gid) overrides.set(gid, d);
    }

    const curMonth = new Date().toISOString().slice(0, 7);
    const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const [voteAgg, weekAgg] = await Promise.all([
      ServerVote.aggregate([
        { $match: { month: curMonth } },
        { $group: { _id: '$guildId', count: { $sum: 1 } } }
      ]).catch(() => []),
      ServerVote.aggregate([
        { $match: { createdAt: { $gte: weekAgo } } },
        { $group: { _id: '$guildId', count: { $sum: 1 } } }
      ]).catch(() => [])
    ]);
    const voteMap = new Map(voteAgg.map(v => [String(v._id), v.count]));
    const weekMap = new Map(weekAgg.map(v => [String(v._id), v.count]));

    const q = String(req.query.q || '').trim().toLowerCase();
    const tag = String(req.query.tag || '').trim().toLowerCase();
    const sort = String(req.query.sort || 'members').toLowerCase();

    let servers = [];
    for (const g of client.guilds.cache.values()) {
      const entry = overrides.get(g.id) || {};
      if (entry.featured === false || entry.isFeatured === false) {
        console.warn(`[PublicServers] skipped ${g.id} (${g.name}): featured=false in DB`);
        continue;
      }
      const description = await resolveGuildMetaBio(g, entry);
      const tags = autoCategorizeGuild(g.name, description, entry.tags);
      const isNsfw = entry.isNsfw === true || (g.nsfwLevel && g.nsfwLevel > 0) || /(?:18\+|\bnsfw\b|\badult\b|\bclub\b)/i.test(`${g.name} ${description} ${tags.join(' ')}`);
      let inviteUrl = null;
      if (g.vanityURLCode) {
        inviteUrl = `https://discord.gg/${g.vanityURLCode}`;
      } else {
        inviteUrl = await resolveGuildInviteUrl(g, entry);
      }
      const featured = entry.featured === true || entry.isFeatured === true;
      const monthlyVotes = voteMap.get(g.id) || 0;
      const weeklyVotes = weekMap.get(g.id) || 0;

      if (q) {
        const hay = `${g.name} ${description} ${tags.join(' ')}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }
      if (tag && tag !== 'all') {
        if (tag === '18+') {
          if (!isNsfw) continue;
        } else if (!tags.some(t => String(t).toLowerCase() === tag)) {
          continue;
        }
      }

      servers.push({
        guildId: g.id,
        name: g.name,
        icon: g.iconURL({ extension: g.icon?.startsWith('a_') ? 'gif' : 'png', size: 256 }) || '',
        banner: g.bannerURL({ extension: g.banner?.startsWith('a_') ? 'gif' : 'png', size: 1024 }) || g.discoverySplashURL?.({ extension: 'png', size: 1024 }) || '',
        memberCount: g.memberCount || 0,
        description,
        inviteUrl,
        tags,
        featured,
        isNsfw,
        monthlyVotes,
        weeklyVotes
      });
    }

    if (sort === 'random') {
      for (let i = servers.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [servers[i], servers[j]] = [servers[j], servers[i]];
      }
    } else if (sort === 'featured') {
      servers.sort((a, b) => (b.featured - a.featured) || (b.memberCount - a.memberCount) || a.name.localeCompare(b.name));
    } else if (sort === 'weekly') {
      servers.sort((a, b) => (b.weeklyVotes - a.weeklyVotes) || (b.memberCount - a.memberCount));
    } else if (sort === 'votes') {
      servers.sort((a, b) => (b.monthlyVotes - a.monthlyVotes) || (b.memberCount - a.memberCount));
    } else {
      servers.sort((a, b) => (b.memberCount - a.memberCount) || a.name.localeCompare(b.name));
    }

    const top3 = servers.slice(0, 3).map(s => `${s.name}(${s.memberCount})`).join(', ');
    const now = Date.now();
    if (!globalThis.__lastPublicLogAt || now - globalThis.__lastPublicLogAt > 60_000) {
      globalThis.__lastPublicLogAt = now;
      console.log(`[PublicServers] sort=${sort} cacheSize=${client.guilds.cache.size}, returned=${servers.length}, query=${q || '-'}, top3=[${top3}]`);
    }
    res.setHeader('Cache-Control', 'public, max-age=10, stale-while-revalidate=30');
    res.json({ servers, count: servers.length });
  } catch (err) {
    console.error('[PublicServers] query failed:', err?.message || err);
    res.status(500).json({ servers: [], count: 0, error: err?.message || 'Failed to load servers.' });
  }
});

app.get('/discover', (req, res) => {
  res.sendFile(path.join(dashboardFolder, 'html', 'index.html'));
});

app.get('/api/emojis', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const targetGuildId = String(req.query.guildId || '').trim();
  const byName = new Map();

  for (const e of client.emojis.cache.values()) {
    if (!e?.id || !e?.name) continue;
    const key = e.name.toLowerCase();
    const isLocal = !!targetGuildId && e.guild?.id === targetGuildId;
    const tier = e.guild?.premiumTier ?? 0;
    const candidate = {
      id: e.id,
      name: e.name,
      animated: !!e.animated,
      local: isLocal,
      guildId: e.guild?.id || '',
      premiumTier: tier,
      url: `https://cdn.discordapp.com/emojis/${e.id}.${e.animated ? 'gif' : 'png'}`
    };

    const existing = byName.get(key);
    if (!existing) {
      byName.set(key, candidate);
      continue;
    }
    if (candidate.local !== existing.local) {
      if (candidate.local) byName.set(key, candidate);
    } else if (candidate.animated !== existing.animated) {
      if (candidate.animated) byName.set(key, candidate);
    } else if (candidate.premiumTier !== existing.premiumTier) {
      if (candidate.premiumTier > existing.premiumTier) byName.set(key, candidate);
    } else if (BigInt(candidate.id) > BigInt(existing.id)) {
      byName.set(key, candidate);
    }
  }

  const emojis = [...byName.values()].sort((a, b) => {
    if (a.local !== b.local) return a.local ? -1 : 1;
    if (a.animated !== b.animated) return a.animated ? -1 : 1;
    return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
  });
  res.json({ emojis });
});

app.get('/vote', (req, res) => {
  res.sendFile(path.join(dashboardFolder, 'html', 'index.html'));
});

app.get('/api/public/servers/:guildId', async (req, res) => {
  try {
    const gid = String(req.params.guildId || '');
    const g = client.guilds.cache.get(gid);
    if (!g) return res.status(404).json({ error: 'Server not found.' });
    const entry = await FeaturedServer.findOne({ $or: [{ guildId: gid }, { guild_id: gid }] }).lean().catch(() => null) || {};
    const month = new Date().toISOString().slice(0, 7);
    const monthlyVotes = await ServerVote.countDocuments({ guildId: gid, month }).catch(() => 0);
    const description = entry.description || g.description || '';
    const tags = autoCategorizeGuild(g.name, description, entry.tags);
    const inviteUrl = entry.inviteUrl || (g.vanityURLCode ? `https://discord.gg/${g.vanityURLCode}` : '');
    res.json({
      guildId: g.id,
      name: g.name,
      icon: g.iconURL({ extension: 'png', size: 256 }) || '',
      banner: g.bannerURL({ extension: 'png', size: 1024 }) || '',
      memberCount: g.memberCount || 0,
      language: g.preferredLocale || 'en-US',
      description,
      inviteUrl,
      tags,
      monthlyVotes
    });
  } catch (err) {
    res.status(500).json({ error: err?.message || 'Failed to load server details.' });
  }
});

app.post('/api/public/servers/:guildId/vote', requireLogin, async (req, res) => {
  try {
    const guildId = String(req.params.guildId || '');
    const userId = String(req.session?.user?.id || '');
    if (!guildId || !userId) return res.status(401).json({ error: 'Login required.' });
    const since = new Date(Date.now() - 12 * 60 * 60 * 1000);
    const recent = await ServerVote.findOne({ guildId, userId, createdAt: { $gte: since } }).lean();
    if (recent) {
      const nextMs = new Date(recent.createdAt).getTime() + 12 * 60 * 60 * 1000;
      const nextVoteAt = new Date(nextMs).toISOString();
      const cooldownRemainingMs = Math.max(0, nextMs - Date.now());
      return res.status(429).json({ error: 'You can vote for this server once every 12 hours.', nextVoteAt, cooldownRemainingMs });
    }
    const month = new Date().toISOString().slice(0, 7);
    const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    await ServerVote.create({ guildId, userId, month });
    const [monthlyVotes, weeklyVotes] = await Promise.all([
      ServerVote.countDocuments({ guildId, month }),
      ServerVote.countDocuments({ guildId, createdAt: { $gte: weekAgo } })
    ]);
    const cooldownRemainingMs = 12 * 60 * 60 * 1000;
    res.json({ ok: true, monthlyVotes, weeklyVotes, nextVoteAt: new Date(Date.now() + cooldownRemainingMs).toISOString(), cooldownRemainingMs });
  } catch (err) {
    res.status(500).json({ error: err?.message || 'Could not record vote.' });
  }
});

app.get('/privacy', (req, res) => {
  res.type('html').send(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Jenny — Privacy Policy</title><style>body{margin:0;background:#0c0b10;color:#e4e4ea;font-family:Inter,system-ui,sans-serif;line-height:1.6;padding:32px 16px}.wrap{max-width:760px;margin:0 auto;background:#13121a;border:1px solid rgba(255,255,255,.1);border-radius:16px;padding:28px}h1,h2{color:#fff}a{color:#5865f2;text-decoration:none}a:hover{text-decoration:underline}.muted{color:#9a98a6;font-size:13px}</style></head><body><div class="wrap"><h1>Privacy Policy</h1><p class="muted">Last Updated: December 2026</p><h2>1. What We Store in MongoDB</h2><p>Jenny stores per-server configuration: welcome embeds/banners, auto-roles, logging channel IDs, custom commands, anti-raid snapshots, and the latest error diagnostics.</p><h2>2. Data Storage &amp; Anti-Raid Backups</h2><p><strong>Anti-Raid Automatic Message Backups (Private &amp; Server-Only):</strong> When a server enables Anti-Raid message backup, Jenny automatically caches recent messages temporarily so the server can recover them if a raid or nuke occurs. These backups are strictly scoped to that server, are not browsable by the bot owner/developers in the dashboard, and are only used for automated in-server restoration requested by that server's own administrators. Backups are automatically overwritten/expired and deleted upon server removal or admin reset.</p><h2>3. AI Chat (ai_jenny)</h2><p>Prompts are sent to the Gemini API solely to generate replies and are never used to train AI models. Server admins can toggle AI Chat off anytime.</p><h2>4. Data Removal</h2><p>Server owners/admins can reset settings in the dashboard or remove the bot and request data deletion via support.</p><p style="margin-top:24px"><a href="/">← Back to Dashboard</a> · <a href="/terms">Terms of Service</a></p></div></body></html>`);
});

app.get('/terms', (req, res) => {
  res.type('html').send(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Jenny — Terms of Service</title><style>body{margin:0;background:#0c0b10;color:#e4e4ea;font-family:Inter,system-ui,sans-serif;line-height:1.6;padding:32px 16px}.wrap{max-width:760px;margin:0 auto;background:#13121a;border:1px solid rgba(255,255,255,.1);border-radius:16px;padding:28px}h1,h2{color:#fff}a{color:#5865f2;text-decoration:none}a:hover{text-decoration:underline}.muted{color:#9a98a6;font-size:13px}</style></head><body><div class="wrap"><h1>Terms of Service</h1><p class="muted">Last Updated: December 2026</p><h2>1. Discord Terms &amp; Guidelines</h2><p>By using Jenny, you agree to follow the <a href="https://discord.com/terms" target="_blank" rel="noopener">Discord Terms of Service</a> and <a href="https://discord.com/guidelines" target="_blank" rel="noopener">Discord Community Guidelines</a>.</p><h2>2. Acceptable Use</h2><p>You may not use Jenny for abuse, spam, raiding, or illegal content.</p><h2>3. Service Availability</h2><p>We reserve the right to update features, perform maintenance, or restrict abusive servers at any time.</p><p style="margin-top:24px"><a href="/">← Back to Dashboard</a> · <a href="/privacy">Privacy Policy</a></p></div></body></html>`);
});

app.get('/api/guilds/:guildId/diagnostics', requireLogin, requireGuildAccess, async (req, res) => {
  try {
    const doc = await GuildSettings.findOne({ guildId: req.guild.id }).select('diagnostics').lean();
    const items = Array.isArray(doc?.diagnostics) ? doc.diagnostics.slice(-10).reverse() : [];
    res.json({ diagnostics: items });
  } catch {
    res.status(500).json({ error: 'Could not load diagnostics.' });
  }
});

app.delete('/api/guilds/:guildId/diagnostics', requireLogin, requireGuildAccess, async (req, res) => {
  try {
    await GuildSettings.findOneAndUpdate({ guildId: req.guild.id }, { $set: { diagnostics: [] } });
    res.json({ success: true });
  } catch {
    res.status(500).json({ error: 'Could not clear diagnostics.' });
  }
});

app.get('/api/guilds/:guildId/snapshot', requireLogin, requireGuildAccess, async (req, res) => {
  try {
    const doc = await GuildSettings.findOne({ guildId: req.guild.id }).select('serverSnapshot').lean();
    const snap = doc?.serverSnapshot;
    if (!snap) return res.json({ snapshot: null });
    res.json({
      snapshot: {
        savedAt: snap.savedAt,
        roleCount: Array.isArray(snap.roles) ? snap.roles.length : 0,
        channelCount: Array.isArray(snap.channels) ? snap.channels.length : 0
      }
    });
  } catch {
    res.status(500).json({ error: 'Could not load snapshot.' });
  }
});

app.post('/api/guilds/:guildId/snapshot', requireLogin, requireGuildAccess, async (req, res) => {
  try {
    const [roles, channels] = await Promise.all([
      req.guild.roles.fetch(),
      req.guild.channels.fetch()
    ]);
    const snapshot = {
      savedAt: new Date().toISOString(),
      roles: [...roles.values()]
        .filter(r => r && !r.managed && r.id !== req.guild.id)
        .map(r => ({ id: r.id, name: r.name, color: r.hexColor, permissions: r.permissions.bitfield.toString(), position: r.position })),
      channels: [...channels.values()]
        .filter(Boolean)
        .map(c => ({ id: c.id, name: c.name, type: c.type, parentId: c.parentId || null, position: c.position }))
    };
    await GuildSettings.findOneAndUpdate(
      { guildId: req.guild.id },
      { $set: { serverSnapshot: snapshot, updatedAt: new Date() } },
      { upsert: true }
    );
    res.json({
      success: true,
      savedAt: snapshot.savedAt,
      roleCount: snapshot.roles.length,
      channelCount: snapshot.channels.length
    });
  } catch (err) {
    res.status(500).json({ error: err?.message || 'Could not save server snapshot.' });
  }
});

// /boost slash command & 2-hour expiry reminder
client.on(Events.InteractionCreate, async interaction => {
  if (!interaction.isChatInputCommand() || interaction.commandName !== 'boost' || !interaction.guild) return;
  const isOwnerOrAdmin = interaction.memberPermissions?.has(PermissionsBitField.Flags.Administrator) || interaction.guild.ownerId === interaction.user.id;
  if (!isOwnerOrAdmin) return interaction.reply({ content: 'Only server administrators or the owner can use `/boost`.', ephemeral: true });
  if ((interaction.guild.memberCount || 0) < 100) {
    return interaction.reply({ content: 'Your server needs at least 100 members to use `/boost`.', ephemeral: true });
  }
  const existing = await GuildSettings.findOne({ guildId: interaction.guild.id }).lean();
  const cb = existing?.communityBoost || {};
  if (cb.expiresAt && cb.expiresAt > Date.now()) {
    const mins = Math.ceil((cb.expiresAt - Date.now()) / 60000);
    return interaction.reply({ content: `Your server is already boosted! You can boost again in **${mins} minute(s)**.`, ephemeral: true });
  }
  const now = Date.now();
  const nextBoost = {
    lastBoostAt: now,
    expiresAt: now + 2 * 60 * 60 * 1000,
    reminderSent: false,
    remindChannelId: cb.remindChannelId || interaction.channelId,
    remindPingId: cb.remindPingId || interaction.user.id
  };
  await GuildSettings.findOneAndUpdate({ guildId: interaction.guild.id }, { $set: { communityBoost: nextBoost } }, { upsert: true });
  return interaction.reply({ content: '🚀 Server boosted! Your community is now featured in **Find a Discord server** for 2 hours.' });
});

setInterval(async () => {
  if (!client.isReady()) return;
  const expired = await GuildSettings.find({
    'communityBoost.expiresAt': { $gt: 0, $lte: Date.now() },
    'communityBoost.reminderSent': { $ne: true }
  }).lean().catch(() => []);
  for (const doc of expired) {
    const cb = doc.communityBoost;
    const guild = client.guilds.cache.get(doc.guildId);
    if (guild && cb.remindChannelId) {
      const ch = await guild.channels.fetch(cb.remindChannelId).catch(() => null);
      if (ch?.isTextBased() && ch.isSendable()) {
        const ping = cb.remindPingId ? `<@${cb.remindPingId}> ` : '';
        await ch.send({ content: `${ping}Your 2-hour **/boost** has ended — please use \`/boost\` again to stay featured!`, allowedMentions: cb.remindPingId ? { users: [cb.remindPingId] } : { parse: [] } }).catch(() => null);
      }
    }
    await GuildSettings.updateOne({ guildId: doc.guildId }, { $set: { 'communityBoost.reminderSent': true } }).catch(() => null);
  }
}, 60 * 1000);

async function start() {
  await mongoose.connect(process.env.MONGODB_URL);
  console.log('MongoDB connected.');

  await fs.mkdir(uploadFolder, { recursive: true });
  UploadedFile.find({}, { name: 1 }).lean().then(async docs => {
    let n = 0;
    for (const d of docs) { if (!fsSync.existsSync(path.join(uploadFolder, d.name)) && await restoreUploadToDisk(d.name)) n++; }
    if (n) console.log(`[Upload] restored ${n} file(s) from MongoDB.`);
  }).catch(e => console.warn('[Upload] restore skipped:', e.message));

  // Open Render's required port before waiting for Discord's gateway.
  app.listen(port, '0.0.0.0', () => {
    console.log(`Jenny API listening on port ${port}`);
    const keepAliveUrl = process.env.KEEP_ALIVE_URL;
    if (keepAliveUrl) {
      setInterval(() => {
        fetch(keepAliveUrl).catch(() => {});
      }, 10 * 60 * 1000).unref?.();
    }
  });

  // Let the web server stay up and log any Discord login failure.
  client.login(process.env.DISCORD_BOT_TOKEN).catch(error => {
    console.error('Discord login failed:', error);
  });
}

start().catch(error => {
  console.error('Could not start Jenny:', error);
  process.exit(1);
});