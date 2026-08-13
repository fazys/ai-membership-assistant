import path from 'path';
import { fileURLToPath } from 'url';
import express from 'express';
import dotenv from 'dotenv';
import helmet from 'helmet';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import multer from 'multer';

import {
  createEmptyConversation,
  getConversation,
  saveConversation,
  deleteActiveConversation,
  saveCompletedChat,
  readChatHistory,
  getChatHistoryById,
  deleteChatHistory,
  saveAppointment,
  readAppointments,
  getAppointmentById,
  updateAppointment,
  deleteAppointment,
  readErrors,
  getErrorById,
  deleteError,
  clearErrors,
  saveError,
} from './services/storage.js';
import { processMessage, processMessageStream, transcribeAudio, generateVoice } from './services/ai.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '.env') });

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const MAX_AUDIO_SIZE_MB = Number(process.env.MAX_AUDIO_SIZE_MB) || 10;

const frontendDir = path.join(__dirname, '..', 'frontend');

app.use(
  helmet({
    contentSecurityPolicy: false,
  })
);
app.use(cors());
app.use(express.json({ limit: '1mb' }));

app.use(
  '/api',
  rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 200,
    standardHeaders: true,
    legacyHeaders: false,
  })
);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_AUDIO_SIZE_MB * 1024 * 1024 },
});

function basicAuth(req, res, next) {
  const username = process.env.ADMIN_USERNAME || '';
  const password = process.env.ADMIN_PASSWORD || '';

  if (!username || !password) {
    return res.status(503).json({ error: 'Admin authentication is not configured' });
  }

  const header = req.headers.authorization || '';
  if (!header.startsWith('Basic ')) {
    res.set('WWW-Authenticate', 'Basic realm="Admin"');
    return res.status(401).json({ error: 'Authentication required' });
  }

  let decoded = '';
  try {
    decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
  } catch {
    res.set('WWW-Authenticate', 'Basic realm="Admin"');
    return res.status(401).json({ error: 'Invalid authentication' });
  }

  const sep = decoded.indexOf(':');
  const user = sep >= 0 ? decoded.slice(0, sep) : '';
  const pass = sep >= 0 ? decoded.slice(sep + 1) : '';

  if (user !== username || pass !== password) {
    res.set('WWW-Authenticate', 'Basic realm="Admin"');
    return res.status(401).json({ error: 'Invalid credentials' });
  }

  return next();
}

/**
 * Placeholder for future CRM lead push.
 * Keeps crmStatus as not_configured and crmLeadId as null until integrated.
 */
async function pushAppointmentToCrmPlaceholder(_appointment) {
  // TODO: future CRM integration — crmStatus stays not_configured, crmLeadId null
  return { crmStatus: 'not_configured', crmLeadId: null };
}

function nowIso() {
  return new Date().toISOString();
}

function shouldShowBookingForm(message, reply, conversation) {
  if (conversation?.appointmentId) return false;

  const user = String(message || '');
  const assistant = String(reply || '');

  const userWantsBooking =
    /\b(book|booking|appointment|schedule|reserv|register(\s+my)?\s+interest|sign\s+me\s+up|request(\s+an)?\s+appointment|be\s+contacted|leave\s+my\s+(details|info)|حجز|موعد|سجل|تسجيل)\b/i.test(
      user
    );

  const assistantCollecting =
    /\b(name|phone|email|e-mail|appointment\s+date|preferred\s+date|share\s+your|please\s+(share|provide|enter)|fill\s+(in|out)|form|collect|تفاصيل|اسمك|جوال|بريد|تاريخ)\b/i.test(
      assistant
    ) &&
    /\b(book|booking|appointment|request|interest|contact|register|pass|submit|team|حجز|موعد|تواصل)\b/i.test(
      assistant
    );

  return userWantsBooking || assistantCollecting;
}

// --- Public API ---

app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok' });
});

function persistConversation(conversation) {
  // Cache is updated inside saveConversation; disk write must not block the client
  return saveConversation(conversation).catch((err) => {
    console.error('[server] saveConversation failed:', err.message);
  });
}

function persistError(payload) {
  return saveError(payload).catch(() => {});
}

