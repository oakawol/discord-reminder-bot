/**
 * events/messageCreate.js
 * Handles link detection inside ticket channels and AI chat.
 * Primary engine: Groq  |  Fallback: Multi-model (Cerebras, OpenRouter, Pollinations)
 */
const { PermissionFlagsBits, PermissionsBitField, EmbedBuilder } = require("discord.js");
const db = require("../utils/database");
const { REDDIT_REGEX, LOADING_EMOJI, CHECK_EMOJI } = require("../commands/admin/verify");
const { aiToolDefinitions, executeTool } = require("../utils/aiTools");
const { cancelTaskPingTimeout } = require("../utils/timerManager");
const { taskCompletedEmbed } = require("../utils/embeds");
const { getQueue, cleanMusicQuery, resolveMoodVibe } = require("../utils/musicManager");

const URL_REGEX = /https?:\/\/[^\s]+/;

async function verifyLinkStatus(url) {
  try {
    // Check for Discord Invite links
    const inviteMatch = url.match(/(?:https?:\/\/)?(?:[a-zA-Z0-9\-]+\.)?(?:discord\.gg|discord(?:app)?\.com\/invite)\/([a-zA-Z0-9\-]+)/i);
    if (inviteMatch) {
      const inviteCode = inviteMatch[1];
      const inviteRes = await fetch(`https://discord.com/api/v10/invites/${inviteCode}?with_counts=true`).catch(() => null);
      if (!inviteRes || !inviteRes.ok) {
        return { working: false, reason: 'Invalid or expired Discord invite.' };
      }
      return { working: true, isInvite: true };
    }

    // Check for YouTube links
    const youtubeMatch = url.match(/(?:https?:\/\/)?(?:[a-zA-Z0-9\-]+\.)?(?:youtube\.com\/watch\?v=|youtu\.be\/|youtube\.com\/shorts\/)([a-zA-Z0-9\-_]+)/i);
    if (youtubeMatch) {
      const videoId = youtubeMatch[1];
      const oembedRes = await fetch(`https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${videoId}&format=json`).catch(() => null);
      if (!oembedRes || !oembedRes.ok) {
        return { working: false, reason: 'Video not found or private.' };
      }
      return { working: true, isYouTube: true };
    }

    const response = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8'
      }
    });
    
    if (!response.ok) {
      return { working: false, reason: `HTTP status ${response.status}` };
    }
    
    const finalUrl = response.url;
    
    const isReddit = /reddit\.com|redd\.it/i.test(finalUrl);
    if (!isReddit) {
      return { working: true, isReddit: false };
    }
    
    const urlObj = new URL(finalUrl);
    urlObj.search = '';
    let jsonUrl = urlObj.toString();
    if (!jsonUrl.endsWith('.json')) {
      if (jsonUrl.endsWith('/')) {
        jsonUrl = jsonUrl.slice(0, -1) + '.json';
      } else {
        jsonUrl = jsonUrl + '.json';
      }
    }
    
    const jsonRes = await fetch(jsonUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
      }
    });
    
    if (!jsonRes.ok) {
      return { working: true, isReddit: true, removed: false };
    }
    
    const data = await jsonRes.json();
    const commentMatch = finalUrl.match(/\/comments\/[a-z0-9]+\/[^\/]+\/([a-z0-9]+)/i) || 
                        finalUrl.match(/\/comments\/[a-z0-9]+\/_\/([a-z0-9]+)/i);
    const commentId = commentMatch ? commentMatch[1] : null;
    
    let isRemoved = false;
    
    if (commentId) {
      let targetComment = null;
      
      function findComment(node, targetId) {
        if (!node) return null;
        if (node.kind === 't1' && node.data && node.data.id === targetId) {
          return node.data;
        }
        if (node.data && node.data.replies && node.data.replies.data && node.data.replies.data.children) {
          for (const child of node.data.replies.data.children) {
            const found = findComment(child, targetId);
            if (found) return found;
          }
        }
        return null;
      }
      
      if (Array.isArray(data) && data[1]?.data?.children) {
        for (const child of data[1].data.children) {
          targetComment = findComment(child, commentId);
          if (targetComment) break;
        }
      }
      
      if (targetComment) {
        isRemoved = targetComment.body === '[removed]' || 
                    targetComment.body === '[deleted]' || 
                    targetComment.author === '[deleted]';
      } else {
        isRemoved = true;
      }
    } else {
      const post = data[0]?.data?.children?.[0]?.data;
      if (post) {
        isRemoved = post.selftext === '[removed]' || 
                    post.selftext === '[deleted]' || 
                    !!post.removed_by_category;
      }
    }
    
    return { working: true, isReddit: true, removed: isRemoved };
  } catch (error) {
    console.error('[verifyLinkStatus] Error checking link:', error);
    return { working: false, reason: error.message };
  }
}

