/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { sanitizePlainText } from './security';

export interface PixGenerationInput {
  recipientName: string;
  pixKey: string;
  amountCents: number;
  txId: string;
}

function formatTlv(id: string, value: string): string {
  const len = String(value.length).padStart(2, '0');
  return `${id}${len}${value}`;
}

function computeCrc16(payload: string): string {
  let crc = 0xffff;
  for (let i = 0; i < payload.length; i += 1) {
    crc ^= payload.charCodeAt(i) << 8;
    for (let bit = 0; bit < 8; bit += 1) {
      if ((crc & 0x8000) !== 0) {
        crc = ((crc << 1) ^ 0x1021) & 0xffff;
      } else {
        crc = (crc << 1) & 0xffff;
      }
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

/**
 * Constrói o código Pix Copia e Cola estruturado no padrão EMV garantindo
 * correspondência exata entre destinatário, chave, identificador e valor.
 */
export function buildSynchronizedPixPayload(input: PixGenerationInput): string {
  const safeRecipient = sanitizePlainText(input.recipientName, 25)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase() || 'DESTINATARIO';

  const safePixKey = sanitizePlainText(input.pixKey, 77);
  const safeTxId = sanitizePlainText(input.txId, 25).replace(/[^A-Za-z0-9]/g, '') || 'PEDIDO';
  const amount = ((Number.isFinite(input.amountCents) ? input.amountCents : 0) / 100).toFixed(2);

  const merchantAccount =
    formatTlv('00', 'BR.GOV.BCB.PIX') + formatTlv('01', safePixKey);

  const additionalData = formatTlv('05', safeTxId);

  const partial =
    formatTlv('00', '01') +
    formatTlv('26', merchantAccount) +
    formatTlv('52', '0000') +
    formatTlv('53', '986') +
    formatTlv('54', amount) +
    formatTlv('58', 'BR') +
    formatTlv('59', safeRecipient) +
    formatTlv('60', 'SAO PAULO') +
    formatTlv('62', additionalData) +
    '6304';

  return `${partial}${computeCrc16(partial)}`;
}
