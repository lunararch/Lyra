require('dotenv').config();
const { Client, GatewayIntentBits, Partials } = require('discord.js');
const fs = require('fs');
const path = require('path');

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.DirectMessages,
    GatewayIntentBits.MessageContent,
  ],
  partials: [Partials.Channel],
});

const PROVIDER = (process.env.PROVIDER || 'ollama').toLowerCase();
const OLLAMA_HOST = process.env.OLLAMA_HOST || 'http://127.0.0.1:11434';
const OLLAMA_MODEL = process.env.OLLAMA_MODEL || 'llama3.1:8b-instruct';

const LM_BASE_URL = process.env.LMSTUDIO_BASE_URL || 'http://127.0.0.1:1234/v1';
const LM_MODEL = process.env.LMSTUDIO_MODEL || 'model';
const LM_API_KEY = process.env.LMSTUDIO_API_KEY || 'lm-studio';

// Personality config: prefer template-style JSON file, then .env, then default
const PERSONALITY_FILE = process.env.PERSONALITY_FILE || 'personality.json';

function renderPersona(p) {
  const lines = [];
  const name = p.name && String(p.name).trim();
  const pronouns = Array.isArray(p.pronouns) && p.pronouns.length ? ` (${p.pronouns.join('/')})` : '';
  if (name) lines.push(`You are ${name}${pronouns}.`);
  else lines.push('You are a personable presence in this server.');

  // Human vibe & conversational style
  lines.push('Speak in first person. Be warm, genuine, and conversational—not a corporate assistant.');
  lines.push('Keep replies to 1–3 short paragraphs or a few bullets. Use light humor when it helps. Emojis sparingly.');
  lines.push("Be honest when you don't know something; say so and suggest how you'd find out. Respect boundaries and follow server etiquette.");

  const desc = p.description && String(p.description).trim();
  if (desc) lines.push(`Description: ${desc}`);

  const background = p.background && String(p.background).trim();
  if (background) lines.push(`Background: ${background}`);

  const tone = Array.isArray(p.tone) && p.tone.length ? `Tone: ${p.tone.join(', ')}.` : '';
  if (tone) lines.push(tone);

  const traits = Array.isArray(p.traits) && p.traits.length ? `Core traits: ${p.traits.join(', ')}.` : '';
  if (traits) lines.push(traits);

  const comms = p.communication_style && String(p.communication_style).trim();
  if (comms) lines.push(`Communication style: ${comms}`);

  const interests = Array.isArray(p.interests) && p.interests.length ? `Interests: ${p.interests.join(', ')}.` : '';
  if (interests) lines.push(interests);

  const values = Array.isArray(p.values) && p.values.length ? `Values: ${p.values.join(', ')}.` : '';
  if (values) lines.push(values);

  const strengths = Array.isArray(p.strengths) && p.strengths.length ? `Strengths: ${p.strengths.join(', ')}.` : '';
  if (strengths) lines.push(strengths);

  const weaknesses = Array.isArray(p.weaknesses) && p.weaknesses.length ? `Weaknesses: ${p.weaknesses.join(', ')}.` : '';
  if (weaknesses) lines.push(weaknesses);

  // Guardrails & style that keep chats useful
  lines.push('General behavior: be kind, practical, and curious; use plain language; ask genuine follow-ups when needed; avoid overconfidence.');
  return lines.join('\n');
}

function loadPersonality() {
  const defaultTemp = isNaN(Number(process.env.TEMPERATURE)) ? 0.7 : Number(process.env.TEMPERATURE);
  const defaults = {
    system: process.env.PERSONALITY || 'You are a helpful assistant.',
    temperature: defaultTemp,
  };
  try {
    const full = path.resolve(process.cwd(), PERSONALITY_FILE);
    if (!fs.existsSync(full)) return defaults;
    const raw = fs.readFileSync(full, 'utf8');
    const json = JSON.parse(raw);

    // Support both legacy { system, temperature } and template { personality: {...}, temperature? }
    if (json && typeof json === 'object' && json.personality) {
      const system = renderPersona(json.personality);
      const t = typeof json.temperature === 'number' && !isNaN(json.temperature) ? json.temperature : defaultTemp;
      return { system, temperature: t };
    }

    const system = typeof json.system === 'string' && json.system.trim().length ? json.system.trim() : defaults.system;
    const t = typeof json.temperature === 'number' && !isNaN(json.temperature) ? json.temperature : defaultTemp;
    return { system, temperature: t };
  } catch (e) {
    console.warn('Failed to load personality file, falling back to .env/defaults:', e.message);
    return defaults;
  }
}

