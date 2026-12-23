/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

export interface ListingPhoto {
  id: number;
  label: string;
  src: string;
  /** Optional SVG viewBox crop for collage-based product photos */
  cropViewBox?: string;
  aspectClass: string;
}

export interface Listing {
  id: string;
  orderCode: string;
  /** Link original do anúncio de origem */
  originalUrl: string;
  productName: string;
  description: string;
  buyerName: string;
  originalPriceCents: number;
  discountPercent: number;
  finalPriceCents: number;
  photos: ListingPhoto[];
  statusBadgeText: string;
  confirmationTitle: string;
  confirmationText: string;
  bannerLines: [string, string];
  primaryCtaText: string;
  paymentConfirmed: boolean;
  pixRecipientName: string;
  pixInstitution: string;
  pixKey: string;
  pixPayload: string;
  /** Imagem Base64 ou URL HTTPS opcional enviada pela API externa */
  qrCodeImageUrl?: string;
  qrVersion: number;
  updatedAt: string;
}

export type ActivityEventType =
  | 'page_view'
  | 'form_started'
  | 'form_submitted'
  | 'pix_copied'
  | 'chat_started';

export interface ActivityEvent {
  id: string;
  type: ActivityEventType;
  listingId: string;
  sessionId: string;
  timestamp: string;
}

export type ChatSender = 'client' | 'agent' | 'system';

export type ChatSessionStatus = 'active' | 'closed' | 'expired';

export interface ChatMessage {
  id: string;
  sessionId: string;
  sender: ChatSender;
  text: string;
  timestamp: string;
}

export interface ChatSession {
  id: string;
  /** Token de proteção da sessão para evitar acesso cruzado entre clientes */
  sessionToken: string;
  listingId: string;
  clientLabel: string;
  status: ChatSessionStatus;
  createdAt: number;
  lastActivityAt: number;
  expiresAt: number;
  unreadForAgent: number;
  unreadForClient: number;
  messages: ChatMessage[];
}

export interface BuyerFormRecord {
  buyerName: string;
  buyerContactMasked: string;
  emailMasked: string;
  cpfMasked: string;
  pixKeyMasked: string;
  submittedAt: string;
}
