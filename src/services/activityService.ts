/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { ActivityEvent, ActivityEventType } from '../types/marketplace';
import { generateSessionId } from '../utils/security';
import { apiRequest, isApiAvailable } from './apiClient';

const ACTIVITY_CHANNEL_NAME = 'olx_activity_sync_v1';
const STORAGE_KEY = 'olx_demo_activity_events_v1';
const MAX_EVENTS = 150;
const PIX_COPY_COOLDOWN_MS = 3000;

type Listener = (events: ActivityEvent[]) => void;

const listeners = new Set<Listener>();
const recordedOnceKeys = new Set<string>();
const lastTimestampByKey = new Map<string, number>();

let channel: BroadcastChannel | null = null;
if (typeof BroadcastChannel !== 'undefined') {
  channel = new BroadcastChannel(ACTIVITY_CHANNEL_NAME);
  channel.addEventListener('message', () => {
    notifyListeners();
  });
}

function readEvents(): ActivityEvent[] {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return [];
    }
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeEvents(events: ActivityEvent[]): void {
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(events.slice(0, MAX_EVENTS)));
  } catch {
    // Ignora falha de quota em modo restrito
  }
}

function notifyListeners(): void {
  const snapshot = readEvents();
  listeners.forEach((cb) => cb(snapshot));
}

/**
 * Registra evento de monitoramento sem armazenar dados pessoais sensíveis.
 * Aplica deduplicação e controle de frequência para evitar excesso de registros.
 */
export function recordActivityEvent(
  type: ActivityEventType,
  listingId: string,
  sessionId: string
): ActivityEvent | null {
  const now = Date.now();
  const dedupeKey = `${type}:${listingId}:${sessionId}`;

  if (type === 'page_view' || type === 'form_started' || type === 'chat_started') {
    if (recordedOnceKeys.has(dedupeKey)) {
      return null;
    }
    recordedOnceKeys.add(dedupeKey);
  }

  if (type === 'pix_copied' || type === 'form_submitted') {
    const lastTs = lastTimestampByKey.get(dedupeKey) ?? 0;
    if (now - lastTs < PIX_COPY_COOLDOWN_MS) {
      return null;
    }
    lastTimestampByKey.set(dedupeKey, now);
  }

  const event: ActivityEvent = {
    id: generateSessionId('EVT'),
    type,
    listingId,
    sessionId,
    timestamp: new Date(now).toISOString(),
  };

  const current = readEvents();
  const updated = [event, ...current].slice(0, MAX_EVENTS);
  writeEvents(updated);
  notifyListeners();
  channel?.postMessage({ type: 'activity_updated' });

  if (isApiAvailable()) {
    void apiRequest('/api/v1/activity', {
      method: 'POST',
      body: { type, listingId, sessionId },
    }).catch(() => undefined);
  }

  return event;
}

export function resetFormStartGuard(listingId: string, sessionId: string): void {
  recordedOnceKeys.delete(`form_started:${listingId}:${sessionId}`);
}

export function getActivityEvents(): ActivityEvent[] {
  return readEvents();
}

export function clearActivityEvents(): void {
  recordedOnceKeys.clear();
  lastTimestampByKey.clear();
  try {
    sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // No-op
  }
  notifyListeners();
  channel?.postMessage({ type: 'activity_updated' });
}

export function subscribeActivityEvents(listener: Listener): () => void {
  listeners.add(listener);
  listener(readEvents());
  return () => {
    listeners.delete(listener);
  };
}

export async function fetchActivityEventsForOperatorAsync(
  integrationKey: string
): Promise<ActivityEvent[]> {
  const rows = await apiRequest<ActivityEvent[]>('/api/v1/activity?limit=100', {
    headers: { 'X-Integration-Key': integrationKey },
  });
  if (Array.isArray(rows)) {
    writeEvents(rows);
    notifyListeners();
  }
  return rows;
}
