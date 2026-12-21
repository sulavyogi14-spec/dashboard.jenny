'use strict';
/**
 * Jenny "Setup Your Server" – copy a Jenny setup from a source server to a target server.
 *
 * Design rules
 *  - BOT-SCOPED: only touches what Jenny manages (channels/categories/roles it is asked to build and the
 *    GuildSettings fields that belong to the selected Jenny modules). Never edits server name/icon,
 *    verification level, other bots' settings, members, emojis, webhooks, etc.
 *  - PRE-FLIGHT: nothing is created until /preview has been shown and /run is confirmed.
 *  - SAFE: the target is re-validated server-side on every call (user must really manage it, Jenny must be in it,
 *    Jenny must have the permissions it needs, per-module blacklists are honoured).
 *  - REVERSIBLE: every run records what it created + the previous values of the settings it replaced, so
 *    /rollback can undo it.
 *
 * Wire-up (see server.js):  require('./setup_clone').registerSetupRoutes({ app, client, ... })
 */

const crypto = require('node:crypto');

const SNOWFLAKE = /^\d{16,21}$/;

// Channel types (discord.js ChannelType numeric values)
const T_TEXT = 0, T_VOICE = 2, T_CATEGORY = 4, T_ANNOUNCEMENT = 5, T_STAGE = 13, T_FORUM = 15;
const SUPPORTED_TYPES = new Set([T_TEXT, T_VOICE, T_ANNOUNCEMENT, T_STAGE, T_FORUM]);
const COMMUNITY_ONLY = new Set([T_ANNOUNCEMENT, T_STAGE, T_FORUM]);

const MODULES = [
  { id: 'channels',      label: 'Channels & Categories',     desc: 'Categories, text/voice/forum channels, topics and order.', blacklist: null },
  { id: 'permissions',   label: 'Channel & Role Permissions', desc: 'Roles plus per-channel permission overwrites.',             blacklist: null },
  { id: 'welcomer',      label: 'Welcomer',                  desc: 'Join/leave/boost messages, banner, embed and text.',        blacklist: 'welcomer' },
  { id: 'ai',            label: 'AI Persona & Channels',     desc: 'AI Jenny persona, reply mode and channel lists.',            blacklist: 'ai-jenny' },
  { id: 'antiraid',      label: 'Anti-Raid Rules',           desc: 'Join limits, account age, action and bypass roles.',         blacklist: 'anti-raid' },
  { id: 'reactionroles', label: 'Reaction Roles',            desc: 'Auto-React role panels (re-publish them in the target).',    blacklist: 'auto-react' },
  { id: 'logging',       label: 'Logging',                   desc: 'Log channels, per-event logging and invite tracker.',        blacklist: 'logging' },
  { id: 'triggers',      label: 'Sticky & Keyword Triggers', desc: 'Sticky messages and keyword triggers.',                      blacklist: 'messages' }
];
const MODULE_IDS = new Set(MODULES.map(m => m.id));
const MODE_IDS = new Set(['skip', 'merge', 'overwrite']);

// Settings fields owned by each settings-backed module (everything else is never written).
const MODULE_FIELDS = {
  welcomer: ['welcomeEnabled', 'welcomeChannelId', 'welcomeMessage', 'welcomeMessageMode', 'welcomeVisualMode',
    'welcomeColor', 'welcomeTheme', 'welcomeBannerText', 'welcomeMediaUrl', 'welcomeEmbed', 'welcomeEvents'],
  ai: ['aiJenny'],
  antiraid: ['antiRaid'],
  reactionroles: ['autoReactPanels'],
  logging: ['logChannelId', 'logging', 'inviteTracker'],
  triggers: ['messagesConfig']
};

const PERM_LABELS = {
  ManageChannels: 'Manage Channels',
  ManageRoles: 'Manage Roles',
  ViewChannel: 'View Channels',
  SendMessages: 'Send Messages',
  EmbedLinks: 'Embed Links'
};
const REQUIRED_PERMS = Object.keys(PERM_LABELS);

// ---------- generic helpers ----------
const lc = s => String(s || '').trim().toLowerCase();
const clone = v => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const typeFamilyLabel = t => (t === T_VOICE ? 'voice' : t === T_FORUM ? 'forum' : t === T_STAGE ? 'stage' : t === T_ANNOUNCEMENT ? 'announcement' : 'text');

const ID_KEY = /(channel|role|categor)/i;                      // keys whose snowflake values are channel/role ids
const STRIP_KEY = /^(last)?(published)?message(s)?id(s)?$|^published(at|message)|^lastsent|^lastpost/i; // runtime ids that are meaningless in another server
const REQUIRED_ROLE_KEY = /^role(id)?$/i;                      // an entry whose role can't be mapped is useless -> drop it
const DROP = Symbol('drop');

/**
 * Deep-copies a config while re-pointing channel/role ids from the source server to the target server.
 * Unmapped ids are cleared (never left pointing at the source server). Runtime message ids are stripped.
 */
function remapDeep(val, idMap, stats, parentKey = '') {
  if (Array.isArray(val)) {
    const out = [];
    for (const item of val) {
      if (typeof item === 'string' && SNOWFLAKE.test(item) && ID_KEY.test(parentKey)) {
        const m = idMap.get(item);
        if (m) out.push(m); else stats.dropped++;
      } else if (item && typeof item === 'object') {
        const r = remapDeep(item, idMap, stats, parentKey);
        if (r !== DROP) out.push(r);
      } else {
        out.push(item);
      }
    }
    return out;
  }
  if (val && typeof val === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (STRIP_KEY.test(k)) continue;
      if (typeof v === 'string' && SNOWFLAKE.test(v) && ID_KEY.test(k)) {
        const m = idMap.get(v);
        if (m) {
          out[k] = m;
        } else {
          out[k] = '';
          stats.dropped++;
          if (REQUIRED_ROLE_KEY.test(k)) return DROP;
        }
      } else {
        const r = remapDeep(v, idMap, stats, k);
        if (r !== DROP) out[k] = r;
      }
    }
    return out;
  }
  return val;
}

function guildIconUrl(g) {
  return g?.icon ? `https://cdn.discordapp.com/icons/${g.id}/${g.icon}.png?size=128` : null;
}

