import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SYSTEM_INSTRUCTIONS_PATH = path.join(__dirname, '..', 'knowledge', 'system-instructions.txt');

/** In-memory cache for system prompt (avoids disk read every turn). */
let cachedSystemInstructions = null;
let cachedSystemMtimeMs = 0;

async function loadSystemInstructions() {
  try {
    const stat = await fs.stat(SYSTEM_INSTRUCTIONS_PATH);
    if (cachedSystemInstructions != null && stat.mtimeMs === cachedSystemMtimeMs) {
      return cachedSystemInstructions;
    }
    const text = await fs.readFile(SYSTEM_INSTRUCTIONS_PATH, 'utf8');
    cachedSystemInstructions = text.trim() || 'You are Vivium Assistant. Reply clearly and helpfully.';
    cachedSystemMtimeMs = stat.mtimeMs;
    return cachedSystemInstructions;
  } catch {
    return cachedSystemInstructions || 'You are Vivium Assistant. Reply clearly and helpfully.';
  }
}

function getOllamaBaseURL() {
  return (process.env.OLLAMA_BASE_URL || 'http://localhost:11434').replace(/\/$/, '');
}

function getOllamaModel() {
  return process.env.OLLAMA_MODEL || 'vivium';
}

function getTimeoutMs() {
  return Number(process.env.AI_TIMEOUT_MS) || 120000;
}

function getVoiceTimeoutMs() {
  return Number(process.env.VOICE_TIMEOUT_MS) || 45000;
}

/** Keep spoken replies short so Fish TTS stays fast and under timeout. */
function clipForSpeech(text, maxChars = 420) {
  const cleaned = String(text || '').replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxChars) return cleaned;

  const slice = cleaned.slice(0, maxChars);
  const breakAt = Math.max(
    slice.lastIndexOf('. '),
    slice.lastIndexOf('! '),
    slice.lastIndexOf('? '),
    slice.lastIndexOf('。'),
    slice.lastIndexOf('؟')
  );
  if (breakAt > 80) {
    return slice.slice(0, breakAt + 1).trim();
  }
  const spaceAt = slice.lastIndexOf(' ');
  return (spaceAt > 80 ? slice.slice(0, spaceAt) : slice).trim();
}

const voiceCache = new Map();
const VOICE_CACHE_MAX = 48;

function buildChatMessages({ message, conversation, systemInstructions, voice = false }) {
  const messages = [{ role: 'system', content: systemInstructions }];

  // Voice turns need less history — shorter prefill = faster first token
  const historyLimit = voice ? 6 : 12;
  const history = (conversation?.messages || []).slice(-historyLimit);
  for (const turn of history) {
    if (!turn?.content) continue;
    messages.push({
      role: turn.role === 'assistant' ? 'assistant' : 'user',
      content: String(turn.content),
    });
  }

  const last = messages[messages.length - 1];
  if (!last || last.role !== 'user' || last.content !== message) {
    messages.push({ role: 'user', content: message });
  }

  return messages;
}

async function callOllamaChat(messages, { temperature = 0.7 } = {}) {
  const baseURL = getOllamaBaseURL();
  const model = getOllamaModel();
  const timeoutMs = getTimeoutMs();

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(`${baseURL}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        messages,
        stream: false,
        options: { temperature },
      }),
      signal: controller.signal,
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Ollama chat failed: ${res.status} ${errText}`);
    }

    const data = await res.json();
    return data?.message?.content?.trim() || '';
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Stream Ollama chat tokens. Calls onToken(piece) for each content chunk.
 * @returns {Promise<string>} full trimmed reply
 */
async function streamOllamaChat(messages, { temperature = 0.7, onToken } = {}) {
  const baseURL = getOllamaBaseURL();
  const model = getOllamaModel();
  const timeoutMs = getTimeoutMs();

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(`${baseURL}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        messages,
        stream: true,
        options: { temperature },
      }),
      signal: controller.signal,
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Ollama chat failed: ${res.status} ${errText}`);
    }

    if (!res.body) {
      throw new Error('Ollama returned an empty stream body');
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let full = '';
    let lineBuf = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      lineBuf += decoder.decode(value, { stream: true });
      const lines = lineBuf.split('\n');
      lineBuf = lines.pop() || '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;

        let data;
        try {
          data = JSON.parse(trimmed);
        } catch {
          continue;
        }

        const piece = data?.message?.content;
        if (typeof piece === 'string' && piece) {
          full += piece;
          if (onToken) onToken(piece);
        }
      }
    }

    if (lineBuf.trim()) {
      try {
        const data = JSON.parse(lineBuf.trim());
        const piece = data?.message?.content;
        if (typeof piece === 'string' && piece) {
          full += piece;
          if (onToken) onToken(piece);
        }
      } catch {
        /* ignore trailing partial */
      }
    }

    return full.trim();
  } finally {
    clearTimeout(timer);
  }
}

const VOICE_BREVITY_RULES = `
## Voice conversation mode (mandatory)

You are Fatima, Vivium’s voice assistant. The customer is in a live spoken conversation. Follow these rules strictly:

* Reply in 1 or 2 short sentences only. Never write paragraphs.
* Answer only what was asked. No extra background, lists, marketing, or repeated offers.
* Do not re-introduce Vivium or welcome the customer again if the chat is already underway.
* For contact questions, give only the requested detail.
  - Phone → "Our clinic phone number is 0543298377."
  - Email → "You can email us at hello@viviumclinics.com."
  - Website → "Our website is www.viviumclinics.com."
* Do not ask multiple follow-up questions in the same reply.
`.trim();

