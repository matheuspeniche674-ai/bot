/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import QRCode from 'qrcode';
import {
  cleanupExpiredListings,
  employeeKey,
  generateUniqueListingId,
  getStore,
  persistStore,
  StoredListing,
  StoredListingPhoto,
  StoredTelegramGroup,
  toPublicListingResponse,
} from './store.ts';

export interface RealtimeBroadcaster {
  broadcastListingUpdated: (listingId: string, listingPayload: unknown) => void;
  broadcastListingDeleted: (listingId: string) => void;
  broadcastChatEvent: (sessionId: string, event: unknown) => void;
}

const STATE_TTL_MS = 15 * 60 * 1000;
const MAX_SCRAPE_BYTES = 2 * 1024 * 1024;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const notifyCooldownMap = new Map<string, number>();

export function sanitizePlainText(value: unknown, maxLength = 500): string {
  if (typeof value !== 'string') {
    return '';
  }
  return value
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

export function normalizeListingId(raw: string): string | null {
  const candidate = sanitizePlainText(raw, 32).toUpperCase().replace(/^#+/, '');
  return /^[A-Z0-9-]{4,32}$/.test(candidate) ? candidate : null;
}

export function timingSafeEqualStr(a?: string | null, b?: string | null): boolean {
  const left = (a ?? '').trim();
  const right = (b ?? '').trim();
  if (!left || !right) {
    return false;
  }
  const bufA = Buffer.from(left, 'utf8');
  const bufB = Buffer.from(right, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

function isPrivateOrReservedIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    if (lower === '::1' || lower === '::' || lower.startsWith('fc') || lower.startsWith('fd')) {
      return true;
    }
    if (lower.startsWith('fe80') || lower.startsWith('ff') || lower.startsWith('::ffff:127.')) {
      return true;
    }
    return false;
  }
  return true;
}

async function assertPublicHttpUrl(rawUrl: string): Promise<URL> {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Link inválido. Envie uma URL HTTP ou HTTPS completa.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Apenas links HTTP ou HTTPS são permitidos.');
  }
  const hostname = parsed.hostname.toLowerCase();
  if (
    !hostname ||
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '::1' ||
    hostname === '0.0.0.0' ||
    hostname.endsWith('.local')
  ) {
    throw new Error('Endereços locais ou internos não são permitidos.');
  }

  if (net.isIP(hostname)) {
    if (isPrivateOrReservedIp(hostname)) {
      throw new Error('Endereço de rede privado bloqueado por segurança.');
    }
    return parsed;
  }

  const records = await dns.lookup(hostname, { all: true });
  if (!records.length) {
    throw new Error('Não foi possível resolver o domínio informado.');
  }
  for (const rec of records) {
    if (isPrivateOrReservedIp(rec.address)) {
      throw new Error('Endereço de rede privado bloqueado por segurança.');
    }
  }
  return parsed;
}

function titleFromUrlSlug(urlObj: URL): string {
  const segments = urlObj.pathname.split('/').filter(Boolean);
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const cleaned = decodeURIComponent(segments[i])
      .replace(/-[0-9a-f]{6,}$/i, '')
      .replace(/-\d{6,}$/i, '')
      .replace(/[-_]+/g, ' ')
      .trim();
    if (cleaned.length >= 4 && !/^(item|anuncio|produto|p|dp)$/i.test(cleaned)) {
      const titled = cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
      return sanitizePlainText(titled, 120);
    }
  }
  return 'Produto Anunciado';
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#(\d+);/g, (_, num) => {
      const code = Number(num);
      return Number.isFinite(code) && code > 0 ? String.fromCharCode(code) : '';
    });
}

function extractMetaContent(html: string, key: string): string {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const patternA = new RegExp(
    `<meta[^>]+(?:property|name)=["']${escaped}["'][^>]+content=["']([^"']+)["']`,
    'i'
  );
  const patternB = new RegExp(
    `<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${escaped}["']`,
    'i'
  );
  const match = html.match(patternA) || html.match(patternB);
  return match ? sanitizePlainText(decodeHtmlEntities(match[1]), 400) : '';
}

function parsePriceToCents(raw: string): number {
  const match = raw.match(/R\$\s*(\d{1,3}(?:\.\d{3})*|\d+)(?:,(\d{2}))?/i);
  if (!match) return 0;
  const intPart = Number(match[1].replace(/\./g, ''));
  const decPart = match[2] ? Number(match[2]) : 0;
  if (!Number.isFinite(intPart) || intPart <= 0) return 0;
  return intPart * 100 + decPart;
}

function extractAllMetaContents(html: string, keys: string[]): string[] {
  const results: string[] = [];
  for (const key of keys) {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const patternA = new RegExp(
      `<meta[^>]+(?:property|name)=["']${escaped}["'][^>]+content=["']([^"']+)["']`,
      'gi'
    );
    const patternB = new RegExp(
      `<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${escaped}["']`,
      'gi'
    );
    for (const pattern of [patternA, patternB]) {
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(html)) !== null) {
        const cleaned = sanitizePlainText(decodeHtmlEntities(match[1]), 600);
        if (cleaned) results.push(cleaned);
      }
    }
  }
  return results;
}

