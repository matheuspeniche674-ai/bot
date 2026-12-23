/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { INITIAL_LISTINGS } from '../data/listings';
import { Listing } from '../types/marketplace';
import { buildSynchronizedPixPayload } from '../utils/pix';
import { isSafeAssetUrl, sanitizePlainText, validateListingIdentifier } from '../utils/security';
import {
  ApiHttpError,
  apiRequest,
  createReconnectingWebSocket,
  isApiAvailable,
  isExternalApiEnabled,
  ReconnectingSocketHandle,
} from './apiClient';

const LISTING_CHANNEL_NAME = 'olx_listings_sync_v1';
const STORAGE_KEY = 'olx_demo_listings_v1';
const ACTIVE_LISTING_KEY = 'olx_demo_active_listing_id_v1';

type ListingsListener = (
  listings: Listing[],
  activeListingId: string,
  unavailableReason: string | null
) => void;

const listeners = new Set<ListingsListener>();
let currentUnavailableReason: string | null = null;

let channel: BroadcastChannel | null = null;
if (typeof BroadcastChannel !== 'undefined') {
  channel = new BroadcastChannel(LISTING_CHANNEL_NAME);
  channel.addEventListener('message', () => {
    notifyListeners();
  });
}

function readListings(): Listing[] {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return INITIAL_LISTINGS;
    }
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.length > 0 ? parsed : INITIAL_LISTINGS;
  } catch {
    return INITIAL_LISTINGS;
  }
}

function writeListings(listings: Listing[]): void {
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(listings));
  } catch {
    // No-op
  }
}

function getRequestedListingIdFromUrl(): string | null {
  if (typeof window === 'undefined') {
    return null;
  }
  const params = new URLSearchParams(window.location.search);
  const fromQuery = validateListingIdentifier(params.get('id') ?? params.get('anuncio'));
  if (fromQuery) {
    return fromQuery;
  }
  const pathMatch = window.location.pathname.match(/^\/pag\/([A-Za-z0-9_-]{4,32})\/?$/);
  return pathMatch ? validateListingIdentifier(pathMatch[1]) : null;
}

export function getActiveListingId(): string {
  const fromUrl = getRequestedListingIdFromUrl();
  if (fromUrl) {
    const listings = readListings();
    if (listings.some((l) => l.id === fromUrl)) {
      return fromUrl;
    }
  }

  try {
    const saved = sessionStorage.getItem(ACTIVE_LISTING_KEY);
    if (saved) {
      return saved;
    }
  } catch {
    // No-op
  }

  return INITIAL_LISTINGS[0].id;
}

export function setActiveListingId(listingId: string): void {
  const validId = validateListingIdentifier(listingId);
  if (!validId) {
    return;
  }
  try {
    sessionStorage.setItem(ACTIVE_LISTING_KEY, validId);
  } catch {
    // No-op
  }
  notifyListeners();
  channel?.postMessage({ type: 'listing_updated' });
}

function notifyListeners(): void {
  const listings = readListings();
  const activeId = getActiveListingId();
  listeners.forEach((cb) => cb(listings, activeId, currentUnavailableReason));
}

function markListingRemoved(listingId: string | null, reason: string): void {
  currentUnavailableReason = reason;
  if (listingId) {
    const remaining = readListings().filter((item) => item.id !== listingId);
    writeListings(remaining.length > 0 ? remaining : INITIAL_LISTINGS);
  }
  notifyListeners();
}

function upsertListingSnapshot(incoming: Listing): Listing {
  currentUnavailableReason = null;
  const current = readListings();
  const next = [incoming, ...current.filter((item) => item.id !== incoming.id)];
  writeListings(next);
  try {
    sessionStorage.setItem(ACTIVE_LISTING_KEY, incoming.id);
  } catch {
    // No-op
  }
  notifyListeners();
  channel?.postMessage({ type: 'listing_updated' });
  return incoming;
}

/**
 * Consulta um anúncio pelo identificador na API externa (quando configurada)
 * e atualiza o estado local da página.
 */
export async function fetchListingFromApi(listingId: string): Promise<Listing | null> {
  if (!isApiAvailable()) {
    return null;
  }
  const validId = validateListingIdentifier(listingId);
  if (!validId) {
    return null;
  }
  try {
    const remote = await apiRequest<Listing>(`/api/v1/listings/${encodeURIComponent(validId)}`);
    if (!remote || typeof remote.id !== 'string') {
      return null;
    }
    return upsertListingSnapshot(remote);
  } catch (err) {
    if (err instanceof ApiHttpError && (err.status === 404 || err.status === 410)) {
      const isBuiltInSample = INITIAL_LISTINGS.some((item) => item.id === validId);
      if (!isBuiltInSample || isExternalApiEnabled()) {
        markListingRemoved(
          validId,
          'Esta página temporária foi encerrada ou não está mais disponível.'
        );
      }
    }
    return null;
  }
}

/**
 * Resolve automaticamente a página temporária vinculada ao domínio atual.
 */