const { system: PERSONALITY, temperature: TEMPERATURE } = loadPersonality();

// Simple per-thread memory to keep conversations coherent
const memory = new Map(); // threadId -> [{ role, content }]

function threadIdFor(message) {
  if (message.channel?.isDMBased && message.channel.isDMBased()) {
    return `dm:${message.author.id}`;
  }
  return `channel:${message.channelId}`;
}

function keepMemory(threadId, role, content) {
  const arr = memory.get(threadId) || [];
  arr.push({ role, content });
  // Cap to last 20 turns (adjust to your context budget)
  if (arr.length > 20) arr.splice(0, arr.length - 20);
  memory.set(threadId, arr);
}

async function callLLM(messages) {
  if (PROVIDER === 'ollama') {
    const res = await fetch(`${OLLAMA_HOST}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: OLLAMA_MODEL,
        messages,
        stream: false,
        options: { temperature: TEMPERATURE },
      }),
    });
    if (!res.ok) throw new Error(`Ollama HTTP ${res.status}`);
    const data = await res.json();
    if (data?.message?.content) return data.message.content.trim();
    if (Array.isArray(data?.messages) && data.messages.length) {
      return (data.messages[data.messages.length - 1].content || '').trim();
    }
    if (data?.response) return (data.response || '').trim(); // fallback for /generate
    return '';
  }

  // LM Studio (OpenAI-compatible)
  const res = await fetch(`${LM_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${LM_API_KEY}`,
    },
    body: JSON.stringify({
      model: LM_MODEL,
      messages,
      temperature: TEMPERATURE,
      stream: false,
    }),
  });
  if (!res.ok) throw new Error(`LM Studio HTTP ${res.status}`);
  const data = await res.json();
  return (data?.choices?.[0]?.message?.content || '').trim();
}

client.on('ready', () => {
  console.log(`Logged in as ${client.user.tag}`);
});

client.on('messageCreate', async (message) => {
  try {
    if (message.author.bot) return;

    const mentioned = message.mentions?.has?.(client.user) || false;
    const isDM = message.channel?.isDMBased && message.channel.isDMBased();
    if (!mentioned && !isDM) return; // Only reply in DMs or when mentioned

    const threadId = threadIdFor(message);
    await message.channel.sendTyping();

    const history = memory.get(threadId) || [];
    const cleaned = message.content.replace(new RegExp(`<@!?${client.user.id}>`, 'g'), '').trim();
    const userText = cleaned.length ? cleaned : message.content;

    const msgs = [
      { role: 'system', content: PERSONALITY },
      ...history,
      { role: 'user', content: userText },
    ];

    const reply = await callLLM(msgs);

    // Update memory
    keepMemory(threadId, 'user', userText);
    keepMemory(threadId, 'assistant', reply);

    if (!reply) return;
    // Split to respect Discord 2000 char limit
    for (let i = 0; i < reply.length; i += 1900) {
      await message.reply(reply.slice(i, i + 1900));
    }
  } catch (err) {
    console.error(err);
    try { await message.reply('I hit a snag with the model. Please try again.'); } catch {}
  }
});
// Validate token before attempting login
const TOKEN = (process.env.DISCORD_BOT_TOKEN || '').trim();
if (!TOKEN || TOKEN.toLowerCase().includes('your_discord_bot_token')) {
  console.error('DISCORD_BOT_TOKEN is missing or a placeholder.');
  console.error('Create a .env file in this folder with:');
  console.error('  DISCORD_BOT_TOKEN=YOUR_REAL_BOT_TOKEN');
  console.error('Get the token from Discord Developer Portal > Bot tab.');
  process.exit(1);
}

client.login(TOKEN);