function isLikelyProductImageUrl(rawUrl: string): boolean {
  const lower = rawUrl.toLowerCase();
  if (!lower.startsWith('https://') && !lower.startsWith('http://')) {
    return false;
  }
  if (/\.(svg|ico|gif)(\?|$)/i.test(lower)) return false;
  const blockedFragments = [
    'logo',
    'favicon',
    'sprite',
    'avatar',
    'badge',
    'pixel',
    'tracking',
    'analytics',
    'banner-app',
    'play-store',
    'app-store',
    'qrcode',
    'whatsapp',
    'facebook',
    'instagram',
    '1x1',
    '32x32',
    '48x48',
    '64x64',
    'blank.',
    'placeholder',
    'spinner',
    'loading',
    'static.olx.com.br',
    'benefits-card',
    'thumbs256x256',
    'thumbs100x100',
    'apple-touch-icon',
    'og-image-default',
  ];
  if (blockedFragments.some((frag) => lower.includes(frag))) return false;
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    if (
      !host ||
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host.endsWith('.local')
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function normalizeImageCandidate(raw: string, baseUrl: URL): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const decoded = decodeHtmlEntities(raw.trim()).replace(/\\u002F/gi, '/').replace(/\\\//g, '/');
  if (!decoded || decoded.startsWith('data:')) return null;
  try {
    const resolved = new URL(decoded.startsWith('//') ? `https:${decoded}` : decoded, baseUrl);
    if (resolved.protocol === 'http:') {
      resolved.protocol = 'https:';
    }
    if (resolved.protocol !== 'https:') return null;
    const finalStr = resolved.toString();
    return isLikelyProductImageUrl(finalStr) ? finalStr : null;
  } catch {
    return null;
  }
}

function collectJsonLdInfo(html: string): {
  name?: string;
  description?: string;
  priceCents?: number;
  images: string[];
} {
  const images: string[] = [];
  let name: string | undefined;
  let description: string | undefined;
  let priceCents: number | undefined;

  const scriptRe = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;

  const pushImages = (node: unknown) => {
    if (!node) return;
    if (typeof node === 'string') {
      images.push(node);
    } else if (Array.isArray(node)) {
      for (const entry of node) pushImages(entry);
    } else if (typeof node === 'object') {
      const obj = node as Record<string, unknown>;
      if (typeof obj.url === 'string') images.push(obj.url);
      if (typeof obj.contentUrl === 'string') images.push(obj.contentUrl);
    }
  };

  while ((match = scriptRe.exec(html)) !== null) {
    try {
      const parsed = JSON.parse(match[1].trim());
      const queue: unknown[] = Array.isArray(parsed) ? [...parsed] : [parsed];
      while (queue.length > 0) {
        const entry = queue.shift();
        if (!entry || typeof entry !== 'object') continue;
        const obj = entry as Record<string, unknown>;
        if (Array.isArray(obj['@graph'])) queue.push(...obj['@graph']);
        const typeStr = String(obj['@type'] || '').toLowerCase();
        if (typeStr.includes('product') || typeStr.includes('offer') || obj.image) {
          if (!name && typeof obj.name === 'string') {
            name = sanitizePlainText(decodeHtmlEntities(obj.name), 120);
          }
          if (!description && typeof obj.description === 'string') {
            description = sanitizePlainText(decodeHtmlEntities(obj.description), 400);
          }
          if (obj.image) pushImages(obj.image);
          const offersRaw = obj.offers;
          const offers = Array.isArray(offersRaw) ? offersRaw[0] : offersRaw;
          if (!priceCents && offers && typeof offers === 'object') {
            const p = Number(String((offers as Record<string, unknown>).price ?? '').replace(',', '.'));
            if (Number.isFinite(p) && p > 0) {
              priceCents = Math.round(p * 100);
            }
          }
        }
      }
    } catch {
      // Ignora JSON-LD inválido
    }
  }
  return { name, description, priceCents, images };
}

function collectEmbeddedJsonImages(html: string): string[] {
  const found: string[] = [];
  const patterns = [
    /"(?:original|large|big|zoom|imageUrl|image_url|secure_url)"\s*:\s*"(https?:[^"]+)"/gi,
    /https?:\\?\/\\?\/img\.olx\.com\.br\\?\/images\\?\/[^"'\s<>)]+\.(?:jpg|jpeg|webp|png)(?:\?[^"'\s<>)]*)?/gi,
    /https?:\\?\/\\?\/http2\.mlstatic\.com\\?\/D_[^"'\s<>)]+\.(?:jpg|jpeg|webp|png)/gi,
    /https?:\\?\/\\?\/down-br\.img\.susercontent\.com\\?\/file\\?\/[^"'\s<>)]+/gi,
  ];
  for (const re of patterns) {
    let match: RegExpExecArray | null;
    while ((match = re.exec(html)) !== null && found.length < 30) {
      found.push(match[1] || match[0]);
    }
  }
  return found;
}

function collectImgTagCandidates(html: string): string[] {
  const found: string[] = [];
  const imgTagRe = /<img\b[^>]+>/gi;
  let tagMatch: RegExpExecArray | null;
  while ((tagMatch = imgTagRe.exec(html)) !== null && found.length < 30) {
    const tag = tagMatch[0];
    const attrRe = /(?:data-src|data-original|src)=["']([^"']+)["']/i;
    const m = tag.match(attrRe);
    if (m?.[1]) found.push(m[1]);
  }
  return found;
}

async function fetchListingHtml(
  initialUrl: URL
): Promise<{ finalUrl: URL; html: string; gotPhotosHint: boolean }> {
  const headerProfiles: Array<Record<string, string>> = [
    {
      'User-Agent': 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)',
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'pt-BR,pt;q=0.9,en-US;q=0.8',
    },
    {
      'User-Agent': 'WhatsApp/2.23.20.0 A',
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'pt-BR,pt;q=0.9',
    },
    {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      Accept:
        'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
      'Accept-Language': 'pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7',
      'Upgrade-Insecure-Requests': '1',
    },
  ];

  let lastUrl = initialUrl;
  let bestHtml = '';

  for (const headers of headerProfiles) {
    let currentUrl = initialUrl;
    try {
      for (let hop = 0; hop < 4; hop += 1) {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 7000);
        try {
          const resp = await fetch(currentUrl.toString(), {
            method: 'GET',
            redirect: 'manual',
            headers,
            signal: controller.signal,
          });
          if (resp.status >= 300 && resp.status < 400) {
            const location = resp.headers.get('location');
            if (!location) break;
            currentUrl = await assertPublicHttpUrl(new URL(location, currentUrl).toString());
            continue;
          }
          if (resp.ok) {
            const rawBuf = Buffer.from(await resp.arrayBuffer());
            const html = rawBuf.subarray(0, MAX_SCRAPE_BYTES).toString('utf8');
            lastUrl = currentUrl;
            const hasImageMeta =
              /property=["']og:image|name=["']twitter:image|img\.olx\.com\.br\/images|mlstatic\.com\/D_|susercontent\.com\/file/i.test(
                html
              );
            if (html.length > bestHtml.length) {
              bestHtml = html;
            }
            if (hasImageMeta) {
              return { finalUrl: currentUrl, html, gotPhotosHint: true };
            }
          }
          if (resp.status === 403 || resp.status === 429) {
            return { finalUrl: currentUrl, html: bestHtml, gotPhotosHint: false };
          }
          break;
        } finally {
          clearTimeout(timeout);
        }
      }
    } catch {
      // Tenta próximo perfil de cabeçalho
    }
  }

  return { finalUrl: lastUrl, html: bestHtml, gotPhotosHint: false };
}

async function fetchMercadoLivreApi(urlObj: URL): Promise<{
  productName?: string;
  description?: string;
  priceCents?: number;
  images: string[];
} | null> {
  const host = urlObj.hostname.toLowerCase();
  if (!host.includes('mercadolivre.') && !host.includes('mercadolibre.')) {
    return null;
  }
  const idMatch = urlObj.href.match(/(MLB)-?(\d{6,12})/i);
  if (!idMatch) return null;
  const itemId = `MLB${idMatch[2]}`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 7000);
  try {
    const resp = await fetch(`https://api.mercadolibre.com/items/${itemId}`, {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!resp.ok) return null;
    const data = (await resp.json()) as {
      title?: string;
      price?: number;
      pictures?: Array<{ secure_url?: string; url?: string }>;
    };
    const images: string[] = [];
    if (Array.isArray(data.pictures)) {
      for (const pic of data.pictures.slice(0, 4)) {
        const src = pic?.secure_url || pic?.url;
        if (typeof src === 'string' && src) images.push(src);
      }
    }
    const priceCents =
      typeof data.price === 'number' && Number.isFinite(data.price) && data.price > 0
        ? Math.round(data.price * 100)
        : undefined;
    return {
      productName: data.title ? sanitizePlainText(data.title, 120) : undefined,
      priceCents,
      images,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchMicrolinkMetadata(targetUrl: string): Promise<{
  productName?: string;
  description?: string;
  images: string[];
} | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 16000);
  try {
    const endpoint = new URL('https://api.microlink.io/');
    endpoint.searchParams.set('url', targetUrl);
    endpoint.searchParams.set('meta', 'true');
    endpoint.searchParams.set('data.imgs.selectorAll', 'img');
    endpoint.searchParams.set('data.imgs.attr', 'src');
    endpoint.searchParams.set('data.lazyImgs.selectorAll', 'img');
    endpoint.searchParams.set('data.lazyImgs.attr', 'data-src');
    endpoint.searchParams.set('data.ogImg.selector', 'meta[property="og:image"]');
    endpoint.searchParams.set('data.ogImg.attr', 'content');

    const resp = await fetch(endpoint.toString(), {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!resp.ok) return null;
    const json = (await resp.json()) as {
      status?: string;
      data?: {
        title?: string;
        description?: string;
        image?: { url?: string } | null;
        imgs?: string[] | string;
        lazyImgs?: string[] | string;
        ogImg?: string;
      };
    };
    if (json.status !== 'success' || !json.data) return null;

    const rawImages: string[] = [];
    if (typeof json.data.ogImg === 'string' && json.data.ogImg) {
      rawImages.push(json.data.ogImg);
    }
    if (typeof json.data.image?.url === 'string' && json.data.image.url) {
      rawImages.push(json.data.image.url);
    }
    const pushList = (val: string[] | string | undefined) => {
      if (Array.isArray(val)) {
        for (const item of val) {
          if (typeof item === 'string' && item) rawImages.push(item);
        }
      } else if (typeof val === 'string' && val) {
        rawImages.push(val);
      }
    };
    pushList(json.data.imgs);
    pushList(json.data.lazyImgs);

    // Prioriza fotos reais em alta resolução da OLX / Mercado Livre / Shopee
    const prioritized = [
      ...rawImages.filter((u) => /img\.olx\.com\.br\/images\//i.test(u)),
      ...rawImages.filter((u) => /img\.olx\.com\.br\/thumbs/i.test(u)),
      ...rawImages.filter((u) => /http2\.mlstatic\.com\/D_|susercontent\.com\/file/i.test(u)),
      ...rawImages,
    ];

    return {
      productName: json.data.title ? sanitizePlainText(json.data.title, 120) : undefined,
      description: json.data.description
        ? sanitizePlainText(json.data.description, 400)
        : undefined,
      images: prioritized,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

function collectSrcsetCandidates(html: string): string[] {
  const found: string[] = [];
  const re = /srcset=["']([^"']+)["']/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html)) !== null && found.length < 30) {
    const entries = match[1].split(',').map((part) => part.trim().split(/\s+/)[0]).filter(Boolean);
    if (entries.length > 0) {
      found.push(entries[entries.length - 1]);
    }
  }
  return found;
}

function collectUniqueValidPhotos(candidates: string[], baseUrl: URL): string[] {
  const uniquePhotoUrls: string[] = [];
  for (const candidate of candidates) {
    const normalized = normalizeImageCandidate(candidate, baseUrl);
    if (!normalized) continue;
    const dedupeKey = normalized.split('?')[0].toLowerCase();
    if (!uniquePhotoUrls.some((existing) => existing.split('?')[0].toLowerCase() === dedupeKey)) {
      uniquePhotoUrls.push(normalized);
    }
    if (uniquePhotoUrls.length >= 4) break;
  }
  return uniquePhotoUrls;
}

async function fetchRenderedHtmlViaProxy(targetUrl: string): Promise<{
  provider: string;
  html: string;
} | null> {
  const scrapingBeeKey = (process.env.SCRAPINGBEE_API_KEY || '').trim();
  const zenRowsKey = (process.env.ZENROWS_API_KEY || '').trim();
  const scraperApiKey = (process.env.SCRAPERAPI_KEY || '').trim();

  const candidates: Array<{ provider: string; endpoint: URL }> = [];

  if (scrapingBeeKey) {
    const u = new URL('https://app.scrapingbee.com/api/v1/');
    u.searchParams.set('api_key', scrapingBeeKey);
    u.searchParams.set('url', targetUrl);
    u.searchParams.set('render_js', 'true');
    u.searchParams.set('premium_proxy', 'true');
    u.searchParams.set('country_code', 'br');
    candidates.push({ provider: 'scrapingbee', endpoint: u });
  }

  if (zenRowsKey) {
    const u = new URL('https://api.zenrows.com/v1/');
    u.searchParams.set('apikey', zenRowsKey);
    u.searchParams.set('url', targetUrl);
    u.searchParams.set('js_render', 'true');
    u.searchParams.set('premium_proxy', 'true');
    u.searchParams.set('proxy_country', 'br');
    candidates.push({ provider: 'zenrows', endpoint: u });
  }

  if (scraperApiKey) {
    const u = new URL('https://api.scraperapi.com/');
    u.searchParams.set('api_key', scraperApiKey);
    u.searchParams.set('url', targetUrl);
    u.searchParams.set('render', 'true');
    u.searchParams.set('country_code', 'br');
    candidates.push({ provider: 'scraperapi', endpoint: u });
  }

  for (const item of candidates) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30000);
    try {
      const resp = await fetch(item.endpoint.toString(), {
        method: 'GET',
        headers: { Accept: 'text/html,application/xhtml+xml' },
        signal: controller.signal,
      });
      if (resp.ok) {
        const rawBuf = Buffer.from(await resp.arrayBuffer());
        const html = rawBuf.subarray(0, MAX_SCRAPE_BYTES).toString('utf8');
        if (html.length > 500) {
          return { provider: item.provider, html };
        }
      }
      console.info(`[Scraper] provider=${item.provider} status=${resp.status}`);
    } catch {
      console.info(`[Scraper] provider=${item.provider} error=timeout_or_network`);
    } finally {
      clearTimeout(timeout);
    }
  }

  return null;
}

function prioritizeProductPhotoCandidates(candidates: string[]): string[] {
  return [
    ...candidates.filter((u) => /img\.olx\.com\.br\/images\//i.test(u)),
    ...candidates.filter((u) => /img\.olx\.com\.br\/thumbs/i.test(u)),
    ...candidates.filter((u) => /http2\.mlstatic\.com\/D_|susercontent\.com\/file/i.test(u)),
    ...candidates,
  ];
}

function collectHtmlMetadataAndCandidates(html: string): {
  ld: ReturnType<typeof collectJsonLdInfo>;
  ogTitle: string;
  titleTag: string;
  ogDesc: string;
  rawCandidates: string[];
} {
  const ld = html ? collectJsonLdInfo(html) : { images: [] };
  const ogTitle = extractMetaContent(html, 'og:title');
  const titleTagMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
  const titleTag = titleTagMatch ? sanitizePlainText(decodeHtmlEntities(titleTagMatch[1]), 140) : '';
  const ogDesc =
    ld.description ||
    extractMetaContent(html, 'og:description') ||
    extractMetaContent(html, 'description') ||
    '';

  const rawCandidates = prioritizeProductPhotoCandidates([
    ...extractAllMetaContents(html, [
      'og:image:secure_url',
      'og:image',
      'og:image:url',
      'twitter:image',
      'twitter:image:src',
    ]),
    ...ld.images,
    ...collectEmbeddedJsonImages(html),
    ...collectSrcsetCandidates(html),
    ...collectImgTagCandidates(html),
  ]);

  return { ld, ogTitle, titleTag, ogDesc, rawCandidates };
}

async function extractListingFromUrl(rawUrl: string): Promise<{
  originalUrl: string;
  productName: string;
  description: string;
  priceCents: number;
  photos: StoredListingPhoto[];
}> {
  const embeddedUrlMatch = rawUrl.match(/https?:\/\/[^\s]+/i);
  const cleanedRawUrl = embeddedUrlMatch ? embeddedUrlMatch[0].replace(/[),.;]+$/, '') : rawUrl;
  const initialUrl = await assertPublicHttpUrl(cleanedRawUrl);

  // 1) API oficial pública do Mercado Livre (instantânea, todas as fotos reais)
  const mlData = await fetchMercadoLivreApi(initialUrl);
  if (mlData && mlData.images.length > 0) {
    const mlPhotos = collectUniqueValidPhotos(mlData.images, initialUrl);
    if (mlPhotos.length > 0) {
      const productName = mlData.productName || titleFromUrlSlug(initialUrl);
      const aspect = mlPhotos.length >= 2 ? 'aspect-square' : 'aspect-[4/3]';
      return {
        originalUrl: initialUrl.toString(),
        productName,
        description: mlData.description || 'Anúncio criado pelo bot do Telegram.',
        priceCents: mlData.priceCents || 10000,
        photos: mlPhotos.map((src, idx) => ({
          id: idx + 1,
          label: `${productName.slice(0, 60)} - Foto ${idx + 1}`,
          src,
          aspectClass: aspect,
        })),
      };
    }
  }

  // 2) Leitura HTML direta (corta rápido em 403/429)
  const { finalUrl: currentUrl, html: directHtml } = await fetchListingHtml(initialUrl);
  let activeHtml = directHtml;
  let parsed = collectHtmlMetadataAndCandidates(activeHtml);
  let uniquePhotoUrls = collectUniqueValidPhotos(parsed.rawCandidates, currentUrl);
  let sourceUsed = uniquePhotoUrls.length > 0 ? 'direct' : 'none';

  // 3) Proxy com navegador real (ScrapingBee / ZenRows / ScraperAPI) quando configurado nos Secrets
  if (uniquePhotoUrls.length === 0) {
    const proxied = await fetchRenderedHtmlViaProxy(currentUrl.toString());
    if (proxied?.html) {
      activeHtml = proxied.html;
      parsed = collectHtmlMetadataAndCandidates(activeHtml);
      uniquePhotoUrls = collectUniqueValidPhotos(parsed.rawCandidates, currentUrl);
      if (uniquePhotoUrls.length > 0) {
        sourceUsed = proxied.provider;
      }
    }
  }

  let productName =
    sanitizePlainText(parsed.ld.name || parsed.ogTitle || parsed.titleTag, 120) ||
    titleFromUrlSlug(currentUrl);
  let ogDesc = parsed.ogDesc || 'Anúncio criado pelo bot do Telegram.';
  let microlinkPriceHint = '';

  // 4) Fallback público gratuito via Microlink caso nenhuma chave de proxy esteja configurada
  if (uniquePhotoUrls.length === 0) {
    const mlMeta = await fetchMicrolinkMetadata(currentUrl.toString());
    if (mlMeta) {
      if (mlMeta.productName && !parsed.ogTitle && !parsed.ld.name) {
        productName = mlMeta.productName;
      }
      if (mlMeta.description && ogDesc === 'Anúncio criado pelo bot do Telegram.') {
        ogDesc = mlMeta.description;
      }
      microlinkPriceHint = `${mlMeta.productName || ''} ${mlMeta.description || ''}`;
      uniquePhotoUrls = collectUniqueValidPhotos(mlMeta.images, currentUrl);
      if (uniquePhotoUrls.length > 0) {
        sourceUsed = 'microlink';
      }
    }
  }

  const priceMeta =
    extractMetaContent(activeHtml, 'product:price:amount') ||
    extractMetaContent(activeHtml, 'og:price:amount');
  let priceCents = parsed.ld.priceCents || 0;
  if (!priceCents && priceMeta && /^\d+(?:[.,]\d{1,2})?$/.test(priceMeta.replace(/\s/g, ''))) {
    const parsedNum = Number(priceMeta.replace(',', '.'));
    if (Number.isFinite(parsedNum) && parsedNum > 0) {
      priceCents = Math.round(parsedNum * 100);
    }
  }
  if (!priceCents) {
    priceCents = parsePriceToCents(
      `${productName} ${parsed.ogTitle} ${ogDesc} ${microlinkPriceHint} ${activeHtml.slice(0, 80000)}`
    );
  }

  const aspectForCount = uniquePhotoUrls.length >= 2 ? 'aspect-square' : 'aspect-[4/3]';
  const photos: StoredListingPhoto[] = uniquePhotoUrls.map((src, idx) => ({
    id: idx + 1,
    label: `${productName.slice(0, 60)} - Foto ${idx + 1}`,
    src,
    aspectClass: aspectForCount,
  }));

  console.info(
    `[Scraper] host=${currentUrl.hostname} source=${sourceUsed} htmlBytes=${activeHtml.length} photos=${photos.length}`
  );

  return {
    originalUrl: currentUrl.toString(),
    productName,
    description: sanitizePlainText(ogDesc, 400),
    priceCents: priceCents > 0 ? priceCents : 10000,
    photos,
  };
}

function validatePixCopiaECola(rawCode: string): string {
  let cleaned = sanitizePlainText(rawCode, 512);
  if (/^https?:\/\//i.test(cleaned)) {
    const stripped = cleaned.replace(/^https?:\/\//i, '').trim();
    if (stripped.startsWith('0002')) {
      cleaned = stripped;
    }
  }
  if (/[<>`]|javascript:|vbscript:|data:text\/html|on\w+\s*=/i.test(cleaned)) {
    throw new Error('Código Pix contém caracteres inválidos.');
  }
  if (cleaned.length < 25 || !cleaned.startsWith('0002')) {
    throw new Error(
      'Código Pix copia e cola inválido. Envie o código EMV completo (iniciado por 000201...).'
    );
  }
  return cleaned;
}

function parsePixEmvSummary(payload: string): { recipientName?: string; amountCents?: number } {
  const result: { recipientName?: string; amountCents?: number } = {};
  let index = 0;
  while (index + 4 <= payload.length) {
    const id = payload.slice(index, index + 2);
    const len = Number(payload.slice(index + 2, index + 4));
    if (!Number.isFinite(len) || len < 0 || index + 4 + len > payload.length) break;
    const value = payload.slice(index + 4, index + 4 + len);
    if (id === '59') {
      result.recipientName = sanitizePlainText(value, 80);
    } else if (id === '54') {
      const parsed = Number(value.replace(',', '.'));
      if (Number.isFinite(parsed) && parsed > 0) {
        result.amountCents = Math.round(parsed * 100);
      }
    }
    index += 4 + len;
  }
  return result;
}

export async function generateQrPngBase64(pixPayload: string): Promise<string> {
  const buf = await QRCode.toBuffer(pixPayload, {
    type: 'png',
    width: 360,
    margin: 2,
    errorCorrectionLevel: 'M',
  });
  return buf.toString('base64');
}

function formatBRL(cents: number): string {
  return `R$ ${(cents / 100).toFixed(2).replace('.', ',')}`;
}

export function getConfiguredPageDomains(): string[] {
  const rawList: string[] = [];
  if (process.env.PAGE_DOMAINS) {
    rawList.push(...process.env.PAGE_DOMAINS.split(','));
  }
  const unique: string[] = [];
  for (const raw of rawList) {
    const trimmed = raw.trim().replace(/\/+$/, '');
    if (!trimmed) continue;
    try {
      const parsed = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        const origin = parsed.origin.toLowerCase();
        if (!unique.includes(origin)) unique.push(origin);
      }
    } catch {
      // Ignora domínio malformado
    }
  }
  if (unique.length === 0) {
    const fallback = (
      process.env.FRONTEND_PUBLIC_URL ||
      process.env.APP_URL ||
      'http://localhost:3000'
    )
      .trim()
      .replace(/\/+$/, '');
    unique.push(fallback);
  }
  return unique;
}

export function getConfiguredTtlHours(): number {
  const parsed = Number(process.env.PAGE_TTL_HOURS ?? '24');
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : 24;
}

function pickAvailableDomain(broadcaster: RealtimeBroadcaster): {
  domain: string;
  usesMultiDomain: boolean;
} {
  cleanupExpiredListings(broadcaster.broadcastListingDeleted);
  const domains = getConfiguredPageDomains();
  if (domains.length <= 1) {
    return { domain: domains[0] || 'http://localhost:3000', usesMultiDomain: false };
  }
  const store = getStore();
  const used = new Set(
    Object.values(store.listings)
      .map((item) => item.assignedDomain?.toLowerCase())
      .filter(Boolean) as string[]
  );
  for (const d of domains) {
    if (!used.has(d.toLowerCase())) {
      return { domain: d, usesMultiDomain: true };
    }
  }
  throw new Error(
    'Todos os domínios configurados estão em uso. Use /cancelar <ID> para liberar um ou adicione novos domínios em PAGE_DOMAINS.'
  );
}

function getAdminUserIds(): Set<number> {
  const ids = new Set<number>();
  for (const part of (process.env.TELEGRAM_ADMIN_USER_IDS || '').split(',')) {
    const clean = part.trim();
    if (/^-?\d+$/.test(clean)) ids.add(Number(clean));
  }
  return ids;
}

function getDefaultGroupId(): number | null {
  const clean = (process.env.TELEGRAM_DEFAULT_GROUP_ID || '').trim();
  return /^-?\d+$/.test(clean) ? Number(clean) : null;
}

export function isTelegramConfigured(): boolean {
  return Boolean((process.env.TELEGRAM_BOT_TOKEN || '').trim());
}

export async function sendTelegramMessage(
  chatId: number,
  text: string,
  replyToMessageId?: number
): Promise<void> {
  const token = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  if (!token) return;
  const payload: Record<string, unknown> = {
    chat_id: chatId,
    text: text.slice(0, 4000),
    disable_web_page_preview: true,
  };
  if (replyToMessageId) {
    payload.reply_to_message_id = replyToMessageId;
  }
  try {
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch {
    // Falha transitória de rede com Telegram não interrompe o app
  }
}

async function downloadTelegramPhoto(
  fileId: string
): Promise<{ base64: string; mimeType: string } | null> {
  const token = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  if (!token || !fileId) return null;
  try {
    const fileResp = await fetch(
      `https://api.telegram.org/bot${token}/getFile?file_id=${encodeURIComponent(fileId)}`
    );
    if (!fileResp.ok) return null;
    const fileJson = (await fileResp.json()) as { result?: { file_path?: string } };
    const filePath = fileJson.result?.file_path;
    if (!filePath || filePath.includes('..')) return null;

    const dlResp = await fetch(`https://api.telegram.org/file/bot${token}/${filePath}`);
    if (!dlResp.ok) return null;
    const mimeType = (dlResp.headers.get('content-type') || 'image/jpeg').split(';')[0].trim();
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(mimeType)) return null;
    const buf = Buffer.from(await dlResp.arrayBuffer());
    if (buf.length === 0 || buf.length > MAX_IMAGE_BYTES) return null;
    return { base64: buf.toString('base64'), mimeType };
  } catch {
    return null;
  }
}

function checkPermission(
  chatId: number,
  userId: number,
  action: 'admin' | 'landing' | 'qr' | 'chat'
): { allowed: boolean; reason?: string } {
  const admins = getAdminUserIds();
  const isEnvAdmin = admins.has(userId);
  const store = getStore();
  const group = store.groups[String(chatId)];
  const emp = store.employees[employeeKey(chatId, userId)];

  if (action === 'admin') {
    if (isEnvAdmin) return { allowed: true };
    if (group && emp && emp.isActive && emp.role === 'admin') return { allowed: true };
    if (!group && admins.size === 0) return { allowed: true };
    return { allowed: false, reason: 'Apenas administradores autorizados podem executar este comando.' };
  }

  if (!group || !group.isActive) {
    return {
      allowed: false,
      reason: 'Este grupo ainda não foi autorizado. Um administrador deve executar /autorizar primeiro.',
    };
  }

  if (action === 'landing' && !group.allowLanding) {
    return { allowed: false, reason: 'Criação de páginas (/landing) está desativada neste grupo.' };
  }
  if (action === 'qr' && !group.allowQrUpdate) {
    return { allowed: false, reason: 'Atualização de QR Code (/qr) está desativada neste grupo.' };
  }
  if (action === 'chat' && !group.allowSupportReply) {
    return { allowed: false, reason: 'Respostas de atendimento (/responder) estão desativadas neste grupo.' };
  }

  if (isEnvAdmin) return { allowed: true };
  if (!group.requireRegisteredEmployee) return { allowed: true };
  if (emp && emp.isActive) return { allowed: true };
  return {
    allowed: false,
    reason: 'Seu usuário não está autorizado neste grupo. Peça a um admin para executar /funcionario.',
  };
}

function getTargetGroupsForListing(listing?: StoredListing): StoredTelegramGroup[] {
  const store = getStore();
  if (listing?.authorizedGroupId) {
    const grp = store.groups[String(listing.authorizedGroupId)];
    if (grp && grp.isActive && grp.allowNotifications) return [grp];
  }
  const active = Object.values(store.groups).filter((g) => g.isActive && g.allowNotifications);
  if (active.length > 0) return active;

  const defaultId = getDefaultGroupId();
  if (defaultId !== null) {
    return [
      {
        chatId: defaultId,
        title: 'Grupo Padrão',
        isActive: true,
        allowLanding: true,
        allowQrUpdate: true,
        allowNotifications: true,
        allowSupportReply: true,
        requireRegisteredEmployee: true,
        notifyCooldownSeconds: 45,
        updatedAt: new Date().toISOString(),
      },
    ];
  }
  return [];
}

export async function notifyBuyerSubmissionToTelegram(params: {
  listingId: string;
  buyerName: string;
  contact: string;
  email: string;
  cpf: string;
  receivingPixKey: string;
  sessionId: string;
}): Promise<void> {
  const listing = getStore().listings[params.listingId];
  const groups = getTargetGroupsForListing(listing);
  if (!groups.length) return;

  const mention = listing?.responsibleUsername ? `@${listing.responsibleUsername}` : 'Equipe';
  const text = [
    `FORMULÁRIO RECEBIDO (${mention})`,
    '',
    `Anúncio: #${params.listingId}`,
    `Nome completo: ${sanitizePlainText(params.buyerName, 120)}`,
    `Telefone: ${sanitizePlainText(params.contact, 60)}`,
    `E-mail: ${sanitizePlainText(params.email, 120)}`,
    `CPF: ${sanitizePlainText(params.cpf, 20)}`,
    `Chave Pix de recebimento: ${sanitizePlainText(params.receivingPixKey, 100)}`,
    `Sessão: ${sanitizePlainText(params.sessionId, 40)}`,
  ].join('\n');

  for (const grp of groups) {
    await sendTelegramMessage(grp.chatId, text);
  }
}

export async function notifyActivityToTelegram(params: {
  type: 'page_view' | 'form_started' | 'form_submitted' | 'pix_copied' | 'chat_started';
  listingId: string;
  sessionId: string;
}): Promise<void> {
  // O envio completo de form_submitted já é feito por notifyBuyerSubmissionToTelegram
  if (params.type === 'form_submitted') return;

  const listing = getStore().listings[params.listingId];
  const groups = getTargetGroupsForListing(listing);
  if (!groups.length) return;

  const labels: Record<string, string> = {
    page_view: 'Novo acesso na página',
    form_started: 'Cliente iniciou o preenchimento do formulário',
    pix_copied: 'Cliente copiou o código Pix',
    chat_started: 'Cliente abriu o chat de atendimento',
  };
  const label = labels[params.type];
  if (!label) return;

  const mention = listing?.responsibleUsername ? `@${listing.responsibleUsername}` : 'Equipe';
  const now = Date.now();

  for (const grp of groups) {
    const cooldownKey = `${grp.chatId}:${params.listingId}:${params.sessionId}:${params.type}`;
    const last = notifyCooldownMap.get(cooldownKey) ?? 0;
    const cooldownMs = (grp.notifyCooldownSeconds || 45) * 1000;
    if (params.type === 'page_view' && now - last < cooldownMs) {
      continue;
    }
    notifyCooldownMap.set(cooldownKey, now);
    await sendTelegramMessage(
      grp.chatId,
      `${label} (${mention})\nAnúncio: #${params.listingId}\nSessão: ${params.sessionId}`
    );
  }
}

function getActiveBotState(chatId: number, userId: number) {
  const store = getStore();
  const key = `${chatId}:${userId}`;
  const state = store.botStates[key];
  if (!state) return null;
  if (Date.now() >= Date.parse(state.expiresAt)) {
    delete store.botStates[key];
    persistStore();
    return null;
  }
  return state;
}

function setBotState(
  chatId: number,
  userId: number,
  command: 'landing' | 'qr',
  step: string,
  payload: Record<string, unknown>
): void {
  const store = getStore();
  const key = `${chatId}:${userId}`;
  store.botStates[key] = {
    stateKey: key,
    command,
    step,
    payload,
    expiresAt: new Date(Date.now() + STATE_TTL_MS).toISOString(),
  };
  persistStore();
}

function clearBotState(chatId: number, userId: number): void {
  const store = getStore();
  delete store.botStates[`${chatId}:${userId}`];
  persistStore();
}

function extractImageFileId(message: Record<string, unknown>): string | null {
  const photos = message.photo;
  if (Array.isArray(photos) && photos.length > 0) {
    const largest = photos[photos.length - 1] as { file_id?: string };
    if (largest?.file_id) return String(largest.file_id);
  }
  const doc = message.document as { mime_type?: string; file_id?: string } | undefined;
  if (doc?.file_id && doc.mime_type && ['image/png', 'image/jpeg', 'image/webp'].includes(doc.mime_type.toLowerCase())) {
    return String(doc.file_id);
  }
  return null;
}

export async function processTelegramUpdate(
  update: Record<string, unknown>,
  broadcaster: RealtimeBroadcaster
): Promise<void> {
  const message = update.message as Record<string, unknown> | undefined;
  if (!message || typeof message !== 'object') return;

  const chat = (message.chat || {}) as { id?: number; title?: string };
  const sender = (message.from || {}) as { id?: number; username?: string; first_name?: string };
  if (!chat.id || !sender.id) return;

  const chatId = Number(chat.id);
  const chatTitle = sanitizePlainText(chat.title || 'Grupo Telegram', 140);
  const userId = Number(sender.id);
  const username = sanitizePlainText(
    sender.username || sender.first_name || `user_${userId}`,
    80
  ).replace(/^@+/, '');
  const replyToId = typeof message.message_id === 'number' ? message.message_id : undefined;
  const rawText = sanitizePlainText(typeof message.text === 'string' ? message.text : '', 1000);
  const cmd = rawText.split(/\s+/)[0]?.split('@')[0]?.toLowerCase() || '';
  const store = getStore();

  // /cancelar ou /apagar
  if (cmd === '/cancelar' || cmd === '/apagar') {
    const parts = rawText.split(/\s+/, 2);
    if (parts[1]) {
      const perm = checkPermission(chatId, userId, 'landing');
      if (!perm.allowed) {
        await sendTelegramMessage(chatId, perm.reason || 'Sem permissão.', replyToId);
        return;
      }
      const id = normalizeListingId(parts[1]);
      if (!id || !store.listings[id]) {
        await sendTelegramMessage(chatId, `Página '${parts[1]}' não encontrada ou já encerrada.`, replyToId);
        return;
      }
      const freedDomain = store.listings[id].assignedDomain || 'padrão';
      delete store.listings[id];
      persistStore();
      broadcaster.broadcastListingDeleted(id);
      await sendTelegramMessage(
        chatId,
        `PÁGINA TEMPORÁRIA ENCERRADA E APAGADA\n\nID: ${id}\nDomínio: ${freedDomain}\nA página caiu imediatamente e você já pode criar outra com /landing.`,
        replyToId
      );
      return;
    }

    const activeState = getActiveBotState(chatId, userId);
    if (activeState) {
      clearBotState(chatId, userId);
      await sendTelegramMessage(chatId, 'Operação em andamento cancelada.', replyToId);
      return;
    }

    const perm = checkPermission(chatId, userId, 'landing');
    if (!perm.allowed) {
      await sendTelegramMessage(chatId, perm.reason || 'Sem permissão.', replyToId);
      return;
    }
    cleanupExpiredListings(broadcaster.broadcastListingDeleted);
    const activePages = Object.values(store.listings).filter((p) => p.authorizedGroupId === chatId);
    if (!activePages.length) {
      await sendTelegramMessage(
        chatId,
        'Nenhuma operação em andamento ou página temporária ativa neste grupo.',
        replyToId
      );
      return;
    }
    if (activePages.length === 1) {
      const target = activePages[0];
      delete store.listings[target.id];
      persistStore();
      broadcaster.broadcastListingDeleted(target.id);
      await sendTelegramMessage(
        chatId,
        `PÁGINA TEMPORÁRIA ENCERRADA E APAGADA\n\nID: ${target.id}\nDomínio: ${target.assignedDomain || 'padrão'}\nA página caiu imediatamente e você já pode criar outra com /landing.`,
        replyToId
      );
      return;
    }
    const listLines = activePages.slice(0, 10).map((p) => `• ${p.id} — ${p.productName.slice(0, 40)}`);
    await sendTelegramMessage(
      chatId,
      `Há mais de uma página ativa neste grupo. Informe o ID:\n\n${listLines.join('\n')}\n\nEnvie: /cancelar <ID>`,
      replyToId
    );
    return;
  }

  // /autorizar
  if (cmd === '/autorizar') {
    const perm = checkPermission(chatId, userId, 'admin');
    if (!perm.allowed) {
      await sendTelegramMessage(chatId, perm.reason || 'Sem permissão.', replyToId);
      return;
    }
    store.groups[String(chatId)] = {
      chatId,
      title: chatTitle,
      isActive: true,
      allowLanding: true,
      allowQrUpdate: true,
      allowNotifications: true,
      allowSupportReply: true,
      requireRegisteredEmployee: true,
      notifyCooldownSeconds: 45,
      updatedAt: new Date().toISOString(),
    };
    store.employees[employeeKey(chatId, userId)] = {
      groupChatId: chatId,
      telegramUserId: userId,
      username,
      role: 'admin',
      isActive: true,
      createdAt: new Date().toISOString(),
    };
    persistStore();
    await sendTelegramMessage(
      chatId,
      `Grupo autorizado: ${chatTitle} (${chatId}).\nAdministrador cadastrado: @${username}.\nAgora você já pode enviar /landing para criar sua primeira página.`,
      replyToId
    );
    return;
  }

  // /funcionario
  if (cmd === '/funcionario') {
    const perm = checkPermission(chatId, userId, 'admin');
    if (!perm.allowed) {
      await sendTelegramMessage(chatId, perm.reason || 'Sem permissão.', replyToId);
      return;
    }
    const replyFrom = (message.reply_to_message as { from?: { id?: number; username?: string; first_name?: string } } | undefined)?.from;
    let targetId: number;
    let targetUsername: string;
    if (replyFrom?.id) {
      targetId = Number(replyFrom.id);
      targetUsername = sanitizePlainText(replyFrom.username || replyFrom.first_name || `user_${targetId}`, 80).replace(/^@+/, '');
    } else {
      const parts = rawText.split(/\s+/);
      if (parts.length < 3 || !/^-?\d+$/.test(parts[1])) {
        await sendTelegramMessage(
          chatId,
          'Responda à mensagem do funcionário com /funcionario ou envie: /funcionario <id> <@username>',
          replyToId
        );
        return;
      }
      targetId = Number(parts[1]);
      targetUsername = sanitizePlainText(parts[2], 80).replace(/^@+/, '');
    }
    store.employees[employeeKey(chatId, targetId)] = {
      groupChatId: chatId,
      telegramUserId: targetId,
      username: targetUsername,
      role: 'operator',
      isActive: true,
      createdAt: new Date().toISOString(),
    };
    persistStore();
    await sendTelegramMessage(
      chatId,
      `Funcionário @${targetUsername} (ID ${targetId}) autorizado neste grupo.`,
      replyToId
    );
    return;
  }

  // /permissoes
  if (cmd === '/permissoes') {
    const perm = checkPermission(chatId, userId, 'admin');
    if (!perm.allowed) {
      await sendTelegramMessage(chatId, perm.reason || 'Sem permissão.', replyToId);
      return;
    }
    const grp = store.groups[String(chatId)];
    if (!grp) {
      await sendTelegramMessage(chatId, 'Execute /autorizar primeiro neste grupo.', replyToId);
      return;
    }
    const parts = rawText.split(/\s+/);
    if (parts.length === 3 && (parts[2].toLowerCase() === 'on' || parts[2].toLowerCase() === 'off')) {
      const val = parts[2].toLowerCase() === 'on';
      const flag = parts[1].toLowerCase();
      if (flag === 'landing') grp.allowLanding = val;
      if (flag === 'qr') grp.allowQrUpdate = val;
      if (flag === 'notificacoes') grp.allowNotifications = val;
      if (flag === 'chat') grp.allowSupportReply = val;
      grp.updatedAt = new Date().toISOString();
      persistStore();
    }
    await sendTelegramMessage(
      chatId,
      `Permissões de ${grp.title}:\n• landing: ${grp.allowLanding ? 'on' : 'off'}\n• qr: ${grp.allowQrUpdate ? 'on' : 'off'}\n• notificacoes: ${grp.allowNotifications ? 'on' : 'off'}\n• chat: ${grp.allowSupportReply ? 'on' : 'off'}\n\nAlterar: /permissoes <landing|qr|notificacoes|chat> <on|off>`,
      replyToId
    );
    return;
  }

  // /paginas
  if (cmd === '/paginas') {
    const perm = checkPermission(chatId, userId, 'landing');
    if (!perm.allowed) {
      await sendTelegramMessage(chatId, perm.reason || 'Sem permissão.', replyToId);
      return;
    }
    cleanupExpiredListings(broadcaster.broadcastListingDeleted);
    const active = Object.values(store.listings).filter((p) => p.authorizedGroupId === chatId);
    if (!active.length) {
      await sendTelegramMessage(chatId, 'Nenhuma página temporária ativa no momento.', replyToId);
      return;
    }
    const lines = active.slice(0, 15).map(
      (p) => `• ${p.id} | ${p.assignedDomain || 'padrão'}/pag?id=${p.id} | ${p.productName.slice(0, 35)}`
    );
    await sendTelegramMessage(
      chatId,
      `PÁGINAS TEMPORÁRIAS ATIVAS\n\n${lines.join('\n')}\n\nPara derrubar e apagar: /cancelar <ID>`,
      replyToId
    );
    return;
  }

  // /dominios
  if (cmd === '/dominios') {
    const perm = checkPermission(chatId, userId, 'landing');
    if (!perm.allowed) {
      await sendTelegramMessage(chatId, perm.reason || 'Sem permissão.', replyToId);
      return;
    }
    cleanupExpiredListings(broadcaster.broadcastListingDeleted);
    const domains = getConfiguredPageDomains();
    const lines = domains.map((d) => {
      const usedBy = Object.values(store.listings).find(
        (item) => item.assignedDomain?.toLowerCase() === d.toLowerCase()
      );
      return `• ${d} — ${usedBy ? `EM USO (${usedBy.id})` : 'LIVRE'}`;
    });
    await sendTelegramMessage(chatId, `STATUS DOS DOMÍNIOS\n\n${lines.join('\n')}`, replyToId);
    return;
  }

  // /responder
  if (cmd === '/responder') {
    const perm = checkPermission(chatId, userId, 'chat');
    if (!perm.allowed) {
      await sendTelegramMessage(chatId, perm.reason || 'Sem permissão.', replyToId);
      return;
    }
    const match = rawText.match(/^\/responder(?:@\w+)?\s+(\S+)\s+([\s\S]+)$/i);
    if (!match) {
      await sendTelegramMessage(chatId, 'Uso: /responder <ID_DA_SESSAO> <mensagem>', replyToId);
      return;
    }
    const session = store.chatSessions[match[1].trim()];
    if (!session) {
      await sendTelegramMessage(chatId, 'Sessão de chat não encontrada.', replyToId);
      return;
    }
    if (session.status !== 'active') {
      await sendTelegramMessage(chatId, 'Esta sessão de chat já foi encerrada.', replyToId);
      return;
    }
    const msg = {
      id: `MSG-${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
      sessionId: session.id,
      sender: 'agent' as const,
      text: sanitizePlainText(match[2], 500),
      timestamp: new Date().toISOString(),
    };
    session.messages.push(msg);
    session.lastActivityAt = msg.timestamp;
    session.expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    persistStore();
    broadcaster.broadcastChatEvent(session.id, { event: 'message:created', message: msg });
    await sendTelegramMessage(chatId, `Resposta enviada para a sessão ${session.id}.`, replyToId);
    return;
  }

  // /help ou /start
  if (cmd === '/help' || cmd === '/start') {
    await sendTelegramMessage(
      chatId,
      [
        'Comandos disponíveis:',
        '/autorizar — Autorizar este grupo',
        '/landing — Criar nova página temporária (/pag?id=...)',
        '/fotos <ID> — Trocar/enviar fotos reais de uma página',
        '/qr — Atualizar QR Code e Pix de uma página',
        '/paginas — Listar páginas temporárias ativas',
        '/dominios — Ver domínios configurados',
        '/cancelar <ID> — Derrubar e apagar página temporária',
        '/responder <SES-ID> <texto> — Responder atendimento ao vivo',
        '/funcionario — Autorizar funcionário neste grupo',
        '/permissoes — Ver/alterar permissões do grupo',
      ].join('\n'),
      replyToId
    );
    return;
  }

  // /landing
  if (cmd === '/landing') {
    const perm = checkPermission(chatId, userId, 'landing');
    if (!perm.allowed) {
      await sendTelegramMessage(chatId, perm.reason || 'Sem permissão.', replyToId);
      return;
    }
    try {
      const picked = pickAvailableDomain(broadcaster);
      setBotState(chatId, userId, 'landing', 'awaiting_link', {});
      const note = picked.usesMultiDomain
        ? `Domínio reservado: ${picked.domain}\n\n`
        : `Domínio da página: ${picked.domain} (novo ID único será gerado)\n\n`;
      await sendTelegramMessage(
        chatId,
        `${note}Pergunta 1/3:\nEnvie o link do anúncio original (com as fotos, descrição e valor).`,
        replyToId
      );
    } catch (err) {
      await sendTelegramMessage(chatId, err instanceof Error ? err.message : 'Erro ao reservar domínio.', replyToId);
    }
    return;
  }

  // /fotos <ID> — atualizar fotos de uma página existente diretamente pelo Telegram
  if (cmd === '/fotos') {
    const perm = checkPermission(chatId, userId, 'landing');
    if (!perm.allowed) {
      await sendTelegramMessage(chatId, perm.reason || 'Sem permissão.', replyToId);
      return;
    }
    const parts = rawText.split(/\s+/, 2);
    const id = parts[1] ? normalizeListingId(parts[1]) : null;
    if (!id || !store.listings[id]) {
      await sendTelegramMessage(chatId, 'Uso: /fotos <ID_DA_PAGINA> (ex.: /fotos K8M2P9X4Q)', replyToId);
      return;
    }
    setBotState(chatId, userId, 'landing', 'awaiting_replace_photos', {
      listingId: id,
      uploadedPhotos: [],
    });
    await sendTelegramMessage(
      chatId,
      `Envie de 1 a 4 fotos reais do produto para a página ${id}.\nQuando terminar de enviar, digite ok.`,
      replyToId
    );
    return;
  }

  // /qr
  if (cmd === '/qr') {
    const perm = checkPermission(chatId, userId, 'qr');
    if (!perm.allowed) {
      await sendTelegramMessage(chatId, perm.reason || 'Sem permissão.', replyToId);
      return;
    }
    setBotState(chatId, userId, 'qr', 'awaiting_listing_id', {});
    await sendTelegramMessage(
      chatId,
      'Qual página deseja atualizar? Informe o ID (ex.: K8M2P9X4Q).',
      replyToId
    );
    return;
  }

  // Continuação do fluxo ativo (/landing ou /qr)
  const state = getActiveBotState(chatId, userId);
  if (!state) return;

  if (state.command === 'landing') {
    if (state.step === 'awaiting_link') {
      if (!rawText) {
        await sendTelegramMessage(chatId, 'Envie o link HTTP/HTTPS do anúncio original.', replyToId);
        return;
      }
      try {
        const extracted = await extractListingFromUrl(rawText);
        if (extracted.photos.length === 0) {
          setBotState(chatId, userId, 'landing', 'awaiting_photos', {
            ...extracted,
            uploadedPhotos: [],
          });
          await sendTelegramMessage(
            chatId,
            [
              'Link validado!',
              `Produto: ${extracted.productName}`,
              `Valor detectado: ${formatBRL(extracted.priceCents)}`,
              '',
              'Este site bloqueou a leitura automática das fotos.',
              'Envie agora de 1 a 4 fotos do anúncio aqui no grupo (ou envie pular).',
            ].join('\n'),
            replyToId
          );
          return;
        }
        setBotState(chatId, userId, 'landing', 'awaiting_buyer', extracted);
        await sendTelegramMessage(
          chatId,
          `Link validado!\nProduto: ${extracted.productName}\nValor detectado: ${formatBRL(extracted.priceCents)}\nFotos capturadas do anúncio: ${extracted.photos.length}\n\nPergunta 2/3:\nQual é o nome do comprador para exibir no pedido? (ou envie pular)`,
          replyToId
        );
      } catch (err) {
        await sendTelegramMessage(
          chatId,
          `Link inválido: ${err instanceof Error ? err.message : 'erro desconhecido'}\nEnvie novamente ou digite /cancelar.`,
          replyToId
        );
      }
      return;
    }

    if (state.step === 'awaiting_photos') {
      const nextPayload = { ...state.payload };
      const uploaded = Array.isArray(nextPayload.uploadedPhotos)
        ? [...(nextPayload.uploadedPhotos as Array<{ base64: string; mimeType: string }>)]
        : [];
      const fileId = extractImageFileId(message);
      if (fileId) {
        if (uploaded.length >= 4) {
          await sendTelegramMessage(
            chatId,
            'Limite de 4 fotos atingido. Digite ok para continuar.',
            replyToId
          );
          return;
        }
        const downloaded = await downloadTelegramPhoto(fileId);
        if (!downloaded) {
          await sendTelegramMessage(
            chatId,
            'Imagem inválida ou maior que 2 MB. Envie outra foto ou digite pular.',
            replyToId
          );
          return;
        }
        uploaded.push(downloaded);
        nextPayload.uploadedPhotos = uploaded;
        setBotState(chatId, userId, 'landing', 'awaiting_photos', nextPayload);
        await sendTelegramMessage(
          chatId,
          `Foto ${uploaded.length}/4 recebida! Envie mais fotos ou digite ok para continuar.`,
          replyToId
        );
        return;
      }

      const lower = rawText.toLowerCase();
      if (['ok', 'pronto', 'continuar', 'pular', '-'].includes(lower)) {
        setBotState(chatId, userId, 'landing', 'awaiting_buyer', nextPayload);
        await sendTelegramMessage(
          chatId,
          `Fotos salvas: ${uploaded.length}\n\nPergunta 2/3:\nQual é o nome do comprador para exibir no pedido? (ou envie pular)`,
          replyToId
        );
        return;
      }

      await sendTelegramMessage(
        chatId,
        'Envie uma foto do produto, digite ok para avançar com as fotos enviadas, ou digite pular.',
        replyToId
      );
      return;
    }

    if (state.step === 'awaiting_replace_photos') {
      const listingId = String(state.payload.listingId || '');
      const listing = store.listings[listingId];
      if (!listing) {
        clearBotState(chatId, userId);
        await sendTelegramMessage(chatId, 'Esta página não existe mais.', replyToId);
        return;
      }
      const nextPayload = { ...state.payload };
      const uploaded = Array.isArray(nextPayload.uploadedPhotos)
        ? [...(nextPayload.uploadedPhotos as Array<{ base64: string; mimeType: string }>)]
        : [];
      const fileId = extractImageFileId(message);
      if (fileId) {
        if (uploaded.length >= 4) {
          await sendTelegramMessage(chatId, 'Limite de 4 fotos atingido. Digite ok para salvar.', replyToId);
          return;
        }
        const downloaded = await downloadTelegramPhoto(fileId);
        if (!downloaded) {
          await sendTelegramMessage(chatId, 'Imagem inválida ou acima de 2 MB.', replyToId);
          return;
        }
        uploaded.push(downloaded);
        nextPayload.uploadedPhotos = uploaded;
        setBotState(chatId, userId, 'landing', 'awaiting_replace_photos', nextPayload);
        await sendTelegramMessage(
          chatId,
          `Foto ${uploaded.length}/4 recebida! Envie mais ou digite ok para atualizar a página.`,
          replyToId
        );
        return;
      }
      if (['ok', 'pronto', 'salvar'].includes(rawText.toLowerCase()) && uploaded.length > 0) {
        const photoBinaries: Record<string, { base64: string; mimeType: string }> = {};
        const aspect = uploaded.length >= 2 ? 'aspect-square' : 'aspect-[4/3]';
        const nextPhotos: StoredListingPhoto[] = uploaded.map((item, idx) => {
          const photoId = idx + 1;
          photoBinaries[String(photoId)] = item;
          return {
            id: photoId,
            label: `${listing.productName.slice(0, 60)} - Foto ${photoId}`,
            src: `/api/v1/listings/${encodeURIComponent(listing.id)}/photos/${photoId}?v=${Date.now()}`,
            aspectClass: aspect,
          };
        });
        listing.photoBinaries = photoBinaries;
        listing.photos = nextPhotos;
        listing.updatedAt = new Date().toISOString();
        persistStore();
        clearBotState(chatId, userId);
        broadcaster.broadcastListingUpdated(listing.id, toPublicListingResponse(listing));
        await sendTelegramMessage(
          chatId,
          `FOTOS ATUALIZADAS COM SUCESSO (${nextPhotos.length})\nPágina: ${listing.id}`,
          replyToId
        );
        return;
      }
      await sendTelegramMessage(chatId, 'Envie as fotos do produto e depois digite ok.', replyToId);
      return;
    }

    if (state.step === 'awaiting_buyer') {
      const nextPayload = { ...state.payload };
      const cleanedBuyer = sanitizePlainText(rawText, 120);
      nextPayload.buyerName =
        !cleanedBuyer || ['pular', 'padrao', 'padrão', '-'].includes(cleanedBuyer.toLowerCase())
          ? 'Informe os dados do comprador'
          : cleanedBuyer;
      setBotState(chatId, userId, 'landing', 'awaiting_pix', nextPayload);
      await sendTelegramMessage(
        chatId,
        'Pergunta 3/3:\nQual é o código Pix copia e cola? (Ele será convertido automaticamente em QR Code na página.)',
        replyToId
      );
      return;
    }

    if (state.step === 'awaiting_pix') {
      let pixCode: string;
      try {
        pixCode = validatePixCopiaECola(rawText);
      } catch (err) {
        await sendTelegramMessage(
          chatId,
          `${err instanceof Error ? err.message : 'Código Pix inválido.'}\nEnvie novamente ou digite /cancelar.`,
          replyToId
        );
        return;
      }

      let picked: { domain: string; usesMultiDomain: boolean };
      try {
        picked = pickAvailableDomain(broadcaster);
      } catch (err) {
        clearBotState(chatId, userId);
        await sendTelegramMessage(chatId, err instanceof Error ? err.message : 'Erro ao publicar.', replyToId);
        return;
      }

      const emv = parsePixEmvSummary(pixCode);
      const id = generateUniqueListingId();
      const finalPrice = emv.amountCents || Number(state.payload.priceCents || 10000);
      const qrBase64 = await generateQrPngBase64(pixCode);
      const now = new Date().toISOString();
      const ttlHours = getConfiguredTtlHours();
      const expiresAt =
        ttlHours > 0 ? new Date(Date.now() + ttlHours * 3600_000).toISOString() : undefined;

      const productName = String(state.payload.productName || 'Produto Anunciado');
      const uploadedPhotos = Array.isArray(state.payload.uploadedPhotos)
        ? (state.payload.uploadedPhotos as Array<{ base64: string; mimeType: string }>)
        : [];
      let photoBinaries: Record<string, { base64: string; mimeType: string }> | undefined;
      let finalPhotos: StoredListingPhoto[] = (state.payload.photos as StoredListingPhoto[]) || [];

      if (uploadedPhotos.length > 0) {
        photoBinaries = {};
        const aspect = uploadedPhotos.length >= 2 ? 'aspect-square' : 'aspect-[4/3]';
        finalPhotos = uploadedPhotos.map((item, idx) => {
          const photoId = idx + 1;
          photoBinaries![String(photoId)] = item;
          return {
            id: photoId,
            label: `${productName.slice(0, 60)} - Foto ${photoId}`,
            src: `/api/v1/listings/${encodeURIComponent(id)}/photos/${photoId}`,
            aspectClass: aspect,
          };
        });
      }

      const created: StoredListing = {
        id,
        orderCode: id,
        originalUrl: String(state.payload.originalUrl || ''),
        productName,
        description: String(state.payload.description || 'Anúncio criado via Telegram.'),
        buyerName: String(state.payload.buyerName || 'Informe os dados do comprador'),
        originalPriceCents: finalPrice,
        discountPercent: 0,
        finalPriceCents: finalPrice,
        photos: finalPhotos,
        photoBinaries,
        statusBadgeText: 'AGUARDANDO PAGAMENTO PIX',
        confirmationTitle: 'Conferência do pedido',
        confirmationText:
          'Preencha seus dados para liberar o QR Code Pix. O pagamento somente será confirmado após validação real pelo meio utilizado.',
        bannerLines: [
          'O PAGAMENTO SOMENTE SERÁ CONFIRMADO APÓS',
          'VALIDAÇÃO REAL PELO MEIO DE PAGAMENTO UTILIZADO',
        ],
        primaryCtaText: 'Estamos preparando seu pedido',
        paymentConfirmed: false,
        pixRecipientName: emv.recipientName || 'Destinatário Pix',
        pixInstitution: 'Pix',
        pixKey: 'Chave vinculada ao QR Code',
        pixPayload: pixCode,
        qrImageBase64: qrBase64,
        qrImageMimeType: 'image/png',
        qrVersion: 1,
        responsibleTelegramId: userId,
        responsibleUsername: username,
        authorizedGroupId: chatId,
        assignedDomain: picked.domain,
        expiresAt,
        createdAt: now,
        updatedAt: now,
      };
      store.listings[id] = created;
      persistStore();
      clearBotState(chatId, userId);

      const pageUrl = `${picked.domain}/pag?id=${created.id}`;
      await sendTelegramMessage(
        chatId,
        [
          'PÁGINA TEMPORÁRIA CRIADA COM SUCESSO',
          '',
          `ID da página: ${created.id}`,
          `Produto: ${created.productName}`,
          `Fotos na página: ${created.photos.length}`,
          `Valor: ${formatBRL(created.finalPriceCents)}`,
          `Destinatário Pix: ${created.pixRecipientName}`,
          `Responsável: @${username}`,
          `Link da página: ${pageUrl}`,
          '',
          `Trocar fotos: /fotos ${created.id}`,
          `Derrubar e apagar: /cancelar ${created.id}`,
        ].join('\n'),
        replyToId
      );
      return;
    }
  }

  if (state.command === 'qr') {
    if (state.step === 'awaiting_listing_id') {
      const id = normalizeListingId(rawText);
      if (!id || !store.listings[id]) {
        await sendTelegramMessage(
          chatId,
          'Página não encontrada. Informe um ID válido ou digite /cancelar.',
          replyToId
        );
        return;
      }
      setBotState(chatId, userId, 'qr', 'awaiting_code_or_qr', { listingId: id });
      await sendTelegramMessage(
        chatId,
        `Página ${id} localizada (${store.listings[id].productName}).\n\nEnvie o novo código Pix copia e cola (ou uma imagem do QR Code).`,
        replyToId
      );
      return;
    }

    if (state.step === 'awaiting_code_or_qr') {
      const fileId = extractImageFileId(message);
      if (fileId) {
        const downloaded = await downloadTelegramPhoto(fileId);
        if (!downloaded) {
          await sendTelegramMessage(
            chatId,
            'Imagem inválida ou maior que 2 MB. Envie o código Pix copia e cola ou outra imagem.',
            replyToId
          );
          return;
        }
        setBotState(chatId, userId, 'qr', 'awaiting_pix', {
          ...state.payload,
          qrImageBase64: downloaded.base64,
          qrImageMimeType: downloaded.mimeType,
        });
        await sendTelegramMessage(
          chatId,
          'Nova imagem de QR Code recebida! Agora envie o código Pix copia e cola correspondente.',
          replyToId
        );
        return;
      }

      let pixCode: string;
      try {
        pixCode = validatePixCopiaECola(rawText);
      } catch (err) {
        await sendTelegramMessage(
          chatId,
          `${err instanceof Error ? err.message : 'Código Pix inválido.'}\nEnvie novamente ou digite /cancelar.`,
          replyToId
        );
        return;
      }

      const id = String(state.payload.listingId);
      const listing = store.listings[id];
      if (!listing) {
        clearBotState(chatId, userId);
        await sendTelegramMessage(chatId, 'Esta página já foi removida.', replyToId);
        return;
      }
      const emv = parsePixEmvSummary(pixCode);
      listing.pixPayload = pixCode;
      listing.qrImageBase64 = await generateQrPngBase64(pixCode);
      listing.qrImageMimeType = 'image/png';
      if (emv.recipientName) listing.pixRecipientName = emv.recipientName;
      if (emv.amountCents) listing.finalPriceCents = emv.amountCents;
      listing.qrVersion += 1;
      listing.updatedAt = new Date().toISOString();
      persistStore();
      clearBotState(chatId, userId);

      broadcaster.broadcastListingUpdated(id, toPublicListingResponse(listing));
      const base = (listing.assignedDomain || getConfiguredPageDomains()[0]).replace(/\/+$/, '');
      await sendTelegramMessage(
        chatId,
        `QR CODE ATUALIZADO COM SUCESSO\n\nID: ${listing.id}\nVersão: v${listing.qrVersion}\nLink mantido: ${base}/pag?id=${listing.id}`,
        replyToId
      );
      return;
    }

    if (state.step === 'awaiting_pix') {
      let pixCode: string;
      try {
        pixCode = validatePixCopiaECola(rawText);
      } catch (err) {
        await sendTelegramMessage(
          chatId,
          `${err instanceof Error ? err.message : 'Código Pix inválido.'}\nEnvie novamente ou digite /cancelar.`,
          replyToId
        );
        return;
      }
      const id = String(state.payload.listingId);
      const listing = store.listings[id];
      if (!listing) {
        clearBotState(chatId, userId);
        await sendTelegramMessage(chatId, 'Esta página já foi removida.', replyToId);
        return;
      }
      const emv = parsePixEmvSummary(pixCode);
      listing.pixPayload = pixCode;
      listing.qrImageBase64 = String(state.payload.qrImageBase64);
      listing.qrImageMimeType = String(state.payload.qrImageMimeType || 'image/png');
      if (emv.recipientName) listing.pixRecipientName = emv.recipientName;
      if (emv.amountCents) listing.finalPriceCents = emv.amountCents;
      listing.qrVersion += 1;
      listing.updatedAt = new Date().toISOString();
      persistStore();
      clearBotState(chatId, userId);

      broadcaster.broadcastListingUpdated(id, toPublicListingResponse(listing));
      const base = (listing.assignedDomain || getConfiguredPageDomains()[0]).replace(/\/+$/, '');
      await sendTelegramMessage(
        chatId,
        `QR CODE ATUALIZADO COM SUCESSO\n\nID: ${listing.id}\nVersão: v${listing.qrVersion}\nLink mantido: ${base}/pag?id=${listing.id}`,
        replyToId
      );
    }
  }
}

export function startTelegramPollingLoop(broadcaster: RealtimeBroadcaster): () => void {
  const token = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  if (!token) {
    return () => {};
  }

  let stopped = false;
  let offset = 0;

  const loop = async () => {
    // Garante que webhook antigo não bloqueie getUpdates durante testes
    try {
      await fetch(`https://api.telegram.org/bot${token}/deleteWebhook`, { method: 'POST' });
    } catch {
      // Ignora erro inicial de rede
    }

    while (!stopped) {
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 32000);
        try {
          const resp = await fetch(
            `https://api.telegram.org/bot${token}/getUpdates?offset=${offset}&timeout=20`,
            { signal: controller.signal }
          );
          if (!resp.ok) {
            await new Promise((r) => setTimeout(r, 4000));
            continue;
          }
          const data = (await resp.json()) as {
            ok?: boolean;
            result?: Array<{ update_id: number } & Record<string, unknown>>;
          };
          if (Array.isArray(data.result)) {
            for (const update of data.result) {
              offset = Number(update.update_id) + 1;
              await processTelegramUpdate(update, broadcaster);
            }
          }
        } finally {
          clearTimeout(timeout);
        }
      } catch {
        if (!stopped) {
          await new Promise((r) => setTimeout(r, 3000));
        }
      }
    }
  };

  void loop();
  return () => {
    stopped = true;
  };
}
