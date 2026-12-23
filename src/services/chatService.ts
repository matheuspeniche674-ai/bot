/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { ChatMessage, ChatSender, ChatSession } from '../types/marketplace';
import { generateSessionId, validateChatMessage } from '../utils/security';
import {
  apiRequest,
  createReconnectingWebSocket,
  isApiAvailable,
  isExternalApiEnabled,
  ReconnectingSocketHandle,
} from './apiClient';

const CHAT_CHANNEL_NAME = 'olx_chat_sync_v1';
const SESSIONS_KEY = 'olx_demo_chat_sessions_v1';
const CLIENT_OWN_SESSION_KEY = 'olx_demo_client_session_auth_v1';

/** Expiração automática de sessões inativas após 10 minutos */
export const INACTIVITY_TIMEOUT_MS = 10 * 60 * 1000;

type SessionsListener = (sessions: ChatSession[]) => void;

const listeners = new Set<SessionsListener>();

let channel: BroadcastChannel | null = null;
if (typeof BroadcastChannel !== 'undefined') {
  channel = new BroadcastChannel(CHAT_CHANNEL_NAME);
  channel.addEventListener('message', () => {
    notifyListeners();
  });
}

function readSessions(): ChatSession[] {
  try {
    const raw = sessionStorage.getItem(SESSIONS_KEY);
    if (!raw) {
      return [];
    }
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeSessions(sessions: ChatSession[]): void {
  try {
    sessionStorage.setItem(SESSIONS_KEY, JSON.stringify(sessions));
  } catch {
    // No-op
  }
}

function notifyListeners(): void {
  const updated = expireInactiveSessionsInternal(readSessions());
  listeners.forEach((cb) => cb(updated));
}

function expireInactiveSessionsInternal(sessions: ChatSession[]): ChatSession[] {
  const now = Date.now();
  let changed = false;

  const next = sessions.map((session) => {
    if (session.status === 'active' && now >= session.expiresAt) {
      changed = true;
      const expiryNotice: ChatMessage = {
        id: generateSessionId('MSG'),
        sessionId: session.id,
        sender: 'system',
        text: 'Sessão encerrada automaticamente por inatividade. Inicie um novo atendimento se precisar.',
        timestamp: new Date(now).toISOString(),
      };
      return {
        ...session,
        status: 'expired' as const,
        messages: [...session.messages, expiryNotice],
      };
    }
    return session;
  });

  if (changed) {
    writeSessions(next);
  }
  return next;
}

function toTimestampMs(value: string | number | undefined, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return fallback;
}

interface RemoteChatSessionPayload {
  id: string;
  sessionToken?: string;
  listingId: string;
  clientLabel: string;
  status: 'active' | 'closed' | 'expired';
  createdAt: string | number;
  lastActivityAt: string | number;
  expiresAt: string | number;
  messages: ChatMessage[];
}

function upsertRemoteSessionSnapshot(
  remote: RemoteChatSessionPayload,
  sessionTokenOverride?: string
): ChatSession {
  const sessions = readSessions();
  const existing = sessions.find((s) => s.id === remote.id);
  const now = Date.now();
  const normalized: ChatSession = {
    id: remote.id,
    sessionToken: remote.sessionToken || sessionTokenOverride || existing?.sessionToken || '',
    listingId: remote.listingId,
    clientLabel: remote.clientLabel,
    status: remote.status,
    createdAt: toTimestampMs(remote.createdAt, existing?.createdAt ?? now),
    lastActivityAt: toTimestampMs(remote.lastActivityAt, now),
    expiresAt: toTimestampMs(remote.expiresAt, now + INACTIVITY_TIMEOUT_MS),
    unreadForAgent: existing?.unreadForAgent ?? 0,
    unreadForClient: existing?.unreadForClient ?? 0,
    messages: Array.isArray(remote.messages) ? remote.messages : existing?.messages ?? [],
  };

  const next = [normalized, ...sessions.filter((s) => s.id !== normalized.id)];
  writeSessions(next);
  notifyListeners();
  channel?.postMessage({ type: 'chat_updated' });
  return normalized;
}

function appendMessageIdempotently(sessionId: string, incoming: ChatMessage): void {
  const sessions = readSessions();
  const target = sessions.find((s) => s.id === sessionId);
  if (!target) {
    return;
  }
  if (target.messages.some((m) => m.id === incoming.id)) {
    return;
  }
  const now = Date.now();
  const updated: ChatSession = {
    ...target,
    lastActivityAt: now,
    expiresAt: now + INACTIVITY_TIMEOUT_MS,
    unreadForAgent:
      incoming.sender === 'client' ? target.unreadForAgent + 1 : target.unreadForAgent,
    unreadForClient:
      incoming.sender === 'agent' ? target.unreadForClient + 1 : target.unreadForClient,
    messages: [...target.messages, incoming],
  };
  writeSessions(sessions.map((s) => (s.id === sessionId ? updated : s)));
  notifyListeners();
  channel?.postMessage({ type: 'chat_updated' });
}

/**
 * Obtém ou cria a credencial protegida da sessão atual do cliente nesta aba.
 */
export function getStoredClientSessionAuth(): { id: string; token: string } | null {
  try {
    const raw = sessionStorage.getItem(CLIENT_OWN_SESSION_KEY);
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.id === 'string' && typeof parsed.token === 'string') {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

function saveClientSessionAuth(id: string, token: string): void {
  try {
    sessionStorage.setItem(CLIENT_OWN_SESSION_KEY, JSON.stringify({ id, token }));
  } catch {
    // No-op
  }
}

/**
 * Inicia uma nova sessão independente de atendimento para um cliente (modo local síncrono).
 */
export function createChatSession(
  listingId: string,
  options?: { clientLabel?: string; bindToCurrentClientTab?: boolean }
): ChatSession {
  const now = Date.now();
  const sessionId = generateSessionId('SES');
  const sessionToken = generateSessionId('TOK');

  const welcomeMessage: ChatMessage = {
    id: generateSessionId('MSG'),
    sessionId,
    sender: 'system',
    text: `Olá! Bem-vindo ao atendimento do anúncio ${listingId}. Envie sua dúvida aqui mesmo.`,
    timestamp: new Date(now).toISOString(),
  };

  const session: ChatSession = {
    id: sessionId,
    sessionToken,
    listingId,
    clientLabel: options?.clientLabel || `Cliente ${sessionId.slice(-4)}`,
    status: 'active',
    createdAt: now,
    lastActivityAt: now,
    expiresAt: now + INACTIVITY_TIMEOUT_MS,
    unreadForAgent: 0,
    unreadForClient: 0,
    messages: [welcomeMessage],
  };

  const sessions = expireInactiveSessionsInternal(readSessions());
  const next = [session, ...sessions];
  writeSessions(next);

  if (options?.bindToCurrentClientTab !== false) {
    saveClientSessionAuth(session.id, session.sessionToken);
  }

  notifyListeners();
  channel?.postMessage({ type: 'chat_updated' });
  return session;
}

/**
 * Inicia uma nova sessão no backend FastAPI (quando configurado) ou no modo local.
 */
export async function createChatSessionAsync(
  listingId: string,
  options?: { clientLabel?: string; bindToCurrentClientTab?: boolean }
): Promise<ChatSession> {
  if (!isApiAvailable()) {
    return createChatSession(listingId, options);
  }

  try {
    const remote = await apiRequest<RemoteChatSessionPayload>('/api/v1/chat/sessions', {
      method: 'POST',
      body: {
        listingId,
        clientLabel: options?.clientLabel,
      },
    });
    const session = upsertRemoteSessionSnapshot(remote);
    if (options?.bindToCurrentClientTab !== false && session.sessionToken) {
      saveClientSessionAuth(session.id, session.sessionToken);
    }
    return session;
  } catch {
    return createChatSession(listingId, options);
  }
}

/**
 * Sincroniza uma sessão existente do cliente via API externa.
 */
export async function fetchAuthorizedClientSessionAsync(
  sessionId: string,
  sessionToken: string
): Promise<ChatSession | null> {
  if (!isApiAvailable()) {
    return getAuthorizedClientSession(sessionId, sessionToken);
  }
  try {
    const remote = await apiRequest<RemoteChatSessionPayload>(
      `/api/v1/chat/sessions/${encodeURIComponent(sessionId)}`,
      {
        headers: {
          'X-Session-Token': sessionToken,
        },
      }
    );
    return upsertRemoteSessionSnapshot(remote, sessionToken);
  } catch {
    return getAuthorizedClientSession(sessionId, sessionToken);
  }
}

/**
 * Retorna apenas a sessão pertencente ao token informado (isolamento entre sessões).
 */
export function getAuthorizedClientSession(
  sessionId: string,
  sessionToken: string
): ChatSession | null {
  const sessions = expireInactiveSessionsInternal(readSessions());
  const found = sessions.find(
    (s) => s.id === sessionId && s.sessionToken === sessionToken
  );
  return found ?? null;
}

/**
 * Envia mensagem validada e sanitizada em uma sessão ativa (modo síncrono local).
 */
export function sendChatMessage(params: {
  sessionId: string;
  sender: ChatSender;
  rawText: string;
  clientToken?: string;
}): { ok: boolean; error?: string; session?: ChatSession } {
  const validation = validateChatMessage(params.rawText);
  if (!validation.valid) {
    return { ok: false, error: validation.error };
  }

  const sessions = expireInactiveSessionsInternal(readSessions());
  const target = sessions.find((s) => s.id === params.sessionId);

  if (!target) {
    return { ok: false, error: 'Sessão de atendimento não encontrada.' };
  }

  if (params.sender === 'client' && target.sessionToken !== params.clientToken) {
    return { ok: false, error: 'Sessão não autorizada.' };
  }

  if (target.status !== 'active') {
    return {
      ok: false,
      error: 'Este atendimento já foi encerrado. Inicie uma nova conversa.',
    };
  }

  const now = Date.now();
  const message: ChatMessage = {
    id: generateSessionId('MSG'),
    sessionId: target.id,
    sender: params.sender,
    text: validation.value,
    timestamp: new Date(now).toISOString(),
  };

  const updatedSession: ChatSession = {
    ...target,
    lastActivityAt: now,
    expiresAt: now + INACTIVITY_TIMEOUT_MS,
    unreadForAgent:
      params.sender === 'client' ? target.unreadForAgent + 1 : target.unreadForAgent,
    unreadForClient:
      params.sender === 'agent' ? target.unreadForClient + 1 : target.unreadForClient,
    messages: [...target.messages, message],
  };

  const next = sessions.map((s) => (s.id === target.id ? updatedSession : s));
  writeSessions(next);
  notifyListeners();
  channel?.postMessage({ type: 'chat_updated' });

  return { ok: true, session: updatedSession };
}

/**
 * Envia mensagem via API FastAPI quando configurada, mantendo validação e fallback local.
 */
export async function sendChatMessageAsync(params: {
  sessionId: string;
  sender: 'client' | 'agent';
  rawText: string;
  clientToken?: string;
}): Promise<{ ok: boolean; error?: string }> {
  const validation = validateChatMessage(params.rawText);
  if (!validation.valid) {
    return { ok: false, error: validation.error };
  }

  if (!isApiAvailable()) {
    const res = sendChatMessage(params);
    return { ok: res.ok, error: res.error };
  }

  try {
    const headers: Record<string, string> = {};
    if (params.sender === 'client' && params.clientToken) {
      headers['X-Session-Token'] = params.clientToken;
    }

    const msg = await apiRequest<ChatMessage>(
      `/api/v1/chat/sessions/${encodeURIComponent(params.sessionId)}/messages`,
      {
        method: 'POST',
        headers,
        body: {
          sender: params.sender,
          text: validation.value,
        },
      }
    );
    appendMessageIdempotently(params.sessionId, msg);
    return { ok: true };
  } catch {
    const res = sendChatMessage(params);
    return { ok: res.ok, error: res.error };
  }
}

/**
 * Conecta o cliente ao WebSocket isolado da própria sessão em tempo real.
 */
export function connectClientChatWebSocket(
  sessionId: string,
  sessionToken: string,
  onStatusChange?: (connected: boolean) => void
): ReconnectingSocketHandle | null {
  if (!isApiAvailable() || !sessionId || !sessionToken) {
    return null;
  }

  return createReconnectingWebSocket({
    path: `/ws/chat/${encodeURIComponent(sessionId)}?token=${encodeURIComponent(sessionToken)}`,
    onStatusChange,
    onMessage: (payload) => {
      const eventType = payload.event;
      if (
        (eventType === 'session:synced' || eventType === 'session:closed') &&
        payload.session &&
        typeof payload.session === 'object'
      ) {
        upsertRemoteSessionSnapshot(payload.session as RemoteChatSessionPayload, sessionToken);
      } else if (
        eventType === 'message:created' &&
        payload.message &&
        typeof payload.message === 'object'
      ) {
        appendMessageIdempotently(sessionId, payload.message as ChatMessage);
      }
    },
  });
}

export function markSessionRead(sessionId: string, role: 'agent' | 'client'): void {
  const sessions = readSessions();
  let changed = false;

  const next = sessions.map((s) => {
    if (s.id !== sessionId) {
      return s;
    }
    if (role === 'agent' && s.unreadForAgent > 0) {
      changed = true;
      return { ...s, unreadForAgent: 0 };
    }
    if (role === 'client' && s.unreadForClient > 0) {
      changed = true;
      return { ...s, unreadForClient: 0 };
    }
    return s;
  });

  if (changed) {
    writeSessions(next);
    notifyListeners();
  }
}

export function closeChatSession(sessionId: string, reason?: string): void {
  const sessions = readSessions();
  const now = Date.now();
  const next = sessions.map((s) => {
    if (s.id !== sessionId || s.status !== 'active') {
      return s;
    }
    const closingMsg: ChatMessage = {
      id: generateSessionId('MSG'),
      sessionId,
      sender: 'system',
      text: reason || 'Atendimento encerrado. Caso precise novamente, inicie uma nova conversa.',
      timestamp: new Date(now).toISOString(),
    };
    return {
      ...s,
      status: 'closed' as const,
      lastActivityAt: now,
      messages: [...s.messages, closingMsg],
    };
  });

  writeSessions(next);
  notifyListeners();
  channel?.postMessage({ type: 'chat_updated' });
}

/**
 * Força expiração de uma sessão inativa (útil para validação na interface de atendimento)
 * e limpa dados temporários de sessões já finalizadas/expiradas.
 */
export function cleanupInactiveAndClosedSessions(): number {
  const sessions = expireInactiveSessionsInternal(readSessions());
  const activeOnly = sessions.filter((s) => s.status === 'active');
  const removedCount = sessions.length - activeOnly.length;
  writeSessions(activeOnly);
  notifyListeners();
  channel?.postMessage({ type: 'chat_updated' });
  return removedCount;
}

export function expireSessionNow(sessionId: string): void {
  const sessions = readSessions().map((s) =>
    s.id === sessionId && s.status === 'active' ? { ...s, expiresAt: Date.now() - 1 } : s
  );
  writeSessions(sessions);
  notifyListeners();
  channel?.postMessage({ type: 'chat_updated' });
}

export function getAllChatSessions(): ChatSession[] {
  return expireInactiveSessionsInternal(readSessions());
}

export function subscribeChatSessions(listener: SessionsListener): () => void {
  listeners.add(listener);
  listener(getAllChatSessions());

  const timer = window.setInterval(() => {
    notifyListeners();
  }, 15000);

  return () => {
    listeners.delete(listener);
    window.clearInterval(timer);
  };
}

export async function fetchAgentSessionsAsync(integrationKey: string): Promise<ChatSession[]> {
  const rows = await apiRequest<RemoteChatSessionPayload[]>('/api/v1/chat/sessions', {
    headers: { 'X-Integration-Key': integrationKey },
  });
  const mapped = rows.map((remote) => upsertRemoteSessionSnapshot(remote));
  return mapped;
}

export async function sendAgentMessageWithKeyAsync(params: {
  integrationKey: string;
  sessionId: string;
  rawText: string;
}): Promise<{ ok: boolean; error?: string }> {
  const validation = validateChatMessage(params.rawText);
  if (!validation.valid) {
    return { ok: false, error: validation.error };
  }
  const msg = await apiRequest<ChatMessage>(
    `/api/v1/chat/sessions/${encodeURIComponent(params.sessionId)}/messages`,
    {
      method: 'POST',
      headers: { 'X-Integration-Key': params.integrationKey },
      body: { sender: 'agent', text: validation.value },
    }
  );
  appendMessageIdempotently(params.sessionId, msg);
  return { ok: true };
}

export async function closeAgentSessionWithKeyAsync(
  integrationKey: string,
  sessionId: string
): Promise<void> {
  const updated = await apiRequest<RemoteChatSessionPayload>(
    `/api/v1/chat/sessions/${encodeURIComponent(sessionId)}/close`,
    {
      method: 'POST',
      headers: { 'X-Integration-Key': integrationKey },
    }
  );
  upsertRemoteSessionSnapshot(updated);
}

export async function cleanupAgentSessionsWithKeyAsync(
  integrationKey: string
): Promise<number> {
  const res = await apiRequest<{ removedSessions?: number }>('/api/v1/chat/cleanup', {
    method: 'POST',
    headers: { 'X-Integration-Key': integrationKey },
  });
  return res.removedSessions ?? 0;
}

export function connectAgentWebSocket(
  integrationKey: string,
  onSyncNeeded: () => void,
  onStatusChange?: (connected: boolean) => void
): ReconnectingSocketHandle | null {
  if (!isExternalApiEnabled() || !integrationKey) {
    return null;
  }
  return createReconnectingWebSocket({
    path: `/ws/agent?key=${encodeURIComponent(integrationKey)}`,
    onStatusChange,
    onMessage: (payload) => {
      const eventType = payload.event;
      if (
        (eventType === 'session:created' || eventType === 'session:closed') &&
        payload.session &&
        typeof payload.session === 'object'
      ) {
        upsertRemoteSessionSnapshot(payload.session as RemoteChatSessionPayload);
      } else if (
        eventType === 'message:created' &&
        payload.message &&
        typeof payload.message === 'object'
      ) {
        const msg = payload.message as ChatMessage;
        const existing = readSessions().some((s) => s.id === msg.sessionId);
        if (existing) {
          appendMessageIdempotently(msg.sessionId, msg);
        } else {
          onSyncNeeded();
        }
      }
    },
  });
}