function registerSetupRoutes(deps) {
  const {
    app, client, mongoose, GuildSettings, PermissionsBitField,
    requireLogin, requireGuildAccess, ID_PATTERN,
    fetchSettings, validateSettings, fetchEditBotGuildDoc, resolveBlacklistAccess,
    syncSavedSettings
  } = deps;

  const F = PermissionsBitField.Flags;

  // ---------- run log (for rollback + history) ----------
  const runSchema = new mongoose.Schema({
    runId: { type: String, unique: true, index: true },
    userId: String,
    username: String,
    sourceGuildId: String,
    targetGuildId: { type: String, index: true },
    modules: [String],
    mode: String,
    status: { type: String, default: 'running' },    // running | completed | partial | failed
    steps: { type: mongoose.Schema.Types.Mixed, default: [] },
    warnings: { type: [String], default: [] },
    before: mongoose.Schema.Types.Mixed,
    after: mongoose.Schema.Types.Mixed,
    changes: { type: [mongoose.Schema.Types.Mixed], default: [] },
    created: { type: mongoose.Schema.Types.Mixed, default: () => ({ categories: [], channels: [], roles: [] }) },
    updatedBackup: { type: mongoose.Schema.Types.Mixed, default: () => ({ channels: [], roles: [] }) },
    settingsBackup: { type: mongoose.Schema.Types.Mixed, default: null },   // { hadDoc, fields: {...}, touched: [...] }
    rolledBack: { type: Boolean, default: false },
    rollbackResult: { type: mongoose.Schema.Types.Mixed, default: null },
    startedAt: { type: Date, default: Date.now },
    finishedAt: Date
  }, { minimize: false });
  const SetupRun = mongoose.models.SetupRun || mongoose.model('SetupRun', runSchema);

  const liveRuns = new Map();          // runId -> in-memory run state (fast progress polling)
  const activeByTarget = new Map();    // targetGuildId -> runId (one run per target at a time)

  // ---------- permission / access helpers ----------
  async function botMember(guild, force = false) {
    if (force) {
      try { await guild.roles.fetch(undefined, { force: true }); } catch { /* ignore */ }
      const me = await guild.members.fetchMe({ force: true }).catch(() => null);
      if (me) return me;
    }
    return guild.members.me || await guild.members.fetchMe().catch(() => null);
  }

  async function botStatus(guild, force = false) {
    const me = await botMember(guild, force);
    if (!me) return { ok: false, missing: REQUIRED_PERMS.map(p => PERM_LABELS[p]), topRolePosition: -1, isAdmin: false };
    const isAdmin = me.permissions.has(F.Administrator);
    const missing = isAdmin ? [] : REQUIRED_PERMS.filter(p => !me.permissions.has(F[p])).map(p => PERM_LABELS[p]);
    return { ok: missing.length === 0, missing, topRolePosition: me.roles.highest?.position ?? -1, isAdmin, bits: me.permissions.bitfield };
  }

  function setupInviteUrl(guildId, state, extra = 0n) {
    const bits = REQUIRED_PERMS.reduce((acc, p) => acc | F[p], BigInt(process.env.BOT_PERMISSIONS || '268443712')) | extra;
    const u = new URL('https://discord.com/oauth2/authorize');
    u.searchParams.set('client_id', process.env.DISCORD_CLIENT_ID);
    u.searchParams.set('permissions', bits.toString());
    u.searchParams.set('scope', 'bot applications.commands');
    u.searchParams.set('guild_id', guildId);
    u.searchParams.set('disable_guild_select', 'true');
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('redirect_uri', process.env.DISCORD_REDIRECT_URI);
    u.searchParams.set('state', state);
    return u.toString();
  }

  // Live check that the signed-in user really manages the guild (session data can be stale).
  async function userManagesGuild(guild, userId) {
    try {
      if (guild.ownerId === userId) return true;
      const member = await guild.members.fetch(userId);
      return member.permissions.has(F.Administrator) || member.permissions.has(F.ManageGuild);
    } catch {
      return false;
    }
  }

  async function getBlacklist(guildId, userId) {
    const doc = await fetchEditBotGuildDoc(String(guildId), String(userId));
    return resolveBlacklistAccess(doc, userId);
  }

  // Validates a target server for this request. Returns { tgt } or { error: {status, body} }.
  async function authorizeTarget(req, sourceId, targetId) {
    if (!ID_PATTERN.test(String(targetId || ''))) return { error: { status: 400, body: { error: 'Invalid target server.' } } };
    if (String(targetId) === String(sourceId)) return { error: { status: 400, body: { error: 'Pick a different server as the target.' } } };
    const inSession = (req.session.servers || []).some(s => s.id === targetId);
    if (!inSession) return { error: { status: 403, body: { error: 'You cannot manage that Discord server.' } } };
    const tgt = client.guilds.cache.get(targetId);
    if (!tgt) return { error: { status: 409, body: { error: 'Jenny is not in the target server yet.', inviteUrl: `/auth/setup-invite?target=${targetId}&source=${sourceId}` } } };
    const uid = String(req.session.user?.id || '');
    if (!(await userManagesGuild(tgt, uid))) return { error: { status: 403, body: { error: 'You need Manage Server permission in the target server.' } } };
    try {
      const bl = await getBlacklist(targetId, uid);
      if (bl.dashboardBlacklisted) return { error: { status: 403, body: { error: 'You are blacklisted from the dashboard in the target server.', blacklisted: true } } };
    } catch { /* fail open like the rest of the dashboard */ }
    return { tgt };
  }

  function parseBody(body) {
    const modules = [...new Set((Array.isArray(body?.modules) ? body.modules : []).map(String))].filter(m => MODULE_IDS.has(m));
    const mode = MODE_IDS.has(body?.mode) ? body.mode : 'skip';
    return { modules, mode };
  }

  // ---------- state snapshots ----------
  const isOn = v => (v ? 'On' : 'Off');
  function welcomerOn(s) {
    return Boolean(s.welcomeEnabled || (s.welcomeEvents?.join?.enabled && s.welcomeEvents.join.messages?.length));
  }
  function moduleConfigured(id, s) {
    switch (id) {
      case 'welcomer': return welcomerOn(s) || Boolean(s.welcomeChannelId);
      case 'ai': return Boolean(s.aiJenny?.enabled || s.aiJenny?.autoReplyEnabled);
      case 'antiraid': return Boolean(s.antiRaid?.enabled || s.antiRaid?.on);
      case 'reactionroles': return (s.autoReactPanels || []).length > 0;
      case 'logging': return Boolean(s.logging?.enabled || s.logChannelId);
      case 'triggers': return (s.messagesConfig?.sticky?.length || 0) + (s.messagesConfig?.triggers?.length || 0) > 0;
      default: return false;
    }
  }

  async function snapshot(guild) {
    const [chans, roles, s] = await Promise.all([guild.channels.fetch(), guild.roles.fetch(), fetchSettings(guild.id)]);
    const all = [...chans.values()].filter(Boolean);
    return {
      categories: all.filter(c => c.type === T_CATEGORY).length,
      channels: all.filter(c => c.type !== T_CATEGORY && !c.isThread?.()).length,
      roles: Math.max(0, roles.size - 1),
      welcomer: isOn(welcomerOn(s)),
      antiRaid: isOn(s.antiRaid?.enabled || s.antiRaid?.on),
      aiJenny: isOn(s.aiJenny?.enabled),
      logging: isOn(s.logging?.enabled),
      reactionPanels: (s.autoReactPanels || []).length,
      sticky: s.messagesConfig?.sticky?.length || 0,
      triggers: s.messagesConfig?.triggers?.length || 0
    };
  }

  // ids Jenny created in previous (non rolled-back) setup runs -> safe to "overwrite"
  async function managedIds(targetGuildId) {
    const runs = await SetupRun.find({ targetGuildId, rolledBack: false }).select('created').lean();
    const out = { channels: new Set(), roles: new Set() };
    for (const r of runs) {
      for (const id of [...(r.created?.categories || []), ...(r.created?.channels || [])]) out.channels.add(id);
      for (const id of (r.created?.roles || [])) out.roles.add(id);
    }
    return out;
  }

  // ---------- source reading ----------
  async function readSource(src) {
    const [chans, roles] = await Promise.all([src.channels.fetch(), src.roles.fetch()]);
    const all = [...chans.values()].filter(c => c && !c.isThread?.());
    const categories = all.filter(c => c.type === T_CATEGORY).sort((a, b) => a.rawPosition - b.rawPosition);
    const children = parentId => all
      .filter(c => c.type !== T_CATEGORY && (c.parentId || null) === parentId)
      .sort((a, b) => a.rawPosition - b.rawPosition);
    const supported = c => SUPPORTED_TYPES.has(c.type);
    const roleList = [...roles.values()]
      .filter(r => r.id !== src.id && !r.managed)
      .sort((a, b) => b.position - a.position);
    return { all, categories, children, supported, roleList };
  }

  async function sourceSummary(src, s) {
    const rd = await readSource(src);
    const chCount = rd.all.filter(c => c.type !== T_CATEGORY && rd.supported(c)).length;
    let overwriteChannels = 0;
    for (const c of rd.all) {
      if ([...(c.permissionOverwrites?.cache?.values() || [])].some(o => o.type === 0)) overwriteChannels++;
    }
    return {
      categories: rd.categories.length,
      channels: chCount,
      roles: rd.roleList.length,
      overwriteChannels,
      welcomer: welcomerOn(s),
      ai: Boolean(s.aiJenny?.enabled),
      aiChannels: (s.aiJenny?.autoReplyChannelIds || []).length,
      antiraid: Boolean(s.antiRaid?.enabled || s.antiRaid?.on),
      panels: (s.autoReactPanels || []).length,
      logging: Boolean(s.logging?.enabled),
      sticky: s.messagesConfig?.sticky?.length || 0,
      triggers: s.messagesConfig?.triggers?.length || 0
    };
  }

  // ---------- planning (shared by preview + run) ----------
  async function buildPlan({ src, tgt, modules, mode, userId }) {
    const [rd, tgtChans, tgtRoles, bot, managed, tgtSettings, srcSettings] = await Promise.all([
      readSource(src), tgt.channels.fetch(), tgt.roles.fetch(), botStatus(tgt),
      managedIds(tgt.id), fetchSettings(tgt.id), fetchSettings(src.id)
    ]);

    const hasModule = id => modules.includes(id);
    const blockers = [];
    const warnings = [];
    const conflicts = [];
    const moduleRows = [];

    if (!bot.ok) blockers.push(`Jenny is missing permissions in the target: ${bot.missing.join(', ')}.`);
    const community = tgt.features?.includes('COMMUNITY');

    // Blacklists (user + guild) on either side remove a module from the plan
    const blockedModules = new Set();
    try {
      const [blSrc, blTgt] = await Promise.all([getBlacklist(src.id, userId), getBlacklist(tgt.id, userId)]);
      for (const m of MODULES) {
        if (m.blacklist && (blSrc.moduleBlacklisted(m.blacklist) || blTgt.moduleBlacklisted(m.blacklist))) blockedModules.add(m.id);
      }
    } catch { /* ignore */ }

    const tgtAll = [...tgtChans.values()].filter(c => c && !c.isThread?.());
    const tgtCats = tgtAll.filter(c => c.type === T_CATEGORY);
    const catByName = new Map(tgtCats.map(c => [lc(c.name), c]));
    const tgtRoleList = [...tgtRoles.values()];
    const roleByName = new Map(tgtRoleList.filter(r => r.id !== tgt.id).map(r => [lc(r.name), r]));

    const plan = { categories: 0, channels: 0, roles: 0, overwriteChannels: 0, maskedBits: 0, skippedChannels: 0 };
    const unsupported = [];

    // ---- roles
    if (hasModule('permissions')) {
      for (const r of rd.roleList) {
        const ex = roleByName.get(lc(r.name));
        if (!ex) { plan.roles++; continue; }
        const mgd = managed.roles.has(ex.id);
        const above = ex.position >= bot.topRolePosition && !bot.isAdmin;
        let outcome;
        if (mode === 'skip') outcome = 'Keep existing role, reuse it for permissions';
        else if (mode === 'merge') { outcome = `Create as "${r.name} (2)"`; plan.roles++; }
        else if (mgd && !above) outcome = 'Update this Jenny-created role';
        else outcome = mgd ? 'Above Jenny\'s top role — kept as is' : 'Not created by Jenny — kept as is';
        conflicts.push({ type: 'role', name: r.name, existing: `Role exists${above ? ' (above Jenny\'s top role)' : ''}`, managed: mgd, hierarchy: above, outcome });
      }
      if (tgtRoleList.length - 1 + plan.roles > 250) blockers.push('Creating these roles would exceed Discord\'s 250 role limit in the target.');
      const adminRoles = rd.roleList.filter(r => r.permissions.has(F.Administrator)).length;
      if (adminRoles) warnings.push(`${adminRoles} role(s) have Administrator in the source. Administrator is never copied; those roles are created without it.`);
    }

    // ---- channels
    if (hasModule('channels')) {
      for (const cat of rd.categories) {
        const ex = catByName.get(lc(cat.name));
        if (ex) conflicts.push({ type: 'category', name: cat.name, existing: 'Category exists', managed: managed.channels.has(ex.id), outcome: mode === 'overwrite' && managed.channels.has(ex.id) ? 'Reuse and sync permissions' : 'Reuse it (never duplicated)' });
        else plan.categories++;
      }
      const planChild = (c, parentTgtId, parentName) => {
        if (!rd.supported(c)) { unsupported.push(c.name); return; }
        if (COMMUNITY_ONLY.has(c.type) && !community && c.type !== T_ANNOUNCEMENT) { unsupported.push(`${c.name} (${typeFamilyLabel(c.type)} needs Community)`); return; }
        const ex = tgtAll.find(t => t.type === c.type && lc(t.name) === lc(c.name) && (t.parentId || null) === (parentTgtId || null));
        if (!ex) { plan.channels++; return; }
        const mgd = managed.channels.has(ex.id);
        let outcome;
        if (mode === 'skip') { outcome = 'Keep existing, link settings to it'; plan.skippedChannels++; }
        else if (mode === 'merge') { outcome = `Create as "${c.name}-2"`; plan.channels++; }
        else if (mgd) outcome = 'Update this Jenny-created channel';
        else { outcome = 'Not created by Jenny — kept as is'; plan.skippedChannels++; }
        conflicts.push({ type: 'channel', name: `${parentName ? parentName + ' / ' : ''}#${c.name}`, existing: 'Channel exists', managed: mgd, outcome });
      };
      for (const cat of rd.categories) {
        const ex = catByName.get(lc(cat.name));
        for (const c of rd.children(cat.id)) planChild(c, ex ? ex.id : null, cat.name);
      }
      for (const c of rd.children(null)) planChild(c, null, '');

      const nonCat = tgtAll.filter(c => c.type !== T_CATEGORY).length;
      if (nonCat + tgtCats.length + plan.channels + plan.categories > 500) blockers.push('This would exceed Discord\'s 500 channel limit in the target.');
      if (unsupported.length) warnings.push(`Not copied (unsupported here): ${unsupported.slice(0, 6).join(', ')}${unsupported.length > 6 ? '…' : ''}.`);
      const announce = rd.all.some(c => c.type === T_ANNOUNCEMENT);
      if (announce && !community) warnings.push('Announcement channels will be created as normal text channels because the target is not a Community server.');
    }

    // ---- permission overwrites + masking
    if (hasModule('permissions') && hasModule('channels')) {
      const botBits = bot.isAdmin ? null : (bot.bits || 0n);
      for (const c of rd.all) {
        if (!rd.supported(c) && c.type !== T_CATEGORY) continue;
        let hasRoleOw = false;
        for (const ow of c.permissionOverwrites?.cache?.values() || []) {
          if (ow.type !== 0) continue;
          hasRoleOw = true;
          if (botBits !== null) {
            const lost = (ow.allow.bitfield | ow.deny.bitfield) & ~botBits;
            if (lost) plan.maskedBits++;
          }
        }
        if (hasRoleOw) plan.overwriteChannels++;
      }
      if (plan.maskedBits) warnings.push(`Jenny can only set permissions it has itself, so some overwrite bits on ${plan.maskedBits} item(s) will be left out. Give Jenny Administrator or the missing permissions to copy them exactly.`);
    } else if (hasModule('permissions') && !hasModule('channels')) {
      warnings.push('Permission overwrites need "Channels & Categories" too; only roles will be created.');
    }

    // ---- settings modules
    for (const m of MODULES) {
      if (!MODULE_FIELDS[m.id] || !hasModule(m.id)) continue;
      const row = { id: m.id, label: m.label, action: 'apply', note: '' };
      if (blockedModules.has(m.id)) {
        row.action = 'blocked'; row.note = 'You are blacklisted from this module';
      } else if (!moduleConfigured(m.id, srcSettings)) {
        row.action = 'skip'; row.note = 'Nothing configured in the source';
      } else if (moduleConfigured(m.id, tgtSettings)) {
        conflicts.push({ type: 'module', name: m.label, existing: 'Already configured in target', managed: true,
          outcome: mode === 'overwrite' ? 'Replace with source settings' : (mode === 'merge' && (m.id === 'reactionroles' || m.id === 'triggers')) ? 'Add new items, keep existing' : 'Keep target settings' });
        if (mode === 'overwrite') { row.action = 'apply'; row.note = 'Replaces target settings'; }
        else if (mode === 'merge' && (m.id === 'reactionroles' || m.id === 'triggers')) { row.action = 'append'; row.note = 'Adds to target'; }
        else { row.action = 'skip'; row.note = 'Target already configured'; }
      } else {
        row.note = 'Target not configured yet';
      }
      moduleRows.push(row);
    }
    if (hasModule('channels')) moduleRows.unshift({ id: 'channels', label: 'Channels & Categories', action: 'apply', note: `+${plan.channels} channels, +${plan.categories} categories` });
    if (hasModule('permissions')) moduleRows.splice(hasModule('channels') ? 1 : 0, 0, { id: 'permissions', label: 'Channel & Role Permissions', action: 'apply', note: `+${plan.roles} roles, ${plan.overwriteChannels} overwrite sets` });

    return { rd, tgtAll, tgtRoleList, bot, managed, tgtSettings, srcSettings, blockedModules, community, plan, conflicts, warnings, blockers, moduleRows };
  }

  // ---------- target list ----------
  async function classifyServer(s, sourceId) {
    const guild = client.guilds.cache.get(s.id);
    const base = { id: s.id, name: s.name, icon: s.icon ? `https://cdn.discordapp.com/icons/${s.id}/${s.icon}.png?size=64` : null };
    if (!guild) return { ...base, group: 'invite', inviteUrl: `/auth/setup-invite?target=${s.id}&source=${sourceId}` };
    const bot = await botStatus(guild);
    return {
      ...base,
      group: bot.ok ? 'ready' : 'permissions',
      memberCount: guild.memberCount ?? null,
      missing: bot.missing,
      fixUrl: bot.ok ? null : `/auth/setup-invite?target=${s.id}&source=${sourceId}`
    };
  }

  // =====================================================================================
  // ROUTES
  // =====================================================================================

  // Source overview: what can be copied from this server + which modules are available.
  app.get('/api/guilds/:guildId/setup/overview', requireLogin, requireGuildAccess, async (req, res) => {
    try {
      const s = await fetchSettings(req.guild.id);
      const summary = await sourceSummary(req.guild, s);
      let blacklisted = [];
      try {
        const bl = await getBlacklist(req.guild.id, req.session.user.id);
        blacklisted = MODULES.filter(m => m.blacklist && bl.moduleBlacklisted(m.blacklist)).map(m => m.id);
      } catch { /* ignore */ }
      const counts = {
        channels: `${summary.channels} channels · ${summary.categories} categories`,
        permissions: `${summary.roles} roles · ${summary.overwriteChannels} overwrite sets`,
        welcomer: summary.welcomer ? 'Enabled' : 'Off',
        ai: summary.ai ? `Enabled · ${summary.aiChannels} channels` : 'Off',
        antiraid: summary.antiraid ? 'Enabled' : 'Off',
        reactionroles: `${summary.panels} panel${summary.panels === 1 ? '' : 's'}`,
        logging: summary.logging ? 'Enabled' : 'Off',
        triggers: `${summary.sticky} sticky · ${summary.triggers} triggers`
      };
      res.set('Cache-Control', 'no-store');
      res.json({
        source: { id: req.guild.id, name: req.guild.name, icon: guildIconUrl(req.guild) },
        modules: MODULES.map(m => ({ id: m.id, label: m.label, desc: m.desc, summary: counts[m.id], blocked: blacklisted.includes(m.id) })),
        summary
      });
    } catch (err) {
      console.error('[Setup] overview failed:', err);
      res.status(500).json({ error: 'Could not read this server\'s Jenny setup.' });
    }
  });

  // Safe target picker: Ready / Needs Bot Invite / Missing Permissions
  const refreshCooldown = new Map();
  app.get('/api/guilds/:guildId/setup/targets', requireLogin, requireGuildAccess, async (req, res) => {
    try {
      const force = req.query.refresh === '1' || req.query.force === 'true';
      const uid = req.session?.user?.id || req.ip;
      if (force && req.session?.accessToken && (Date.now() - (refreshCooldown.get(uid) || 0) > 5000)) {
        refreshCooldown.set(uid, Date.now());
        try {
          const gRes = await fetch('https://discord.com/api/v10/users/@me/guilds', {
            headers: { Authorization: `Bearer ${req.session.accessToken}` }
          });
          if (gRes.ok) {
            const list = await gRes.json();
            if (Array.isArray(list)) {
              req.session.servers = list.filter(g => (BigInt(g.permissions || 0) & 0x20n) === 0x20n || g.owner);
            }
          }
        } catch { /* fallback to cached session.servers */ }
      }
      const servers = (req.session.servers || []).filter(s => s.id !== req.guild.id);
      const rows = await Promise.all(servers.map(s => classifyServer(s, req.guild.id)));
      const by = g => rows.filter(r => r.group === g).sort((a, b) => String(a.name).localeCompare(String(b.name)));
      res.set('Cache-Control', 'no-store');
      res.json({ ready: by('ready'), invite: by('invite'), permissions: by('permissions') });
    } catch (err) {
      console.error('[Setup] targets failed:', err);
      res.status(500).json({ error: 'Could not load your servers.' });
    }
  });

  // Target server structure (channels + roles) for selective remove/add picker
  app.get('/api/guilds/:guildId/setup/targets/:targetId/structure', requireLogin, requireGuildAccess, async (req, res) => {
    try {
      const guild = client.guilds.cache.get(req.params.targetId);
      if (!guild) return res.status(404).json({ error: 'Target server not found or Jenny is not in it.' });
      const channels = [...(await guild.channels.fetch()).values()]
        .filter(Boolean)
        .sort((a, b) => (a.rawPosition ?? 0) - (b.rawPosition ?? 0))
        .map(c => ({
          id: c.id,
          name: c.name,
          type: c.type,
          parentId: c.parentId || null,
          overwritesCount: c.permissionOverwrites?.cache?.size || 0
        }));
      const roles = [...(await guild.roles.fetch()).values()]
        .filter(r => r.id !== guild.id && !r.managed)
        .sort((a, b) => b.position - a.position)
        .map(r => ({
          id: r.id,
          name: r.name,
          color: r.hexColor || '#99aab5',
          position: r.position
        }));
      res.json({ channels, roles });
    } catch (err) {
      res.status(500).json({ error: err.message || 'Could not load target server structure.' });
    }
  });

  // One-click permission re-check for a single target (fresh data, not cache)
  app.post('/api/guilds/:guildId/setup/targets/:targetId/check', requireLogin, requireGuildAccess, async (req, res) => {
    const s = (req.session.servers || []).find(x => x.id === req.params.targetId);
    if (!s || s.id === req.guild.id) return res.status(403).json({ error: 'You cannot manage that Discord server.' });
    const guild = client.guilds.cache.get(s.id);
    if (!guild) return res.json({ group: 'invite', inviteUrl: `/auth/setup-invite?target=${s.id}&source=${req.guild.id}` });
    const bot = await botStatus(guild, true);
    res.json({ group: bot.ok ? 'ready' : 'permissions', missing: bot.missing, id: s.id, name: s.name });
  });

  // Pre-flight: Server Info + Setup Plan + Conflict Check. Creates/changes nothing.
  app.post('/api/guilds/:guildId/setup/preview', requireLogin, requireGuildAccess, async (req, res) => {
    try {
      const { modules, mode } = parseBody(req.body);
      const actionMode = ['add_only', 'selective', 'replace_all'].includes(req.body?.actionMode) ? req.body.actionMode : 'add_only';
      const removeIds = actionMode === 'selective' && Array.isArray(req.body?.removeIds) ? req.body.removeIds.map(String) : [];
      const addIds = actionMode === 'selective' && Array.isArray(req.body?.addIds) ? req.body.addIds.map(String) : [];
      if (!modules.length) return res.status(400).json({ error: 'Pick at least one thing to copy.' });
      const auth = await authorizeTarget(req, req.guild.id, req.body?.targetGuildId);
      if (auth.error) return res.status(auth.error.status).json(auth.error.body);
      const { tgt } = auth;
      const uid = String(req.session.user.id);
      const p = await buildPlan({ src: req.guild, tgt, modules, mode, userId: uid });
      const snap = await snapshot(tgt);
      res.set('Cache-Control', 'no-store');
      res.json({
        target: {
          id: tgt.id, name: tgt.name, icon: guildIconUrl(tgt), memberCount: tgt.memberCount ?? null,
          channels: snap.channels, categories: snap.categories, roles: snap.roles,
          community: Boolean(p.community),
          bot: { ok: p.bot.ok, missing: p.bot.missing }
        },
        before: snap,
        plan: p.plan,
        modules: p.moduleRows,
        conflicts: p.conflicts,
        warnings: p.warnings,
        blockers: p.blockers,
        canRun: p.blockers.length === 0,
        mode
      });
    } catch (err) {
      console.error('[Setup] preview failed:', err);
      res.status(500).json({ error: 'Could not build the setup plan.' });
    }
  });

  // Execute. Returns immediately with a runId; poll /api/setup/runs/:runId for live progress.
  app.post('/api/guilds/:guildId/setup/run', requireLogin, requireGuildAccess, async (req, res) => {
    try {
      const { modules, mode } = parseBody(req.body);
      const actionMode = ['add_only', 'selective', 'replace_all'].includes(req.body?.actionMode) ? req.body.actionMode : 'add_only';
      const removeIds = actionMode === 'selective' && Array.isArray(req.body?.removeIds) ? req.body.removeIds.map(String) : [];
      const addIds = actionMode === 'selective' && Array.isArray(req.body?.addIds) ? req.body.addIds.map(String) : [];
      if (!modules.length) return res.status(400).json({ error: 'Pick at least one thing to copy.' });
      if (req.body?.confirm !== true) return res.status(400).json({ error: 'Review the setup plan and confirm first.' });
      const auth = await authorizeTarget(req, req.guild.id, req.body?.targetGuildId);
      if (auth.error) return res.status(auth.error.status).json(auth.error.body);
      const { tgt } = auth;
      if (activeByTarget.has(tgt.id)) return res.status(409).json({ error: 'A setup is already running for that server.' });

      const uid = String(req.session.user.id);
      const p = await buildPlan({ src: req.guild, tgt, modules, mode, userId: uid });
      if (p.blockers.length) return res.status(400).json({ error: p.blockers[0], blockers: p.blockers });

      const runId = crypto.randomBytes(12).toString('hex');
      const run = {
        runId, userId: uid, username: req.session.user.username || 'Admin',
        sourceGuildId: req.guild.id, targetGuildId: tgt.id, modules, mode, actionMode, removeIds, addIds,
        status: 'running', steps: [], warnings: [...p.warnings], before: null, after: null, changes: [],
        created: { categories: [], channels: [], roles: [] },
        updatedBackup: { channels: [], roles: [] },
        settingsBackup: null, rolledBack: false, startedAt: new Date()
      };
      liveRuns.set(runId, run);
      activeByTarget.set(tgt.id, runId);
      await SetupRun.create({ ...run });

      executeRun({ run, src: req.guild, tgt, plan: p }).catch(err => {
        console.error('[Setup] run crashed:', err);
        run.status = 'failed';
        run.warnings.push('Setup stopped unexpectedly. You can undo what was created.');
      }).finally(async () => {
        run.finishedAt = new Date();
        activeByTarget.delete(tgt.id);
        await persistRun(run);
        setTimeout(() => liveRuns.delete(runId), 10 * 60 * 1000).unref?.();
      });

      res.json({ runId });
    } catch (err) {
      console.error('[Setup] run start failed:', err);
      res.status(500).json({ error: 'Could not start the setup.' });
    }
  });

  function publicRun(r) {
    return {
      runId: r.runId, status: r.status, steps: r.steps, warnings: r.warnings,
      before: r.before, after: r.after, changes: r.changes,
      sourceGuildId: r.sourceGuildId, targetGuildId: r.targetGuildId,
      modules: r.modules, mode: r.mode,
      rolledBack: r.rolledBack, rollbackResult: r.rollbackResult,
      canRollback: !r.rolledBack && r.status !== 'running' && hasAnythingToUndo(r)
    };
  }
  function hasAnythingToUndo(r) {
    const c = r.created || {};
    return Boolean((c.categories?.length || 0) + (c.channels?.length || 0) + (c.roles?.length || 0) +
      (r.updatedBackup?.channels?.length || 0) + (r.updatedBackup?.roles?.length || 0) + (r.settingsBackup ? 1 : 0));
  }

  async function loadRun(req, res) {
    const runId = String(req.params.runId || '');
    if (!/^[a-f0-9]{24}$/.test(runId)) { res.status(400).json({ error: 'Invalid run.' }); return null; }
    let run = liveRuns.get(runId);
    if (!run) run = await SetupRun.findOne({ runId }).lean();
    if (!run) { res.status(404).json({ error: 'Setup run not found.' }); return null; }
    if (String(run.userId) !== String(req.session.user.id)) { res.status(403).json({ error: 'This setup run belongs to another user.' }); return null; }
    return run;
  }

  app.get('/api/setup/runs/:runId', requireLogin, async (req, res) => {
    const run = await loadRun(req, res);
    if (!run) return;
    res.set('Cache-Control', 'no-store');
    res.json(publicRun(run));
  });

  // Undo: removes only what this run created (and restores what it replaced).
  app.post('/api/setup/runs/:runId/rollback', requireLogin, async (req, res) => {
    try {
      const run = await loadRun(req, res);
      if (!run) return;
      if (run.status === 'running') return res.status(409).json({ error: 'Setup is still running.' });
      if (run.rolledBack) return res.status(409).json({ error: 'This setup was already undone.' });
      const tgt = client.guilds.cache.get(run.targetGuildId);
      if (!tgt) return res.status(409).json({ error: 'Jenny is no longer in the target server.' });
      if (!(await userManagesGuild(tgt, String(req.session.user.id)))) return res.status(403).json({ error: 'You need Manage Server permission in the target server.' });
      if (activeByTarget.has(tgt.id)) return res.status(409).json({ error: 'A setup is running for that server.' });
      activeByTarget.set(tgt.id, run.runId);

      const result = { channelsDeleted: 0, categoriesDeleted: 0, categoriesKept: 0, rolesDeleted: 0, restored: 0, settingsRestored: false, failed: 0 };
      try {
        const reason = `Jenny setup undo by ${req.session.user.username || 'admin'}`;
        const created = run.created || {};

        // channels first, then categories (only if now empty), then roles
        for (const id of created.channels || []) {
          const ch = await tgt.channels.fetch(id).catch(() => null);
          if (!ch) continue;
          try { await ch.delete(reason); result.channelsDeleted++; } catch { result.failed++; }
        }
        for (const id of created.categories || []) {
          const cat = await tgt.channels.fetch(id).catch(() => null);
          if (!cat) continue;
          const stillUsed = [...(await tgt.channels.fetch()).values()].some(c => c && c.parentId === id);
          if (stillUsed) { result.categoriesKept++; continue; }
          try { await cat.delete(reason); result.categoriesDeleted++; } catch { result.failed++; }
        }
        for (const id of created.roles || []) {
          const role = await tgt.roles.fetch(id).catch(() => null);
          if (!role) continue;
          try { await role.delete(reason); result.rolesDeleted++; } catch { result.failed++; }
        }
        // restore items that were updated in place (overwrite mode)
        for (const b of run.updatedBackup?.channels || []) {
          const ch = await tgt.channels.fetch(b.id).catch(() => null);
          if (!ch) continue;
          try {
            await ch.permissionOverwrites.set((b.overwrites || []).map(o => ({ id: o.id, type: o.type, allow: BigInt(o.allow), deny: BigInt(o.deny) })), reason);
            if (b.topic !== undefined && 'setTopic' in ch) await ch.setTopic(b.topic || null, reason);
            result.restored++;
          } catch { result.failed++; }
        }
        for (const b of run.updatedBackup?.roles || []) {
          const role = await tgt.roles.fetch(b.id).catch(() => null);
          if (!role) continue;
          try {
            await role.edit({ color: b.color, hoist: b.hoist, mentionable: b.mentionable, permissions: BigInt(b.permissions), reason });
            result.restored++;
          } catch { result.failed++; }
        }
        // restore the Jenny settings that were replaced
        const sb = run.settingsBackup;
        if (sb && Array.isArray(sb.touched) && sb.touched.length) {
          const $set = {}; const $unset = {};
          for (const f of sb.touched) {
            if (sb.fields && Object.prototype.hasOwnProperty.call(sb.fields, f)) $set[f] = sb.fields[f]; else $unset[f] = '';
          }
          $set.updatedAt = new Date();
          const upd = { $set };
          if (Object.keys($unset).length) upd.$unset = $unset;
          const saved = await GuildSettings.findOneAndUpdate({ guildId: tgt.id }, upd, { new: true }).lean();
          if (saved && syncSavedSettings) { try { syncSavedSettings(tgt.id, saved); } catch { /* ignore */ } }
          result.settingsRestored = true;
        }
      } finally {
        activeByTarget.delete(tgt.id);
      }

      const snapAfter = await snapshot(tgt).catch(() => null);
      await SetupRun.updateOne({ runId: run.runId }, { $set: { rolledBack: true, rollbackResult: result } });
      const live = liveRuns.get(run.runId);
      if (live) { live.rolledBack = true; live.rollbackResult = result; }
      res.json({ success: true, result, after: snapAfter });
    } catch (err) {
      console.error('[Setup] rollback failed:', err);
      res.status(500).json({ error: 'Could not undo the setup.' });
    }
  });

  // Start Discord's bot-invite flow for a target server, then return to the setup screen.
  app.get('/auth/setup-invite', requireLogin, (req, res) => {
    const target = String(req.query.target || '');
    const source = String(req.query.source || '');
    if (!ID_PATTERN.test(target) || !ID_PATTERN.test(source)) return res.status(400).send('Invalid server.');
    const servers = req.session.servers || [];
    if (!servers.some(s => s.id === target) || !servers.some(s => s.id === source)) return res.status(403).send('You cannot manage that Discord server.');
    const state = crypto.randomBytes(24).toString('hex');
    const forProtection = ['nukeguard', 'antiraid'].includes(String(req.query.for));
    // Anti-Raid + Nuke Guard need: ban/kick/timeout, webhooks (replay messages), audit log (who did it)
    const extra = forProtection
      ? (F.ManageWebhooks | F.ViewAuditLog | F.ReadMessageHistory | F.BanMembers | F.KickMembers | F.ModerateMembers | F.ManageMessages)
      : 0n;
    req.session.botInvite = { state, target, source, at: Date.now(), returnTo: forProtection ? String(req.query.for) : 'setup' };
    req.session.save(() => res.redirect(setupInviteUrl(target, state, extra)));
  });

  // =====================================================================================
  // EXECUTION
  // =====================================================================================
  async function persistRun(run) {
    try {
      await SetupRun.updateOne({ runId: run.runId }, { $set: {
        status: run.status, steps: run.steps, warnings: run.warnings, before: run.before, after: run.after,
        changes: run.changes, created: run.created, updatedBackup: run.updatedBackup,
        settingsBackup: run.settingsBackup, finishedAt: run.finishedAt || null
      } });
    } catch (err) {
      console.error('[Setup] could not save run log:', err.message);
    }
  }

  async function executeRun({ run, src, tgt, plan }) {
    const { modules, mode } = run;
    const has = id => modules.includes(id);
    const reason = `Jenny setup (copied from ${src.name}) by ${run.username}`;
    const stats = { dropped: 0 };
    const idMap = new Map();            // source id -> target id (channels, categories, roles)
    idMap.set(src.id, tgt.id);          // @everyone
    const c = { catNew: 0, chNew: 0, chSkipped: 0, chRenamed: 0, rolesNew: 0, rolesSkipped: 0, rolesRenamed: 0, rolesUpdated: 0, chUpdated: 0, overwrites: 0, masked: 0, aiBits: 0 };

    // ---- steps
    const stepDefs = [];
    if (has('permissions')) stepDefs.push({ id: 'roles', label: 'Creating roles' });
    if (has('channels')) stepDefs.push({ id: 'channels', label: 'Creating categories & channels' });
    if (has('permissions') && has('channels')) stepDefs.push({ id: 'overwrites', label: 'Applying permission overwrites' });
    const settingsModules = plan.moduleRows.filter(r => MODULE_FIELDS[r.id]);
    const labelFor = { welcomer: 'Setting welcome messages & banner', ai: 'Applying AI persona & channels', antiraid: 'Enabling anti-raid rules',
      reactionroles: 'Importing reaction role panels', logging: 'Configuring logging', triggers: 'Importing sticky & keyword triggers' };
    for (const r of settingsModules) stepDefs.push({ id: r.id, label: labelFor[r.id] || r.label });
    stepDefs.push({ id: 'verify', label: 'Verifying the result' });
    run.steps = stepDefs.map(s => ({ ...s, status: 'pending', detail: '' }));
    const step = id => run.steps.find(s => s.id === id);
    const setStep = (id, status, detail = '') => { const s = step(id); if (s) { s.status = status; if (detail !== undefined) s.detail = detail; } };

    run.before = await snapshot(tgt);
    await persistRun(run);

    const bot = plan.bot;
    const botBits = bot.isAdmin ? null : (bot.bits || 0n);
    const maskBits = bits => (botBits === null ? bits : bits & botBits);
    let overwriteChannelCount = 0;

    // ---------------- roles ----------------
    const roleByName = new Map(plan.tgtRoleList.filter(r => r.id !== tgt.id).map(r => [lc(r.name), r]));
    if (has('permissions')) {
      setStep('roles', 'running', '0/' + plan.rd.roleList.length);
      let done = 0;
      let roleCount = plan.tgtRoleList.length;
      try {
        for (const r of plan.rd.roleList) {
          done++;
          const ex = roleByName.get(lc(r.name));
          const above = ex && ex.position >= bot.topRolePosition && !bot.isAdmin;
          let perms = r.permissions.bitfield & ~F.Administrator;
          const masked = maskBits(perms);
          if (masked !== perms) c.masked++;
          perms = masked;
          try {
            if (ex && mode === 'skip') { idMap.set(r.id, ex.id); c.rolesSkipped++; }
            else if (ex && mode === 'overwrite') {
              if (plan.managed.roles.has(ex.id) && !above && !ex.managed) {
                run.updatedBackup.roles.push({ id: ex.id, color: ex.color, hoist: ex.hoist, mentionable: ex.mentionable, permissions: ex.permissions.bitfield.toString() });
                await ex.edit({ color: r.color, hoist: r.hoist, mentionable: r.mentionable, permissions: perms, reason });
                c.rolesUpdated++;
              } else c.rolesSkipped++;
              idMap.set(r.id, ex.id);
            } else {
              if (roleCount >= 250) { run.warnings.push('Reached the 250 role limit; remaining roles were skipped.'); break; }
              let name = r.name;
              if (ex) { name = `${r.name} (2)`.slice(0, 100); c.rolesRenamed++; }
              const created = await tgt.roles.create({ name, color: r.color, hoist: r.hoist, mentionable: r.mentionable, permissions: perms, reason });
              run.created.roles.push(created.id);
              idMap.set(r.id, created.id);
              roleCount++; c.rolesNew++;
            }
          } catch (err) {
            run.warnings.push(`Role "${r.name}" could not be created: ${String(err.message || err).slice(0, 80)}`);
          }
          setStep('roles', 'running', `${done}/${plan.rd.roleList.length}`);
        }
        setStep('roles', 'done', `${c.rolesNew} created${c.rolesSkipped ? `, ${c.rolesSkipped} reused` : ''}${c.rolesUpdated ? `, ${c.rolesUpdated} updated` : ''}`);
      } catch (err) {
        setStep('roles', 'error', String(err.message || err).slice(0, 100));
      }
      await persistRun(run);
    }
    // For role mapping when roles module is off (or role was skipped): match by name against what exists now
    for (const r of plan.rd.roleList) {
      if (idMap.has(r.id)) continue;
      const ex = roleByName.get(lc(r.name));
      if (ex) idMap.set(r.id, ex.id);
    }

    // ---------------- channels ----------------
    const tgtAll = plan.tgtAll;
    const catByName = new Map(tgtAll.filter(x => x.type === T_CATEGORY).map(x => [lc(x.name), x]));
    const usedNames = new Map();     // parentId -> Set(lc names) of names in use (incl. ones we create)
    const namesIn = parentId => {
      const key = parentId || 'root';
      if (!usedNames.has(key)) usedNames.set(key, new Set(tgtAll.filter(x => x.type !== T_CATEGORY && (x.parentId || null) === (parentId || null)).map(x => `${x.type}:${lc(x.name)}`)));
      return usedNames.get(key);
    };

    const buildOverwrites = src_ch => {
      if (!has('permissions')) return undefined;
      const out = [];
      for (const ow of src_ch.permissionOverwrites?.cache?.values() || []) {
        if (ow.type !== 0) continue;                    // member overwrites are not portable between servers
        const tid = idMap.get(ow.id);
        if (!tid) continue;
        const allow = maskBits(ow.allow.bitfield); const deny = maskBits(ow.deny.bitfield);
        if (allow !== ow.allow.bitfield || deny !== ow.deny.bitfield) c.masked++;
        out.push({ id: tid, type: 0, allow, deny });
      }
      if (out.length && botBits !== null && client.user) {
        // keep Jenny able to see/manage what it just built even if @everyone is denied
        out.push({ id: client.user.id, type: 1, allow: F.ViewChannel | F.SendMessages | F.ReadMessageHistory | F.EmbedLinks | F.ManageChannels, deny: 0n });
      }
      return out.length ? out : undefined;
    };

    if (has('channels')) {
      const total = plan.plan.categories + plan.plan.channels;
      let made = 0;
      setStep('channels', 'running', `0/${total}`);
      const tick = () => setStep('channels', 'running', `${made}/${total}`);
      try {
        const createChild = async (sc, parentTgt) => {
          if (!plan.rd.supported(sc)) return;
          let type = sc.type;
          if (COMMUNITY_ONLY.has(type) && !plan.community) {
            if (type === T_ANNOUNCEMENT) type = T_TEXT; else return;
          }
          const parentId = parentTgt?.id || null;
          const ex = tgtAll.find(t => t.type === type && lc(t.name) === lc(sc.name) && (t.parentId || null) === parentId);
          const overwrites = buildOverwrites(sc);
          if (ex) {
            const mgd = plan.managed.channels.has(ex.id);
            if (mode === 'overwrite' && mgd) {
              run.updatedBackup.channels.push({
                id: ex.id, topic: ex.topic,
                overwrites: [...ex.permissionOverwrites.cache.values()].map(o => ({ id: o.id, type: o.type, allow: o.allow.bitfield.toString(), deny: o.deny.bitfield.toString() }))
              });
              try {
                if (overwrites) await ex.permissionOverwrites.set(overwrites, reason);
                if ('setTopic' in ex && sc.topic !== undefined) await ex.setTopic(sc.topic || null, reason);
                c.chUpdated++; if (overwrites) overwriteChannelCount++;
              } catch (err) { run.warnings.push(`#${sc.name} could not be updated: ${String(err.message || err).slice(0, 80)}`); }
              idMap.set(sc.id, ex.id);
              return;
            }
            if (mode !== 'merge') { idMap.set(sc.id, ex.id); c.chSkipped++; return; }
          }
          let name = sc.name;
          if (ex) {            // merge mode: rename on collision
            let n = 2; while (namesIn(parentId).has(`${type}:${lc(`${sc.name}-${n}`)}`)) n++;
            name = `${sc.name}-${n}`.slice(0, 100); c.chRenamed++;
          }
          const opts = { name, type, parent: parentId || undefined, reason, permissionOverwrites: overwrites };
          if (type === T_TEXT || type === T_ANNOUNCEMENT || type === T_FORUM) { opts.topic = sc.topic || undefined; opts.nsfw = Boolean(sc.nsfw); }
          if (type === T_TEXT) opts.rateLimitPerUser = sc.rateLimitPerUser || 0;
          if (type === T_VOICE || type === T_STAGE) { opts.bitrate = Math.min(sc.bitrate || 64000, tgt.maximumBitrate || 96000); if (type === T_VOICE) opts.userLimit = sc.userLimit || 0; }
          try {
            const created = await tgt.channels.create(opts);
            run.created.channels.push(created.id);
            idMap.set(sc.id, created.id);
            namesIn(parentId).add(`${type}:${lc(name)}`);
            c.chNew++; if (overwrites) overwriteChannelCount++;
          } catch (err) {
            run.warnings.push(`#${sc.name} could not be created: ${String(err.message || err).slice(0, 80)}`);
          }
          made++; tick();
        };

        for (const cat of plan.rd.categories) {
          let tc = catByName.get(lc(cat.name));
          if (!tc) {
            try {
              tc = await tgt.channels.create({ name: cat.name, type: T_CATEGORY, permissionOverwrites: buildOverwrites(cat), reason });
              run.created.categories.push(tc.id);
              catByName.set(lc(cat.name), tc);
              c.catNew++; if (cat.permissionOverwrites?.cache?.size) overwriteChannelCount++;
            } catch (err) {
              run.warnings.push(`Category "${cat.name}" could not be created: ${String(err.message || err).slice(0, 80)}`);
              made++; tick();
              continue;
            }
            made++; tick();
          } else if (mode === 'overwrite' && plan.managed.channels.has(tc.id)) {
            const ow = buildOverwrites(cat);
            if (ow) {
              run.updatedBackup.channels.push({ id: tc.id, overwrites: [...tc.permissionOverwrites.cache.values()].map(o => ({ id: o.id, type: o.type, allow: o.allow.bitfield.toString(), deny: o.deny.bitfield.toString() })) });
              await tc.permissionOverwrites.set(ow, reason).catch(() => {});
              overwriteChannelCount++;
            }
          }
          idMap.set(cat.id, tc.id);
          for (const child of plan.rd.children(cat.id)) await createChild(child, tc);
        }
        for (const child of plan.rd.children(null)) await createChild(child, null);

        setStep('channels', 'done', `${c.catNew} categories, ${c.chNew} channels${c.chSkipped ? `, ${c.chSkipped} reused` : ''}`);
      } catch (err) {
        setStep('channels', 'error', String(err.message || err).slice(0, 100));
      }
      await persistRun(run);
    }
    // map any source channels/categories that were not created (module off, skipped) to same-name existing ones
    {
      const fresh = [...(await tgt.channels.fetch()).values()].filter(x => x && !x.isThread?.());
      for (const sc of plan.rd.all) {
        if (idMap.has(sc.id)) continue;
        const parentName = sc.parentId ? lc(plan.rd.all.find(a => a.id === sc.parentId)?.name) : null;
        const match = fresh.find(t => t.type === sc.type && lc(t.name) === lc(sc.name) &&
          (sc.type === T_CATEGORY || !parentName || lc(fresh.find(f => f.id === t.parentId)?.name) === parentName));
        const loose = match || fresh.find(t => t.type === sc.type && lc(t.name) === lc(sc.name));
        if (loose) idMap.set(sc.id, loose.id);
      }
    }

    if (has('permissions') && has('channels')) {
      setStep('overwrites', 'done', overwriteChannelCount ? `Synced on ${overwriteChannelCount} channels/categories${c.masked ? ` (${c.masked} bits limited by Jenny's permissions)` : ''}` : 'No role overwrites to copy');
    }

    // ---------------- settings modules ----------------
    const activeSettings = plan.moduleRows.filter(r => MODULE_FIELDS[r.id]);
    const toWrite = {};                                  // field -> new value
    const appliedModules = [];
    let existingDoc = null;
    try { existingDoc = await GuildSettings.findOne({ guildId: tgt.id }).lean(); } catch { /* ignore */ }

    // Normalised source values, with channel/role ids re-pointed at the target
    const srcPicked = {};
    for (const r of activeSettings) for (const f of MODULE_FIELDS[r.id]) srcPicked[f] = clone(plan.srcSettings[f]);
    const remapped = remapDeep(srcPicked, idMap, stats);
    const validated = validateSettings({ ...(remapped === DROP ? {} : remapped) });

    for (const row of activeSettings) {
      if (row.action === 'blocked' || row.action === 'skip') {
        setStep(row.id, 'skipped', row.note);
        continue;
      }
      setStep(row.id, 'running', '');
      try {
        if (validated.error) throw new Error(validated.error);
        const val = validated.value;
        const fields = MODULE_FIELDS[row.id];
        for (const f of fields) {
          if (val[f] === undefined) continue;
          if (row.action === 'append' && row.id === 'reactionroles') {
            const have = plan.tgtSettings.autoReactPanels || [];
            const ids = new Set(have.map(p => p.id));
            toWrite[f] = [...have, ...(remapped.autoReactPanels || []).filter(p => !ids.has(p.id)).map(p => ({ ...p, published: false }))];
          } else if (row.action === 'append' && row.id === 'triggers') {
            const have = plan.tgtSettings.messagesConfig || { sticky: [], triggers: [], templates: [] };
            const incoming = val.messagesConfig || { sticky: [], triggers: [] };
            const merge = (a, b) => { const seen = new Set((a || []).map(x => x?.id).filter(Boolean)); return [...(a || []), ...(b || []).filter(x => !x?.id || !seen.has(x.id))]; };
            toWrite.messagesConfig = { sticky: merge(have.sticky, incoming.sticky).slice(0, 20), triggers: merge(have.triggers, incoming.triggers).slice(0, 50), templates: have.templates || [] };
          } else if (row.id === 'triggers') {
            // only sticky + keyword triggers; keep the target's saved templates
            const have = plan.tgtSettings.messagesConfig || {};
            toWrite.messagesConfig = { sticky: val.messagesConfig?.sticky || [], triggers: val.messagesConfig?.triggers || [], templates: have.templates || [] };
          } else if (row.id === 'reactionroles') {
            toWrite[f] = (remapped.autoReactPanels || []).map(p => ({ ...p, published: false }));
          } else {
            toWrite[f] = val[f];
          }
        }
        appliedModules.push(row.id);
        setStep(row.id, 'done', row.action === 'append' ? 'Added to target' : 'Applied');
      } catch (err) {
        setStep(row.id, 'error', String(err.message || err).slice(0, 100));
      }
    }

    if (Object.keys(toWrite).length) {
      try {
        // back up ONLY the fields we are about to change
        const backup = { hadDoc: Boolean(existingDoc), fields: {}, touched: Object.keys(toWrite) };
        for (const f of backup.touched) if (existingDoc && existingDoc[f] !== undefined) backup.fields[f] = clone(existingDoc[f]);
        run.settingsBackup = backup;
        await persistRun(run);

        const setPayload = { ...toWrite, guildId: tgt.id, updatedAt: new Date() };
        if (toWrite.logging) {
          const history = Array.isArray(existingDoc?.loggingHistory) ? [...existingDoc.loggingHistory] : [];
          history.unshift({ at: new Date().toISOString(), user: run.username, summary: `Setup copied from ${src.name}` });
          setPayload.loggingHistory = history.slice(0, 50);
          backup.touched.push('loggingHistory');
          if (existingDoc?.loggingHistory !== undefined) backup.fields.loggingHistory = clone(existingDoc.loggingHistory);
        }
        const saved = await GuildSettings.findOneAndUpdate({ guildId: tgt.id }, { $set: setPayload }, { upsert: true, new: true, runValidators: true }).lean();
        if (syncSavedSettings) { try { syncSavedSettings(tgt.id, saved); } catch (e) { console.warn('[Setup] settings sync skipped:', e.message); } }
      } catch (err) {
        console.error('[Setup] settings write failed:', err);
        for (const id of appliedModules) setStep(id, 'error', 'Could not save');
        run.warnings.push('Settings could not be saved to the target.');
      }
    }
    if (stats.dropped) run.warnings.push(`${stats.dropped} channel/role reference(s) had no match in the target and were cleared. Pick them in the target dashboard.`);
    if (appliedModules.includes('reactionroles')) run.warnings.push('Reaction role panels were imported but not posted. Publish them from Auto-React Roles in the target.');
    if (appliedModules.includes('ai')) run.warnings.push('AI memory is not copied; the target starts fresh.');
    await persistRun(run);

    // ---------------- verify + diff ----------------
    setStep('verify', 'running', '');
    try {
      run.after = await snapshot(tgt);
      const b = run.before, a = run.after;
      const ch = [];
      const dCh = a.channels - b.channels, dCat = a.categories - b.categories, dRoles = a.roles - b.roles;
      if (dCh > 0 || dCat > 0) ch.push({ kind: 'add', text: `+${Math.max(0, dCh)} channels${dCat > 0 ? ` across ${dCat} categor${dCat === 1 ? 'y' : 'ies'}` : ''}` });
      if (dRoles > 0) ch.push({ kind: 'add', text: `+${dRoles} roles` });
      if (c.chUpdated || c.rolesUpdated) ch.push({ kind: 'update', text: `${c.chUpdated + c.rolesUpdated} Jenny-created item(s) updated` });
      if (overwriteChannelCount) ch.push({ kind: 'update', text: `Permissions synced on ${overwriteChannelCount} channel${overwriteChannelCount === 1 ? '' : 's'}` });
      if (appliedModules.includes('welcomer')) ch.push({ kind: 'update', text: `Welcomer ${a.welcomer === 'On' ? 'enabled' : 'configured'} with custom message` });
      if (appliedModules.includes('antiraid')) ch.push({ kind: 'update', text: `Anti-Raid ${a.antiRaid === 'On' ? 'enabled' : 'rules applied'}` });
      if (appliedModules.includes('ai')) ch.push({ kind: 'update', text: `AI Jenny ${a.aiJenny === 'On' ? 'enabled' : 'settings applied'}` });
      if (appliedModules.includes('logging')) ch.push({ kind: 'update', text: `Logging ${a.logging === 'On' ? 'enabled' : 'configured'}` });
      if (appliedModules.includes('reactionroles') && a.reactionPanels !== b.reactionPanels) ch.push({ kind: 'add', text: `+${a.reactionPanels - b.reactionPanels} reaction role panel(s)` });
      if (appliedModules.includes('triggers')) ch.push({ kind: 'update', text: `${a.sticky} sticky · ${a.triggers} keyword triggers` });
      if (!ch.length) ch.push({ kind: 'none', text: 'Nothing needed to change — the target already matched.' });
      run.changes = ch;
      setStep('verify', 'done', '');
    } catch (err) {
      setStep('verify', 'error', 'Could not read final state');
    }

    const hadError = run.steps.some(s => s.status === 'error');
    run.status = hadError || run.warnings.some(w => /could not be (created|updated)/.test(w)) ? 'partial' : 'completed';
  }

  return { SetupRun };
}

module.exports = { registerSetupRoutes, MODULES, remapDeep };