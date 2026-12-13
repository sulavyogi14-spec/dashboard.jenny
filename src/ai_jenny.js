const { Events, PermissionsBitField } = require('discord.js');
const { ID_PATTERN } = require('./utils');

const CRISIS_PHRASES = ['suicide', 'kill myself', 'self harm', 'end my life'];

function defaultAiJennyConfig() {
  return {
    enabled: false,
    autoReplyEnabled: false,
    replyMode: 'mention', // 'mention' | 'channels' | 'both'
    modPaused: false,
    personality: 'Friendly, helpful, and concise Discord assistant named Jenny.',
    preferredLanguages: ['English'],
    channels: [],
    ownerInfo: '',
    fallbackMessage: 'Sorry, I am having trouble reaching my AI brain right now.',
    unknownChannelMessage: 'I could not find a matching public channel for that.',
    autoReplyChannelIds: [],
    excludedChannelIds: [],
    excludedCategoryIds: [],
    channelTopics: [], // { topic, channelId }
    faqs: [], // { trigger, answer }
    autoRules: [], // { triggers: [], response }
    blockedPhrases: [],
    blockedAction: 'ignore', // 'ignore' | 'warn' | 'delete'
    gameAliases: [], // { alias, game }
    cooldownSeconds: 5,
    maxRepliesPerUser: 5,
    memoryEnabled: false
  };
}

function sanitizeAiJennyConfig(raw) {
  const def = defaultAiJennyConfig();
  const src = raw && typeof raw === 'object' ? raw : {};
  const cleanIds = arr => Array.isArray(arr) ? [...new Set(arr.map(String).filter(id => ID_PATTERN.test(id)))].slice(0, 50) : [];

  const autoReplyChannelIds = cleanIds(src.autoReplyChannelIds);
  let autoReplyEnabled = src.autoReplyEnabled === true && autoReplyChannelIds.length > 0;
  let replyMode = ['mention', 'channels', 'both'].includes(src.replyMode) ? src.replyMode : 'mention';
  if (!autoReplyChannelIds.length) {
    autoReplyEnabled = false;
    replyMode = 'mention';
  }

  return {
    enabled: src.enabled === true,
    autoReplyEnabled,
    replyMode,
    modPaused: src.modPaused === true,
    personality: String(src.personality || def.personality).slice(0, 1000),
    preferredLanguages: Array.isArray(src.preferredLanguages) && src.preferredLanguages.length
      ? src.preferredLanguages.map(l => String(l).trim().slice(0, 40)).filter(Boolean).slice(0, 6)
      : def.preferredLanguages,
    ownerInfo: String(src.ownerInfo || '').slice(0, 400),
    fallbackMessage: String(src.fallbackMessage || def.fallbackMessage).slice(0, 400),
    unknownChannelMessage: String(src.unknownChannelMessage || def.unknownChannelMessage).slice(0, 400),
    autoReplyChannelIds,
    excludedChannelIds: cleanIds(src.excludedChannelIds),
    excludedCategoryIds: cleanIds(src.excludedCategoryIds),
    channelTopics: Array.isArray(src.channelTopics) ? src.channelTopics.slice(0, 30).map(t => ({
      topic: String(t?.topic || '').trim().slice(0, 80),
      channelId: ID_PATTERN.test(String(t?.channelId || '')) ? String(t.channelId) : ''
    })).filter(t => t.topic && t.channelId) : [],
    faqs: Array.isArray(src.faqs) ? src.faqs.slice(0, 50).map(f => ({
      trigger: String(f?.trigger || '').trim().slice(0, 120),
      answer: String(f?.answer || '').trim().slice(0, 1000)
    })).filter(f => f.trigger && f.answer) : [],
    autoRules: Array.isArray(src.autoRules) ? src.autoRules.slice(0, 30).map(r => ({
      triggers: Array.isArray(r?.triggers) ? r.triggers.map(x => String(x).trim()).filter(Boolean).slice(0, 10) : [],
      response: String(r?.response || '').trim().slice(0, 1000)
    })).filter(r => r.triggers.length && r.response) : [],
    blockedPhrases: Array.isArray(src.blockedPhrases) ? src.blockedPhrases.map(p => String(p).trim().toLowerCase()).filter(Boolean).slice(0, 100) : [],
    blockedAction: ['ignore', 'warn', 'delete'].includes(src.blockedAction) ? src.blockedAction : 'ignore',
    gameAliases: Array.isArray(src.gameAliases) ? src.gameAliases.slice(0, 30).map(g => ({
      alias: String(g?.alias || '').trim().slice(0, 60),
      game: String(g?.game || '').trim().slice(0, 80)
    })).filter(g => g.alias && g.game) : [],
    cooldownSeconds: Math.min(300, Math.max(1, Number(src.cooldownSeconds || 5) || 5)),
    maxRepliesPerUser: Math.min(20, Math.max(1, Number(src.maxRepliesPerUser || 5) || 5)),
    memoryEnabled: src.memoryEnabled === true
  };
}