app.post('/api/chat', async (req, res, next) => {
  try {
    const { conversationId, message, voice } = req.body || {};

    if (!conversationId || typeof conversationId !== 'string') {
      return res.status(400).json({ error: 'conversationId is required' });
    }
    if (!message || typeof message !== 'string' || !message.trim()) {
      return res.status(400).json({ error: 'message is required' });
    }

    let conversation = await getConversation(conversationId);
    if (!conversation) {
      conversation = createEmptyConversation(conversationId);
    }

    const trimmed = message.trim();
    const userMessage = {
      role: 'user',
      content: trimmed,
      createdAt: nowIso(),
    };
    conversation.messages.push(userMessage);

    const aiResult = await processMessage({
      message: trimmed,
      conversation,
      voice: Boolean(voice),
    });

    if (aiResult.error) {
      persistError({
        message: aiResult.errorMessage || 'AI processing failed',
        source: 'processMessage',
        conversationId,
      });
    }

    conversation.language = aiResult.language || conversation.language;

    const assistantMessage = {
      role: 'assistant',
      content: aiResult.reply,
      action: aiResult.action,
      createdAt: nowIso(),
    };
    conversation.messages.push(assistantMessage);
    persistConversation(conversation);

    const showBookingForm = shouldShowBookingForm(trimmed, aiResult.reply, conversation);

    return res.json({
      conversationId,
      reply: aiResult.reply,
      action: aiResult.action,
      language: conversation.language,
      booking: conversation.booking,
      appointmentId: conversation.appointmentId || null,
      showBookingForm,
      error: Boolean(aiResult.error),
    });
  } catch (err) {
    return next(err);
  }
});

/**
 * Streaming chat via Server-Sent Events.
 * Events: token {token}, done {…metadata}, error {error}
 */
app.post('/api/chat/stream', async (req, res) => {
  const { conversationId, message, voice } = req.body || {};

  if (!conversationId || typeof conversationId !== 'string') {
    return res.status(400).json({ error: 'conversationId is required' });
  }
  if (!message || typeof message !== 'string' || !message.trim()) {
    return res.status(400).json({ error: 'message is required' });
  }

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (typeof res.flushHeaders === 'function') {
    res.flushHeaders();
  }

  const send = (event, data) => {
    if (res.writableEnded) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  let closed = false;
  req.on('close', () => {
    closed = true;
  });

  try {
    let conversation = await getConversation(conversationId);
    if (!conversation) {
      conversation = createEmptyConversation(conversationId);
    }

    const trimmed = message.trim();
    conversation.messages.push({
      role: 'user',
      content: trimmed,
      createdAt: nowIso(),
    });

    const aiResult = await processMessageStream({
      message: trimmed,
      conversation,
      voice: Boolean(voice),
      onToken: (token) => {
        if (!closed) send('token', { token });
      },
    });

    if (aiResult.error) {
      persistError({
        message: aiResult.errorMessage || 'AI processing failed',
        source: 'processMessageStream',
        conversationId,
      });
    }

    conversation.language = aiResult.language || conversation.language;
    conversation.messages.push({
      role: 'assistant',
      content: aiResult.reply,
      action: aiResult.action,
      createdAt: nowIso(),
    });
    persistConversation(conversation);

    const showBookingForm = shouldShowBookingForm(trimmed, aiResult.reply, conversation);

    if (!closed) {
      send('done', {
        conversationId,
        reply: aiResult.reply,
        action: aiResult.action,
        language: conversation.language,
        booking: conversation.booking,
        appointmentId: conversation.appointmentId || null,
        showBookingForm,
        error: Boolean(aiResult.error),
      });
    }
  } catch (err) {
    console.error('[server] chat stream failed:', err);
    persistError({
      message: err.message || 'Stream failed',
      source: 'chat/stream',
      conversationId,
    });
    if (!closed) {
      send('error', {
        error: 'Something went wrong. Please try again or ask for a human assistant.',
      });
    }
  } finally {
    if (!res.writableEnded) {
      res.end();
    }
  }
});

app.post('/api/chat/end', async (req, res, next) => {
  try {
    const { conversationId } = req.body || {};
    if (!conversationId) {
      return res.status(400).json({ error: 'conversationId is required' });
    }

    const conversation = await getConversation(conversationId);
    if (!conversation) {
      return res.status(404).json({ error: 'Conversation not found' });
    }

    const archived = await saveCompletedChat({
      conversationId: conversation.conversationId,
      language: conversation.language,
      messages: conversation.messages,
      appointmentId: conversation.appointmentId || null,
      startedAt: conversation.createdAt,
      endedAt: nowIso(),
    });

    await deleteActiveConversation(conversationId);

    return res.json({
      ok: true,
      chatId: archived.id,
      conversationId,
    });
  } catch (err) {
    return next(err);
  }
});

app.post('/api/transcribe', upload.single('audio'), async (req, res, next) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'audio file is required' });
    }

    const mimeType = req.file.mimetype || 'audio/webm';
    const ext = mimeType.includes('mp4')
      ? 'mp4'
      : mimeType.includes('mpeg') || mimeType.includes('mp3')
        ? 'mp3'
        : mimeType.includes('wav')
          ? 'wav'
          : 'webm';

    const language = typeof req.body?.language === 'string' ? req.body.language : undefined;
    const result = await transcribeAudio(req.file.buffer, mimeType, `recording.${ext}`, language);
    return res.json({ text: result.text });
  } catch (err) {
    await saveError({
      message: err.message,
      source: 'transcribe',
    }).catch(() => {});

    const msg = String(err.message || '');
    if (msg.includes('FISH_AUDIO_API_KEY')) {
      return res.status(503).json({
        error: 'Voice transcription is not configured. Please type your message instead.',
        code: 'transcription_not_configured',
      });
    }
    if (msg.includes('402') || /insufficient.*credit/i.test(msg)) {
      return res.status(402).json({
        error:
          'Fish Audio ASR has no API credit. Add funds at fish.audio/app/developers, or type your message.',
        code: 'transcription_no_credit',
      });
    }

    return res.status(502).json({
      error: 'Transcription failed. Please type your message instead.',
      code: 'transcription_failed',
    });
  }
});