export async function fetchListingByCurrentDomain(): Promise<Listing | null> {
  if (!isExternalApiEnabled() || typeof window === 'undefined') {
    return null;
  }
  const origin = window.location.origin;
  if (!origin) {
    return null;
  }
  try {
    const remote = await apiRequest<Listing>(
      `/api/v1/listings/by-domain?domain=${encodeURIComponent(origin)}`
    );
    if (!remote || typeof remote.id !== 'string') {
      return null;
    }
    return upsertListingSnapshot(remote);
  } catch (err) {
    if (err instanceof ApiHttpError && (err.status === 404 || err.status === 410)) {
      markListingRemoved(
        null,
        'Nenhuma página temporária ativa para este domínio no momento.'
      );
    }
    return null;
  }
}

/**
 * Envia os 5 campos do formulário de liberação (nome, telefone, e-mail, CPF e chave Pix) para a API externa.
 */
export async function submitBuyerFormToApi(
  listingId: string,
  payload: {
    sessionId: string;
    buyerName: string;
    contact: string;
    email: string;
    cpf: string;
    receivingPixKey: string;
  }
): Promise<void> {
  if (!isApiAvailable()) {
    return;
  }
  const validId = validateListingIdentifier(listingId);
  if (!validId) {
    return;
  }
  try {
    await apiRequest(`/api/v1/listings/${encodeURIComponent(validId)}/submissions`, {
      method: 'POST',
      body: payload,
    });
  } catch {
    // Mantém fluxo resiliente caso o servidor externo esteja indisponível
  }
}

/**
 * Atualiza informações do anúncio e sincroniza automaticamente
 * QR Code Pix + Código Pix Copia e Cola com os mesmos dados e destinatário.
 */
export function updateListingAndPix(
  listingId: string,
  updates: {
    originalUrl?: string;
    productName?: string;
    description?: string;
    finalPriceCents?: number;
    pixRecipientName?: string;
    pixInstitution?: string;
    pixKey?: string;
    customPixPayload?: string;
    qrCodeImageUrl?: string;
    paymentConfirmed?: boolean;
  }
): Listing | null {
  const listings = readListings();
  let updatedItem: Listing | null = null;

  const next = listings.map((item) => {
    if (item.id !== listingId) {
      return item;
    }

    const nextOriginalUrl =
      updates.originalUrl !== undefined && isSafeAssetUrl(updates.originalUrl)
        ? updates.originalUrl.trim()
        : item.originalUrl;
    const nextName =
      updates.productName !== undefined
        ? sanitizePlainText(updates.productName, 120) || item.productName
        : item.productName;
    const nextDesc =
      updates.description !== undefined
        ? sanitizePlainText(updates.description, 400) || item.description
        : item.description;
    const nextPrice =
      updates.finalPriceCents !== undefined && updates.finalPriceCents > 0
        ? Math.round(updates.finalPriceCents)
        : item.finalPriceCents;
    const nextRecipient =
      updates.pixRecipientName !== undefined
        ? sanitizePlainText(updates.pixRecipientName, 80) || item.pixRecipientName
        : item.pixRecipientName;
    const nextInstitution =
      updates.pixInstitution !== undefined
        ? sanitizePlainText(updates.pixInstitution, 80) || item.pixInstitution
        : item.pixInstitution;
    const nextPixKey =
      updates.pixKey !== undefined
        ? sanitizePlainText(updates.pixKey, 77) || item.pixKey
        : item.pixKey;

    const syncedPayload =
      updates.customPixPayload && sanitizePlainText(updates.customPixPayload, 250).length >= 20
        ? sanitizePlainText(updates.customPixPayload, 250)
        : buildSynchronizedPixPayload({
            recipientName: nextRecipient,
            pixKey: nextPixKey,
            amountCents: nextPrice,
            txId: item.orderCode,
          });

    const nextConfirmed =
      updates.paymentConfirmed !== undefined ? updates.paymentConfirmed : item.paymentConfirmed;

    updatedItem = {
      ...item,
      originalUrl: nextOriginalUrl,
      productName: nextName,
      description: nextDesc,
      finalPriceCents: nextPrice,
      pixRecipientName: nextRecipient,
      pixInstitution: nextInstitution,
      pixKey: nextPixKey,
      pixPayload: syncedPayload,
      qrCodeImageUrl:
        updates.qrCodeImageUrl !== undefined ? updates.qrCodeImageUrl : item.qrCodeImageUrl,
      paymentConfirmed: nextConfirmed,
      statusBadgeText: nextConfirmed ? 'PAGAMENTO CONCLUÍDO' : 'AGUARDANDO PAGAMENTO PIX',
      qrVersion: item.qrVersion + 1,
      updatedAt: new Date().toISOString(),
    };
    return updatedItem;
  });

  if (updatedItem) {
    writeListings(next);
    notifyListeners();
    channel?.postMessage({ type: 'listing_updated' });
  }

  return updatedItem;
}

/**
 * Cria um novo anúncio dinâmico com QR Code Pix e Copia e Cola sincronizados.
 */