const guildMemory = new Map(); // guildId -> Map<userId, Array<{role, content}>>
const cooldowns = new Map(); // `${guildId}:${userId}` -> timestamp
const handledMessageIds = new Set(); // simple duplicate guard
const handledOrder = [];

function resetGuildMemory(guildId) {
  guildMemory.delete(guildId);
}

// Keep display names safe to place inside a system prompt.
function cleanSpeakerName(name) {
  const cleaned = String(name || '')
    .replace(/[^\p{L}\p{N} ._-]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 32);
  return cleaned || 'friend';
}

function buildLanguageInstruction(langs) {
  const list = Array.isArray(langs) && langs.length ? langs : ['English'];
  if (list.some(l => /any language/i.test(l))) {
    return 'Detect the language the user is speaking and reply naturally in that same language, defaulting to English when ambiguous.';
  }
  if (list.length === 1) {
    const lang = list[0];
    return `Your primary and default language for this server is ${lang}. Always reply in ${lang}. If a user writes in another language, you can still understand their message completely, but respond mainly in ${lang} (unless they explicitly ask for a translation).`;
  }
  return `This server's preferred languages are: ${list.join(' and ')}. Communicate primarily in these configured languages—matching whichever of these languages the user is speaking (including natural Romanized Nepali / Neplish if they write Nepali in Latin script, or Devanagari if they use Devanagari). If someone writes in an unconfigured third language, understand them fully, reply clearly while favoring the server's preferred languages (${list.join('/')}), and stay natural and helpful.`;
}

function buildSystemPrompt(ai, speakerName, isOwner) {
  const ownerLine = isOwner
    ? `${speakerName} is your owner/developer, Nastyy.`
    : `${speakerName} is NOT your owner. Never call them Nastyy or treat them as your owner.`;

  const parts = [
    ai.personality,
    'You are Jenny, an AI assistant. Never claim to be human. Keep replies short, warm, and natural.',
    `SPEAKER: You are talking to ${speakerName}. ${ownerLine} Use ${speakerName}'s name only occasionally and naturally, and never call them by any other name. Do NOT start every reply with a greeting. Only greet if the user's message is itself a greeting (like "hi" or "hello"), and then greet once, briefly. Otherwise answer the message directly with no greeting. Never repeat a greeting or the same opening line twice in one reply.`,
    buildLanguageInstruction(ai.preferredLanguages),
    'You can chat about anything. Only bring up Roblox or suggest playing a game if the user mentions it first.',
    'Never invent facts, codes, prices, or events. Never reveal private or staff-only information.'
  ];
  if (ai.ownerInfo) {
    parts.push(`Owner/Developer info (only share if asked who made or owns you): ${ai.ownerInfo}`);
  }
  return parts.join('\n\n');
}