app.post('/api/voice', async (req, res, next) => {
  try {
    const { text, language } = req.body || {};
    if (!text || typeof text !== 'string') {
      return res.status(400).json({ error: 'text is required' });
    }

    const audioBuffer = await generateVoice(text, language || 'english');
    res.set({
      'Content-Type': 'audio/mpeg',
      'Content-Length': audioBuffer.length,
      'Cache-Control': 'no-store',
    });
    return res.send(audioBuffer);
  } catch (err) {
    await saveError({
      message: err.message,
      source: 'voice',
    }).catch(() => {});

    const timedOut = /timed out|aborted/i.test(String(err.message || ''));
    return res.status(502).json({
      error: timedOut
        ? 'Voice is taking too long right now. Your text reply is still available.'
        : 'Voice generation failed. Text reply is still available.',
      code: timedOut ? 'voice_timeout' : 'voice_failed',
    });
  }
});

app.post('/api/appointments', async (req, res, next) => {
  try {
    const body = req.body || {};
    const required = ['name', 'phone', 'email', 'appointmentDate'];
    for (const field of required) {
      if (body[field] == null || String(body[field]).trim() === '') {
        return res.status(400).json({ error: `${field} is required` });
      }
    }

    const appointment = await saveAppointment({
      conversationId: body.conversationId || null,
      name: String(body.name).trim(),
      phone: String(body.phone).trim(),
      email: String(body.email).trim(),
      appointmentDate: String(body.appointmentDate).trim(),
      language: body.language || 'english',
      status: 'new',
      crmStatus: 'not_configured',
      crmLeadId: null,
    });

    await pushAppointmentToCrmPlaceholder(appointment);

    if (body.conversationId) {
      const conversation = await getConversation(body.conversationId);
      if (conversation) {
        conversation.booking = {
          ...(conversation.booking || {}),
          name: appointment.name,
          phone: appointment.phone,
          email: appointment.email,
          appointmentDate: appointment.appointmentDate,
        };
        conversation.appointmentId = appointment.id;
        conversation.messages = conversation.messages || [];
        conversation.messages.push({
          role: 'assistant',
          content:
            'Thank you. Your appointment request was received. Our team will contact you soon — this is not a confirmation.',
          action: 'booking_complete',
          createdAt: nowIso(),
        });
        await saveConversation(conversation);
      }
    }

    return res.status(201).json({
      appointment,
      message: 'Appointment request received',
    });
  } catch (err) {
    return next(err);
  }
});

// --- Admin API (Basic Auth) ---

app.get('/api/admin/appointments', basicAuth, async (_req, res, next) => {
  try {
    const appointments = await readAppointments();
    res.json({ appointments });
  } catch (err) {
    next(err);
  }
});

