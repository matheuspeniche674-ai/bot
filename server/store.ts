/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface StoredListingPhoto {
  id: number;
  label: string;
  src: string;
  aspectClass: string;
  cropViewBox?: string;
}

export interface StoredListing {
  id: string;
  orderCode: string;
  originalUrl: string;
  productName: string;
  description: string;
  buyerName: string;
  originalPriceCents: number;
  discountPercent: number;
  finalPriceCents: number;
  photos: StoredListingPhoto[];
  statusBadgeText: string;
  confirmationTitle: string;
  confirmationText: string;
  bannerLines: string[];
  primaryCtaText: string;
  paymentConfirmed: boolean;
  pixRecipientName: string;
  pixInstitution: string;
  pixKey: string;
  pixPayload: string;
  qrCodeImageUrl?: string;
  qrImageBase64?: string;
  qrImageMimeType?: string;
  photoBinaries?: Record<string, { base64: string; mimeType: string }>;
  qrVersion: number;
  responsibleTelegramId?: number;
  responsibleUsername?: string;
  authorizedGroupId?: number;
  assignedDomain?: string;
  expiresAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface StoredSubmission {
  id: string;
  listingId: string;
  sessionId: string;
  buyerName: string;
  contactMasked: string;
  emailMasked: string;
  cpfMasked: string;
  receivingPixKeyMasked: string;
  createdAt: string;
}

export interface StoredActivityEvent {
  id: string;
  type: 'page_view' | 'form_started' | 'form_submitted' | 'pix_copied' | 'chat_started';
  listingId: string;
  sessionId: string;
  timestamp: string;
}

export interface StoredChatMessage {
  id: string;
  sessionId: string;
  sender: 'client' | 'agent' | 'system';
  text: string;
  timestamp: string;
}

export interface StoredChatSession {
  id: string;
  sessionToken: string;
  listingId: string;
  clientLabel: string;
  status: 'active' | 'closed' | 'expired';
  createdAt: string;
  lastActivityAt: string;
  expiresAt: string;
  messages: StoredChatMessage[];
}

export interface StoredTelegramGroup {
  chatId: number;
  title: string;
  isActive: boolean;
  allowLanding: boolean;
  allowQrUpdate: boolean;
  allowNotifications: boolean;
  allowSupportReply: boolean;
  requireRegisteredEmployee: boolean;
  notifyCooldownSeconds: number;
  updatedAt: string;
}

export interface StoredTelegramEmployee {
  groupChatId: number;
  telegramUserId: number;
  username: string;
  role: 'admin' | 'operator';
  isActive: boolean;
  createdAt: string;
}

export interface StoredTelegramState {
  stateKey: string;
  command: 'landing' | 'qr';
  step: string;
  payload: Record<string, unknown>;
  expiresAt: string;
}

interface RuntimeStoreData {
  listings: Record<string, StoredListing>;
  submissions: StoredSubmission[];
  activities: StoredActivityEvent[];
  chatSessions: Record<string, StoredChatSession>;
  groups: Record<string, StoredTelegramGroup>;
  employees: Record<string, StoredTelegramEmployee>;
  botStates: Record<string, StoredTelegramState>;
}

const DATA_DIR = path.resolve(process.cwd(), '.data');
const STORE_FILE = path.join(DATA_DIR, 'runtime-store.json');

const EMPTY_STORE: RuntimeStoreData = {
  listings: {},
  submissions: [],
  activities: [],
  chatSessions: {},
  groups: {},
  employees: {},
  botStates: {},
};

let store: RuntimeStoreData = loadStore();

function loadStore(): RuntimeStoreData {
  try {
    if (!fs.existsSync(STORE_FILE)) {
      return structuredClone(EMPTY_STORE);
    }
    const raw = fs.readFileSync(STORE_FILE, 'utf8');
    const parsed = JSON.parse(raw) as Partial<RuntimeStoreData>;
    return {
      listings: parsed.listings && typeof parsed.listings === 'object' ? parsed.listings : {},
      submissions: Array.isArray(parsed.submissions) ? parsed.submissions : [],
      activities: Array.isArray(parsed.activities) ? parsed.activities : [],
      chatSessions:
        parsed.chatSessions && typeof parsed.chatSessions === 'object' ? parsed.chatSessions : {},
      groups: parsed.groups && typeof parsed.groups === 'object' ? parsed.groups : {},
      employees: parsed.employees && typeof parsed.employees === 'object' ? parsed.employees : {},
      botStates: parsed.botStates && typeof parsed.botStates === 'object' ? parsed.botStates : {},
    };
  } catch {
    return structuredClone(EMPTY_STORE);
  }
}

export function persistStore(): void {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmpFile = `${STORE_FILE}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(store, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpFile, STORE_FILE);
  } catch {
    // Segue operando em memória caso o filesystem seja somente leitura
  }
}

export function getStore(): RuntimeStoreData {
  return store;
}

export function employeeKey(groupChatId: number, userId: number): string {
  return `${groupChatId}:${userId}`;
}

export function generateUniqueListingId(length = 9): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const bytes = crypto.randomBytes(length);
    let candidate = '';
    for (let i = 0; i < length; i += 1) {
      candidate += alphabet[bytes[i] % alphabet.length];
    }
    if (!store.listings[candidate]) {
      return candidate;
    }
  }
  return `PAG${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
}

export function toPublicListingResponse(item: StoredListing) {
  const effectiveQrUrl = item.qrImageBase64
    ? `/api/v1/listings/${encodeURIComponent(item.id)}/qr-image?v=${item.qrVersion}`
    : item.qrCodeImageUrl;

  return {
    id: item.id,
    orderCode: item.orderCode,
    originalUrl: item.originalUrl,
    productName: item.productName,
    description: item.description,
    buyerName: item.buyerName,
    originalPriceCents: item.originalPriceCents,
    discountPercent: item.discountPercent,
    finalPriceCents: item.finalPriceCents,
    photos: item.photos,
    statusBadgeText: item.statusBadgeText,
    confirmationTitle: item.confirmationTitle,
    confirmationText: item.confirmationText,
    bannerLines: item.bannerLines,
    primaryCtaText: item.primaryCtaText,
    paymentConfirmed: item.paymentConfirmed,
    pixRecipientName: item.pixRecipientName,
    pixInstitution: item.pixInstitution,
    pixKey: item.pixKey,
    pixPayload: item.pixPayload,
    qrCodeImageUrl: effectiveQrUrl,
    qrVersion: item.qrVersion,
    responsibleUsername: item.responsibleUsername,
    authorizedGroupId: item.authorizedGroupId,
    assignedDomain: item.assignedDomain,
    expiresAt: item.expiresAt,
    updatedAt: item.updatedAt,
  };
}

export function cleanupExpiredListings(onDelete?: (listingId: string) => void): number {
  const now = Date.now();
  let removed = 0;
  for (const [id, listing] of Object.entries(store.listings)) {
    if (listing.expiresAt && now >= Date.parse(listing.expiresAt)) {
      delete store.listings[id];
      removed += 1;
      onDelete?.(id);
    }
  }
  if (removed > 0) {
    persistStore();
  }
  return removed;
}

export function cleanupExpiredChatSessions(): number {
  const now = Date.now();
  let removed = 0;
  let changed = false;
  for (const [id, session] of Object.entries(store.chatSessions)) {
    const exp = Date.parse(session.expiresAt);
    if (session.status === 'active' && Number.isFinite(exp) && now >= exp) {
      session.status = 'expired';
      session.messages.push({
        id: `MSG-${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
        sessionId: id,
        sender: 'system',
        text: 'Sessão encerrada automaticamente por inatividade. Inicie um novo atendimento se precisar.',
        timestamp: new Date(now).toISOString(),
      });
      changed = true;
    } else if (session.status !== 'active' && Number.isFinite(exp) && now - exp > 3600_000) {
      delete store.chatSessions[id];
      removed += 1;
      changed = true;
    }
  }
  if (changed) {
    persistStore();
  }
  return removed;
}

export function cleanupExpiredBotStates(): void {
  const now = Date.now();
  let changed = false;
  for (const [key, state] of Object.entries(store.botStates)) {
    if (now >= Date.parse(state.expiresAt)) {
      delete store.botStates[key];
      changed = true;
    }
  }
  if (changed) {
    persistStore();
  }
}