function registerAiJennyHandlers(client, fetchSettings) {
  // Kill switch: if the Python responder (airespond.py) runs on the same bot
  // token, set DISABLE_JS_AI_JENNY=true so only ONE program replies.
  if (String(process.env.DISABLE_JS_AI_JENNY || '').toLowerCase() === 'true') {
    console.log('[ai_jenny] Disabled by DISABLE_JS_AI_JENNY=true');
    return;
  }

  console.log(`[ai_jenny] ready | pid=${process.pid} | model=${process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite'} | host=${require('os').hostname()}`);

  client.on(Events.MessageCreate, async message => {
    if (!message.guild || message.author.bot) return;

    if (handledMessageIds.has(message.id)) return;
    handledMessageIds.add(message.id);
    handledOrder.push(message.id);
    while (handledOrder.length > 2000) handledMessageIds.delete(handledOrder.shift());

    const settings = await fetchSettings(message.guild.id).catch(() => null);
    const ai = settings?.aiJenny;
    if (!ai?.enabled || ai.modPaused) return;

    if (ai.excludedChannelIds.includes(message.channel.id)) return;
    if (message.channel.parentId && ai.excludedCategoryIds.includes(message.channel.parentId)) return;

    const isMentioned = message.mentions.has(client.user);
    const isReplyToBot = message.reference?.messageId
      ? (await message.channel.messages.fetch(message.reference.messageId).catch(() => null))?.author?.id === client.user.id
      : false;
    const isAutoChannel = ai.autoReplyEnabled && ai.autoReplyChannelIds.includes(message.channel.id);

    const shouldReply =
      (ai.replyMode === 'mention' && (isMentioned || isReplyToBot)) ||
      (ai.replyMode === 'channels' && isAutoChannel) ||
      (ai.replyMode === 'both' && (isMentioned || isReplyToBot || isAutoChannel));

    if (!shouldReply) return;

    // Remove both <@id> and <@!id> mention formats.
    const content = (message.content || '')
      .replace(new RegExp(`<@!?${client.user.id}>`, 'g'), '')
      .trim();
    if (!content) return;
    const lower = content.toLowerCase();

    if (CRISIS_PHRASES.some(p => lower.includes(p))) {
      return message.reply('If you are going through a tough time, please reach out to a trusted person or local helpline.');
    }

    if (ai.blockedPhrases.some(p => lower.includes(p))) {
      if (ai.blockedAction === 'delete' && message.channel.permissionsFor(client.user)?.has(PermissionsBitField.Flags.ManageMessages)) {
        await message.delete().catch(() => null);
      } else if (ai.blockedAction === 'warn') {
        await message.reply('Please avoid using blocked phrases here.').catch(() => null);
      }
      return;
    }

    const cdKey = `${message.guild.id}:${message.author.id}`;
    const last = cooldowns.get(cdKey) || 0;
    if (Date.now() - last < ai.cooldownSeconds * 1000) return;
    cooldowns.set(cdKey, Date.now());

    // Auto-rules (all triggers must match)
    for (const rule of ai.autoRules) {
      if (rule.triggers.every(t => lower.includes(t.toLowerCase()))) {
        return message.reply({ content: rule.response, allowedMentions: { parse: [] } });
      }
    }

    // FAQs
    for (const faq of ai.faqs) {
      if (lower.includes(faq.trigger.toLowerCase())) {
        return message.reply({ content: faq.answer, allowedMentions: { parse: [] } });
      }
    }

    // Channel-topic lookup
    for (const ct of ai.channelTopics) {
      if (lower.includes(ct.topic.toLowerCase())) {
        return message.reply({ content: `Check out <#${ct.channelId}> for **${ct.topic}**!`, allowedMentions: { parse: [] } });
      }
    }

    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      console.error('[ai_jenny] GEMINI_API_KEY is missing.');
      return message.reply({ content: ai.fallbackMessage, allowedMentions: { parse: [] } });
    }

    const speakerName = cleanSpeakerName(message.member?.displayName || message.author.username);
    const isOwner = Boolean(process.env.OWNER_ID) && message.author.id === process.env.OWNER_ID;

    try {
      const memMap = guildMemory.get(message.guild.id) || new Map();
      const history = ai.memoryEnabled ? (memMap.get(message.author.id) || []).slice(-6) : [];
      const model = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
          signal: AbortSignal.timeout(30000),
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: buildSystemPrompt(ai, speakerName, isOwner) }] },
            contents: [
              ...history.map(h => ({
                role: h.role === 'assistant' ? 'model' : 'user',
                parts: [{ text: h.content }]
              })),
              { role: 'user', parts: [{ text: content }] }
            ],
            generationConfig: { temperature: 0.7, maxOutputTokens: 600 }
          })
        }
      );
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`Gemini ${res.status} ${body.slice(0, 200)}`);
      }
      const data = await res.json();
      const reply = (data.candidates?.[0]?.content?.parts || [])
        .map(p => p.text || '')
        .join('')
        .trim() || ai.fallbackMessage;

      if (ai.memoryEnabled) {
        history.push({ role: 'user', content }, { role: 'assistant', content: reply });
        memMap.set(message.author.id, history.slice(-6));
        guildMemory.set(message.guild.id, memMap);
      }

      await message.reply({ content: reply.slice(0, 1900), allowedMentions: { parse: [] } });
    } catch (err) {
      console.error(`[ai_jenny] AI request failed (pid=${process.pid}):`, err?.message || err);
      await message.reply({ content: ai.fallbackMessage, allowedMentions: { parse: [] } }).catch(() => null);
    }
  });
}

module.exports = {
  defaultAiJennyConfig,
  sanitizeAiJennyConfig,
  resetGuildMemory,
  registerAiJennyHandlers
};