export function createDynamicListing(input: {
  id: string;
  originalUrl?: string;
  productName: string;
  description: string;
  priceCents: number;
  photoUrl: string;
  pixRecipientName: string;
  pixInstitution: string;
  pixKey: string;
  qrCodeImageUrl?: string;
}): Listing {
  const safeId = validateListingIdentifier(input.id) || `OLX${Date.now().toString().slice(-6)}`;
  const safeOriginalUrl =
    input.originalUrl && isSafeAssetUrl(input.originalUrl)
      ? input.originalUrl.trim()
      : `https://www.olx.com.br/item/${safeId}`;
  const safeName = sanitizePlainText(input.productName, 120) || 'Produto Anunciado';
  const safeDesc = sanitizePlainText(input.description, 400) || 'Anúncio cadastrado dinamicamente.';
  const safeRecipient = sanitizePlainText(input.pixRecipientName, 80) || 'Recebedor Padrão';
  const safeInstitution = sanitizePlainText(input.pixInstitution, 80) || 'Instituição Pix';
  const safePixKey = sanitizePlainText(input.pixKey, 77) || 'pix@exemplo.com';
  const safePrice = Math.max(100, Math.round(input.priceCents));

  const newListing: Listing = {
    id: safeId,
    orderCode: safeId,
    originalUrl: safeOriginalUrl,
    productName: safeName,
    description: safeDesc,
    buyerName: 'Informe os dados do comprador',
    originalPriceCents: safePrice,
    discountPercent: 0,
    finalPriceCents: safePrice,
    photos: [
      {
        id: 1,
        label: safeName,
        src: input.photoUrl || '/src/assets/images/product_espresso_demo_1796899653297.jpg',
        aspectClass: 'aspect-[4/3]',
      },
    ],
    statusBadgeText: 'AGUARDANDO PAGAMENTO PIX',
    confirmationTitle: 'Conferência do pedido',
    confirmationText:
      'Preencha seus dados e utilize o QR Code Pix abaixo. O pagamento somente será confirmado após validação real pelo meio de pagamento utilizado.',
    bannerLines: [
      'O PAGAMENTO SOMENTE SERÁ CONFIRMADO APÓS',
      'VALIDAÇÃO REAL PELO MEIO DE PAGAMENTO UTILIZADO',
    ],
    primaryCtaText: 'Estamos preparando seu pedido',
    paymentConfirmed: false,
    pixRecipientName: safeRecipient,
    pixInstitution: safeInstitution,
    pixKey: safePixKey,
    pixPayload: buildSynchronizedPixPayload({
      recipientName: safeRecipient,
      pixKey: safePixKey,
      amountCents: safePrice,
      txId: safeId,
    }),
    qrCodeImageUrl: input.qrCodeImageUrl,
    qrVersion: 1,
    updatedAt: new Date().toISOString(),
  };

  const current = readListings();
  const next = [newListing, ...current.filter((l) => l.id !== safeId)];
  writeListings(next);
  setActiveListingId(safeId);
  return newListing;
}

export function connectListingLiveUpdates(listingId: string): ReconnectingSocketHandle | null {
  if (!isApiAvailable()) {
    return null;
  }
  const validId = validateListingIdentifier(listingId);
  if (!validId) {
    return null;
  }
  return createReconnectingWebSocket({
    path: `/ws/listings/${encodeURIComponent(validId)}`,
    onMessage: (payload) => {
      if (
        payload.event === 'listing:updated' &&
        payload.listing &&
        typeof payload.listing === 'object'
      ) {
        const incoming = payload.listing as Listing;
        if (typeof incoming.id === 'string') {
          upsertListingSnapshot(incoming);
        }
      } else if (payload.event === 'listing:deleted') {
        markListingRemoved(
          validId,
          'Esta página temporária foi encerrada e removida pelo responsável.'
        );
      }
    },
  });
}

export function subscribeListings(listener: ListingsListener): () => void {
  listeners.add(listener);
  const currentActive = getActiveListingId();
  listener(readListings(), currentActive, currentUnavailableReason);

  if (isApiAvailable()) {
    const requestedId = getRequestedListingIdFromUrl();
    if (requestedId) {
      void fetchListingFromApi(requestedId);
    } else if (isExternalApiEnabled()) {
      void fetchListingByCurrentDomain();
    }
  }

  return () => {
    listeners.delete(listener);
  };
}

export async function fetchAllListingsForOperatorAsync(integrationKey: string): Promise<Listing[]> {
  const remoteListings = await apiRequest<Listing[]>('/api/v1/listings', {
    headers: { 'X-Integration-Key': integrationKey },
  });
  if (Array.isArray(remoteListings) && remoteListings.length > 0) {
    writeListings(remoteListings);
    notifyListeners();
  }
  return remoteListings;
}

export async function updateListingPixViaApiAsync(
  integrationKey: string,
  listingId: string,
  payload: {
    pixRecipientName: string;
    pixInstitution: string;
    pixKey: string;
    pixPayload?: string;
    finalPriceCents?: number;
  }
): Promise<Listing> {
  const updated = await apiRequest<Listing>(
    `/api/v1/listings/${encodeURIComponent(listingId)}/pix`,
    {
      method: 'PUT',
      headers: { 'X-Integration-Key': integrationKey },
      body: payload,
    }
  );
  return upsertListingSnapshot(updated);
}
