import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { randomUUID } from 'crypto';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, '..', 'data');

const FILES = {
  appointments: 'appointments.json',
  conversations: 'conversations.json',
  chatHistory: 'chat-history.json',
  errors: 'errors.json',
};

/** @type {Map<string, Promise<unknown>>} */
const writeQueues = new Map();

/** Hot cache for active conversations — avoids full-file scan on every turn. */
const conversationCache = new Map();

function filePath(name) {
  return path.join(DATA_DIR, FILES[name] || name);
}

function nowIso() {
  return new Date().toISOString();
}

function makeId(prefix) {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

/**
 * Serialize writes per file so overlapping updates do not corrupt JSON.
 */
function enqueueWrite(key, task) {
  const prev = writeQueues.get(key) || Promise.resolve();
  const next = prev.then(task, task);
  writeQueues.set(key, next.catch(() => {}));
  return next;
}

async function ensureDataDir() {
  await fs.mkdir(DATA_DIR, { recursive: true });
}

async function ensureFile(key) {
  await ensureDataDir();
  const fp = filePath(key);
  try {
    await fs.access(fp);
  } catch {
    await fs.writeFile(fp, '[]\n', 'utf8');
  }
}

/**
 * Read JSON array; recover from invalid JSON by backing up and resetting.
 */
async function readJsonArray(key) {
  await ensureFile(key);
  const fp = filePath(key);
  try {
    const raw = await fs.readFile(fp, 'utf8');
    const trimmed = raw.trim();
    if (!trimmed) return [];
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    const bak = `${fp}.${Date.now()}.bak`;
    try {
      await fs.copyFile(fp, bak);
    } catch {
      // ignore backup failure
    }
    await fs.writeFile(fp, '[]\n', 'utf8');
    console.error(`[storage] Invalid JSON in ${fp}; backed up and reset.`, err.message);
    return [];
  }
}

/**
 * Atomic write via temp file + rename.
 * Compact JSON (no pretty-print) keeps growing conversation files cheaper to rewrite.
 */
async function writeJsonArray(key, data) {
  await ensureDataDir();
  const fp = filePath(key);
  const tmp = `${fp}.${process.pid}.${Date.now()}.tmp`;
  const payload = `${JSON.stringify(data)}\n`;
  await fs.writeFile(tmp, payload, 'utf8');
  await fs.rename(tmp, fp);
}

async function mutate(key, mutator) {
  return enqueueWrite(key, async () => {
    const items = await readJsonArray(key);
    const result = await mutator(items);
    await writeJsonArray(key, items);
    return result;
  });
}

// --- Appointments ---

export async function readAppointments() {
  return readJsonArray('appointments');
}

export async function getAppointmentById(id) {
  const items = await readAppointments();
  return items.find((a) => a.id === id) || null;
}

export async function saveAppointment(appointment) {
  const record = {
    id: appointment.id || makeId('appt'),
    ...appointment,
    status: appointment.status || 'new',
    crmStatus: appointment.crmStatus ?? 'not_configured',
    crmLeadId: appointment.crmLeadId ?? null,
    createdAt: appointment.createdAt || nowIso(),
    updatedAt: nowIso(),
  };
  await mutate('appointments', (items) => {
    items.push(record);
    return record;
  });
  return record;
}

export async function updateAppointment(id, updates) {
  return mutate('appointments', (items) => {
    const idx = items.findIndex((a) => a.id === id);
    if (idx < 0) return null;
    const next = {
      ...items[idx],
      ...updates,
      id: items[idx].id,
      createdAt: items[idx].createdAt,
      updatedAt: nowIso(),
    };
    items[idx] = next;
    return next;
  });
}

export async function deleteAppointment(id) {
  return mutate('appointments', (items) => {
    const idx = items.findIndex((a) => a.id === id);
    if (idx < 0) return null;
    const [removed] = items.splice(idx, 1);
    return removed;
  });
}

// --- Conversations (active) ---

export async function readConversations() {
  return readJsonArray('conversations');
}

export async function getConversation(conversationId) {
  const cached = conversationCache.get(conversationId);
  if (cached) {
    return structuredClone(cached);
  }
  const items = await readConversations();
  const found = items.find((c) => c.conversationId === conversationId) || null;
  if (found) {
    conversationCache.set(conversationId, structuredClone(found));
  }
  return found ? structuredClone(found) : null;
}

export async function saveConversation(conversation) {
  const now = nowIso();
  const record = {
    ...conversation,
    updatedAt: now,
    createdAt: conversation.createdAt || now,
    status: conversation.status || 'active',
  };
  // Update hot cache immediately so the next turn does not wait on disk
  conversationCache.set(record.conversationId, structuredClone(record));

  return mutate('conversations', (items) => {
    const idx = items.findIndex((c) => c.conversationId === conversation.conversationId);
    if (idx >= 0) {
      items[idx] = record;
    } else {
      items.push(record);
    }
    return record;
  });
}

export async function deleteActiveConversation(conversationId) {
  conversationCache.delete(conversationId);
  return mutate('conversations', (items) => {
    const idx = items.findIndex((c) => c.conversationId === conversationId);
    if (idx < 0) return null;
    const [removed] = items.splice(idx, 1);
    return removed;
  });
}

export function createEmptyConversation(conversationId) {
  const now = nowIso();
  return {
    conversationId,
    language: 'english',
    booking: {
      name: null,
      phone: null,
      email: null,
      appointmentDate: null,
    },
    messages: [],
    status: 'active',
    appointmentId: null,
    createdAt: now,
    updatedAt: now,
  };
}

// --- Chat history (completed) ---

export async function readChatHistory() {
  return readJsonArray('chatHistory');
}

export async function getChatHistoryById(id) {
  const items = await readChatHistory();
  return items.find((c) => c.id === id) || null;
}

export async function saveCompletedChat(chat) {
  const now = nowIso();
  const record = {
    id: chat.id || makeId('chat'),
    conversationId: chat.conversationId,
    language: chat.language || 'english',
    messages: chat.messages || [],
    appointmentId: chat.appointmentId ?? null,
    status: 'completed',
    startedAt: chat.startedAt || now,
    endedAt: chat.endedAt || now,
  };
  await mutate('chatHistory', (items) => {
    items.push(record);
    return record;
  });
  return record;
}

export async function deleteChatHistory(id) {
  return mutate('chatHistory', (items) => {
    const idx = items.findIndex((c) => c.id === id);
    if (idx < 0) return null;
    const [removed] = items.splice(idx, 1);
    return removed;
  });
}

// --- Errors ---

export async function readErrors() {
  return readJsonArray('errors');
}

export async function getErrorById(id) {
  const items = await readErrors();
  return items.find((e) => e.id === id) || null;
}

export async function saveError(error) {
  const record = {
    id: makeId('err'),
    message: error.message || String(error),
    source: error.source || 'unknown',
    details: error.details || null,
    conversationId: error.conversationId || null,
    createdAt: nowIso(),
  };
  await mutate('errors', (items) => {
    items.push(record);
    return record;
  });
  return record;
}

export async function deleteError(id) {
  return mutate('errors', (items) => {
    const idx = items.findIndex((e) => e.id === id);
    if (idx < 0) return null;
    const [removed] = items.splice(idx, 1);
    return removed;
  });
}

export async function clearErrors() {
  return mutate('errors', (items) => {
    const count = items.length;
    items.length = 0;
    return { cleared: count };
  });
}
