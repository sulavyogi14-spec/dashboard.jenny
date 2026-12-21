'use strict';
/**
 * Jenny Nuke Guard – per-server channel + message backup and auto-restore.
 *
 *  - Every server has its own config (NukeGuardConfig) that its admins control from dashboard.jenny.
 *  - backup_limit (messages kept per channel) is 25 by default and 50 for servers the BOT OWNER authorizes
 *    (BackupAuthorization). That collection is only writable through the strict owner routes below, never
 *    through the normal settings API.
 *  - Messages are buffered in memory per (guild, channel) and flushed to MongoDB in batches.
 *  - When a non-trusted user deletes >= N channels within S seconds, Jenny recreates the deleted
 *    categories/channels (name, topic, order, permission overwrites) and replays the last backed-up
 *    messages through a webhook, paced at 0.45s per message to stay under Discord's webhook rate limit.
 *
 * PRIVACY: backups are OFF until a server admin turns them on. Private/NSFW channels are skipped by default,
 * edits/deletes are mirrored, data expires after RETENTION_DAYS, channels deleted normally are purged after
 * RECYCLE_MINUTES, and admins can wipe their server's backups at any time.
 */

const crypto = require('node:crypto');
const { Events, AuditLogEvent, PermissionsBitField, EmbedBuilder } = require('discord.js');
const { getAntiRaidConfig } = require('./antiraid');

const DEFAULT_LIMIT = 25;
const AUTHORIZED_LIMIT = 50;
const RETENTION_DAYS = 30;
const RECYCLE_MINUTES = 30;
const MAX_WINDOW_SEC = 24 * 3600;
// Deleted channels must stay restorable at least as long as the trigger window.
const holdMs = windowSec => Math.max(RECYCLE_MINUTES * 60000, windowSec * 1000 + 5 * 60000);
const REPLAY_DELAY_MS = 450;           // ~2.2 msgs/s: safely under Discord's 5 requests / 2 s per webhook
const MAX_RESTORE_CHANNELS = 100;

const T_TEXT = 0, T_VOICE = 2, T_CATEGORY = 4, T_ANNOUNCEMENT = 5, T_STAGE = 13, T_FORUM = 15;
const BACKUP_TYPES = new Set([T_TEXT, T_ANNOUNCEMENT]);
const LAYOUT_TYPES = new Set([T_TEXT, T_VOICE, T_CATEGORY, T_ANNOUNCEMENT, T_STAGE, T_FORUM]);
const COMMUNITY_ONLY = new Set([T_ANNOUNCEMENT, T_STAGE, T_FORUM]);
const SCOPES = new Set(['public', 'announcements', 'custom']);

const F = PermissionsBitField.Flags;
const READINESS = {
  ManageChannels: 'Manage Channels',
  ManageWebhooks: 'Manage Webhooks',
  ViewAuditLog: 'View Audit Log',
  ViewChannel: 'View Channels',
  SendMessages: 'Send Messages',
  ReadMessageHistory: 'Read Message History'
};

const sleep = ms => new Promise(r => setTimeout(r, ms));
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

