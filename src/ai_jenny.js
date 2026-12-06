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

function resetGuildMemory(guildId) {
  guildMemory.delete(guildId);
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

function registerAiJennyHandlers(client, fetchSettings) {
  client.on(Events.MessageCreate, async message => {
    if (!message.guild || message.author.bot) return;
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

    const content = (message.content || '').replace(`<@${client.user.id}>`, '').trim();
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

    const apiKey = process.env.GROQ_API_KEY;
    if (!apiKey) {
      return message.reply({ content: ai.fallbackMessage, allowedMentions: { parse: [] } });
    }

    try {
      const memMap = guildMemory.get(message.guild.id) || new Map();
      const history = ai.memoryEnabled ? (memMap.get(message.author.id) || []).slice(-6) : [];
      const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model: process.env.GROQ_MODEL || 'llama-3.1-8b-instant',
          messages: [
            { role: 'system', content: `${ai.personality}${ai.ownerInfo ? ` Owner/Developer: ${ai.ownerInfo}` : ''}` },
            ...history,
            { role: 'user', content }
          ],
          max_tokens: 300
        })
      });
      if (!res.ok) throw new Error(`Groq ${res.status}`);
      const data = await res.json();
      const reply = data.choices?.[0]?.message?.content?.trim() || ai.fallbackMessage;

      if (ai.memoryEnabled) {
        history.push({ role: 'user', content }, { role: 'assistant', content: reply });
        memMap.set(message.author.id, history.slice(-6));
        guildMemory.set(message.guild.id, memMap);
      }

      await message.reply({ content: reply.slice(0, 1900), allowedMentions: { parse: [] } });
    } catch {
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