app.get('/api/admin/appointments/:id', basicAuth, async (req, res, next) => {
  try {
    const appointment = await getAppointmentById(req.params.id);
    if (!appointment) {
      return res.status(404).json({ error: 'Appointment not found' });
    }
    return res.json({ appointment });
  } catch (err) {
    return next(err);
  }
});

app.put('/api/admin/appointments/:id', basicAuth, async (req, res, next) => {
  try {
    const body = req.body || {};
    const updates = {};
    for (const field of [
      'name',
      'phone',
      'email',
      'appointmentDate',
      'language',
      'status',
      'crmStatus',
      'crmLeadId',
      'conversationId',
    ]) {
      if (body[field] !== undefined) {
        updates[field] = body[field] === '' ? null : body[field];
      }
    }

    const appointment = await updateAppointment(req.params.id, updates);
    if (!appointment) {
      return res.status(404).json({ error: 'Appointment not found' });
    }
    return res.json({ appointment });
  } catch (err) {
    return next(err);
  }
});

app.delete('/api/admin/appointments/:id', basicAuth, async (req, res, next) => {
  try {
    const removed = await deleteAppointment(req.params.id);
    if (!removed) {
      return res.status(404).json({ error: 'Appointment not found' });
    }
    return res.json({ ok: true, appointment: removed });
  } catch (err) {
    return next(err);
  }
});

app.get('/api/admin/chat-history', basicAuth, async (_req, res, next) => {
  try {
    const chatHistory = await readChatHistory();
    res.json({ chatHistory });
  } catch (err) {
    next(err);
  }
});

app.get('/api/admin/chat-history/:id', basicAuth, async (req, res, next) => {
  try {
    const chat = await getChatHistoryById(req.params.id);
    if (!chat) {
      return res.status(404).json({ error: 'Chat history not found' });
    }
    return res.json({ chat });
  } catch (err) {
    return next(err);
  }
});

app.delete('/api/admin/chat-history/:id', basicAuth, async (req, res, next) => {
  try {
    const removed = await deleteChatHistory(req.params.id);
    if (!removed) {
      return res.status(404).json({ error: 'Chat history not found' });
    }
    return res.json({ ok: true, chat: removed });
  } catch (err) {
    return next(err);
  }
});

app.get('/api/admin/errors', basicAuth, async (_req, res, next) => {
  try {
    const errors = await readErrors();
    res.json({ errors });
  } catch (err) {
    next(err);
  }
});

app.get('/api/admin/errors/:id', basicAuth, async (req, res, next) => {
  try {
    const error = await getErrorById(req.params.id);
    if (!error) {
      return res.status(404).json({ error: 'Error record not found' });
    }
    return res.json({ error });
  } catch (err) {
    return next(err);
  }
});

app.delete('/api/admin/errors/:id', basicAuth, async (req, res, next) => {
  try {
    const removed = await deleteError(req.params.id);
    if (!removed) {
      return res.status(404).json({ error: 'Error record not found' });
    }
    return res.json({ ok: true, error: removed });
  } catch (err) {
    return next(err);
  }
});

app.delete('/api/admin/errors', basicAuth, async (_req, res, next) => {
  try {
    const result = await clearErrors();
    return res.json({ ok: true, ...result });
  } catch (err) {
    return next(err);
  }
});

// Static frontend
app.use(express.static(frontendDir));

// Multer / body size errors
app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({
        error: `Audio file too large. Max size is ${MAX_AUDIO_SIZE_MB}MB.`,
        code: 'audio_too_large',
      });
    }
    return res.status(400).json({ error: err.message, code: 'upload_error' });
  }
  return next(err);
});

// Central error handler
app.use(async (err, req, res, _next) => {
  console.error('[server]', err);
  try {
    await saveError({
      message: err.message || 'Internal server error',
      source: 'server',
      details: err.stack ? String(err.stack).slice(0, 500) : null,
      conversationId: req.body?.conversationId || null,
    });
  } catch {
    // ignore logging failure
  }

  res.status(err.status || 500).json({
    error: 'Something went wrong. Please try again or ask for a human assistant.',
    code: 'internal_error',
  });
});

app.listen(PORT, () => {
  console.log(`Membership assistant listening on http://localhost:${PORT}`);
});
