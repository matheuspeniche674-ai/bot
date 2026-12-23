/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express, { Request, Response, NextFunction } from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import {
  cleanupExpiredBotStates,
  cleanupExpiredChatSessions,
  cleanupExpiredListings,
  getStore,
  persistStore,
  StoredChatMessage,
  StoredChatSession,
  toPublicListingResponse,
} from './server/store.ts';
import {
  getConfiguredPageDomains,
  isTelegramConfigured,
  normalizeListingId,
  notifyActivityToTelegram,
  notifyBuyerSubmissionToTelegram,
  processTelegramUpdate,
  RealtimeBroadcaster,
  sanitizePlainText,
  startTelegramPollingLoop,
  timingSafeEqualStr,
} from './server/telegramBot.ts';

const PORT = Number(process.env.PORT || 3000);
const isProduction = process.env.NODE_ENV === 'production';
const BACKEND_ASSETS_DIR = path.resolve(process.cwd(), 'backend', 'assets');
const ALLOWED_LOCAL_LOGO_EXTS: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};
const DATA_URI_LOGO_RE = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/i;
const CHAT_TTL_MS = 10 * 60 * 1000;

function maskContact(raw: string): string {
  const clean = raw.trim();
  if (clean.includes('@')) {
    const [user, domain] = clean.split('@');
    return `${(user || '').slice(0, 2)}***@${domain || ''}`;
  }
  const digits = clean.replace(/\D/g, '');
  if (digits.length >= 8) {
    return `(${digits.slice(0, 2)}) *****-${digits.slice(-4)}`;
  }
  return '***';
}

function maskCpf(raw: string): string {
  const digits = raw.replace(/\D/g, '');
  if (digits.length === 11) {
    return `***.***.***-${digits.slice(-2)}`;
  }
  return '***.***.***-**';
}

function maskPixKey(raw: string): string {
  const clean = raw.trim();
  if (!clean) return '***';
  if (clean.includes('@')) return maskContact(clean);
  if (clean.length <= 6) return `${clean.slice(0, 2)}***`;
  return `${clean.slice(0, 3)}***${clean.slice(-3)}`;
}

function resolveLocalLogoFile(rawName: string): { filePath: string; mime: string } | null {
  if (!fs.existsSync(BACKEND_ASSETS_DIR)) {
    return null;
  }
  const candidates = rawName.trim()
    ? [path.basename(rawName.trim())]
    : ['logo.png', 'logo.jpg', 'logo.jpeg', 'logo.webp'];

  for (const name of candidates) {
    const ext = path.extname(name).toLowerCase();
    const mime = ALLOWED_LOCAL_LOGO_EXTS[ext];
    if (!mime) continue;
    const resolved = path.resolve(BACKEND_ASSETS_DIR, name);
    if (!resolved.startsWith(BACKEND_ASSETS_DIR + path.sep)) continue;
    if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
      return { filePath: resolved, mime };
    }
  }
  return null;
}

function validateSafeExternalUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:') return trimmed;
    if (
      parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
    ) {
      return trimmed;
    }
  } catch {
    return '';
  }
  return '';
}

function requireIntegrationKey(req: Request, res: Response, next: NextFunction): void {
  const expected = (process.env.API_INTEGRATION_KEY || '').trim();
  const provided = req.header('X-Integration-Key') || '';
  if (!expected || !timingSafeEqualStr(provided, expected)) {
    res.status(401).json({ detail: 'Chave de integração ausente ou inválida.' });
    return;
  }
  next();
}

