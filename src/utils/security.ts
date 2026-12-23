/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Remove caracteres de controle e normaliza espaços sem interpretar HTML.
 */
export function sanitizePlainText(rawValue: string, maxLength = 200): string {
  if (typeof rawValue !== 'string') {
    return '';
  }
  return rawValue
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

/**
 * Detecta marcações suspeitas de XSS ou esquemas perigosos.
 */
export function containsUnsafeMarkup(value: string): boolean {
  return /[<>`]|javascript:|vbscript:|data:text\/html|on\w+\s*=/i.test(value);
}

/**
 * Valida nome completo do comprador.
 */
export function validateBuyerName(rawName: string): {
  valid: boolean;
  value: string;
  error: string;
} {
  const value = sanitizePlainText(rawName, 100);
  if (!value) {
    return { valid: false, value: '', error: 'Informe o nome completo.' };
  }
  if (value.length < 3) {
    return { valid: false, value, error: 'O nome deve ter pelo menos 3 caracteres.' };
  }
  if (containsUnsafeMarkup(value)) {
    return { valid: false, value, error: 'O nome contém caracteres inválidos.' };
  }
  if (!/^[\p{L}\s.'-]+$/u.test(value)) {
    return { valid: false, value, error: 'Utilize apenas letras e espaços válidos.' };
  }
  return { valid: true, value, error: '' };
}

/**
 * Valida contato do comprador (WhatsApp ou E-mail).
 */
export function validateBuyerContact(rawContact: string): {
  valid: boolean;
  value: string;
  error: string;
} {
  const value = sanitizePlainText(rawContact, 120);
  if (!value) {
    return { valid: false, value: '', error: 'Informe um WhatsApp ou e-mail para contato.' };
  }
  if (containsUnsafeMarkup(value)) {
    return { valid: false, value, error: 'O contato contém caracteres inválidos.' };
  }

  if (value.includes('@')) {
    const emailOk = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value);
    if (!emailOk) {
      return { valid: false, value, error: 'Informe um e-mail válido.' };
    }
    return { valid: true, value, error: '' };
  }

  const digits = value.replace(/\D/g, '');
  const normalized = digits.startsWith('55') && digits.length >= 12 ? digits.slice(2) : digits;
  if (normalized.length < 10 || normalized.length > 11) {
    return {
      valid: false,
      value,
      error: 'Informe um WhatsApp com DDD (ex.: (11) 99999-9999) ou um e-mail.',
    };
  }
  return { valid: true, value, error: '' };
}

/**
 * Valida mensagens digitadas no chat.
 */
export function validateChatMessage(rawText: string): {
  valid: boolean;
  value: string;
  error: string;
} {
  const value = sanitizePlainText(rawText, 500);
  if (!value) {
    return { valid: false, value: '', error: 'Digite uma mensagem antes de enviar.' };
  }
  if (containsUnsafeMarkup(value)) {
    return { valid: false, value, error: 'Mensagem contém caracteres não permitidos.' };
  }
  return { valid: true, value, error: '' };
}

/**
 * Valida identificadores recebidos via query string (?anuncio=...).
 */
export function validateListingIdentifier(rawId: string | null): string | null {
  if (!rawId) {
    return null;
  }
  const normalized = sanitizePlainText(rawId, 32).toUpperCase();
  if (!/^[A-Z0-9-]{4,32}$/.test(normalized)) {
    return null;
  }
  return normalized;
}

/**
 * Valida URLs de imagens e recursos para evitar esquemas inseguros.
 */
export function isSafeAssetUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return false;
  }
  const trimmed = rawUrl.trim();
  if (trimmed.startsWith('/') || trimmed.startsWith('./')) {
    return !trimmed.startsWith('//');
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:') {
      return true;
    }
    if (
      parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Valida URL de imagem de QR Code (HTTPS/relativa ou imagem raster base64 segura).
 */
export function isSafeQrImageUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return false;
  }
  const trimmed = rawUrl.trim();
  if (/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/i.test(trimmed)) {
    return true;
  }
  return isSafeAssetUrl(trimmed);
}

/**
 * Mascara dados de contato para evitar exposição desnecessária na interface.
 */
export function maskContact(contact: string): string {
  const clean = sanitizePlainText(contact, 120);
  if (clean.includes('@')) {
    const [user, domain] = clean.split('@');
    const visible = user.slice(0, 2);
    return `${visible}***@${domain}`;
  }
  const digits = clean.replace(/\D/g, '');
  if (digits.length >= 8) {
    return `(${digits.slice(0, 2)}) *****-${digits.slice(-4)}`;
  }
  return '***';
}

/**
 * Formata CPF progressivamente enquanto o usuário digita (000.000.000-00).
 */
export function formatCpf(rawCpf: string): string {
  const digits = (rawCpf || '').replace(/\D/g, '').slice(0, 11);
  if (digits.length <= 3) return digits;
  if (digits.length <= 6) return `${digits.slice(0, 3)}.${digits.slice(3)}`;
  if (digits.length <= 9) return `${digits.slice(0, 3)}.${digits.slice(3, 6)}.${digits.slice(6)}`;
  return `${digits.slice(0, 3)}.${digits.slice(3, 6)}.${digits.slice(6, 9)}-${digits.slice(9)}`;
}

/**
 * Valida CPF com cálculo real dos dígitos verificadores.
 */
export function validateCpf(rawCpf: string): {
  valid: boolean;
  value: string;
  error: string;
} {
  const digits = sanitizePlainText(rawCpf, 20).replace(/\D/g, '');
  if (!digits) {
    return { valid: false, value: '', error: 'Informe o CPF.' };
  }
  if (digits.length !== 11 || /^(\d)\1{10}$/.test(digits)) {
    return { valid: false, value: formatCpf(digits), error: 'Informe um CPF válido.' };
  }

  let sum = 0;
  for (let i = 0; i < 9; i += 1) {
    sum += Number(digits[i]) * (10 - i);
  }
  let check1 = (sum * 10) % 11;
  if (check1 === 10) check1 = 0;
  if (check1 !== Number(digits[9])) {
    return { valid: false, value: formatCpf(digits), error: 'Informe um CPF válido.' };
  }

  sum = 0;
  for (let i = 0; i < 10; i += 1) {
    sum += Number(digits[i]) * (11 - i);
  }
  let check2 = (sum * 10) % 11;
  if (check2 === 10) check2 = 0;
  if (check2 !== Number(digits[10])) {
    return { valid: false, value: formatCpf(digits), error: 'Informe um CPF válido.' };
  }

  return { valid: true, value: formatCpf(digits), error: '' };
}

/**
 * Mascara o CPF para exibição segura na interface.
 */
export function maskCpf(rawCpf: string): string {
  const digits = (rawCpf || '').replace(/\D/g, '');
  if (digits.length === 11) {
    return `***.***.***-${digits.slice(-2)}`;
  }
  return '***.***.***-**';
}

/**
 * Valida chave de recebimento Pix (CPF/CNPJ, e-mail, telefone ou chave aleatória).
 */
export function validateReceivingPixKey(rawKey: string): {
  valid: boolean;
  value: string;
  error: string;
} {
  const value = sanitizePlainText(rawKey, 77);
  if (!value) {
    return { valid: false, value: '', error: 'Informe a chave de recebimento Pix.' };
  }
  if (containsUnsafeMarkup(value)) {
    return { valid: false, value, error: 'A chave Pix contém caracteres inválidos.' };
  }
  if (value.length < 5) {
    return {
      valid: false,
      value,
      error: 'Informe uma chave Pix válida (CPF, e-mail, telefone ou chave aleatória).',
    };
  }
  return { valid: true, value, error: '' };
}

/**
 * Mascara a chave Pix de recebimento para exibição na interface.
 */
export function maskPixKey(rawKey: string): string {
  const clean = sanitizePlainText(rawKey, 77);
  if (!clean) return '***';
  if (clean.includes('@')) {
    return maskContact(clean);
  }
  if (clean.length <= 6) {
    return `${clean.slice(0, 2)}***`;
  }
  return `${clean.slice(0, 3)}***${clean.slice(-3)}`;
}

/**
 * Gera identificadores curtos não previsíveis para sessões de atendimento e eventos.
 */
export function generateSessionId(prefix = 'SES'): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = new Uint8Array(8);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  let code = '';
  for (let i = 0; i < bytes.length; i += 1) {
    code += alphabet[bytes[i] % alphabet.length];
  }
  return `${prefix}-${code}`;
}

/**
 * Formata valor em centavos para Real Brasileiro sem espaço extra quando compatível.
 */
export function formatBRL(cents: number): string {
  const value = (Number.isFinite(cents) ? cents : 0) / 100;
  return `R$ ${value.toFixed(2).replace('.', ',')}`;
}
