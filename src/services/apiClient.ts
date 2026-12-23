/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Cliente HTTP e WebSocket preparado para comunicação com o backend FastAPI externo.
 * Quando VITE_API_BASE_URL não está configurado, a aplicação opera com fallback local
 * sem interromper a experiência visual ou funcional no navegador.
 */

/**
 * ESPAÇO PARA CONFIGURAR SUA LOGO E LINK DO BOTÃO "ANUNCIAR GRÁTIS"
 * Cole aqui a URL ou caminho da sua logo (ex.: "/assets/minha-logo.png" ou "https://...")
 * ou configure BRAND_LOGO_URL na API backend / VITE_BRAND_LOGO_URL no .env.
 */
export const API_BRANDING_CONFIG = {
  logoUrl: (import.meta.env.VITE_BRAND_LOGO_URL as string | undefined)?.trim() || '',
  logoAlt: 'Logo',
  announceButtonUrl: (import.meta.env.VITE_ANNOUNCE_URL as string | undefined)?.trim() || '',
};

export interface BrandingConfig {
  logoUrl: string;
  logoAlt: string;
  announceButtonUrl: string;
}

const REQUEST_TIMEOUT_MS = 8000;

export function getApiBaseUrl(): string {
  const envUrl = import.meta.env.VITE_API_BASE_URL;
  if (typeof envUrl === 'string' && envUrl.trim()) {
    return envUrl.trim().replace(/\/+$/, '');
  }
  return '';
}

export function getWsBaseUrl(): string {
  const explicitWs = import.meta.env.VITE_WS_BASE_URL;
  if (typeof explicitWs === 'string' && explicitWs.trim()) {
    return explicitWs.trim().replace(/\/+$/, '');
  }
  const apiBase = getApiBaseUrl().replace(/\/api\/v1$/i, '');
  if (apiBase) {
    if (apiBase.startsWith('https://')) {
      return apiBase.replace(/^https:\/\//, 'wss://');
    }
    if (apiBase.startsWith('http://')) {
      return apiBase.replace(/^http:\/\//, 'ws://');
    }
    return '';
  }
  if (typeof window !== 'undefined' && window.location) {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${window.location.host}`;
  }
  return '';
}

export function isExternalApiEnabled(): boolean {
  return Boolean(getApiBaseUrl());
}

export function isApiAvailable(): boolean {
  return Boolean(getApiBaseUrl() || typeof window !== 'undefined');
}

export function resolveApiAssetUrl(rawUrl?: string): string | undefined {
  if (!rawUrl) {
    return undefined;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return undefined;
  }
  if (trimmed.startsWith('/api/')) {
    const apiBase = getApiBaseUrl().replace(/\/api\/v1$/i, '');
    return apiBase ? `${apiBase}${trimmed}` : trimmed;
  }
  return trimmed;
}

export class ApiHttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function apiRequest<T>(
  path: string,
  options?: {
    method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
    body?: unknown;
    headers?: Record<string, string>;
  }
): Promise<T> {
  const rawBase = getApiBaseUrl();
  const baseUrl =
    rawBase && path.startsWith('/api/v1/')
      ? rawBase.replace(/\/api\/v1$/i, '')
      : rawBase;

  const controller = new AbortController();
  const timeoutId = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(`${baseUrl}${path}`, {
      method: options?.method ?? 'GET',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        ...(options?.headers ?? {}),
      },
      body: options?.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: controller.signal,
    });

    if (!response.ok) {
      throw new ApiHttpError(
        response.status,
        `Erro HTTP ${response.status} ao comunicar com a API.`
      );
    }

    return (await response.json()) as T;
  } finally {
    window.clearTimeout(timeoutId);
  }
}

export interface ReconnectingSocketHandle {
  sendJson: (payload: unknown) => boolean;
  close: () => void;
}

/**
 * Abre conexão WebSocket autenticada com reconexão automática exponencial.
 */
export function createReconnectingWebSocket(params: {
  path: string;
  onMessage: (data: Record<string, unknown>) => void;
  onStatusChange?: (connected: boolean) => void;
}): ReconnectingSocketHandle | null {
  const wsBase = getWsBaseUrl();
  if (!wsBase || typeof WebSocket === 'undefined') {
    return null;
  }

  let socket: WebSocket | null = null;
  let closedByCaller = false;
  let retryAttempt = 0;
  let retryTimer: number | null = null;

  const connect = () => {
    if (closedByCaller) {
      return;
    }

    try {
      socket = new WebSocket(`${wsBase}${params.path}`);
    } catch {
      scheduleReconnect();
      return;
    }

    socket.onopen = () => {
      retryAttempt = 0;
      params.onStatusChange?.(true);
    };

    socket.onmessage = (event) => {
      try {
        const parsed = JSON.parse(String(event.data));
        if (parsed && typeof parsed === 'object') {
          params.onMessage(parsed as Record<string, unknown>);
        }
      } catch {
        // Ignora mensagens malformadas
      }
    };

    socket.onclose = () => {
      params.onStatusChange?.(false);
      if (!closedByCaller) {
        scheduleReconnect();
      }
    };

    socket.onerror = () => {
      params.onStatusChange?.(false);
    };
  };

  const scheduleReconnect = () => {
    if (closedByCaller) {
      return;
    }
    const delayMs = Math.min(1000 * Math.pow(2, retryAttempt), 15000);
    retryAttempt += 1;
    retryTimer = window.setTimeout(connect, delayMs);
  };

  connect();

  return {
    sendJson(payload: unknown) {
      if (socket && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify(payload));
        return true;
      }
      return false;
    },
    close() {
      closedByCaller = true;
      if (retryTimer !== null) {
        window.clearTimeout(retryTimer);
      }
      socket?.close();
    },
  };
}

/**
 * Busca configuração de logo/link na API externa (GET /api/v1/branding),
 * mantendo os valores de API_BRANDING_CONFIG como padrão local.
 */
export async function fetchBrandingFromApi(): Promise<BrandingConfig> {
  const fallback: BrandingConfig = {
    logoUrl: API_BRANDING_CONFIG.logoUrl,
    logoAlt: API_BRANDING_CONFIG.logoAlt,
    announceButtonUrl: API_BRANDING_CONFIG.announceButtonUrl,
  };

  if (!isApiAvailable()) {
    return fallback;
  }

  try {
    const remote = await apiRequest<Partial<BrandingConfig>>('/api/v1/branding');
    return {
      logoUrl: remote.logoUrl?.trim() || fallback.logoUrl,
      logoAlt: remote.logoAlt?.trim() || fallback.logoAlt,
      announceButtonUrl: remote.announceButtonUrl?.trim() || fallback.announceButtonUrl,
    };
  } catch {
    return fallback;
  }
}