function createBroadcaster() {
  const listingSockets = new Map<string, Set<WebSocket>>();
  const chatSockets = new Map<string, Set<WebSocket>>();
  const agentSockets = new Set<WebSocket>();

  const sendToSet = (bucket: Set<WebSocket> | undefined, payload: unknown) => {
    if (!bucket) return;
    const text = JSON.stringify(payload);
    for (const ws of bucket) {
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(text);
        } catch {
          bucket.delete(ws);
        }
      }
    }
  };

  const broadcaster: RealtimeBroadcaster & {
    addListingSocket: (id: string, ws: WebSocket) => void;
    addChatSocket: (sessionId: string, ws: WebSocket) => void;
    addAgentSocket: (ws: WebSocket) => void;
  } = {
    addListingSocket(id, ws) {
      let bucket = listingSockets.get(id);
      if (!bucket) {
        bucket = new Set();
        listingSockets.set(id, bucket);
      }
      bucket.add(ws);
      ws.on('close', () => {
        bucket?.delete(ws);
        if (bucket && bucket.size === 0) listingSockets.delete(id);
      });
    },
    addChatSocket(sessionId, ws) {
      let bucket = chatSockets.get(sessionId);
      if (!bucket) {
        bucket = new Set();
        chatSockets.set(sessionId, bucket);
      }
      bucket.add(ws);
      ws.on('close', () => {
        bucket?.delete(ws);
        if (bucket && bucket.size === 0) chatSockets.delete(sessionId);
      });
    },
    addAgentSocket(ws) {
      agentSockets.add(ws);
      ws.on('close', () => agentSockets.delete(ws));
    },
    broadcastListingUpdated(listingId, listingPayload) {
      sendToSet(listingSockets.get(listingId), {
        event: 'listing:updated',
        listing: listingPayload,
      });
    },
    broadcastListingDeleted(listingId) {
      sendToSet(listingSockets.get(listingId), {
        event: 'listing:deleted',
        listingId,
      });
    },
    broadcastChatEvent(sessionId, event) {
      sendToSet(chatSockets.get(sessionId), event);
      sendToSet(agentSockets, event);
    },
  };

  return broadcaster;
}