async function prepareMessages({ message, conversation, voice = false }) {
  let systemInstructions = await loadSystemInstructions();
  if (voice) {
    systemInstructions = `${systemInstructions}\n\n${VOICE_BREVITY_RULES}`;
  }
  return buildChatMessages({
    message,
    conversation,
    systemInstructions,
    voice: Boolean(voice),
  });
}

function errorResult(conversation, err) {
  console.error('[ai] processMessage failed:', err.message);
  return {
    language: conversation?.language || 'english',
    action: 'error',
    reply: 'I am sorry — something went wrong on my side. Please try again.',
    error: true,
    errorMessage: err.message,
  };
}

/**
 * Send the user message to Ollama and return the reply.
 */
export async function processMessage({ message, conversation, voice = false }) {
  try {
    const model = getOllamaModel();
    const messages = await prepareMessages({ message, conversation, voice });

    console.log(`[ai] ollama chat model=${model} turns=${messages.length} voice=${Boolean(voice)}`);

    const reply = await callOllamaChat(messages, { temperature: voice ? 0.35 : 0.7 });
    if (!reply) {
      throw new Error('Empty model response');
    }

    return {
      language: conversation?.language || 'english',
      action: 'reply',
      reply,
      error: false,
    };
  } catch (err) {
    return errorResult(conversation, err);
  }
}

/**
 * Stream the assistant reply. Invokes onToken for each piece as it arrives.
 */
export async function processMessageStream({ message, conversation, voice = false, onToken }) {
  try {
    const model = getOllamaModel();
    const messages = await prepareMessages({ message, conversation, voice });

    console.log(`[ai] ollama stream model=${model} turns=${messages.length} voice=${Boolean(voice)}`);

    const reply = await streamOllamaChat(messages, {
      temperature: voice ? 0.35 : 0.7,
      onToken,
    });
    if (!reply) {
      throw new Error('Empty model response');
    }

    return {
      language: conversation?.language || 'english',
      action: 'reply',
      reply,
      error: false,
    };
  } catch (err) {
    return errorResult(conversation, err);
  }
}

/**
 * Transcribe audio via Fish Audio ASR (POST /v1/asr).
 * @param {Buffer} audioBuffer
 * @param {string} mimeType
 * @param {string} [filename]
 * @param {string} [language] - optional hint: english | arabic | arabizi | en | ar | …
 */
export async function transcribeAudio(audioBuffer, mimeType = 'audio/webm', filename = 'recording.webm', language) {
  const apiKey = process.env.FISH_AUDIO_API_KEY;
  if (!apiKey) {
    throw new Error('FISH_AUDIO_API_KEY is not configured');
  }
  if (!audioBuffer || !audioBuffer.length) {
    throw new Error('No audio provided for transcription');
  }

  const timeoutMs = getVoiceTimeoutMs();
  const form = new FormData();
  const blob = new Blob([audioBuffer], { type: mimeType || 'application/octet-stream' });
  form.append('audio', blob, filename || 'recording.webm');
  form.append('ignore_timestamps', 'true');

  const langHint = mapAsrLanguage(language);
  if (langHint) {
    form.append('language', langHint);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch('https://api.fish.audio/v1/asr', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
      },
      body: form,
      signal: controller.signal,
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Fish Audio ASR failed: ${res.status} ${errText}`);
    }

    const data = await res.json();
    const text = typeof data?.text === 'string' ? data.text.trim() : '';
    return { text, duration: data?.duration ?? null };
  } finally {
    clearTimeout(timer);
  }
}

function mapAsrLanguage(language) {
  if (!language || typeof language !== 'string') return null;
  const key = language.trim().toLowerCase();
  if (key === 'english' || key === 'en') return 'en';
  if (key === 'arabic' || key === 'ar' || key === 'arabizi') return 'ar';
  return key.length <= 8 ? key : null;
}

/**
 * Generate MP3 audio via Fish Audio. Caller must keep text reply on failure.
 */
export async function generateVoice(text, language = 'english') {
  const apiKey = process.env.FISH_AUDIO_API_KEY;
  if (!apiKey) {
    throw new Error('FISH_AUDIO_API_KEY is not configured');
  }

  const spoken = clipForSpeech(text);
  if (!spoken) {
    throw new Error('No text provided for voice generation');
  }

  const model = process.env.FISH_AUDIO_TTS_MODEL || 's2.1-pro-free';
  const voiceId = process.env.FISH_AUDIO_VOICE_ID || undefined;
  const latency = process.env.FISH_AUDIO_LATENCY || 'balanced';
  const timeoutMs = getVoiceTimeoutMs();
  const cacheKey = `${model}|${voiceId || ''}|${language}|${latency}|${spoken}`;

  const cached = voiceCache.get(cacheKey);
  if (cached) {
    // Refresh LRU order
    voiceCache.delete(cacheKey);
    voiceCache.set(cacheKey, cached);
    return cached;
  }

  const body = {
    text: spoken,
    format: 'mp3',
    latency,
    // Smaller chunks → Fish can start synthesizing sooner
    chunk_length: 60,
    mp3_bitrate: 64,
    prosody: {
      speed: Number(process.env.FISH_AUDIO_SPEECH_SPEED) || 1.15,
    },
  };
  if (voiceId) body.reference_id = voiceId;
  if (language === 'arabic' || language === 'arabizi') {
    body.normalize = true;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch('https://api.fish.audio/v1/tts', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        model,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Fish Audio TTS failed: ${res.status} ${errText}`);
    }

    const arrayBuffer = await res.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    if (voiceCache.size >= VOICE_CACHE_MAX) {
      const oldest = voiceCache.keys().next().value;
      voiceCache.delete(oldest);
    }
    voiceCache.set(cacheKey, buffer);

    return buffer;
  } finally {
    clearTimeout(timer);
  }
}