function registerNukeGuard(deps) {
  const {
    app, client, mongoose, requireLogin, requireGuildAccess, ID_PATTERN,
    fetchSettings, fetchEditBotGuildDoc, resolveBlacklistAccess, saveChannelRule
  } = deps;
  const { Schema } = mongoose;

  // ---------------------------------------------------------------- models
  const Cfg = mongoose.models.NukeGuardConfig || mongoose.model('NukeGuardConfig', new Schema({
    guildId: { type: String, unique: true, index: true },
    enabled: { type: Boolean, default: true },
    backupMessages: { type: Boolean, default: false },
    mode: { type: String, default: 'auto' },                 // auto | manual
    scope: { type: String, default: 'public' },
    includedChannelIds: { type: [String], default: [] },
    excludedChannelIds: { type: [String], default: [] },
    trustedUserIds: { type: [String], default: [] },
    nukeThreshold: { deletes: { type: Number, default: 3 }, seconds: { type: Number, default: 10 } },
    autoRestore: { type: Boolean, default: true },
    updatedBy: String,
    updatedAt: { type: Date, default: Date.now }
  }));

  // OWNER-ONLY. Never exposed through the settings API.
  const Auth = mongoose.models.BackupAuthorization || mongoose.model('BackupAuthorization', new Schema({
    guildId: { type: String, unique: true, index: true },
    backupLimit: { type: Number, default: AUTHORIZED_LIMIT },
    manualCheckpoints: { type: Boolean, default: true },
    note: { type: String, default: '' },
    authorizedBy: String,
    updatedAt: { type: Date, default: Date.now }
  }));

  const msgSchema = new Schema({
    guildId: { type: String, index: true },
    channelId: String,
    messageId: String,
    authorId: String,
    authorName: String,
    authorAvatar: String,
    content: String,
    attachments: { type: [{ name: String, url: String, _id: false }], default: [] },
    createdAt: Date,
    storedAt: { type: Date, default: Date.now },
    pendingPurgeAt: { type: Date, default: null }
  }, { minimize: false });
  msgSchema.index({ channelId: 1, messageId: 1 }, { unique: true });
  msgSchema.index({ guildId: 1, channelId: 1, createdAt: 1 });
  msgSchema.index({ storedAt: 1 }, { expireAfterSeconds: RETENTION_DAYS * 86400 });
  msgSchema.index({ pendingPurgeAt: 1 }, { sparse: true });
  const Msg = mongoose.models.ChannelBackup || mongoose.model('ChannelBackup', msgSchema);

  const Snap = mongoose.models.LayoutSnapshot || mongoose.model('LayoutSnapshot', new Schema({
    guildId: { type: String, index: true },
    createdAt: { type: Date, default: Date.now },
    kind: { type: String, default: 'auto' },          // auto | manual
    status: { type: String, default: 'active' },      // active | kicked_backup_retained
    pinned: { type: Boolean, default: false },
    hash: String,
    createdBy: String,
    channels: { type: [Schema.Types.Mixed], default: [] },
    channelCount: Number,
    categoryCount: Number
  }, { minimize: false }));

  const Ev = mongoose.models.NukeEvent || mongoose.model('NukeEvent', new Schema({
    guildId: { type: String, index: true },
    at: { type: Date, default: Date.now },
    kind: String,                                       // auto | manual
    actorId: String,
    actorTag: String,
    channelsRestored: Number,
    messagesRestored: Number,
    warnings: { type: [String], default: [] }
  }));

  // ---------------------------------------------------------------- config / plan caches
  const stateCache = new Map();   // guildId -> { at, active, cfg, logChannelId }
  const planCache = new Map();    // guildId -> { at, limit, manualCheckpoints, authorized }

  // Only the settings that belong to Nuke Guard itself. Trusted people and the trigger numbers are shared
  // with Anti-Raid (see getState) so admins configure each thing in exactly one place.
  function normalizeCfg(doc) {
    const d = doc || {};
    return {
      mode: d.mode === 'manual' ? 'manual' : 'auto',
      backupMessages: d.backupMessages === true,
      scope: SCOPES.has(d.scope) ? d.scope : 'public',
      includedChannelIds: d.includedChannelIds || [],
      excludedChannelIds: d.excludedChannelIds || []
    };
  }

  async function getState(guildId) {
    const hit = stateCache.get(guildId);
    if (hit && Date.now() - hit.at < 10000) return hit;
    let cfg = normalizeCfg(null), ar = null;
    try {
      const [doc, antiRaid] = await Promise.all([Cfg.findOne({ guildId }).lean(), getAntiRaidConfig(guildId)]);
      cfg = normalizeCfg(doc);
      ar = antiRaid;
    } catch (e) {
      if (hit) return hit;
    }
    const antiRaidOn = Boolean(ar?.on);
    const shared = {
      trustedUsers: ar?.trustedUsers || [],
      trustedRoles: ar?.trustedRoles || [],
      // same numbers as "Protect Channels": N changes within S seconds
      deletes: clamp(Number(ar?.channels?.limit) || 3, 2, 50),
      seconds: clamp(Number(ar?.channels?.seconds) || 15, 3, MAX_WINDOW_SEC)
    };
    // active   = restore deleted channels (whenever Anti-Raid is ON)
    // backupOn = also keep recent messages (extra opt-in)
    const st = { at: Date.now(), cfg, shared, antiRaidOn, active: antiRaidOn, backupOn: antiRaidOn && cfg.backupMessages, logChannelId: String(ar?.log || '') };
    stateCache.set(guildId, st);
    return st;
  }
  const invalidate = gid => { stateCache.delete(gid); planCache.delete(gid); };

  async function getPlan(guildId) {
    const hit = planCache.get(guildId);
    if (hit && Date.now() - hit.at < 30000) return hit;
    let doc = null;
    try { doc = await Auth.findOne({ guildId }).lean(); } catch { /* use defaults */ }
    const authorized = Boolean(doc);
    const plan = {
      at: Date.now(), authorized,
      limit: authorized && doc.backupLimit === AUTHORIZED_LIMIT ? AUTHORIZED_LIMIT : DEFAULT_LIMIT,
      manualCheckpoints: authorized && doc.manualCheckpoints !== false
    };
    planCache.set(guildId, plan);
    return plan;
  }

  // Safe from Nuke Guard: server owner, Jenny, and the Trusted Users / Roles set in Anti-Raid.
  async function isTrusted(guild, st, userId) {
    if (userId === guild.ownerId || userId === client.user?.id) return true;
    if (st.shared.trustedUsers.includes(userId)) return true;
    if (st.shared.trustedRoles.length) {
      const m = guild.members.cache.get(userId) || await guild.members.fetch(userId).catch(() => null);
      if (m?.roles?.cache?.some(r => st.shared.trustedRoles.includes(r.id))) return true;
    }
    return false;
  }

  // ---------------------------------------------------------------- message backup (batched)
  function eligible(ch, cfg) {
    if (!ch || !BACKUP_TYPES.has(ch.type) || ch.nsfw) return false;
    if (cfg.excludedChannelIds.includes(ch.id)) return false;
    if (cfg.scope === 'custom') return cfg.includedChannelIds.includes(ch.id);
    const everyone = ch.guild.roles.everyone;
    if (!ch.permissionsFor(everyone)?.has(F.ViewChannel)) return false;       // private channels are never backed up automatically
    if (cfg.scope === 'announcements') return ch.type === T_ANNOUNCEMENT || /rules|announce|info|welcome|news/i.test(ch.name);
    return true;
  }

  const buffer = new Map();       // "guildId:channelId" -> Map(messageId -> doc)
  let buffered = 0;

  function enqueue(doc) {
    const key = `${doc.guildId}:${doc.channelId}`;
    let m = buffer.get(key);
    if (!m) { m = new Map(); buffer.set(key, m); }
    if (!m.has(doc.messageId)) buffered++;
    m.set(doc.messageId, doc);
    if (buffered >= 1500) flushAll().catch(() => {});
  }

  async function prune(guildId, channelId) {
    const { limit } = await getPlan(guildId);
    const total = await Msg.countDocuments({ channelId, pendingPurgeAt: null });
    if (total <= limit) return;
    const old = await Msg.find({ channelId, pendingPurgeAt: null }).sort({ createdAt: 1 }).limit(total - limit).select('_id').lean();
    if (old.length) await Msg.deleteMany({ _id: { $in: old.map(o => o._id) } });
  }

  async function flushKey(key) {
    const m = buffer.get(key);
    if (!m || !m.size) return;
    buffer.delete(key);
    buffered = Math.max(0, buffered - m.size);
    const [guildId, channelId] = key.split(':');
    try {
      await Msg.bulkWrite([...m.values()].map(d => ({
        updateOne: {
          filter: { channelId: d.channelId, messageId: d.messageId },
          update: { $set: d, $setOnInsert: { pendingPurgeAt: null } },
          upsert: true
        }
      })), { ordered: false });
      await prune(guildId, channelId);
    } catch (e) {
      console.error('[NukeGuard] flush failed:', e.message);
    }
  }
  async function flushAll() { for (const k of [...buffer.keys()]) await flushKey(k); }

  setInterval(() => flushAll().catch(() => {}), 8000).unref();
  setInterval(() => Msg.deleteMany({ pendingPurgeAt: { $lt: new Date() } }).catch(() => {}), 5 * 60 * 1000).unref();

  function dropBuffered(guildId, channelId = null) {
    for (const key of [...buffer.keys()]) {
      if (!key.startsWith(`${guildId}:`)) continue;
      if (channelId && key !== `${guildId}:${channelId}`) continue;
      buffered = Math.max(0, buffered - (buffer.get(key)?.size || 0));
      buffer.delete(key);
    }
  }
  async function purgeGuildMessages(guildId, channelIds = null) {
    dropBuffered(guildId);
    const filter = channelIds ? { guildId, channelId: { $in: channelIds } } : { guildId };
    if (channelIds) channelIds.forEach(id => dropBuffered(guildId, id));
    await Msg.deleteMany(filter);
  }

  client.on(Events.MessageCreate, async m => {
    try {
      if (!m.guild || !m.author || m.author.bot || m.system || m.webhookId) return;
      if (!BACKUP_TYPES.has(m.channel?.type)) return;
      const st = await getState(m.guild.id);
      if (!st.backupOn || !eligible(m.channel, st.cfg)) return;
      const content = String(m.content || '').slice(0, 2000);
      const attachments = [...m.attachments.values()].slice(0, 5).map(a => ({ name: String(a.name || 'file').slice(0, 100), url: a.url }));
      if (!content && !attachments.length) return;
      enqueue({
        guildId: m.guild.id, channelId: m.channel.id, messageId: m.id,
        authorId: m.author.id, authorName: m.member?.displayName || m.author.globalName || m.author.username,
        authorAvatar: (m.member || m.author).displayAvatarURL?.({ extension: 'png', size: 128 }) || null,
        content, attachments, createdAt: new Date(m.createdTimestamp), storedAt: new Date()
      });
    } catch { /* never break the bot */ }
  });

  client.on(Events.MessageUpdate, async (_old, m) => {
    try {
      if (!m.guild || m.author?.bot || typeof m.content !== 'string') return;
      const key = `${m.guild.id}:${m.channelId}`;
      const queued = buffer.get(key)?.get(m.id);
      const content = m.content.slice(0, 2000);
      if (queued) { queued.content = content; return; }
      await Msg.updateOne({ channelId: m.channelId, messageId: m.id }, { $set: { content } });
    } catch { /* ignore */ }
  });

  client.on(Events.MessageDelete, async m => {
    try {
      if (!m.guild) return;
      const q = buffer.get(`${m.guild.id}:${m.channelId}`);
      if (q?.delete(m.id)) buffered = Math.max(0, buffered - 1);
      await Msg.deleteOne({ channelId: m.channelId, messageId: m.id });
    } catch { /* ignore */ }
  });

  client.on(Events.MessageBulkDelete, async (msgs, channel) => {
    try {
      const ids = [...msgs.keys()];
      const q = buffer.get(`${channel.guild.id}:${channel.id}`);
      if (q) ids.forEach(id => { if (q.delete(id)) buffered = Math.max(0, buffered - 1); });
      await Msg.deleteMany({ channelId: channel.id, messageId: { $in: ids } });
    } catch { /* ignore */ }
  });

  client.on(Events.GuildDelete, async guild => {
    try {
      dropBuffered(guild.id);
      // Post-kick persistence: retain backups & snapshots so owner can re-invite Jenny and restore
      await Promise.all([
        Snap.updateMany({ guildId: guild.id }, { $set: { status: 'kicked_backup_retained' } }),
        Cfg.updateOne({ guildId: guild.id }, { $set: { status: 'kicked_backup_retained' } })
      ]);
      invalidate(guild.id);
    } catch { /* ignore */ }
  });

  // ---------------------------------------------------------------- layout snapshots
  function specFromChannel(ch) {
    return {
      oldId: ch.id, name: ch.name, type: ch.type, parentOldId: ch.parentId || null, position: ch.rawPosition ?? 0,
      topic: ch.topic || null, nsfw: Boolean(ch.nsfw), rateLimitPerUser: ch.rateLimitPerUser || 0,
      bitrate: ch.bitrate || null, userLimit: ch.userLimit || 0,
      overwrites: [...(ch.permissionOverwrites?.cache?.values() || [])].map(o => ({ id: o.id, type: o.type, allow: o.allow.bitfield.toString(), deny: o.deny.bitfield.toString() }))
    };
  }

  const frozen = new Map();     // guildId -> until (no auto snapshots while a nuke is in progress)
  const freezeSnapshots = gid => frozen.set(gid, Date.now() + 30 * 60 * 1000);

  async function takeSnapshot(guild, kind = 'auto', userId = null) {
    const chans = [...(await guild.channels.fetch()).values()].filter(c => c && LAYOUT_TYPES.has(c.type)).slice(0, 500);
    const specs = chans.map(specFromChannel);
    const hash = crypto.createHash('md5').update(JSON.stringify(specs.map(s => [s.oldId, s.name, s.type, s.parentOldId, s.position]))).digest('hex');
    if (kind === 'auto') {
      const last = await Snap.findOne({ guildId: guild.id }).sort({ createdAt: -1 }).select('hash').lean();
      if (last?.hash === hash) return null;
    }
    const doc = await Snap.create({
      guildId: guild.id, kind, hash, createdBy: userId, channels: specs,
      channelCount: specs.filter(s => s.type !== T_CATEGORY).length, categoryCount: specs.filter(s => s.type === T_CATEGORY).length
    });
    for (const [k, keep] of [['auto', 3], ['manual', 10]]) {
      const old = await Snap.find({ guildId: guild.id, kind: k }).sort({ createdAt: -1 }).skip(keep).select('_id').lean();
      if (old.length) await Snap.deleteMany({ _id: { $in: old.map(o => o._id) } });
    }
    return doc;
  }

  const snapTimers = new Map();
  function scheduleAutoSnapshot(guild) {
    if ((frozen.get(guild.id) || 0) > Date.now()) return;
    clearTimeout(snapTimers.get(guild.id));
    const t = setTimeout(async () => {
      snapTimers.delete(guild.id);
      try {
        const st = await getState(guild.id);
        if (st.active && st.cfg.mode === 'auto' && (frozen.get(guild.id) || 0) <= Date.now()) await takeSnapshot(guild, 'auto');
      } catch { /* ignore */ }
    }, 30000);
    t.unref?.();
    snapTimers.set(guild.id, t);
  }
  client.on(Events.ChannelCreate, ch => { if (ch.guild && LAYOUT_TYPES.has(ch.type)) scheduleAutoSnapshot(ch.guild); });
  client.on(Events.ChannelUpdate, (_o, ch) => { if (ch.guild && LAYOUT_TYPES.has(ch.type)) scheduleAutoSnapshot(ch.guild); });

  client.once(Events.ClientReady, async () => {
    try {
      // make sure every protected server has at least one saved layout
      const have = new Set(await Snap.distinct('guildId'));
      for (const g of client.guilds.cache.values()) {
        if (have.has(g.id)) continue;
        const st = await getState(g.id);
        if (st.active && st.cfg.mode === 'auto') await takeSnapshot(g, 'auto').catch(() => {});
        await sleep(1500);
      }
    } catch { /* ignore */ }
  });

  // ---------------------------------------------------------------- restore engine
  const restoring = new Set();

  function safeName(n) {
    const s = String(n || 'Member').replace(/discord/ig, 'd1scord').replace(/clyde/ig, 'cl-yde').replace(/[@#:`]/g, '').trim().slice(0, 80);
    return s.length >= 2 ? s : 'Member';
  }

  function buildOverwrites(guild, list, bits) {
    const mask = v => (bits === null ? BigInt(v) : BigInt(v) & bits);
    const full = [], rolesOnly = [];
    for (const o of list || []) {
      const isRole = o.type === 0;
      if (isRole && !guild.roles.cache.has(o.id)) continue;
      if (!isRole && !guild.members.cache.has(o.id)) continue;
      const entry = { id: o.id, type: o.type, allow: mask(o.allow), deny: mask(o.deny) };
      full.push(entry);
      if (isRole) rolesOnly.push(entry);
    }
    return { full, rolesOnly };
  }

  async function replayMessages(channel, oldChannelId, reason) {
    const docs = await Msg.find({ channelId: oldChannelId }).sort({ createdAt: 1 }).limit(AUTHORIZED_LIMIT).lean();
    if (!docs.length) return 0;
    await channel.send({
      content: `♻️ **Jenny restored this channel.** The last ${docs.length} message${docs.length === 1 ? '' : 's'} are replayed below from backup.`,
      allowedMentions: { parse: [] }
    }).catch(() => null);
    const hook = await channel.createWebhook({ name: 'Jenny Restore', reason });
    let sent = 0;
    try {
      for (const d of docs) {
        const lines = [];
        if (d.content) lines.push(d.content);
        for (const a of d.attachments || []) lines.push(`📎 ${a.name}: ${a.url}`);
        lines.push(`-# originally sent <t:${Math.floor(new Date(d.createdAt).getTime() / 1000)}:f>`);
        try {
          await hook.send({
            content: lines.join('\n').slice(0, 2000), username: safeName(d.authorName),
            avatarURL: d.authorAvatar || undefined, allowedMentions: { parse: [] }
          });
          sent++;
        } catch { /* skip a message that Discord rejects */ }
        await sleep(REPLAY_DELAY_MS);
      }
    } finally {
      await hook.delete(reason).catch(() => {});
    }
    await Msg.deleteMany({ channelId: oldChannelId });
    return sent;
  }

  async function restoreSpecs(guild, specs, { reason, withMessages = true }) {
    const out = { channelsRestored: 0, messagesRestored: 0, skipped: 0, warnings: [] };
    const me = guild.members.me || await guild.members.fetchMe().catch(() => null);
    const perms = me?.permissions;
    if (!perms?.has(F.ManageChannels)) { out.warnings.push('Jenny needs the Manage Channels permission to restore channels.'); return out; }
    const canHook = perms.has(F.ManageWebhooks);
    if (withMessages && !canHook) out.warnings.push('Jenny needs Manage Webhooks to replay messages; channels were restored without messages.');
    const bits = perms.has(F.Administrator) ? null : perms.bitfield;
    const community = guild.features?.includes('COMMUNITY');

    await guild.channels.fetch();
    const idMap = new Map();
    const existing = [...guild.channels.cache.values()];
    const ordered = [...specs]
      .sort((a, b) => ((a.type === T_CATEGORY ? 0 : 1) - (b.type === T_CATEGORY ? 0 : 1)) || (a.position - b.position))
      .slice(0, MAX_RESTORE_CHANNELS);
    if (specs.length > MAX_RESTORE_CHANNELS) out.warnings.push(`Only the first ${MAX_RESTORE_CHANNELS} channels were restored in this run.`);
    const created = [];

    for (const s of ordered) {
      let type = s.type;
      if (COMMUNITY_ONLY.has(type) && !community) {
        if (type === T_ANNOUNCEMENT) type = T_TEXT;
        else { out.skipped++; out.warnings.push(`#${s.name}: ${type === T_FORUM ? 'forum' : 'stage'} channels need Community.`); continue; }
      }
      let parentId = null;
      if (s.parentOldId) parentId = idMap.get(s.parentOldId) || (guild.channels.cache.has(s.parentOldId) ? s.parentOldId : null);
      const dup = existing.find(c => c.type === type && c.name === s.name && (c.parentId || null) === parentId);
      if (dup) { idMap.set(s.oldId, dup.id); out.skipped++; continue; }

      const base = { name: s.name, type, parent: parentId || undefined, reason };
      if ([T_TEXT, T_ANNOUNCEMENT, T_FORUM].includes(type)) { base.topic = s.topic || undefined; base.nsfw = Boolean(s.nsfw); }
      if (type === T_TEXT) base.rateLimitPerUser = s.rateLimitPerUser || 0;
      if (type === T_VOICE || type === T_STAGE) {
        base.bitrate = Math.min(s.bitrate || 64000, guild.maximumBitrate || 96000);
        if (type === T_VOICE) base.userLimit = s.userLimit || 0;
      }
      const ow = buildOverwrites(guild, s.overwrites, bits);
      let ch = null, lastErr = null;
      for (const attempt of [ow.full, ow.rolesOnly, []]) {
        try { ch = await guild.channels.create({ ...base, permissionOverwrites: attempt.length ? attempt : undefined }); break; }
        catch (e) { lastErr = e; }
      }
      if (!ch) { out.warnings.push(`#${s.name}: ${String(lastErr?.message || 'could not be created').slice(0, 90)}`); continue; }
      idMap.set(s.oldId, ch.id);
      existing.push(ch);
      created.push({ ch, s });
      out.channelsRestored++;
    }

    try {
      const positions = created.map(({ ch, s }) => ({ channel: ch.id, position: s.position }));
      if (positions.length) await guild.channels.setPositions(positions);
    } catch { /* ordering is best-effort */ }

    if (withMessages && canHook) {
      for (const { ch, s } of created) {
        if (!BACKUP_TYPES.has(ch.type)) continue;
        try { out.messagesRestored += await replayMessages(ch, s.oldId, reason); }
        catch (e) { out.warnings.push(`#${s.name}: messages not replayed (${String(e.message || e).slice(0, 60)})`); }
      }
    }
    return out;
  }

  async function sendLog(guild, st, embed) {
    try {
      if (!st.logChannelId) return;
      const ch = guild.channels.cache.get(st.logChannelId);
      if (ch?.isTextBased?.()) await ch.send({ embeds: [embed], allowedMentions: { parse: [] } });
    } catch { /* ignore */ }
  }

  // ---------------------------------------------------------------- nuke detection
  const deletedLog = new Map();   // guildId -> [{ spec, at, actorId, restored }]
  const deleteHits = new Map();   // "guildId:actorId" -> [timestamps]
  const auditCache = new Map();   // "guildId" -> { at, p }

  function pushDeleted(gid, entry) {
    const arr = (deletedLog.get(gid) || []).filter(e => Date.now() < e.until);
    arr.push(entry);
    deletedLog.set(gid, arr.slice(-200));
  }
  function recordHit(key, windowSec) {
    const now = Date.now();
    const arr = (deleteHits.get(key) || []).filter(t => now - t <= windowSec * 1000);
    arr.push(now);
    deleteHits.set(key, arr);
    return arr.length;
  }
  async function fetchDeleteAudit(guild, wait) {
    await sleep(wait);
    try { return (await guild.fetchAuditLogs({ type: AuditLogEvent.ChannelDelete, limit: 10 })).entries; } catch { return null; }
  }
  async function findActor(guild, channelId) {
    const pick = entries => entries?.find(e => e.target?.id === channelId && Date.now() - e.createdTimestamp < 20000)?.executor || null;
    let hit = auditCache.get(guild.id);
    if (!hit || Date.now() - hit.at > 1500) { hit = { at: Date.now(), p: fetchDeleteAudit(guild, 900) }; auditCache.set(guild.id, hit); }
    const first = pick(await hit.p);
    if (first) return first;
    return pick(await fetchDeleteAudit(guild, 1500));
  }

  client.on(Events.ChannelDelete, async ch => {
    try {
      const guild = ch.guild;
      if (!guild || !LAYOUT_TYPES.has(ch.type)) return;
      const st = await getState(guild.id);
      if (!st.active) return;

      if (BACKUP_TYPES.has(ch.type)) {
        await flushKey(`${guild.id}:${ch.id}`);
        // keep for the recycle window only; purged automatically if no restore happens
        await Msg.updateMany({ channelId: ch.id, pendingPurgeAt: null }, { $set: { pendingPurgeAt: new Date(Date.now() + holdMs(st.shared.seconds)) } });
      }
      const actor = await findActor(guild, ch.id);
      // If the audit log can't say who did it we still count it: many channels vanishing within seconds is suspicious by itself.
      const who = actor || { id: 'unknown', tag: 'unknown user' };
      pushDeleted(guild.id, { spec: specFromChannel(ch), at: Date.now(), actorId: who.id, restored: false, until: Date.now() + holdMs(st.shared.seconds) });
      if (actor && await isTrusted(guild, st, actor.id)) return;

      const n = recordHit(`${guild.id}:${who.id}`, st.shared.seconds);
      if (n < st.shared.deletes) return;
      freezeSnapshots(guild.id);
      const mention = actor ? `<@${actor.id}>` : 'Someone';
      if (st.cfg.mode === 'auto') scheduleRestore(guild, who);
      else {
        await sendLog(guild, st, new EmbedBuilder().setTitle('🧨 Mass channel deletion detected').setColor('#ef4444').setTimestamp()
          .setDescription(`${mention} deleted ${n} channels within ${st.shared.seconds}s. Nuke Guard is in **Manual mode**, so nothing was restored. Open the dashboard → Nuke Guard → "Restore these".`));
      }
    } catch (e) { console.error('[NukeGuard] delete handler:', e.message); }
  });

  const restoreTimers = new Map();
  function scheduleRestore(guild, actor) {
    const ex = restoreTimers.get(guild.id);
    const first = ex?.first || Date.now();
    if (ex) clearTimeout(ex.timer);
    const delay = clamp(25000 - (Date.now() - first), 1500, 6000);   // wait for the nuke to finish, max ~25s
    const timer = setTimeout(() => { restoreTimers.delete(guild.id); runAutoRestore(guild, actor).catch(e => console.error('[NukeGuard] restore failed:', e.message)); }, delay);
    timer.unref?.();
    restoreTimers.set(guild.id, { timer, first });
  }

  async function runAutoRestore(guild, actor) {
    if (restoring.has(guild.id)) return;
    restoring.add(guild.id);
    try {
      const st = await getState(guild.id);
      const entries = (deletedLog.get(guild.id) || []).filter(e => !e.restored && e.actorId === actor.id && Date.now() - e.at < Math.max(15 * 60000, st.shared.seconds * 1000 + 60000));
      if (!entries.length) return;
      const res = await restoreSpecs(guild, entries.map(e => e.spec), { reason: `Jenny Nuke Guard: restoring channels deleted by ${actor.tag || actor.id}`, withMessages: true });
      entries.forEach(e => { e.restored = true; });
      await Ev.create({ guildId: guild.id, kind: 'auto', actorId: actor.id, actorTag: actor.tag || actor.username || actor.id, channelsRestored: res.channelsRestored, messagesRestored: res.messagesRestored, warnings: res.warnings.slice(0, 10) });
      await sendLog(guild, st, new EmbedBuilder().setTitle('♻️ Server restored after mass deletion').setColor('#34d399').setTimestamp()
        .setDescription(`${/^\d+$/.test(actor.id) ? `<@${actor.id}>` : 'Someone'} deleted ${entries.length} channel(s). Jenny restored **${res.channelsRestored}** channel(s) and replayed **${res.messagesRestored}** message(s).${res.warnings.length ? `\n\n⚠ ${res.warnings.slice(0, 4).join('\n⚠ ')}` : ''}`));
    } finally { restoring.delete(guild.id); }
  }

  // ---------------------------------------------------------------- dashboard API
  async function writeGuard(req, res) {
    try {
      const doc = await fetchEditBotGuildDoc(String(req.guild.id), String(req.session.user.id));
      const bl = resolveBlacklistAccess(doc, req.session.user.id);
      if (bl.moduleBlacklisted('anti-raid')) { res.status(403).json({ error: 'You are blacklisted from the Anti-Raid module.' }); return false; }
    } catch { /* fail open like the rest of the dashboard */ }
    return true;
  }
  function readiness(guild) {
    const perms = guild.members.me?.permissions;
    const missing = perms?.has(F.Administrator) ? [] : Object.keys(READINESS).filter(p => !perms?.has(F[p])).map(p => READINESS[p]);
    return { ok: missing.length === 0, missing };
  }
  const idList = (arr, max) => [...new Set((Array.isArray(arr) ? arr : []).map(String).filter(x => ID_PATTERN.test(x)))].slice(0, max);

  // 'logs' | 'staff' | 'public' – drives the filter chips in the channel picker
  const LOG_RE = /(^|[^a-z])(logs?|audit|transcripts?)([^a-z]|$)/i;
  const STAFF_RE = /(^|[^a-z])(staff|mods?|admins?|moderators?|team|management|private)([^a-z]|$)/i;
  const channelKind = (name, isPrivate) => (LOG_RE.test(name) ? 'logs' : (isPrivate || STAFF_RE.test(name)) ? 'staff' : 'public');
  const recentDeleted = gid => (deletedLog.get(gid) || []).filter(e => !e.restored && Date.now() < e.until);

  app.get('/api/guilds/:guildId/nuke', requireLogin, requireGuildAccess, async (req, res) => {
    try {
      const gid = req.guild.id;
      // write queued messages first so the counters are current
      for (const key of [...buffer.keys()]) if (key.startsWith(`${gid}:`)) await flushKey(key);
      const [doc, plan, snaps, events, stored, tracked, st] = await Promise.all([
        Cfg.findOne({ guildId: gid }).lean(), getPlan(gid),
        Snap.find({ guildId: gid }).sort({ createdAt: -1 }).limit(10).select('createdAt kind channelCount categoryCount').lean(),
        Ev.find({ guildId: gid }).sort({ at: -1 }).limit(5).lean(),
        Msg.countDocuments({ guildId: gid, pendingPurgeAt: null }), Msg.distinct('channelId', { guildId: gid, pendingPurgeAt: null }), getState(gid)
      ]);
      if (st.active && st.cfg.mode === 'auto' && !snaps.length) takeSnapshot(req.guild, 'auto').catch(() => {});
      const everyone = req.guild.roles.everyone;
      const channels = [...req.guild.channels.cache.values()].filter(c => BACKUP_TYPES.has(c.type)).slice(0, 500).map(c => {
        const isPrivate = !c.permissionsFor(everyone)?.has(F.ViewChannel);
        return {
          id: c.id, name: c.name, type: c.type, nsfw: Boolean(c.nsfw), isPrivate, kind: channelKind(c.name, isPrivate),
          categoryId: c.parentId || null, categoryName: c.parent?.name || null, categoryPos: c.parent?.rawPosition ?? -1, pos: c.rawPosition ?? 0
        };
      }).sort((a, b) => (a.categoryPos - b.categoryPos) || (a.pos - b.pos));
      const recent = recentDeleted(gid);
      res.set('Cache-Control', 'no-store');
      res.json({
        config: normalizeCfg(doc),
        plan: { backupLimit: plan.limit, authorized: plan.authorized, manualCheckpoints: plan.manualCheckpoints, defaultLimit: DEFAULT_LIMIT, authorizedLimit: AUTHORIZED_LIMIT, retentionDays: RETENTION_DAYS },
        antiRaidOn: st.antiRaidOn,
        shared: { deletes: st.shared.deletes, seconds: st.shared.seconds, trustedUsers: st.shared.trustedUsers.length, trustedRoles: st.shared.trustedRoles.length },
        channels,
        recentlyDeleted: { count: recent.length, names: recent.slice(-10).map(e => `${e.spec.type === T_CATEGORY ? '📁' : '#'}${e.spec.name}`) },
        active: st.active,
        backupOn: st.backupOn,
        readiness: readiness(req.guild),
        stats: { messagesStored: stored, channelsTracked: tracked.length },
        snapshots: snaps.map(s => ({ id: String(s._id), createdAt: s.createdAt, kind: s.kind, channelCount: s.channelCount, categoryCount: s.categoryCount })),
        events: events.map(e => ({ at: e.at, kind: e.kind, actorTag: e.actorTag, channelsRestored: e.channelsRestored, messagesRestored: e.messagesRestored }))
      });
    } catch (err) {
      console.error('[NukeGuard] get failed:', err);
      res.status(500).json({ error: 'Could not load Nuke Guard.' });
    }
  });

  app.put('/api/guilds/:guildId/nuke/config', requireLogin, requireGuildAccess, async (req, res) => {
    try {
      if (!(await writeGuard(req, res))) return;
      const gid = req.guild.id;
      const known = new Set(req.guild.channels.cache.keys());
      const b = req.body || {};
      const scope = SCOPES.has(b.scope) ? b.scope : 'public';
      const next = {
        enabled: true,
        mode: b.mode === 'manual' ? 'manual' : 'auto',
        backupMessages: b.backupMessages === true,
        scope,
        includedChannelIds: idList(b.includedChannelIds, 100).filter(id => known.has(id)),
        // "Custom" mode is an include list, so a hidden exclude list can never silently veto a channel
        excludedChannelIds: scope === 'custom' ? [] : idList(b.excludedChannelIds, 100).filter(id => known.has(id)),
        updatedBy: String(req.session.user.id), updatedAt: new Date()
      };
      const prev = await Cfg.findOne({ guildId: gid }).lean();
      await Cfg.findOneAndUpdate({ guildId: gid }, { $set: { ...next, guildId: gid } }, { upsert: true, new: true });
      // The trigger is Anti-Raid's "Protect Channels" rule, so it is written there.
      if (b.deletes !== undefined && b.seconds !== undefined) {
        await saveChannelRule(gid, clamp(Math.round(Number(b.deletes)) || 3, 2, 50), clamp(Math.round(Number(b.seconds)) || 15, 5, MAX_WINDOW_SEC));
      }
      invalidate(gid);

      // privacy: stop keeping anything that is no longer in scope
      if (!next.backupMessages) await purgeGuildMessages(gid);
      else {
        const removed = [...next.excludedChannelIds];
        if (next.scope === 'custom') {
          const stored = await Msg.distinct('channelId', { guildId: gid });
          stored.filter(id => !next.includedChannelIds.includes(id)).forEach(id => removed.push(id));
        }
        if (removed.length) await purgeGuildMessages(gid, [...new Set(removed)]);
      }
      if (next.mode === 'auto') takeSnapshot(req.guild, 'auto').catch(() => {});
      res.json({ success: true, config: normalizeCfg(next) });
    } catch (err) {
      console.error('[NukeGuard] save failed:', err);
      res.status(500).json({ error: 'Could not save Nuke Guard settings.' });
    }
  });

  const snapCooldown = new Map();
  app.post('/api/guilds/:guildId/nuke/snapshots', requireLogin, requireGuildAccess, async (req, res) => {
    try {
      if (!(await writeGuard(req, res))) return;
      const plan = await getPlan(req.guild.id);
      if (!plan.manualCheckpoints) return res.status(403).json({ error: 'Manual checkpoints are unlocked for authorized servers only.' });
      if (Date.now() - (snapCooldown.get(req.guild.id) || 0) < 30000) return res.status(429).json({ error: 'Please wait a few seconds before saving another backup.' });
      snapCooldown.set(req.guild.id, Date.now());
      const doc = await takeSnapshot(req.guild, 'manual', String(req.session.user.id));
      res.json({ success: true, id: String(doc._id), channelCount: doc.channelCount, categoryCount: doc.categoryCount, createdAt: doc.createdAt });
    } catch (err) {
      console.error('[NukeGuard] snapshot failed:', err);
      res.status(500).json({ error: 'Could not save the backup.' });
    }
  });

  const restoreCooldown = new Map();
  app.post('/api/guilds/:guildId/nuke/snapshots/:snapId/restore', requireLogin, requireGuildAccess, async (req, res) => {
    const gid = req.guild.id;
    try {
      if (!(await writeGuard(req, res))) return;
      if (!mongoose.isValidObjectId(req.params.snapId)) return res.status(400).json({ error: 'Invalid snapshot.' });
      if (req.body?.confirm !== true) return res.status(400).json({ error: 'Please confirm the restore.' });
      const snap = await Snap.findOne({ _id: req.params.snapId, guildId: gid }).lean();
      if (!snap) return res.status(404).json({ error: 'Snapshot not found.' });
      if (restoring.has(gid)) return res.status(409).json({ error: 'A restore is already running.' });
      if (Date.now() - (restoreCooldown.get(gid) || 0) < 5 * 60 * 1000) return res.status(429).json({ error: 'A restore just ran. Please wait a few minutes.' });
      restoring.add(gid);
      restoreCooldown.set(gid, Date.now());
      try {
        const result = await restoreSpecs(req.guild, snap.channels, { reason: `Jenny Nuke Guard: manual restore by ${req.session.user.username || 'admin'}`, withMessages: true });
        await Ev.create({ guildId: gid, kind: 'manual', actorId: String(req.session.user.id), actorTag: req.session.user.username || 'admin', channelsRestored: result.channelsRestored, messagesRestored: result.messagesRestored, warnings: result.warnings.slice(0, 10) });
        res.json({ success: true, result });
      } finally { restoring.delete(gid); }
    } catch (err) {
      restoring.delete(gid);
      console.error('[NukeGuard] restore failed:', err);
      res.status(500).json({ error: 'Restore failed.' });
    }
  });

  app.post('/api/guilds/:guildId/nuke/restore-deleted', requireLogin, requireGuildAccess, async (req, res) => {
    const gid = req.guild.id;
    try {
      if (!(await writeGuard(req, res))) return;
      if (req.body?.confirm !== true) return res.status(400).json({ error: 'Please confirm the restore.' });
      const entries = recentDeleted(gid);
      if (!entries.length) return res.status(404).json({ error: 'No recently deleted channels to restore.' });
      if (restoring.has(gid)) return res.status(409).json({ error: 'A restore is already running.' });
      restoring.add(gid);
      try {
        const result = await restoreSpecs(req.guild, entries.map(e => e.spec), { reason: `Jenny Nuke Guard: restore by ${req.session.user.username || 'admin'}`, withMessages: true });
        entries.forEach(e => { e.restored = true; });
        await Ev.create({ guildId: gid, kind: 'manual', actorId: String(req.session.user.id), actorTag: req.session.user.username || 'admin', channelsRestored: result.channelsRestored, messagesRestored: result.messagesRestored, warnings: result.warnings.slice(0, 10) });
        res.json({ success: true, result });
      } finally { restoring.delete(gid); }
    } catch (err) {
      restoring.delete(gid);
      console.error('[NukeGuard] restore-deleted failed:', err);
      res.status(500).json({ error: 'Restore failed.' });
    }
  });

  app.delete('/api/guilds/:guildId/nuke/data', requireLogin, requireGuildAccess, async (req, res) => {
    try {
      await purgeGuildMessages(req.guild.id);
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ error: 'Could not delete the backups.' });
    }
  });

  // ---------------------------------------------------------------- OWNER panel API (strict)
  // Unlike the dashboard's isBotOwner(), this NEVER treats an unset BOT_OWNER_ID as "everyone is owner".
  function requireStrictOwner(req, res, next) {
    const ownerId = String(process.env.BOT_OWNER_ID || '').trim();
    if (!ownerId || String(req.session?.user?.id || '') !== ownerId) return res.status(403).json({ error: 'Owner only.' });
    next();
  }

  app.get('/api/owner/status', requireLogin, (req, res) => {
    const ownerId = String(process.env.BOT_OWNER_ID || '').trim();
    res.json({ isOwner: Boolean(ownerId) && String(req.session?.user?.id || '') === ownerId });
  });

  app.get('/api/owner/backup-limits', requireLogin, requireStrictOwner, async (_req, res) => {
    const docs = await Auth.find({}).sort({ updatedAt: -1 }).limit(500).lean();
    res.json({
      defaultLimit: DEFAULT_LIMIT, authorizedLimit: AUTHORIZED_LIMIT,
      guilds: docs.map(d => ({ guildId: d.guildId, name: client.guilds.cache.get(d.guildId)?.name || null, inBot: client.guilds.cache.has(d.guildId), backupLimit: d.backupLimit, manualCheckpoints: d.manualCheckpoints, note: d.note, updatedAt: d.updatedAt }))
    });
  });

  app.put('/api/owner/backup-limits', requireLogin, requireStrictOwner, async (req, res) => {
    try {
      const guildId = String(req.body?.guildId || '').trim();
      if (!ID_PATTERN.test(guildId)) return res.status(400).json({ error: 'Enter a valid server ID.' });
      const limit = Number(req.body?.backupLimit) === AUTHORIZED_LIMIT ? AUTHORIZED_LIMIT : DEFAULT_LIMIT;
      const manual = req.body?.manualCheckpoints !== false;
      await Auth.findOneAndUpdate({ guildId }, { $set: { guildId, backupLimit: limit, manualCheckpoints: manual, note: String(req.body?.note || '').slice(0, 200), authorizedBy: String(req.session.user.id), updatedAt: new Date() } }, { upsert: true });
      invalidate(guildId);
      // apply immediately (no restart): trim channels down if the limit was lowered
      Msg.distinct('channelId', { guildId, pendingPurgeAt: null }).then(async ids => { for (const id of ids) await prune(guildId, id); }).catch(() => {});
      res.json({ success: true, guildId, backupLimit: limit, name: client.guilds.cache.get(guildId)?.name || null, inBot: client.guilds.cache.has(guildId) });
    } catch (err) {
      console.error('[NukeGuard] owner save failed:', err);
      res.status(500).json({ error: 'Could not save.' });
    }
  });

  app.delete('/api/owner/backup-limits/:guildId', requireLogin, requireStrictOwner, async (req, res) => {
    const guildId = String(req.params.guildId || '');
    if (!ID_PATTERN.test(guildId)) return res.status(400).json({ error: 'Invalid server ID.' });
    await Auth.deleteOne({ guildId });
    invalidate(guildId);
    Msg.distinct('channelId', { guildId, pendingPurgeAt: null }).then(async ids => { for (const id of ids) await prune(guildId, id); }).catch(() => {});
    res.json({ success: true });
  });

  return { Cfg, Auth, Msg, Snap };
}

module.exports = { registerNukeGuard };