async function startServer() {
  const app = express();
  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true });
  const broadcaster = createBroadcaster();

  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));

  // WebSocket upgrade handler para páginas ao vivo e atendimento
  server.on('upgrade', (request, socket, head) => {
    const reqUrl = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`);
    const pathname = reqUrl.pathname;

    const listingMatch = pathname.match(/^\/ws\/listings\/([A-Za-z0-9-]+)$/);
    if (listingMatch) {
      const listingId = normalizeListingId(listingMatch[1]);
      if (!listingId) {
        socket.destroy();
        return;
      }
      wss.handleUpgrade(request, socket, head, (ws) => {
        broadcaster.addListingSocket(listingId, ws);
      });
      return;
    }

    const chatMatch = pathname.match(/^\/ws\/chat\/([A-Za-z0-9-]+)$/);
    if (chatMatch) {
      const sessionId = sanitizePlainText(chatMatch[1], 40);
      const token = reqUrl.searchParams.get('token') || '';
      const session = getStore().chatSessions[sessionId];
      if (!session || !timingSafeEqualStr(token, session.sessionToken)) {
        socket.destroy();
        return;
      }
      wss.handleUpgrade(request, socket, head, (ws) => {
        broadcaster.addChatSocket(sessionId, ws);
        ws.send(JSON.stringify({ event: 'session:synced', session }));
      });
      return;
    }

    if (pathname === '/ws/agent') {
      const key = reqUrl.searchParams.get('key') || '';
      const expected = (process.env.API_INTEGRATION_KEY || '').trim();
      if (!expected || !timingSafeEqualStr(key, expected)) {
        socket.destroy();
        return;
      }
      wss.handleUpgrade(request, socket, head, (ws) => {
        broadcaster.addAgentSocket(ws);
      });
      return;
    }

    // Deixa outras rotas (ex.: Vite HMR) passarem sem erro se não forem /ws/*
    if (pathname.startsWith('/ws/')) {
      socket.destroy();
    }
  });

  // Rotas de sistema
  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', runtime: 'node' });
  });

  app.get('/api/v1/branding', (_req, res) => {
    const rawLogo = (process.env.BRAND_LOGO_URL || '').trim();
    let logoUrl = '';
    if (resolveLocalLogoFile(rawLogo)) {
      logoUrl = '/api/v1/branding/logo';
    } else if (rawLogo) {
      logoUrl = DATA_URI_LOGO_RE.test(rawLogo) ? rawLogo : validateSafeExternalUrl(rawLogo);
    }
    const rawAnnounce = (process.env.ANNOUNCE_BUTTON_URL || '').trim();
    res.json({
      logoUrl,
      logoAlt: sanitizePlainText(process.env.BRAND_LOGO_ALT || 'Logo', 80) || 'Logo',
      announceButtonUrl: rawAnnounce ? validateSafeExternalUrl(rawAnnounce) : '',
    });
  });

  app.get('/api/v1/branding/logo', (_req, res) => {
    const resolved = resolveLocalLogoFile(process.env.BRAND_LOGO_URL || '');
    if (!resolved) {
      res.status(404).json({ detail: 'Logo local não configurada.' });
      return;
    }
    res.setHeader('Content-Type', resolved.mime);
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.send(fs.readFileSync(resolved.filePath));
  });

  // Webhook opcional do Telegram
  app.post('/api/v1/telegram/webhook', async (req, res) => {
    const secret = req.header('X-Telegram-Bot-Api-Secret-Token') || '';
    const expected = (process.env.TELEGRAM_WEBHOOK_SECRET || '').trim();
    if (!expected || !timingSafeEqualStr(secret, expected)) {
      res.status(401).json({ detail: 'Secret token do webhook inválido.' });
      return;
    }
    if (req.body && typeof req.body === 'object') {
      await processTelegramUpdate(req.body as Record<string, unknown>, broadcaster);
    }
    res.json({ ok: true });
  });

  // Listagens temporárias
  app.get('/api/v1/listings/by-domain', (req, res) => {
    cleanupExpiredListings(broadcaster.broadcastListingDeleted);
    const rawDomain = typeof req.query.domain === 'string' ? req.query.domain.trim() : '';
    let targetHost = '';
    try {
      const parsed = new URL(rawDomain.includes('://') ? rawDomain : `https://${rawDomain}`);
      targetHost = parsed.hostname.toLowerCase();
    } catch {
      res.status(422).json({ detail: 'Domínio inválido.' });
      return;
    }
    const items = Object.values(getStore().listings).sort(
      (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
    );
    const found = items.find((item) => {
      if (!item.assignedDomain) return false;
      try {
        return new URL(item.assignedDomain).hostname.toLowerCase() === targetHost;
      } catch {
        return false;
      }
    });
    if (!found) {
      res.status(404).json({ detail: 'Nenhuma página temporária ativa para este domínio.' });
      return;
    }
    res.json(toPublicListingResponse(found));
  });

  app.get('/api/v1/listings/:listingId/photos/:photoId', (req, res) => {
    const id = normalizeListingId(req.params.listingId);
    const photoId = String(req.params.photoId || '').replace(/\D/g, '');
    if (!id || !photoId) {
      res.status(422).json({ detail: 'Identificador inválido.' });
      return;
    }
    const item = getStore().listings[id];
    const binary = item?.photoBinaries?.[photoId];
    if (!binary?.base64) {
      res.status(404).json({ detail: 'Foto não encontrada.' });
      return;
    }
    res.setHeader('Content-Type', binary.mimeType || 'image/jpeg');
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.send(Buffer.from(binary.base64, 'base64'));
  });

  app.get('/api/v1/listings/:listingId/qr-image', (req, res) => {
    const id = normalizeListingId(req.params.listingId);
    if (!id) {
      res.status(422).json({ detail: 'Identificador inválido.' });
      return;
    }
    const item = getStore().listings[id];
    if (!item || !item.qrImageBase64) {
      res.status(404).json({ detail: 'QR Code não encontrado.' });
      return;
    }
    res.setHeader('Content-Type', item.qrImageMimeType || 'image/png');
    res.setHeader('Cache-Control', 'no-store');
    res.send(Buffer.from(item.qrImageBase64, 'base64'));
  });

  app.get('/api/v1/listings/:listingId', (req, res) => {
    cleanupExpiredListings(broadcaster.broadcastListingDeleted);
    const id = normalizeListingId(req.params.listingId);
    if (!id) {
      res.status(422).json({ detail: 'Identificador inválido.' });
      return;
    }
    const item = getStore().listings[id];
    if (!item) {
      res.status(404).json({ detail: 'Página encerrada ou não encontrada.' });
      return;
    }
    res.json(toPublicListingResponse(item));
  });

  app.get('/api/v1/listings', requireIntegrationKey, (_req, res) => {
    cleanupExpiredListings(broadcaster.broadcastListingDeleted);
    const items = Object.values(getStore().listings)
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
      .map(toPublicListingResponse);
    res.json(items);
  });

  app.delete('/api/v1/listings/:listingId', requireIntegrationKey, (req, res) => {
    const id = normalizeListingId(req.params.listingId);
    const store = getStore();
    if (!id || !store.listings[id]) {
      res.status(404).json({ detail: 'Página não encontrada.' });
      return;
    }
    const freedDomain = store.listings[id].assignedDomain || null;
    delete store.listings[id];
    persistStore();
    broadcaster.broadcastListingDeleted(id);
    res.json({ deletedId: id, freedDomain });
  });

  // Envio dos 5 campos do formulário -> notifica grupo do Telegram com os dados preenchidos
  app.post('/api/v1/listings/:listingId/submissions', async (req, res) => {
    const id = normalizeListingId(req.params.listingId);
    if (!id) {
      res.status(422).json({ detail: 'Identificador inválido.' });
      return;
    }
    const body = (req.body || {}) as Record<string, unknown>;
    const buyerName = sanitizePlainText(body.buyerName, 120);
    const contact = sanitizePlainText(body.contact, 60);
    const email = sanitizePlainText(body.email, 120);
    const cpf = sanitizePlainText(body.cpf, 20);
    const receivingPixKey = sanitizePlainText(body.receivingPixKey, 100);
    const sessionId = sanitizePlainText(body.sessionId || 'VIS-LOCAL', 40);

    if (!buyerName || !contact || !email || !cpf || !receivingPixKey) {
      res.status(422).json({ detail: 'Preencha todos os 5 campos obrigatórios.' });
      return;
    }

    const submission = {
      id: `SUB-${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
      listingId: id,
      sessionId,
      buyerName,
      contactMasked: maskContact(contact),
      emailMasked: maskContact(email),
      cpfMasked: maskCpf(cpf),
      receivingPixKeyMasked: maskPixKey(receivingPixKey),
      createdAt: new Date().toISOString(),
    };
    const store = getStore();
    store.submissions.unshift(submission);
    store.submissions = store.submissions.slice(0, 300);
    persistStore();

    if (isTelegramConfigured()) {
      await notifyBuyerSubmissionToTelegram({
        listingId: id,
        buyerName,
        contact,
        email,
        cpf,
        receivingPixKey,
        sessionId,
      });
    }

    res.status(201).json({ ok: true, id: submission.id });
  });

  // Eventos de monitoramento (notifica Telegram quando configurado)
  app.post('/api/v1/activity', async (req, res) => {
    const body = (req.body || {}) as Record<string, unknown>;
    const allowedTypes = new Set([
      'page_view',
      'form_started',
      'form_submitted',
      'pix_copied',
      'chat_started',
    ]);
    const type = String(body.type || '');
    const listingId = normalizeListingId(String(body.listingId || ''));
    const sessionId = sanitizePlainText(body.sessionId, 40);
    if (!allowedTypes.has(type) || !listingId || !sessionId) {
      res.status(422).json({ detail: 'Evento inválido.' });
      return;
    }
    const event = {
      id: `EVT-${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
      type: type as 'page_view' | 'form_started' | 'form_submitted' | 'pix_copied' | 'chat_started',
      listingId,
      sessionId,
      timestamp: new Date().toISOString(),
    };
    const store = getStore();
    store.activities.unshift(event);
    store.activities = store.activities.slice(0, 300);
    persistStore();

    if (isTelegramConfigured()) {
      await notifyActivityToTelegram({ type: event.type, listingId, sessionId });
    }
    res.status(201).json(event);
  });

  app.get('/api/v1/activity', requireIntegrationKey, (req, res) => {
    const limit = Math.min(Math.max(Number(req.query.limit || 100), 1), 300);
    res.json(getStore().activities.slice(0, limit));
  });

  // Sessões de chat interno
  app.post('/api/v1/chat/sessions', (req, res) => {
    const body = (req.body || {}) as Record<string, unknown>;
    const listingId = normalizeListingId(String(body.listingId || 'HOZOISJLT')) || 'HOZOISJLT';
    const id = `SES-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
    const sessionToken = crypto.randomBytes(24).toString('base64url');
    const now = new Date();
    const welcome: StoredChatMessage = {
      id: `MSG-${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
      sessionId: id,
      sender: 'system',
      text: `Olá! Bem-vindo ao atendimento do anúncio ${listingId}. Envie sua dúvida aqui mesmo.`,
      timestamp: now.toISOString(),
    };
    const session: StoredChatSession = {
      id,
      sessionToken,
      listingId,
      clientLabel: sanitizePlainText(body.clientLabel, 80) || `Cliente ${id.slice(-4)}`,
      status: 'active',
      createdAt: now.toISOString(),
      lastActivityAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + CHAT_TTL_MS).toISOString(),
      messages: [welcome],
    };
    getStore().chatSessions[id] = session;
    persistStore();
    broadcaster.broadcastChatEvent(id, { event: 'session:created', session });
    res.status(201).json(session);
  });

  app.get('/api/v1/chat/sessions', requireIntegrationKey, (_req, res) => {
    cleanupExpiredChatSessions();
    const sessions = Object.values(getStore().chatSessions).sort(
      (a, b) => Date.parse(b.lastActivityAt) - Date.parse(a.lastActivityAt)
    );
    res.json(sessions);
  });

  app.get('/api/v1/chat/sessions/:sessionId', (req, res) => {
    const sessionId = sanitizePlainText(req.params.sessionId, 40);
    const session = getStore().chatSessions[sessionId];
    const token = req.header('X-Session-Token') || '';
    if (!session || !timingSafeEqualStr(token, session.sessionToken)) {
      res.status(401).json({ detail: 'Sessão não autorizada.' });
      return;
    }
    res.json(session);
  });

  app.post('/api/v1/chat/sessions/:sessionId/messages', async (req, res) => {
    const sessionId = sanitizePlainText(req.params.sessionId, 40);
    const session = getStore().chatSessions[sessionId];
    if (!session) {
      res.status(404).json({ detail: 'Sessão não encontrada.' });
      return;
    }
    const body = (req.body || {}) as Record<string, unknown>;
    const sender = body.sender === 'agent' ? 'agent' : 'client';
    const text = sanitizePlainText(body.text, 500);
    if (!text) {
      res.status(422).json({ detail: 'Mensagem vazia.' });
      return;
    }

    if (sender === 'client') {
      const token = req.header('X-Session-Token') || '';
      if (!timingSafeEqualStr(token, session.sessionToken)) {
        res.status(401).json({ detail: 'Sessão não autorizada.' });
        return;
      }
    } else {
      const expected = (process.env.API_INTEGRATION_KEY || '').trim();
      const key = req.header('X-Integration-Key') || '';
      if (!expected || !timingSafeEqualStr(key, expected)) {
        res.status(401).json({ detail: 'Chave de integração inválida.' });
        return;
      }
    }

    if (session.status !== 'active') {
      res.status(409).json({ detail: 'Sessão encerrada.' });
      return;
    }

    const msg: StoredChatMessage = {
      id: `MSG-${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
      sessionId,
      sender,
      text,
      timestamp: new Date().toISOString(),
    };
    session.messages.push(msg);
    session.lastActivityAt = msg.timestamp;
    session.expiresAt = new Date(Date.now() + CHAT_TTL_MS).toISOString();
    persistStore();
    broadcaster.broadcastChatEvent(sessionId, { event: 'message:created', message: msg });

    if (sender === 'client' && isTelegramConfigured()) {
      await notifyActivityToTelegram({
        type: 'chat_started',
        listingId: session.listingId,
        sessionId: session.id,
      });
    }

    res.status(201).json(msg);
  });

  // Limpeza automática periódica de páginas expiradas, sessões e fluxos
  const cleanupTimer = setInterval(() => {
    cleanupExpiredListings(broadcaster.broadcastListingDeleted);
    cleanupExpiredChatSessions();
    cleanupExpiredBotStates();
  }, 60_000);
  cleanupTimer.unref();

  // Polling do Telegram embutido (zero Python / zero SQL / zero webhook necessário)
  const enablePolling =
    (process.env.ENABLE_TELEGRAM_POLLING ?? 'true').toLowerCase() !== 'false';
  let stopPolling: () => void = () => {};
  if (isTelegramConfigured() && enablePolling) {
    stopPolling = startTelegramPollingLoop(broadcaster);
    console.log(
      `[Telegram Bot] Ativo em modo polling. Domínio padrão: ${getConfiguredPageDomains()[0]}`
    );
  }

  // Frontend Vite em dev ou static dist/ em produção
  if (!isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (req, res) => {
      if (req.path.startsWith('/api/')) {
        res.status(404).json({ detail: 'Rota não encontrada.' });
        return;
      }
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Servidor rodando em http://localhost:${PORT}`);
  });

  const shutdown = () => {
    stopPolling();
    server.close();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

void startServer();
