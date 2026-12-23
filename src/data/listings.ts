/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { Listing } from '../types/marketplace';
import { buildSynchronizedPixPayload } from '../utils/pix';

export const DEFAULT_COLLAGE_IMAGE =
  '/assets/aistudio/952283755_1488022640129310_8282166549238744786_n_ef371952.jpg';

const HOZOISJLT_PIX_KEY = 'pagamentos@olxpay-demo.com.br';
const HOZOISJLT_RECIPIENT = 'OLX Pagamentos Intermediação';

const ESPRESSO_PIX_KEY = 'vendas-cafe@demo.exemplo';
const ESPRESSO_RECIPIENT = 'Cafeteira Store Ltda';

export const INITIAL_LISTINGS: Listing[] = [
  {
    id: 'HOZOISJLT',
    orderCode: 'HOZOISJLT',
    originalUrl: 'https://www.olx.com.br/item/ar-condicionado-janela-consul-hozoisjlt',
    productName: 'Ar-condicionado de Janela Consul',
    description:
      'Aparelho de ar-condicionado de janela Consul revisado, gabinete íntegro e pronto para retirada ou envio.',
    buyerName: 'Valéria ramos de Souza',
    originalPriceCents: 165000,
    discountPercent: 0,
    finalPriceCents: 165000,
    photos: [
      {
        id: 1,
        label: 'Vista superior do ar-condicionado',
        src: DEFAULT_COLLAGE_IMAGE,
        cropViewBox: '277 360 110 68',
        aspectClass: 'aspect-[110/68]',
      },
      {
        id: 2,
        label: 'Vista lateral esquerda e grade',
        src: DEFAULT_COLLAGE_IMAGE,
        cropViewBox: '400 360 98 70',
        aspectClass: 'aspect-[98/70]',
      },
      {
        id: 3,
        label: 'Painel traseiro Consul',
        src: DEFAULT_COLLAGE_IMAGE,
        cropViewBox: '279 435 106 62',
        aspectClass: 'aspect-[106/62]',
      },
      {
        id: 4,
        label: 'Vista lateral direita',
        src: DEFAULT_COLLAGE_IMAGE,
        cropViewBox: '401 435 94 62',
        aspectClass: 'aspect-[94/62]',
      },
    ],
    statusBadgeText: 'PAGAMENTO CONCLUÍDO',
    confirmationTitle: 'Recebemos seu pedido',
    confirmationText:
      'Obrigado por comprar na OLX! Recebemos seu pedido e o pagamento foi aprovado. Você receberá atualizações em breve.',
    bannerLines: [
      'TODAS AS INFORMAÇÕES DO PAGAMENTO',
      'FORAM ENVIADAS PARA O WHATSAPP E E-MAIL DO VENDEDOR',
    ],
    primaryCtaText: 'Estamos preparando seu pedido',
    paymentConfirmed: true,
    pixRecipientName: HOZOISJLT_RECIPIENT,
    pixInstitution: 'OLX Pay / Instituição Parceira',
    pixKey: HOZOISJLT_PIX_KEY,
    pixPayload: buildSynchronizedPixPayload({
      recipientName: HOZOISJLT_RECIPIENT,
      pixKey: HOZOISJLT_PIX_KEY,
      amountCents: 165000,
      txId: 'HOZOISJLT',
    }),
    qrVersion: 1,
    updatedAt: '2026-12-10T03:00:00.000Z',
  },
  {
    id: 'OLX8842KLP',
    orderCode: 'OLX8842KLP',
    originalUrl: 'https://www.olx.com.br/item/cafeteira-espresso-inox-olx8842klp',
    productName: 'Cafeteira Espresso Compacta Inox 15 Bar',
    description:
      'Equipamento em aço inoxidável escovado com manômetro frontal, vaporizador articulado e porta-filtro duplo.',
    buyerName: 'Preencha os dados do comprador',
    originalPriceCents: 99000,
    discountPercent: 10,
    finalPriceCents: 89100,
    photos: [
      {
        id: 1,
        label: 'Vista frontal da cafeteira espresso inox',
        src: '/src/assets/images/product_espresso_demo_1796899653297.jpg',
        aspectClass: 'aspect-[4/3]',
      },
    ],
    statusBadgeText: 'AGUARDANDO PAGAMENTO PIX',
    confirmationTitle: 'Conferência do pedido',
    confirmationText:
      'Preencha seus dados para gerar e conferir as instruções Pix. O pagamento somente será confirmado após validação real pelo meio de pagamento utilizado.',
    bannerLines: [
      'O PAGAMENTO SOMENTE SERÁ CONFIRMADO APÓS',
      'VALIDAÇÃO REAL PELO MEIO DE PAGAMENTO UTILIZADO',
    ],
    primaryCtaText: 'Ver dados da compra e Pix',
    paymentConfirmed: false,
    pixRecipientName: ESPRESSO_RECIPIENT,
    pixInstitution: 'Banco Demonstração S.A.',
    pixKey: ESPRESSO_PIX_KEY,
    pixPayload: buildSynchronizedPixPayload({
      recipientName: ESPRESSO_RECIPIENT,
      pixKey: ESPRESSO_PIX_KEY,
      amountCents: 89100,
      txId: 'OLX8842KLP',
    }),
    qrVersion: 1,
    updatedAt: '2026-12-10T03:00:00.000Z',
  },
];