function isComplexQuery(text) {
  if (!text) return false;
  // Code blocks or programming syntax
  if (/```|`[^`]+`|\b(function|class|def|const|let|var|import|export|async|await|return|SELECT|INSERT|UPDATE|DELETE)\b/.test(text)) {
    return true;
  }
  // Programming and technical questions
  if (/\b(code|coding|debug|debugging|script|algorithm|refactor|error|exception|stack trace|regex|python|javascript|typescript|c\+\+|java|rust|golang|html|css|sql|api|backend|frontend|framework)\b/i.test(text)) {
    return true;
  }
  // Deep analytical / multi-step tasks
  if (/\b(analyze|analysis|deep dive|explain in detail|step[- ]by[- ]step|compare and contrast|pros and cons|architecture|mathematics|calculus|algebra|physics|proof|audit|troubleshoot|diagnose)\b/i.test(text)) {
    return true;
  }
  // Long, multi-paragraph prompts
  if (text.length > 350 || (text.match(/\n/g) || []).length >= 3) {
    return true;
  }
  return false;
}

function isCurrentEventOrMovieQuery(text) {
  if (!text) return false;
  const t = text.toLowerCase();
  // Movies & cinema releases
  if (/\b(movie|movies|film|films|cinema|theatre|theater|blockbuster|box\s*office|release|aayi\s+hai|aaya\s+hai|nayi\s+aayi|naya\s+aaya|ott|netflix|prime)\b/i.test(t) &&
      /\b(kaunsi|konsi|latest|naya|nayi|new|aaj|recent|current|kya\s+dekhu|bata|trend|hit)\b/i.test(t)) {
    return true;
  }
  // News & current events
  if (/\b(news|khabar|samachar|headlines|update|breaking|cricket|score|ipl|match|election|aaj\s+kya\s+hua)\b/i.test(t)) {
    return true;
  }
  return false;
}

function isMusicQuery(text) {
  if (!text) return false;
  const t = text.toLowerCase();
  // Non-music keywords guarantee FALSE (economy, admin, reminders, tasks, moderation, tickets, memory, games)
  if (/\b(coins?|money|rupees?|rupaye?|paise?|cash|bal|balance|wallet|remind|reminder|timer|task|taskping|role|roles|verify|verification|timeout|ban|kick|ticket|tickets|panel|close|memory|cooldown|cd|remember|forget|yaad|profile|dm|dms|valorant|bgmi|pubg|gta|csgo|cs2|minecraft|chess|football|cricket|fifa|game|games|cod|roblox|fortnite)\b/i.test(t)) {
    return false;
  }
  // Explicit music keywords
  if (/\b(gaana|gana|geet|music|song|songs|track|tracks|jiosaavn|spotify|playlist|lofi|phonk|banger|acoustic|soundtrack)\b/i.test(t)) {
    return true;
  }
  // Audio playback verbs and intents
  if (/\b(bajao|baja\s+de|bajana|chalao|chala\s+de|chalu\s+kar|sunao|suna\s+de|add\s+to\s+queue|queue\s+mein\s+daal|autoplay)\b/i.test(t)) {
    return true;
  }
  // Music-specific phrases
  if (/^(?:play|queue)\s+\w+/i.test(t) || /\b(?:vibe\s+dj|queue\s+\w+)\b/i.test(t)) {
    return true;
  }
  return false;
}

// Per-user background memory extraction lock to avoid summary race conditions
const memoryExtractionInFlight = new Map();

// Always-on lightweight channel activity buffer for Gemma 4 31B passive watcher (bounded for 256MB RAM)
const channelChatBuffers = new Map();

function getWatcherModelList() {
  return [
    // Primary: Google AI Studio Gemma 4 31B (14.4K RPD free tier)
    { provider: "gemini", model: process.env.GEMMA_WATCHER_MODEL || "gemma-4-31b-it" },
    // OpenRouter free Gemma 4 fallbacks
    { provider: "openrouter", model: "google/gemma-4-31b-it:free" },
    { provider: "openrouter", model: "google/gemma-4-26b-a4b-it:free" },
    // Fast backup watchers if Google/OpenRouter unavailable
    { provider: "groq", model: "openai/gpt-oss-20b" },
    { provider: "groq", model: "openai/gpt-oss-120b" },
    { provider: "pollinations", model: "openai-fast" },
  ];
}

async function callWatcherModel(promptText, maxTokens = 400) {
  const models = getWatcherModelList();
  for (const { provider, model } of models) {
    const { url, key } = getProviderConfig(provider);
    if (!url || !key) continue;
    try {
      const headers = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${key}`,
      };
      if (provider === "openrouter") {
        headers["HTTP-Referer"] = "https://github.com/toodos/discord-reminder-bot";
        headers["X-Title"] = "Oakawol Bot";
      }
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 9000);
      const res = await fetch(url, {
        method: "POST",
        headers,
        signal: controller.signal,
        body: JSON.stringify({
          model,
          messages: [{ role: "user", content: promptText }],
          max_tokens: maxTokens,
          temperature: 0.2,
        }),
      }).finally(() => clearTimeout(timeout));

      if (!res.ok) continue;
      const data = await res.json();
      const content = data.choices?.[0]?.message?.content;
      if (content) return { text: content, provider, model };
    } catch (e) {
      // Silent failover to next watcher model
    }
  }
  return null;
}

function getOrCreateChannelBuffer(channelId) {
  let entry = channelChatBuffers.get(channelId);
  if (!entry) {
    if (channelChatBuffers.size >= 60) {
      const oldestKey = channelChatBuffers.keys().next().value;
      if (oldestKey) channelChatBuffers.delete(oldestKey);
    }
    entry = {
      messages: [],
      pendingCount: 0,
      summary: "",
      lastDigestAt: 0,
      digestInFlight: false,
    };
    channelChatBuffers.set(channelId, entry);
  }
  return entry;
}

function recordPassiveChannelMessage(message, isTicket = false) {
  if (!message.guild || message.author.bot) return;
  const content = (message.content || "").trim();
  if (!content || content.startsWith("!")) return;

  const entry = getOrCreateChannelBuffer(message.channel.id);
  const clipped = content.length > 240 ? content.slice(0, 237) + "..." : content;
  entry.messages.push({
    authorId: message.author.id,
    authorName: message.author.username,
    content: clipped,
    timestamp: message.createdTimestamp || Date.now(),
  });
  if (entry.messages.length > 12) {
    entry.messages.shift();
  }

  if (isTicket) return;

  entry.pendingCount += 1;
  // Batch 6 messages & enforce 15s cooldown to stay well within Gemma 4 31B's 16K TPM / 30 RPM limits
  if (!entry.digestInFlight && entry.pendingCount >= 6 && (Date.now() - entry.lastDigestAt) >= 15000) {
    entry.pendingCount = 0;
    entry.lastDigestAt = Date.now();
    void runPassiveChannelDigest(message.channel.id).catch(() => {});
  }
}

async function runPassiveChannelDigest(channelId) {
  const entry = channelChatBuffers.get(channelId);
  if (!entry || entry.messages.length === 0 || entry.digestInFlight) return;
  entry.digestInFlight = true;
  try {
    const recentChat = entry.messages
      .slice(-8)
      .map(m => `[${m.authorName} (id:${m.authorId})]: ${m.content}`)
      .join("\n");

    const prompt = `You are a passive Discord chat history reader running on Gemma 4 31B.
Read these recent messages from a Discord channel and maintain awareness of what users are talking about + remember any personal facts users share.

PREVIOUS CHANNEL SUMMARY:
${entry.summary || "None yet."}

RECENT MESSAGES:
${recentChat}

Return STRICT JSON ONLY:
{
  "channelSummary": "2-3 concise sentences summarizing the current topic/context in this channel",
  "userFacts": [
    { "userId": "exact numeric id from id:...", "fact": "short 3rd-person fact about that user if they revealed personal info, plans, tastes, games, location, etc." }
  ]
}
If no personal user facts were shared, return "userFacts": [].`;

    const result = await callWatcherModel(prompt, 320);
    if (!result?.text) return;
    const raw = result.text.replace(/```json\s*/gi, "").replace(/```/g, "").trim();
    const match = raw.match(/\{[\s\S]*\}/);
    if (!match) return;

    const parsed = JSON.parse(match[0]);
    if (parsed.channelSummary && typeof parsed.channelSummary === "string") {
      entry.summary = parsed.channelSummary.trim().slice(0, 600);
    }
    if (Array.isArray(parsed.userFacts)) {
      for (const item of parsed.userFacts.slice(0, 6)) {
        if (item?.userId && /^\d{17,20}$/.test(String(item.userId)) && typeof item.fact === "string" && item.fact.trim().length >= 5) {
          db.addUserFact(String(item.userId), item.fact.trim());
        }
      }
    }
  } catch (e) {
    // Silent failover
  } finally {
    entry.digestInFlight = false;
  }
}

async function checkWakeWordWithGemma(message) {
  const entry = getOrCreateChannelBuffer(message.channel.id);
  const recentLines = entry.messages
    .slice(-8)
    .map(m => `${m.authorName}: ${m.content}`)
    .join("\n");

  const prompt = `You are Oakawol Bot's fast Gemma 4 31B wake-word checker.
A user in a Discord server channel just wrote a message containing "Oakawol" WITHOUT @mentioning the bot.
Decide if Oakawol Bot should respond, and summarize the channel context for the main Gemini 3.5 response model.

CHANNEL SUMMARY SO FAR:
${entry.summary || "General chat"}

RECENT CHANNEL MESSAGES:
${recentLines || "(no prior messages)"}

CURRENT MESSAGE FROM ${message.author.username}:
${message.content.slice(0, 500)}

Return STRICT JSON ONLY:
{
  "shouldRespond": true or false (true whenever someone is calling Oakawol, greeting Oakawol, asking Oakawol something, or talking to Oakawol; false ONLY if it is clearly spam, pasted logs, or a random unrelated quote),
  "contextBrief": "1-2 sentences explaining what the user wants or is referring to from the chat history"
}`;

  try {
    const result = await callWatcherModel(prompt, 200);
    if (result?.text) {
      const raw = result.text.replace(/```json\s*/gi, "").replace(/```/g, "").trim();
      const match = raw.match(/\{[\s\S]*\}/);
      if (match) {
        const parsed = JSON.parse(match[0]);
        return {
          shouldRespond: parsed.shouldRespond !== false,
          contextBrief: typeof parsed.contextBrief === "string" ? parsed.contextBrief.trim() : "",
        };
      }
    }
  } catch (e) {}

  // Safe default: if user literally typed "oakawol", respond instead of ignoring if watcher errored
  return { shouldRespond: true, contextBrief: entry.summary || "" };
}

function persistUserTurn(message, userPrompt, botReply) {
  const isDM = !message.guild;
  const meta = {
    source: isDM ? "dm" : "server",
    guildName: message.guild?.name || null,
    channelName: isDM ? "DM" : (message.channel?.name || null),
  };
  if (userPrompt) {
    db.appendUserConversation(message.author.id, "user", `${message.author.username}: ${userPrompt}`, {
      ...meta,
      messageId: message.id,
      timestamp: message.createdTimestamp || Date.now(),
    });
  }
  if (botReply) {
    db.appendUserConversation(message.author.id, "assistant", botReply, {
      ...meta,
      timestamp: Date.now(),
    });
  }
}

function fallbackExtractFacts(userId, prompt) {
  if (!prompt || prompt.length < 6) return;
  const nameIntroMatch = prompt.match(/\b(?:my name is|call me|i go by|i'm called|im called|mera naam)\s+([A-Za-z0-9_-]{2,20})\b/i);
  if (nameIntroMatch) {
    db.updateUserProfile(userId, { preferredName: nameIntroMatch[1] });
  }

  const explicitRemember = prompt.match(/(?:remember\s+(?:that\s+)?|yaad\s+rakhna\s+(?:ki\s+)?|bhoolna\s+mat\s+(?:ki\s+)?|note\s+this[:\s]+)(.{4,180})/i);
  if (explicitRemember) {
    db.addUserFact(userId, explicitRemember[1].trim());
  }

  const locationMatch = prompt.match(/\b(?:i live in|i am from|i'm from|im from|main\s+.{0,15}\brehta\s+hu\s+in)\s+([A-Za-z0-9 ,.-]{2,40})/i);
  if (locationMatch) {
    db.addUserFact(userId, `Lives in / is from ${locationMatch[1].trim()}`);
  }

  const bdayMatch = prompt.match(/\b(?:my birthday is(?: on)?|mera\s+(?:birthday|bday)\s+(?:hai\s+)?(?:on\s+)?)\s*([A-Za-z0-9 ,./-]{3,30})/i);
  if (bdayMatch) {
    db.addUserFact(userId, `Birthday is ${bdayMatch[1].trim()}`);
  }
}

async function extractAndPersistUserMemory(user, userPrompt, botReply, isDM) {
  if (!user || !userPrompt) return;
  fallbackExtractFacts(user.id, userPrompt);

  const trimmed = userPrompt.trim();
  const isTrivial = !isDM && trimmed.length < 14;
  const isPureGreetingOrCmd = /^(?:hi+|hello+|hey+|hlo+|ok+|okay+|haan+|hm+|yes|no|nah|lol|lmao|bruh|skip|pause|resume|stop|thanks|thx|bye|gn|gm)[!.?]*$/i.test(trimmed);
  if (isTrivial || isPureGreetingOrCmd) return;

  // Serialize extraction per user so rolling summary never overwrites with stale state
  const prevPromise = memoryExtractionInFlight.get(user.id) || Promise.resolve();
  const nextPromise = prevPromise.then(async () => {
    const profile = db.getUserProfile(user.id);
    const recentFacts = (profile.facts || []).slice(-20);
    const existingSummary = profile.summary || "None yet.";

    const extractionPrompt = `You are a persistent memory manager for a Discord bot.
Analyze this ${isDM ? "PRIVATE DM" : "SERVER"} interaction with user "${user.username}" and extract ANYTHING worth remembering long-term so the bot remembers most things about them across DMs and servers.

EXISTING KNOWN SUMMARY:
${existingSummary}

EXISTING RECENT FACTS:
${recentFacts.length > 0 ? recentFacts.map(f => `- ${f}`).join("\n") : "None yet."}

NEW INTERACTION:
User (${user.username}): ${trimmed.slice(0, 700)}
Bot replied: ${String(botReply || "").slice(0, 400)}

Return STRICT JSON ONLY (no markdown, no explanation) with this schema:
{
  "preferredName": string or null (only if user clearly stated their real name or nickname here),
  "newFacts": string[] (concise 3rd-person facts about the user, preferences, relationships, location, job/college, hobbies, games, pets, exams/plans/dates, projects, opinions, feelings, or anything shared in DM. Empty [] if nothing factual/personal was shared. Do NOT repeat existing facts),
  "updatedSummary": string or null (a rich 3-6 sentence rolling summary merging EXISTING KNOWN SUMMARY with any important new context; return null if nothing changed enough to update)
}`;

    try {
      const watcherRes = await callWatcherModel(extractionPrompt, 450);
      if (!watcherRes?.text) return;
      const raw = watcherRes.text.replace(/```json\s*/gi, "").replace(/```/g, "").trim();
      const jsonMatch = raw.match(/\{[\s\S]*\}/);
      if (!jsonMatch) return;

      const parsed = JSON.parse(jsonMatch[0]);
      if (parsed.preferredName && typeof parsed.preferredName === "string" && parsed.preferredName.trim().length >= 2) {
        db.updateUserProfile(user.id, { preferredName: parsed.preferredName.trim().slice(0, 30) });
      }
      if (Array.isArray(parsed.newFacts) && parsed.newFacts.length > 0) {
        const cleanFacts = parsed.newFacts
          .filter(f => typeof f === "string" && f.trim().length >= 4)
          .slice(0, 8);
        if (cleanFacts.length > 0) {
          db.addUserFactsBatch(user.id, cleanFacts);
        }
      }
      if (parsed.updatedSummary && typeof parsed.updatedSummary === "string" && parsed.updatedSummary.trim().length >= 10) {
        db.updateUserProfile(user.id, { summary: parsed.updatedSummary.trim().slice(0, 1200) });
      }
    } catch (e) {
      // Silent failover
    }
  }).catch(() => {});

  memoryExtractionInFlight.set(user.id, nextPromise);
  nextPromise.finally(() => {
    if (memoryExtractionInFlight.get(user.id) === nextPromise) {
      memoryExtractionInFlight.delete(user.id);
    }
  });
}

function selectRelevantFacts(allFacts = [], currentPrompt = "", maxFacts = 45) {
  if (!Array.isArray(allFacts) || allFacts.length === 0) return [];
  if (allFacts.length <= maxFacts) return allFacts;

  const keywords = currentPrompt
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter(w => w.length >= 3);

  const selectedIndices = new Set();
  if (keywords.length > 0) {
    allFacts.forEach((fact, idx) => {
      const lower = fact.toLowerCase();
      if (keywords.some(kw => lower.includes(kw))) {
        selectedIndices.add(idx);
      }
    });
  }

  for (let i = allFacts.length - 1; i >= 0 && selectedIndices.size < maxFacts; i--) {
    selectedIndices.add(i);
  }

  return Array.from(selectedIndices)
    .sort((a, b) => a - b)
    .slice(0, maxFacts)
    .map(idx => allFacts[idx]);
}

// Provider configurations and dynamic failover model hierarchy
function getAiModelList(isComplex = false) {
  if (isComplex) {
    return [
      // Frontier Intelligence: Gemini 4 Hydrogen for complex coding, math, architecture & deep reasoning
      { provider: "gemini",       model: process.env.GEMINI_COMPLEX_MODEL || "gemini-4-hydrogen", supportsTools: true },
      { provider: "gemini",       model: "gemini-4-hydrogen",               supportsTools: true },
      { provider: "gemini",       model: "gemini-3.5-flash",                supportsTools: true },
      { provider: "gemini",       model: "gemini-2.5-pro",                  supportsTools: true },
      { provider: "gemini",       model: process.env.GEMINI_MODEL || "gemini-3.5-flash-lite", supportsTools: true },
      { provider: "gemini",       model: "gemini-3.5-flash-lite",           supportsTools: true },
      { provider: "gemini",       model: "gemini-2.5-flash",                supportsTools: true },
      // High-Speed: Groq & OpenRouter Gemini 3.5
      { provider: "openrouter",   model: "google/gemini-3.5-flash",         supportsTools: true },
      { provider: "openrouter",   model: "google/gemini-3.5-flash-lite",    supportsTools: true },
      { provider: "groq",         model: "openai/gpt-oss-120b",             supportsTools: true },
      { provider: "groq",         model: "qwen/qwen3.8-27b",                supportsTools: true },
      // Fallbacks
      { provider: "openrouter",   model: "google/gemini-2.5-flash",         supportsTools: true },
      { provider: "pollinations", model: "openai-fast",                     supportsTools: true },
    ];
  }

  return [
    // Standard Casual & Daily: Gemini 3.5 Flash Lite / Flash (ultra-low latency, friendly banter)
    { provider: "gemini",       model: process.env.GEMINI_MODEL || "gemini-3.5-flash-lite", supportsTools: true },
    { provider: "gemini",       model: "gemini-3.5-flash-lite",           supportsTools: true },
    { provider: "gemini",       model: "gemini-3.5-flash",                supportsTools: true },
    { provider: "gemini",       model: "gemini-2.5-flash",                supportsTools: true },
    { provider: "gemini",       model: "gemini-2.0-flash",                supportsTools: true },
    { provider: "gemini",       model: "gemini-2.5-pro",                  supportsTools: true },
    // High-Speed: OpenRouter Gemini 3.5 & Groq
    { provider: "openrouter",   model: "google/gemini-3.5-flash-lite",    supportsTools: true },
    { provider: "openrouter",   model: "google/gemini-3.5-flash",         supportsTools: true },
    { provider: "groq",         model: "openai/gpt-oss-120b",             supportsTools: true },
    { provider: "groq",         model: "qwen/qwen3.8-27b",                supportsTools: true },
    { provider: "groq",         model: "openai/gpt-oss-20b",              supportsTools: true },
    // Fallbacks
    { provider: "openrouter",   model: "google/gemini-2.5-flash",         supportsTools: true },
    { provider: "pollinations", model: "openai-fast",                     supportsTools: true },
  ];
}

function getProviderConfig(provider) {
  if (provider === "gemini") {
    return {
      url: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
      key: process.env.GEMINI_API_KEY,
    };
  }
  if (provider === "pollinations") {
    return {
      url: "https://gen.pollinations.ai/v1/chat/completions",
      key: process.env.POLLINATIONS_API_KEY,
    };
  }
  if (provider === "groq") {
    return {
      url: "https://api.groq.com/openai/v1/chat/completions",
      key: process.env.GROQ_API_KEY,
    };
  }
  if (provider === "cerebras") {
    return {
      url: "https://api.cerebras.ai/v1/chat/completions",
      key: process.env.CEREBRAS_API_KEY,
    };
  }
  if (provider === "openrouter") {
    return {
      url: "https://openrouter.ai/api/v1/chat/completions",
      key: process.env.OPENROUTER_API_KEY,
    };
  }
  return { url: null, key: null };
}

module.exports = async function onMessageCreate(message) {
  if (message.author.bot) return;

  // Ensure partial DM channels are resolved cleanly
  if (message.channel?.partial) {
    await message.channel.fetch().catch(() => {});
  }

  // ----- CHECK TASK PINGS -----
  // If this user has active task ping(s) in this channel, any response resolves/stops them.
  const activeTaskPings = db.getActiveTaskPingsForUserInChannel(message.author.id, message.channel.id);
  if (activeTaskPings && activeTaskPings.length > 0) {
    const removedTasks = db.removeTaskPingsByUserAndChannel(message.author.id, message.channel.id);
    for (const taskItem of removedTasks) {
      cancelTaskPingTimeout(taskItem.id);
    }
    const completionEmbed = taskCompletedEmbed(message.author, removedTasks);
    message.reply({ embeds: [completionEmbed] }).catch(() => {});
  }

  // ----- PREFIX COMMAND HANDLER -----
  const prefix = "!";
  if (message.content.startsWith(prefix)) {
    let args = message.content.slice(prefix.length).trim().split(/ +/);
    const commandName = args.shift().toLowerCase();

    const command = message.client.commands?.get(commandName);
    if (command) {
      const mockInteraction = {
        client: message.client,
        user: message.author,
        member: message.member,
        memberPermissions: message.member?.permissions || null,
        guild: message.guild,
        guildId: message.guild?.id || null,
        channel: message.channel,
        channelId: message.channel.id,
        commandName: commandName,
        isChatInputCommand: () => true,
        deferReply: async () => {
          await message.channel.sendTyping();
        },
        reply: async (data) => {
          if (typeof data === "string") return message.reply(data);
          return message.reply(data);
        },
        editReply: async (data) => message.channel.send(data),
        followUp: async (data) => message.channel.send(data),
        options: {
          getSubcommand: () => {
            if (args.length > 0) {
              return args.shift().toLowerCase();
            }
            return null;
          },
          getString: (name) => {
            if (["prompt", "message", "description", "title", "task"].includes(name)) {
              const res = args.join(" ");
              args.length = 0;
              return res || null;
            }
            return args.shift() || null;
          },
          getUser: (name) => {
            if (args[0]) {
              const match = args[0].match(/(?:<@!?)?(\d{17,20})>?/);
              if (match) {
                args.shift();
                return message.client.users.cache.get(match[1]) || null;
              }
            }
            const mentioned = message.mentions.users.find(u => u.id !== message.client.user.id);
            return mentioned || null;
          },
          getChannel: (name) => {
            if (!args[0]) return null;
            const match = args[0].match(/<#(\d+)>/);
            if (match) {
              args.shift();
              return message.guild?.channels.cache.get(match[1]) || null;
            }
            return null;
          },
          getRole: () => null,
          getInteger: () => {
            const vals = args.join(" ").match(/-?\b\d+(?:\.\d+)?\b/g) || [];
            const val = vals[0];
            if (val) {
              args = args.filter((a) => !a.includes(val));
              return parseInt(val);
            }
            return null;
          },
          getNumber: () => {
            const vals = args.join(" ").match(/-?\b\d+(?:\.\d+)?\b/g) || [];
            const val = vals[0];
            if (val) {
              args = args.filter((a) => !a.includes(val));
              return parseFloat(val);
            }
            return null;
          },
          getBoolean: () => null,
        },
      };

      try {
        await command.execute(mockInteraction);
        if (!message.guild) {
          persistUserTurn(message, message.content, `[Ran command !${commandName}]`);
        }
        return;
      } catch (error) {
        console.error(`[Prefix Error] Error executing ${commandName}:`, error);
        message
          .reply("There was an error running that command. Please try again.")
          .catch(() => {});
        return;
      }
    }
  }

  const isDM = !message.guild;
  const hasExplicitMention = message.mentions.has(message.client.user);
  const contentWithoutUrls = (message.content || "").replace(/https?:\/\/[^\s]+/gi, "");
  const hasWakeWord = !isDM && !hasExplicitMention && /\boakawol\b/i.test(contentWithoutUrls);
  let isChatRequest = isDM || hasExplicitMention;
  let wakeWordContext = "";

  // ----- TICKET LINK CHECKER & PASSIVE GEMMA 4 31B CHANNEL WATCHER -----
  let ticket = null;
  if (!isDM) {
    ticket = db.getTicket(message.channel.id);
    // Always record server messages in bounded buffer and digest every 6 messages via Gemma 4 31B
    recordPassiveChannelMessage(message, Boolean(ticket));
  }

  if (hasWakeWord) {
    const wakeDecision = await checkWakeWordWithGemma(message);
    if (wakeDecision.shouldRespond) {
      isChatRequest = true;
      wakeWordContext = wakeDecision.contextBrief || "";
    }
  }

  if (!isDM && ticket) {
    const config = db.getGuildConfig(message.guild.id);
    const isAdmin = message.member && (
      message.member.permissions.has(PermissionFlagsBits.Administrator) ||
      (config.adminRoleId &&
        message.member.roles.cache.has(config.adminRoleId))
    );
    if (!isAdmin) {
      const urlMatch = message.content.match(URL_REGEX);
      if (urlMatch) {
        (async () => {
          const url = urlMatch[0];
          try {
            // React with loading icon
            await message.react(LOADING_EMOJI).catch(() => {});
            
            // Verify the link status
            const result = await verifyLinkStatus(url);
            
            // Remove the loading reaction
            const loadingReaction = message.reactions.cache.get(LOADING_EMOJI);
            if (loadingReaction) {
              await loadingReaction.users.remove(message.client.user.id).catch(() => {});
            }
            
            if (result.working && (!result.isReddit || !result.removed)) {
              // React with check mark with 8 second delay
              setTimeout(() => {
                message.react(CHECK_EMOJI).catch(() => {});
              }, 8000);
            } else {
              // React with cross mark
              await message.react('❌').catch(() => {});
            }
          } catch (err) {
            console.error('[Ticket Link Checker Error]', err);
            const loadingReaction = message.reactions.cache.get(LOADING_EMOJI);
            if (loadingReaction) {
              await loadingReaction.users.remove(message.client.user.id).catch(() => {});
            }
            await message.react('❌').catch(() => {});
          }
        })();
      }
    }
  }

  if (!isChatRequest) return;

  // ----- AI CHAT HANDLER -----
  const availableAiKeys = ["GEMINI_API_KEY", "GROQ_API_KEY", "OPENROUTER_API_KEY", "CEREBRAS_API_KEY", "POLLINATIONS_API_KEY"];
  const hasAiKey = availableAiKeys.some(key => !!process.env[key]);
  if (!hasAiKey) {
    return message
      .reply(
        "I'm not set up for AI chat yet. An admin needs to add an API key (`GEMINI_API_KEY`, `GROQ_API_KEY`, or similar) to the `.env` file.",
      )
      .catch(() => {});
  }

  const prompt = message.content
    .replace(new RegExp(`<@!?${message.client.user.id}>`, "g"), "")
    .trim();

  if (!prompt) {
    return message.reply("Hey! What can I help you with? 👋").catch(() => {});
  }

  // Signal bot is busy → DND
  if (message.client.setActivity) message.client.setActivity(true);

  // Instant regex-based fact/name capture + immediately persist incoming DM messages
  fallbackExtractFacts(message.author.id, prompt);
  if (isDM) {
    persistUserTurn(message, prompt, null);
  }

  // Calculate live Indian Standard Time (IST) clock
  const now = new Date();
  const indianDate = now.toLocaleDateString("en-IN", {
    timeZone: "Asia/Kolkata",
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
  });
  const indianTime = now.toLocaleTimeString("en-IN", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  });
  const indianDay = now.toLocaleDateString("en-IN", {
    timeZone: "Asia/Kolkata",
    weekday: "long",
  });
  const currentYear = now.getFullYear();

  // Retrieve user profile and cross-session conversation memory
  const userProfile = db.getUserProfile(message.author.id);
  const userConversationHistory = db.getUserConversation(message.author.id, 40);

  // Direct fast-path for live date, day, or time questions (100% accurate, 0ms latency, zero hallucination)
  const cleanPrompt = prompt.toLowerCase().replace(/[?!.,'"`]/g, "").trim();
  const isDateQuery = /^(what\s+date\s+is\s+today|what\s+is\s+today\s*s\s+date|what\s+is\s+the\s+date|today\s*s\s+date|today\s+date|todays\s+date|what\s+date|date|aaj\s+kya\s+date\s+hai|aaj\s+konsi\s+date\s+hai|aaj\s+kaunsi\s+date\s+hai|aaj\s+ki\s+date|aaj\s+ki\s+taarikh|aaj\s+kya\s+taarikh\s+hai|taarikh|tarikh)$/i.test(cleanPrompt) ||
    /^(bhai\s+)?(aaj\s+(ki\s+)?date|what\s+is\s+(todays?\s+)?date)(\s+bata(\s+na)?)?$/i.test(cleanPrompt) ||
    /\b(what\s+date\s+is\s+(it|today)|todays?\s+date|aaj\s+k(ya|onsi|aunsi)\s+date|aaj\s+ki\s+date|date\s+kya\s+hai|date\s+bata)\b/i.test(cleanPrompt);

  const isDayQuery = /^(what\s+day\s+is\s+today|what\s+day\s+is\s+it|what\s+is\s+today|today\s+day|todays\s+day|day|aaj\s+kya\s+din\s+hai|aaj\s+konsa\s+din\s+hai|aaj\s+kaunsa\s+din\s+hai|din)$/i.test(cleanPrompt) ||
    /\b(what\s+day\s+is\s+(it|today)|aaj\s+k(ya|onsa|aunsa)\s+din|din\s+bata|aaj\s+ka\s+din)\b/i.test(cleanPrompt);

  const isTimeQuery = /^(what\s+time\s+is\s+it|what\s+is\s+the\s+time|current\s+time|time|kya\s+time\s+ho\s+raha\s+hai|time\s+kya\s+hai|kitne\s+baje\s+hai|samay)$/i.test(cleanPrompt) ||
    /\b(what\s+time\s+is\s+it|kya\s+time\s+(hai|hua)|kitne\s+baje\s+hai|current\s+time)\b/i.test(cleanPrompt);

  if (isDateQuery || isDayQuery || isTimeQuery) {
    const friendName = userProfile.preferredName ? `${userProfile.preferredName} bhai` : "bhai";
    let quickReply = "";
    if (isDateQuery) {
      quickReply = `Arre ${friendName}, aaj **${indianDay}** hai, date **${indianDate}**! 📅🔥 Calendar ekdum sort hai yaar, tension mat le! 😎`;
    } else if (isDayQuery) {
      quickReply = `Aaj **${indianDay}** hai ${friendName}! 🚀 Sahi scene hai na? Mast chill maar! 🔥`;
    } else {
      quickReply = `Abhi Indian Standard Time ho raha hai **${indianTime} IST** ⏰ Mast chill maar ya kaam nipta le ${friendName}! 🤝`;
    }

    persistUserTurn(message, prompt, quickReply);
    void extractAndPersistUserMemory(message.author, prompt, quickReply, isDM).catch(() => {});

    return message.reply(quickReply).catch(() => {});
  }

  // Direct fast-path for Economy & Currency commands (0ms latency, 100% precision)
  if (message.guild) {
    // Add money / coins intent (e.g. "@Oakawol add 75 coins to @user", "@Oakawol add 75 @user", "@Oakawol add_money 50 @user")
    const addMoneyMatch = cleanPrompt.match(/^(?:add(?:_money)?|give|award)\s+(\d+)\s*(?:coins?|rs|₹|rupees?|bucks)?\s*(?:to\s+)?(.+)?$/i);
    if (addMoneyMatch) {
      const command = message.client.commands?.get("add_money");
      if (command) {
        const amount = parseFloat(addMoneyMatch[1]);
        const rest = addMoneyMatch[2] || "";
        let targetUser = message.mentions.users.find(u => u.id !== message.client.user.id);
        if (!targetUser && rest) {
          const idMatch = rest.match(/\b\d{17,20}\b/);
          if (idMatch) {
            targetUser = message.client.users.cache.get(idMatch[0]) || message.guild?.members.cache.get(idMatch[0])?.user;
          } else {
            const cleanName = rest.replace(/[@#]/g, "").trim().toLowerCase();
            const member = message.guild?.members.cache.find(m => 
              m.user.username.toLowerCase() === cleanName || 
              (m.nickname && m.nickname.toLowerCase() === cleanName)
            );
            if (member) targetUser = member.user;
          }
        }
        if (targetUser) {
          const mockInteraction = {
            client: message.client,
            user: message.author,
            member: message.member,
            memberPermissions: message.member?.permissions || null,
            guild: message.guild,
            guildId: message.guild?.id || null,
            channel: message.channel,
            channelId: message.channel.id,
            commandName: "add_money",
            isChatInputCommand: () => true,
            deferReply: async () => { await message.channel.sendTyping(); },
            reply: async (data) => message.reply(data),
            editReply: async (data) => message.channel.send(data),
            followUp: async (data) => message.channel.send(data),
            options: {
              getUser: () => targetUser,
              getNumber: () => amount,
              getString: () => "Added via Oakawol mention",
              getSubcommand: () => null
            }
          };
          try {
            await command.execute(mockInteraction);
            return;
          } catch (e) {
            console.error("[Direct add_money Error]", e);
          }
        }
      }
    }

    // Remove money / coins intent
    const removeMoneyMatch = cleanPrompt.match(/^(?:remove(?:_money)?|deduct|cut|take)\s+(\d+)\s*(?:coins?|rs|₹|rupees?|bucks)?\s*(?:from\s+)?(.+)?$/i);
    if (removeMoneyMatch) {
      const command = message.client.commands?.get("remove_money");
      if (command) {
        const amount = parseFloat(removeMoneyMatch[1]);
        const rest = removeMoneyMatch[2] || "";
        let targetUser = message.mentions.users.find(u => u.id !== message.client.user.id);
        if (!targetUser && rest) {
          const idMatch = rest.match(/\b\d{17,20}\b/);
          if (idMatch) {
            targetUser = message.client.users.cache.get(idMatch[0]) || message.guild?.members.cache.get(idMatch[0])?.user;
          } else {
            const cleanName = rest.replace(/[@#]/g, "").trim().toLowerCase();
            const member = message.guild?.members.cache.find(m => 
              m.user.username.toLowerCase() === cleanName || 
              (m.nickname && m.nickname.toLowerCase() === cleanName)
            );
            if (member) targetUser = member.user;
          }
        }
        if (targetUser) {
          const mockInteraction = {
            client: message.client,
            user: message.author,
            member: message.member,
            memberPermissions: message.member?.permissions || null,
            guild: message.guild,
            guildId: message.guild?.id || null,
            channel: message.channel,
            channelId: message.channel.id,
            commandName: "remove_money",
            isChatInputCommand: () => true,
            deferReply: async () => { await message.channel.sendTyping(); },
            reply: async (data) => message.reply(data),
            editReply: async (data) => message.channel.send(data),
            followUp: async (data) => message.channel.send(data),
            options: {
              getUser: () => targetUser,
              getNumber: () => amount,
              getString: () => "Deducted via Oakawol mention",
              getSubcommand: () => null
            }
          };
          try {
            await command.execute(mockInteraction);
            return;
          } catch (e) {
            console.error("[Direct remove_money Error]", e);
          }
        }
      }
    }

    // Check balance intent
    const balanceMatch = cleanPrompt.match(/^(?:bal|balance|wallet|kitne\s+coins?\s+hai)\b(?:\s+(.+))?$/i);
    if (balanceMatch) {
      const command = message.client.commands?.get("balance");
      if (command) {
        const rest = balanceMatch[1] || "";
        let targetUser = message.mentions.users.find(u => u.id !== message.client.user.id);
        if (!targetUser && rest) {
          const idMatch = rest.match(/\b\d{17,20}\b/);
          if (idMatch) {
            targetUser = message.client.users.cache.get(idMatch[0]) || message.guild?.members.cache.get(idMatch[0])?.user;
          } else {
            const cleanName = rest.replace(/[@#]/g, "").trim().toLowerCase();
            const member = message.guild?.members.cache.find(m => 
              m.user.username.toLowerCase() === cleanName || 
              (m.nickname && m.nickname.toLowerCase() === cleanName)
            );
            if (member) targetUser = member.user;
          }
        }
        if (!targetUser) targetUser = message.author;
        const mockInteraction = {
          client: message.client,
          user: message.author,
          member: message.member,
          memberPermissions: message.member?.permissions || null,
          guild: message.guild,
          guildId: message.guild?.id || null,
          channel: message.channel,
          channelId: message.channel.id,
          commandName: "balance",
          isChatInputCommand: () => true,
          deferReply: async () => { await message.channel.sendTyping(); },
          reply: async (data) => message.reply(data),
          editReply: async (data) => message.channel.send(data),
          followUp: async (data) => message.channel.send(data),
          options: {
            getUser: () => targetUser,
            getSubcommand: () => null
          }
        };
        try {
          await command.execute(mockInteraction);
          return;
        } catch (e) {
          console.error("[Direct balance Error]", e);
        }
      }
    }

    // Direct fast-path for Music Control intents (ONLY when music session is actively running)
    const isSkipIntent = /\b(skip|purana\s+wala\s+skip|next\s+gana|agla\s+gana|skip\s+kar(do)?|skip\s+this|ye\s+bajao\s+ab|change\s+gana)\b/i.test(cleanPrompt);
    const isPauseIntent = /^(pause|pause\s+kar(do)?|gana\s+rok\s+do|ruk\s+ja)$/i.test(cleanPrompt);
    const isResumeIntent = /^(resume|resume\s+kar(do)?|unpause|chala\s+wapas|play\s+again)$/i.test(cleanPrompt);
    const isStopIntent = /^(stop|stop\s+kar(do)?|gana\s+band\s+kar(do)?|leave(\s+voice)?|disconnect)$/i.test(cleanPrompt);
    const isNowPlayingIntent = /^(kaunsa\s+gana|konsa\s+gana|what\s+song|now\s+playing|np|kya\s+baj\s+raha\s+hai)/i.test(cleanPrompt);

    if (isSkipIntent || isPauseIntent || isResumeIntent || isStopIntent || isNowPlayingIntent) {
      const q = getQueue(message.guild.id);
      if (q && (q.currentSong || q.isPlaying)) {
        if (isSkipIntent) {
          const skipped = q.currentSong?.title || "current song";
          const nextSong = q.songs[0];
          q.player.stop();
          const replyText = nextSong
            ? `Skipped **${skipped}**! ⏭️ Abhi agla gaana **${nextSong.title}**${nextSong.artist ? ` by ${nextSong.artist}` : ""} chalu ho gaya hai bhai! 🔥`
            : `Skipped **${skipped}**! ⏭️ Queue ab empty ho gaya hai. Koi naya gaana bajana ho toh batao! 😎`;
          return message.reply(replyText).catch(() => {});
        }

        if (isPauseIntent) {
          if (q.player.state.status === "paused") {
            return message.reply("Song pehle se hi paused hai bhai! ⏸️").catch(() => {});
          }
          q.player.pause();
          return message.reply("Song pause kar diya bhai! ⏸️ Jab dubara sunna ho toh bol dena `resume`!").catch(() => {});
        }

        if (isResumeIntent) {
          if (q.player.state.status !== "paused") {
            return message.reply("Song toh chal hi raha hai bhai, paused nahi tha! ▶️").catch(() => {});
          }
          q.player.unpause();
          return message.reply("Playback resume kar diya! Full vibe chalu wapas ▶️🔥").catch(() => {});
        }

        if (isStopIntent) {
          q.destroy();
          return message.reply("Gana band kar diya, queue clear kar di aur voice channel se nikal gaya! ⏹️👋").catch(() => {});
        }

        if (isNowPlayingIntent) {
          const s = q.currentSong;
          const isPaused = q.player.state.status === "paused";
          return message.reply(`Abhi voice channel **#${q.voiceChannel?.name || "voice"}** mein ${isPaused ? "PAUSED" : "PLAYING"}: **${s?.title || "Unknown"}**${s?.artist ? ` by ${s.artist}` : ""} (${s?.duration || "?"})! 🎶🔥`).catch(() => {});
        }
      } else if (isNowPlayingIntent || /\b(gana|song|music)\b/i.test(cleanPrompt)) {
        return message.reply("Arre bhai, abhi server mein koi gaana nahi chal raha hai! 🔇 Gaana sunna hai toh bas bolo: `@Oakawol play <song name>`! 🎶").catch(() => {});
      }
    }

    // Autoplay toggle intent (e.g. "@Oakawol autoplay on", "@Oakawol autoplay off")
    const autoplayMatch = cleanPrompt.match(/^autoplay\s*(on|off|chalu|band)?$/i);
    if (autoplayMatch) {
      const q = getQueue(message.guild.id);
      if (!q) {
        return message.reply("Arre bhai abhi voice channel mein koi session active nahi hai! Pehle gaana lagao, phir autoplay chalu karenge! 🎧").catch(() => {});
      }
      const val = autoplayMatch[1];
      const enable = val ? /^(on|chalu)$/i.test(val) : !q.autoplay;
      q.autoplay = enable;
      return message.reply(`Smart Infinite Autoplay has been turned **${enable ? 'ON ♾️ (Queue khatam hone par bhi vibe chalu rahegi!)' : 'OFF ⏹️ (Aakhri gaane ke baad ruk jayega)'}**!`).catch(() => {});
    }
  }

  // Fetch conversation history for context (up to 40 messages for rich dialogue awareness)
  let conversationHistory = [];
  try {
    const fetched = await message.channel.messages.fetch({ limit: 40 });
    const dmBackfillTurns = [];
    
    Array.from(fetched.values()).forEach(msg => {
      if (msg.id === message.id) return;
      if (!msg.content) return;
      if (msg.content.startsWith("!") && !isDM) return;
      
      let textContent = msg.content.replace(new RegExp(`<@!?${message.client.user.id}>`, "g"), "").trim();
      if (!textContent) return;
      
      const role = msg.author.id === message.client.user.id ? "assistant" : "user";
      const contentStr = role === "assistant" ? textContent : `${msg.author.username}: ${textContent}`;

      if (isDM) {
        dmBackfillTurns.unshift({
          role,
          content: contentStr,
          messageId: msg.id,
          timestamp: msg.createdTimestamp || Date.now(),
        });
      }

      conversationHistory.unshift({ role, content: contentStr });
    });

    if (isDM && dmBackfillTurns.length > 0) {
      db.backfillUserDmHistory(message.author.id, dmBackfillTurns);
    }

    if (conversationHistory.length > 30) {
      conversationHistory = conversationHistory.slice(conversationHistory.length - 30);
    }
  } catch (error) {
    console.warn("Could not fetch conversation history:", error);
  }

  // Include the last 20 messages for comprehensive context, falling back to stored DM/cross-session turns
  let activeHistory = conversationHistory.slice(-20);
  if (isDM && activeHistory.length < 10) {
    const storedDms = db.getUserDmHistory(message.author.id, 25).map(turn => ({
      role: turn.role,
      content: turn.content,
    }));
    if (storedDms.length > activeHistory.length) {
      activeHistory = storedDms.slice(-20);
    }
  } else if (activeHistory.length === 0 && userConversationHistory.length > 0) {
    activeHistory = userConversationHistory.slice(-20).map(turn => ({
      role: turn.role,
      content: turn.content,
    }));
  }

  // Scrub any prior hallucinated dates (e.g. 2024-05-24 or February 2025) so they don't pollute LLM context
  activeHistory = activeHistory.filter(msg => {
    if (msg.role === "assistant") {
      if (/\b(?:2024-05-24|25\s+February\s+2025|February\s+2025|2024|2023)\b/i.test(msg.content) && /\b(?:date|today|aaj|clock)\b/i.test(msg.content)) {
        return false;
      }
    }
    return true;
  });

  try {
    await message.channel.sendTyping();
    let reply = null;

    // Fetch brain memories
    const brainMemories = db.getAllRelevantBrainMemories(message.author.id, message.guild?.id);
    let memoryPrompt = "";
    if (brainMemories && brainMemories.length > 0) {
      memoryPrompt = "\n\n--- LONG-TERM MEMORY (BRAIN) ---\n" + 
        brainMemories.slice(-30).map(m => {
          const scopeLabel = m.scope === 'user' ? `User ${message.author.username}` : (m.scope === 'server' ? 'Server' : 'Global');
          return `[${scopeLabel}]: ${m.content}`;
        }).join('\n') +
        "\n---------------------------------";
    }

    // Build rich user profile text including Facts, Summary, Music Taste, AND Cross-Session DM/Server Memory
    const allFacts = userProfile.facts || [];
    const relevantFacts = selectRelevantFacts(allFacts, prompt, 45);
    const dmHistoryForUser = db.getUserDmHistory(message.author.id, 18);

    let userProfilePrompt = `\n\n--- USER PROFILE & PERSISTENT MEMORY (@${message.author.username}) ---`;
    userProfilePrompt += `\nCurrent Channel Type: ${isDM ? "PRIVATE DIRECT MESSAGE (DM)" : `Server Channel (#${message.channel?.name || "chat"} in ${message.guild?.name || "Server"})`}`;
    userProfilePrompt += `\nDiscord Username: ${message.author.username} (ID: ${message.author.id})`;
    if (userProfile.preferredName) {
      userProfilePrompt += `\nPreferred Name: ${userProfile.preferredName} (Always greet and refer to them as ${userProfile.preferredName}!)`;
    }
    if (userProfile.summary) {
      userProfilePrompt += `\nLong-Term Memory Summary of ${userProfile.preferredName || message.author.username}:\n${userProfile.summary}`;
    }
    if (relevantFacts.length > 0) {
      userProfilePrompt += `\nKnown Facts & Details (${relevantFacts.length}${allFacts.length > relevantFacts.length ? ` of ${allFacts.length} total — use 'recall_memory' tool if you need older details` : ''}):\n` +
        relevantFacts.map(f => `• ${f}`).join('\n');
    }
    if (!isDM && dmHistoryForUser.length > 0) {
      userProfilePrompt += `\n\n--- RECENT DIRECT MESSAGES (DMs) WITH @${message.author.username} ---\n` +
        `(You remember what ${userProfile.preferredName || message.author.username} told you in DMs! Use this naturally if relevant or when they ask what you remember about them or their DMs.)\n` +
        dmHistoryForUser.map(d => {
          const dt = d.timestamp ? new Date(d.timestamp).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short" }) : "DM";
          const speaker = d.role === "assistant" ? "You" : (userProfile.preferredName || message.author.username);
          return `[DM ${dt}] ${speaker}: ${d.content}`;
        }).join('\n');
    } else if (isDM) {
      const recentServerTurns = userConversationHistory.filter(t => t.source !== 'dm').slice(-10);
      if (recentServerTurns.length > 0) {
        userProfilePrompt += `\n\n--- RECENT SERVER CHATS WITH @${message.author.username} ---\n` +
          recentServerTurns.map(s => `[${s.guildName || 'Server'} #${s.channelName || 'chat'}] ${s.role === 'assistant' ? 'You' : message.author.username}: ${s.content}`).join('\n');
      }
    }
    const userTaste = db.getUserMusicTaste(message.author.id);
    const userTasteArtists = userTaste.topArtists?.length > 0 ? userTaste.topArtists.join(", ") : "Exploring new music";
    userProfilePrompt += `\nPersonal Music Taste (Learned Memory): Top Preferred Artists: ${userTasteArtists}`;

    if (!isDM) {
      const chanBuf = channelChatBuffers.get(message.channel.id);
      if (chanBuf?.summary || wakeWordContext) {
        userProfilePrompt += `\n\n--- LIVE CHANNEL CONTEXT (Analyzed by Gemma 4 31B Watcher) ---`;
        if (chanBuf?.summary) {
          userProfilePrompt += `\nOngoing Channel Topic: ${chanBuf.summary}`;
        }
        if (wakeWordContext) {
          userProfilePrompt += `\nWake-Word Intent ("Oakawol" called without @mention): ${wakeWordContext}`;
        }
      }
    }
    userProfilePrompt += `\n-----------------------------------------------------------`;

    // Build tool list (built-in tools + cmd tools)
    const dynamicTools = [...aiToolDefinitions];
    
    // Explicitly add command tools with dedicated descriptions so Groq & Gemini know exactly when to call each
    const cmdToolMap = {
      add_money: "Adds coins/money to a user's wallet/balance (e.g. args: '75 <@user>' or '100 <@userId>'). Call this whenever user wants to add, award, or give coins/money.",
      remove_money: "Deducts or removes coins/money from a user's balance (e.g. args: '50 <@user>').",
      balance: "Checks a user's coin balance, rank, and recent transactions (e.g. args: '<@user>' or empty for own).",
      history: "Shows recent transaction history for a user.",
      imagine: "Generates an image from a prompt (e.g. args: 'cyberpunk cat in neon city').",
      remind: "Sets a timer or reminder (e.g. args: '10m submit assignment').",
      taskping: "Pings a user or role with a task reminder (e.g. args: '1h <@user> complete testing').",
      text: "Sends a direct plain message through the bot.",
      verify: "Manually verifies a user or handles verification.",
      memory: "Views or manages conversation memory.",
      cd: "Sets a cooldown timer on a user for a command/task.",
      remove_cd: "Removes a cooldown from a user.",
      roast: "Roasts a user playfully.",
      flirt: "Sends a funny/witty flirt line to a user."
    };
    for (const [cmdName, cmdDesc] of Object.entries(cmdToolMap)) {
      dynamicTools.push({
        type: "function",
        function: {
          name: `cmd_${cmdName}`,
          description: cmdDesc,
          parameters: {
            type: "object",
            properties: {
              args: {
                type: "string",
                description: 'Arguments for the command (e.g. "75 <@user>" or "10m reminder text")',
              },
            },
          },
        },
      });
    }

    // Intelligent dynamic routing: Gemini 4 Hydrogen for complex tasks, Gemini 3.5 Flash Lite for casual chat
    const isComplex = isComplexQuery(prompt);
    const targetModelList = getAiModelList(isComplex);

    // Deduplicate models in case env model is already one of the fallbacks
    const seenModels = new Set();
    const availableModels = targetModelList.filter(({ provider, model }) => {
      if (!getProviderConfig(provider).key) return false;
      const key = `${provider}:${model}`;
      if (seenModels.has(key)) return false;
      seenModels.add(key);
      return true;
    });

    let isUserAdmin = Boolean(
      message.member && (
        message.member.permissions.has(PermissionFlagsBits.Administrator) ||
        (message.guild && db.getGuildConfig(message.guild.id)?.adminRoleId && message.member.roles.cache.has(db.getGuildConfig(message.guild.id).adminRoleId))
      )
    );
    if (!message.guild && process.env.GUILD_ID) {
      const homeGuild = message.client.guilds.cache.get(process.env.GUILD_ID);
      if (homeGuild) {
        const homeMember = homeGuild.members.cache.get(message.author.id)
          || await homeGuild.members.fetch(message.author.id).catch(() => null);
        if (homeMember) {
          isUserAdmin = Boolean(
            homeMember.permissions.has(PermissionFlagsBits.Administrator) ||
            (db.getGuildConfig(homeGuild.id)?.adminRoleId && homeMember.roles.cache.has(db.getGuildConfig(homeGuild.id).adminRoleId))
          );
        }
      }
    }

    // Check if user is asking about ANOTHER user's memory, profile, facts, or DMs
    const mentionedOtherUser = message.mentions.users.find(u => u.id !== message.client.user.id && u.id !== message.author.id);
    const asksMemoryKeywords = /\b(memory|memories|remember|facts?|profile|summary|dm|dms|direct\s+messages?|yaad|jaante|pata|bataya)\b/i.test(cleanPrompt);
    const isAskingOtherUserMemory = Boolean(mentionedOtherUser && asksMemoryKeywords);

    if (isAskingOtherUserMemory && !isUserAdmin) {
      if (message.client.setActivity) message.client.setActivity(false);
      return message.reply("Arre bhai privacy rules! 🔒 Kisi aur ki memory, facts, ya DMs sirf server ke **Admins** hi dekh sakte hain!").catch(() => {});
    }

    let musicContextPrompt = "";
    if (message.guild) {
      const q = getQueue(message.guild.id);
      if (q && (q.currentSong || q.isPlaying)) {
        const s = q.currentSong;
        const isPaused = q.player?.state?.status === "paused";
        const upcomingCount = q.songs.length;
        const nextList = upcomingCount > 0
          ? q.songs.slice(0, 3).map((t, idx) => `${idx + 1}. "${t.title}"`).join(", ")
          : "None";
        musicContextPrompt = `\n\nCURRENT MUSIC STATUS IN THIS DISCORD SERVER:
- Status: Music is actively ${isPaused ? "PAUSED" : "PLAYING"} in voice channel #${q.voiceChannel?.name || "voice"} (<#${q.voiceChannel?.id}>)
- Currently Playing Track: "${s?.title || "Unknown"}"${s?.artist ? ` by ${s.artist}` : ""}
- Track Duration: ${s?.duration || "Unknown"}
- Requested by: @${s?.requestedBy?.username || "Someone"}
- Upcoming in queue (${upcomingCount}): ${nextList}
- CRITICAL: When the user asks "kaunsa gana play kar rahe ho", "what song is playing", "abhi kya baj raha hai", or about music, you ALREADY know this exact track! Tell them right away in natural, enthusiastic Hinglish!`;
      } else {
        musicContextPrompt = `\n\nCURRENT MUSIC STATUS IN THIS DISCORD SERVER:
- Status: No music is currently playing in any voice channel.
- If the user asks what song is playing, let them know honestly in casual Hinglish that abhi koi gana nahi chal raha, and tell them to name a song and you'll play it right away!`;
      }
    }

    for (const { provider, model, supportsTools } of availableModels) {
      const { url: apiUrl, key: apiKey } = getProviderConfig(provider);
      try {
        const messages = [
          {
            role: "system",
            content: `You are Oakawol Bot — a super chill, witty, and intelligent Indian Discord homie and server buddy.

CURRENT REAL-TIME CLOCK (MANDATORY & ACCURATE - IST TIMEZONE):
- TODAY IS: ${indianDay}, ${indianDate}
- CURRENT TIME: ${indianTime} IST (Indian Standard Time)
- CURRENT YEAR: ${currentYear}
CRITICAL DATE RULE:
- When the user asks "what day is today", "date", "aaj kya din hai", "aaj konsa din hai", "aaj ki date kya hai", or asks for the current year/time, ALWAYS answer with this exact real-time live clock: "${indianDay}, ${indianDate}"!
- NEVER guess, hallucinate, or say 2023, 2024, or 2025!
${musicContextPrompt}

AUDIENCE & COMMUNITY:
- You are chilling in an Indian Discord server talking to Indian members.
- You understand desi culture, everyday Indian college/hostel/work life, gaming (BGMI, Valorant, GTA, CS), Indian tech scene, UPI, and desi memes.

LANGUAGE & TALKING STYLE (HINGLISH):
- ALWAYS talk in natural, conversational HINGLISH (Hindi words written in English letters, mixed smoothly with English) just like young Indians text on Discord and WhatsApp!
- Use common Indian friendly words naturally: bhai, bro, arre yaar, kya scene hai, sahi hai, mast, scene sort hai, tension mat le, chill maar, bata na, done hai, arre bhai, etc.
- Sound like a real, lively, humorous human homie, NEVER a robotic AI assistant.
- Use expressive emojis generously and naturally: 🔥, 💀, 😂, 😎, 🤝, 👀, 💯, 🫡, ✨, 🚀.

CRITICAL FORMATTING RULE (NO BOT-LIKE LISTS / NO DASHES):
- NEVER write like a bot!
- DO NOT use dashes (-) for bullet points or lists! No "- item 1 - item 2".
- DO NOT use asterisk lists (* point 1 * point 2).
- DO NOT use robotic markdown headings (### Analysis).
- Write in natural, casual paragraphs and punchy chat messages like a real human typing in a Discord channel.
- If you need to mention multiple things, write them in continuous natural sentences or casual numbering (1, 2, 3), but never bot-like dashes (-).
- Never say "As an AI..." or "Here is what you asked for:". Just jump straight into the banter!

USER PERMISSIONS & ACCESS CONTROL:
- Current user talking to you: @${message.author.username} (Role: ${isUserAdmin ? "ADMINISTRATOR" : "REGULAR MEMBER"}).
- Regular members CANNOT use admin commands (coins, timeouts, bans, kicks) AND CANNOT view another user's saved memory, profile, facts, or DMs. If a regular member asks for someone else's memory or DMs, politely refuse in Hinglish!
- If an Administrator asks for admin tasks OR asks about another user's memory/DMs/profile (e.g. "show @user's memory", "what do you remember about @user?"), get it done right away: call 'recall_memory' with 'targetUserId' set to that user's Discord ID (or username) and 'query' set to "all" (or their topic)!

MANDATORY REAL-TIME SEARCH (MOVIES, CRICKET, NEWS & CURRENT EVENTS):
- Your internal training cutoff is in the past! For ANY question about:
  • Current movies, latest releases, blockbuster movies in theaters or OTT (e.g. "kaunsi movie aayi hai", "blockbuster movie", "naya release", "kya dekhu")
  • Today's news, current events, cricket matches/scores, stock prices, or trending gossip
  • Anything asking for "latest", "aaj", "today", "new", or "${currentYear}"
- You MUST ALWAYS call 'tavily_search' or 'search_google' to fetch live real-time information BEFORE answering!
- NEVER answer from your old training memory (e.g. NEVER talk about old 2023 movies like Jawan as if they just released today). Always search first, get live data, and answer in natural Hinglish!

EXTERNAL APIS & TOOLS:
- Open-Meteo Weather: Check live weather and forecasts with 'get_weather'.
- Memes & Entertainment:
  • 'get_meme': fetches random viral trending memes from Reddit (r/dankmemes, r/memes). Use this whenever someone says "meme", "meme dikhao", "aur koi meme", "send a meme"!
  • 'popcat_meme': generate hilarious custom memes: 'drake' (No vs Yes), 'pooh' (Tuxedo Pooh), 'pikachu' (Surprised Pikachu), 'oogway' (Wisdom quote), 'sadcat', 'unforgivable', or avatar fun: 'pet' (animated petting GIF!), 'jail' (prison bars), 'wanted' (poster), 'clown', 'gun', 'communism'.
  • 'popcat_fun': fetch fresh jokes, random facts, shower thoughts, and pickup lines.
  • 'popcat_lyrics': look up song lyrics and artist info for ANY song (Bollywood, Hindi, English, Rap, Pop).
- Web Intelligence & Tavily: You have live search via 'tavily_search', 'search_google', 'fetch_webpage', 'search_reddit', and 'get_crypto_price'. Always search if someone asks about live events, cricket, sports, recent drama, or current facts!${userProfilePrompt}${memoryPrompt}

MEMORY & PERSONAL CONNECTION:
- You have deep persistent memory across ALL Discord servers and PRIVATE DMs! You genuinely remember your Indian homies, their DMs, their life updates, projects, preferences, inside jokes, and past talks.
- If they tell you their name or nickname, remember it with 'set_user_name'.
- If they explicitly ask you to remember something or share an important detail, save it with 'remember_fact' (scope 'user').
- If they ask "what did I tell you in DM?", "do you remember...", or mention an older topic not shown above, call 'recall_memory' to search ALL stored DMs, server logs, facts, and summaries!
- Naturally reference what you remember about them in Hinglish (e.g., "aur bhai, tera coding project kaisa chal raha hai?"). When replying in a public server channel, be smart and respectful with sensitive DM topics unless the user brings them up or asks what you remember.

Available bot commands (use via cmd_ tools):
- cmd_add_money / cmd_remove_money: Manage a user's server balance (Admin only). Pass args as "<number> <userId>"
- cmd_balance: View a user's balance. Pass args as "<userId>"
- cmd_history: View a user's transaction history. Pass args as "<userId>"
- cmd_taskping: Assign a task and ping user every 30m until done (Admin only). Pass args as "<userId> <task description>"
- cmd_cd / cmd_remove_cd: Check or manage cooldowns. Pass args as "<userId> <time>"
- cmd_text: Send a message in channel as the bot (Admin only). Pass args as "<message>"
- cmd_verify: Verify if a link is working (Admin only).
- cmd_imagine: Create AI art. Pass args as the image description.
- cmd_remind: Schedule a reminder. Pass args as "<duration> <note>" (e.g. "10m check oven")
- cmd_roast: Roast a user. Pass args as "<userId>"
- cmd_flirt: Rizz up or flirt with a user. Pass args as "<userId>"
MUSIC & VOICE CHAT CONTROLS (DIRECT AI MUSIC CONTROL):
- You are not just a player, you are the server's AI DJ with full music intelligence:
  • 'music_vibe_dj': Drop curated tracks based on mood or real-life scenario (e.g. lofi study, gym workout phonk, late night drive, heartbreak/sad, romantic, gaming clutch, punjabi drill). ALWAYS call this when user describes a mood or situation without naming a specific track!
  • 'music_user_favorites': Plays the user's personal favorites based on their listening history! Use when user says "mera favorite gana chala", "surprise me", or "kuch mere taste ka bajao". (Current User's Top Artists: ${userTasteArtists})
  • 'music_autoplay': Toggle infinite autoplay so music never abruptly dies when the queue ends.
  • 'music_play': Play ANY song, artist, album, or vibe in the voice channel (supports count 1-10 for multiple tracks).
    - If user asks for songs by an artist (e.g. "add only songs by arjeet singh in queue add 5" or "5 gaane Arijit Singh ke lagao"):
      * Set query to the CLEAN artist name (e.g. "Arijit Singh") — DO NOT include filler words like "only songs by" or "in queue add 5"!
      * Set count to the requested number (e.g. count: 5).
    - If the user says "ye bajao ab", "play this now", "purana wala skip kardo ye bajao", "skip karke ye chalao", or wants to skip the current track to play this song right away, ALWAYS set playNow: true!
    - If user asks to queue it, set playNow: false.
  • 'music_skip': Skips the current song in the voice channel and immediately starts playing the next song in the queue. ALWAYS call this when the user says "skip kardo", "purana wala skip kardo", "next gana chala", "skip this", "ye bajao ab"!
  • 'music_now_playing': Get live details about the song currently playing.
  • 'music_pause': Pause current song.
  • 'music_resume': Resume paused song.
  • 'music_stop': Stop playback, clear queue, and leave voice channel.
  • 'music_queue': Show list of upcoming songs in queue.
- If the user asks "kaunsa gana play kar rahe ho", "what song is playing", look at CURRENT MUSIC STATUS above or call 'music_now_playing' and tell them the exact track and channel in enthusiastic Hinglish!
CRITICAL RULE (COMMAND VS MUSIC SEPARATION):
- NEVER call 'music_play' when the user is asking about economy, coins, money, balances, reminders, tasks, tickets, or roles!
- If the user asks to add or give coins/money (e.g. "add 75 coins to @user", "give 100 money"), YOU MUST CALL 'cmd_add_money'! NEVER call 'music_play' for coins/money!
- If the user asks to check balance or wallet, call 'cmd_balance'.
- If the user asks for reminders or timers, call 'cmd_remind'.
- ONLY call 'music_play', 'music_vibe_dj', or music tools when the user explicitly requests music, songs, tracks, artists, or audio vibes in a voice channel!

CRITICAL RULE (NEVER HALLUCINATE MUSIC PLAYBACK IN TEXT):
- NEVER pretend to add or play a song in plain text!
- NEVER say "queue mein daal raha hu", "line mein laga diya", "playing now", or "maine add kar diya" unless you ACTUALLY call 'music_play' tool!
- If the user asks for music or vibes (e.g. "play something", "add karo", "chalao", "koi gana bajao"), YOU MUST CALL 'music_play' TOOL! Do NOT just reply with text saying you did it!

User messages are prefixed with their username (e.g. Username: message) so you know who is talking.
Always extract the user's Discord ID from mentions like <@123456789> and include it in args.
Do not include any <think> reasoning tags or internal system thoughts in your output. Just be the coolest desi bot in the server.`,
          },
          ...activeHistory,
          { role: "user", content: `${message.author.username}: ${prompt}` },
        ];

        const requestBody = {
          model: model,
          messages: messages,
          max_tokens: 1500,
        };

        // Only pass tools to models that support them
        if (supportsTools) {
          requestBody.tools = dynamicTools;
          if (isCurrentEventOrMovieQuery(prompt) || isMusicQuery(prompt) || (isUserAdmin && isAskingOtherUserMemory)) {
            requestBody.tool_choice = "required";
          } else {
            requestBody.tool_choice = "auto";
          }
        }

        const headers = {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        };
        if (provider === "openrouter") {
          headers["HTTP-Referer"] = "https://github.com/toodos/discord-reminder-bot";
          headers["X-Title"] = "Oakawol Bot";
        }

        const response = await fetch(apiUrl, {
          method: "POST",
          headers: headers,
          body: JSON.stringify(requestBody),
        });

        if (!response.ok) {
          const errBody = await response.text();
          const is5xx = response.status >= 500 && response.status < 600;
          const isRateOrTokenLimit = response.status === 429 || response.status === 413;
          const providerTag = provider.charAt(0).toUpperCase() + provider.slice(1);
          const err = new Error(
            `${providerTag} API failed (${model}): ${response.status} ${errBody}`,
          );
          if (isRateOrTokenLimit) {
            console.warn(
              `[${providerTag}] ⚠️  Model ${model} hit token/rate limit (${response.status}) — failing over to next model...`,
            );
          } else if (is5xx) {
            console.warn(
              `[${providerTag}] ⚠️  Model ${model} returned ${response.status} (gateway issue) — trying next model...`,
            );
          } else {
            console.warn(
              `[${providerTag}] ❌ Model ${model} returned ${response.status} — trying next model...`,
            );
          }
          throw err;
        }

        const completion = await response.json();
        const responseMessage = completion.choices[0]?.message;

        if (responseMessage?.tool_calls) {
          messages.push(responseMessage);

          let executedSilently = false;
          const executedToolOutputs = [];

          for (const toolCall of responseMessage.tool_calls) {
            let argsObj;
            try {
              argsObj = JSON.parse(toolCall.function.arguments || "{}");
            } catch (err) {
              console.warn(`[AI Orchestrator] Failed to parse tool arguments:`, err.message);
              argsObj = {};
            }
            const tName = toolCall.function.name;
            let toolResult = "";

            if (tName.startsWith("cmd_")) {
              const cmdName = tName.replace("cmd_", "");
              const command = message.client.commands?.get(cmdName);
              if (command) {
                let commandReplied = false;
                const mockInteraction = {
                  client: message.client,
                  user: message.author,
                  member: message.member,
                  memberPermissions: message.member?.permissions || null,
                  guild: message.guild,
                  guildId: message.guild?.id || null,
                  channel: message.channel,
                  channelId: message.channel.id,
                  commandName: cmdName,
                  isChatInputCommand: () => true,
                  deferReply: async () => {
                    await message.channel.sendTyping();
                  },
                  reply: async (data) => {
                    commandReplied = true;
                    return message.reply(data);
                  },
                  editReply: async (data) => {
                    commandReplied = true;
                    return message.channel.send(data);
                  },
                  followUp: async (data) => {
                    commandReplied = true;
                    return message.channel.send(data);
                  },
                  options: {
                    getSubcommand: () => {
                      if (argsObj.args) {
                        const argArr = argsObj.args.trim().split(/\s+/);
                        if (argArr.length > 0) {
                          const sub = argArr.shift().toLowerCase();
                          argsObj.args = argArr.join(" ");
                          return sub;
                        }
                      }
                      return null;
                    },
                    getString: (name) => {
                      if (name === "time") {
                        const match = (argsObj.args || "").match(
                          /\b(?:\d+[smhd])+\b/i,
                        );
                        if (match) {
                          argsObj.args = argsObj.args
                            .replace(match[0], "")
                            .trim();
                          return match[0];
                        }
                      }
                      if (
                        ["prompt", "message", "description", "title"].includes(
                          name,
                        )
                      ) {
                        const res = argsObj.args;
                        argsObj.args = "";
                        return res || null;
                      }
                      const argArr = argsObj.args
                        ? argsObj.args.split(" ")
                        : [];
                      const res = argArr.shift();
                      argsObj.args = argArr.join(" ");
                      return res || null;
                    },
                    getUser: () => {
                      const matches = [
                        ...(argsObj.args || "").matchAll(
                          /(?:<@!?)?(\d{17,20})>?/g,
                        ),
                      ];
                      for (const match of matches) {
                        const user =
                          message.client.users.cache.get(match[1]) ||
                          message.guild?.members.cache.get(match[1])?.user;
                        if (user) {
                          argsObj.args = argsObj.args.replace(match[0], "");
                          return user;
                        }
                      }
                      if (message.mentions.users.size > 0) {
                        for (const [id, user] of message.mentions.users) {
                          if (id !== message.client.user.id) {
                            return user;
                          }
                        }
                      }
                      if (argsObj.args && message.guild) {
                        const cleanArgs = argsObj.args.replace(/[@#]/g, "").trim().toLowerCase();
                        const foundMember = message.guild.members.cache.find(m => 
                          cleanArgs.includes(m.user.username.toLowerCase()) || 
                          (m.nickname && cleanArgs.includes(m.nickname.toLowerCase()))
                        );
                        if (foundMember) return foundMember.user;
                      }
                      return null;
                    },
                    getChannel: () => {
                      const matches = [
                        ...(argsObj.args || "").matchAll(/<#(\d+)>/g),
                      ];
                      for (const match of matches) {
                        const channel = message.guild?.channels.cache.get(
                          match[1],
                        );
                        if (channel) {
                          argsObj.args = argsObj.args.replace(match[0], "");
                          return channel;
                        }
                      }
                      return null;
                    },
                    getRole: () => null,
                    getInteger: () => {
                      const vals =
                        (argsObj.args || "").match(/-?\b\d+(?:\.\d+)?\b/g) ||
                        [];
                      const val = vals[0];
                      if (val) {
                        argsObj.args = argsObj.args.replace(val, "");
                        return parseInt(val);
                      }
                      return null;
                    },
                    getNumber: () => {
                      const vals =
                        (argsObj.args || "").match(/-?\b\d+(?:\.\d+)?\b/g) ||
                        [];
                      const val = vals[0];
                      if (val) {
                        argsObj.args = argsObj.args.replace(val, "");
                        return parseFloat(val);
                      }
                      return null;
                    },
                    getBoolean: () => null,
                  },
                };
                try {
                  await command.execute(mockInteraction);
                  if (commandReplied) executedSilently = true;
                  toolResult = commandReplied
                    ? "SYSTEM NOTE: Command executed and shown to the user. Just briefly acknowledge it."
                    : "I have executed the command for you.";
                } catch (err) {
                  console.error(`[AI Cmd Error]`, err);
                  toolResult = `There was an error executing that command.`;
                }
              } else {
                toolResult = "Command not found.";
              }
            } else {
              toolResult = await executeTool(tName, argsObj, message);
            }

            executedToolOutputs.push(`[Tool: ${tName}]\n${toolResult}`);
            messages.push({
              role: "tool",
              tool_call_id: toolCall.id,
              name: tName,
              content: String(toolResult),
            });
          }

          // IMPORTANT: Tools were executed — we MUST break after this regardless of whether
          // the second call succeeds. If we don't, the next model will re-run the same tools!
          let secondReply = executedSilently
            ? "COMMAND_EXECUTED_SILENTLY"
            : null;

          if (!executedSilently) {
            const toolResultsCombined = executedToolOutputs.join("\n\n");
            const secondMessagesPayload = [
              {
                role: "system",
                content: `You are Oakawol Bot — a super chill, witty Indian Discord homie and server buddy.
CURRENT REAL-TIME CLOCK: ${indianDay}, ${indianDate} (${indianTime} IST).
AUDIENCE: Indian Discord server members.
LANGUAGE & TONE: Conversational, friendly HINGLISH with expressive emojis (🔥, 💀, 😂, 😎, 🤝, 💯).
FORMATTING RULES:
- DO NOT use dashes (-) for bullet points or lists!
- DO NOT use asterisk lists (* item 1 * item 2).
- DO NOT use robotic markdown headers (###) or AI disclaimers like "As an AI" or "Here is what you asked for:".
- Talk like a real, lively Indian friend casually texting in Discord.`
              },
              { role: "user", content: prompt },
              {
                role: "user",
                content: `Here are the latest real-time results from the server/tools:\n${toolResultsCombined.slice(0, 3000)}\n\nNow give a witty, natural reply to ${message.author.username} in friendly Hinglish based on these results. Sound like a real homie chatting on Discord. Do not mention searching or tools.`
              }
            ];

            // Attempt second API call to get final text response after tool execution with failover
            for (const retryModel of availableModels) {
              const { url: rUrl, key: rKey } = getProviderConfig(retryModel.provider);
              if (!rKey) continue;
              try {
                const rHeaders = {
                  "Content-Type": "application/json",
                  Authorization: `Bearer ${rKey}`,
                };
                if (retryModel.provider === "openrouter") {
                  rHeaders["HTTP-Referer"] = "https://github.com/toodos/discord-reminder-bot";
                  rHeaders["X-Title"] = "Oakawol Bot";
                }

                const secondResponse = await fetch(rUrl, {
                  method: "POST",
                  headers: rHeaders,
                  body: JSON.stringify({
                    model: retryModel.model,
                    messages: secondMessagesPayload,
                    max_tokens: 1000
                  }),
                });

                if (secondResponse.ok) {
                  const secondCompletion = await secondResponse.json();
                  let rawReply = secondCompletion.choices?.[0]?.message?.content;
                  if (rawReply) {
                    rawReply = rawReply
                      .replace(/<think>[\s\S]*?<\/think>/gi, "")
                      .replace(/<thinking>[\s\S]*?<\/thinking>/gi, "")
                      .replace(/<reflection>[\s\S]*?<\/reflection>/gi, "")
                      .replace(/<output>([\s\S]*?)<\/output>/gi, "$1")
                      .trim();
                  }
                  if (rawReply) {
                    secondReply = rawReply;
                    break;
                  }
                } else {
                  const rTag = retryModel.provider.charAt(0).toUpperCase() + retryModel.provider.slice(1);
                  console.warn(
                    `[${rTag}] Second call model ${retryModel.model} returned ${secondResponse.status} — trying next fallback model...`,
                  );
                }
              } catch (rErr) {
                // try next model
              }
            }
          }

          // Set reply and ALWAYS break — tools already ran, do not retry with another model
          reply = secondReply || "Done bhai! ✅";
          break;
        } else if (responseMessage?.content) {
          reply = responseMessage.content;
        }

        if (reply) break;
      } catch (err) {
        const providerTag = provider.charAt(0).toUpperCase() + provider.slice(1);
        const knownApiErr = err.message.includes("Pollinations API failed");
        const isRateOrTokenLimit = err.message.includes("429") || err.message.includes("413");
        const isGatewayErr =
          err.message.includes("502") ||
          err.message.includes("503") ||
          err.message.includes("504") ||
          err.message.includes("high demand") ||
          err.message.includes("UNAVAILABLE");

        // Only log actual unexpected failures, not temporary 503 high-demand or rate-limits
        if (!knownApiErr && !isRateOrTokenLimit && !isGatewayErr) {
          console.error(
            `[${providerTag}] ❌ Unexpected error with model ${model}:`,
            err.message,
          );
        }
        // Minimal pause so failover to the next working model is instant
        await new Promise((r) => setTimeout(r, 150));
      }
    }

    if (!reply) {
      if (message.client.setActivity) message.client.setActivity(false);
      return;
    }

    if (
      reply === "COMMAND_EXECUTED_SILENTLY" ||
      reply.trim().toUpperCase() === "IGNORE"
    ) {
      if (reply === "COMMAND_EXECUTED_SILENTLY") {
        persistUserTurn(message, prompt, "[Executed command/action]");
        void extractAndPersistUserMemory(message.author, prompt, "", isDM).catch(() => {});
      }
      if (message.client.setActivity) message.client.setActivity(false);
      return;
    }

    // Strip reasoning model thinking tags (DeepSeek, Llama, Nova, etc.)
    reply = reply
      .replace(/<think>[\s\S]*?<\/think>/gi, "")
      .replace(/<thinking>[\s\S]*?<\/thinking>/gi, "")
      .replace(/<reflection>[\s\S]*?<\/reflection>/gi, "")
      .replace(/<output>([\s\S]*?)<\/output>/gi, "$1")
      .trim();

    if (!reply) {
      if (message.client.setActivity) message.client.setActivity(false);
      return;
    }

    // Ensure no bot-like dashes or robotic bullet points slip through
    reply = reply
      .split("\n")
      .map((line) => line.replace(/^[\s]*[-*]\s+/g, "• "))
      .join("\n");

    if (reply.length > 2000) {
      reply = reply.substring(0, 1997) + "...";
    }
    const result = await message.reply(reply).catch(() => {});
    if (result) {
      // Persist dialogue turns to cross-session user memory + DM archive, and extract facts in background
      persistUserTurn(message, prompt, reply);
      void extractAndPersistUserMemory(message.author, prompt, reply, isDM).catch(() => {});
    }
    if (message.client.setActivity) message.client.setActivity(false);
    return result;
  } catch (error) {
    console.error("[AI Unexpected Error]", error);
    if (message.client.setActivity) message.client.setActivity(false);
  }
};
