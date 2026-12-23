/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState } from 'react';
import {
  ArrowLeft,
  Check,
  Copy,
  FileText,
  Lock,
  QrCode,
  ShieldCheck,
  Tag,
  User,
} from 'lucide-react';
import { BuyerFormRecord, Listing } from '../types/marketplace';
import {
  formatBRL,
  formatCpf,
  maskContact,
  maskCpf,
  maskPixKey,
  sanitizePlainText,
  validateBuyerContact,
  validateBuyerName,
  validateCpf,
  validateReceivingPixKey,
  containsUnsafeMarkup,
} from '../utils/security';
import { PixQrCanvas } from './PixQrCanvas';
import { TopHeader } from './TopHeader';
import { submitBuyerFormToApi } from '../services/listingService';

export type LiberationStep = 'form' | 'qrcode';

interface LiberationFlowProps {
  listing: Listing;
  visitorSessionId?: string;
  step: LiberationStep;
  formRecord: BuyerFormRecord | null;
  onStepChange: (nextStep: LiberationStep) => void;
  onFormStart: () => void;
  onFormComplete: (record: BuyerFormRecord) => void;
  onPixCopy: () => void;
  onBackToDetails: () => void;
  onAnnounceClick?: () => void;
}

/**
 * Formulário de liberação com 5 campos obrigatórios:
 * Nome completo, Telefone, E-mail, CPF e Chave de recebimento (Pix).
 */
interface FormValues {
  fullName: string;
  phone: string;
  email: string;
  cpf: string;
  receivingPixKey: string;
}

interface FormErrors {
  fullName?: string;
  phone?: string;
  email?: string;
  cpf?: string;
  receivingPixKey?: string;
}

export function LiberationFlow({
  listing,
  visitorSessionId = 'VIS-LOCAL',
  step,
  formRecord,
  onStepChange,
  onFormStart,
  onFormComplete,
  onPixCopy,
  onBackToDetails,
  onAnnounceClick,
}: LiberationFlowProps) {
  const [values, setValues] = useState<FormValues>({
    fullName: formRecord?.buyerName || '',
    phone: '',
    email: '',
    cpf: '',
    receivingPixKey: '',
  });
  const [errors, setErrors] = useState<FormErrors>({});
  const [copiedPix, setCopiedPix] = useState(false);

  const handleFieldChange = (key: keyof FormValues, raw: string) => {
    onFormStart();
    const nextValue = key === 'cpf' ? formatCpf(raw) : raw;
    setValues((prev) => ({ ...prev, [key]: nextValue }));
    if (errors[key]) {
      setErrors((prev) => ({ ...prev, [key]: undefined }));
    }
  };

  const handleSubmitForm = (e: React.FormEvent) => {
    e.preventDefault();
    const nextErrors: FormErrors = {};

    // Campo 1: Nome completo
    const nameCheck = validateBuyerName(values.fullName);
    if (!nameCheck.valid) {
      nextErrors.fullName = nameCheck.error;
    }

    // Campo 2: Telefone
    const phoneCheck = validateBuyerContact(values.phone);
    if (!phoneCheck.valid || values.phone.includes('@')) {
      nextErrors.phone = 'Informe um telefone/WhatsApp válido com DDD (ex.: (11) 99999-9999).';
    }

    // Campo 3: E-mail
    const emailClean = sanitizePlainText(values.email, 120);
    if (!emailClean || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(emailClean) || containsUnsafeMarkup(emailClean)) {
      nextErrors.email = 'Informe um endereço de e-mail válido.';
    }

    // Campo 4: CPF
    const cpfCheck = validateCpf(values.cpf);
    if (!cpfCheck.valid) {
      nextErrors.cpf = cpfCheck.error;
    }

    // Campo 5: Chave de recebimento (Pix)
    const pixKeyCheck = validateReceivingPixKey(values.receivingPixKey);
    if (!pixKeyCheck.valid) {
      nextErrors.receivingPixKey = pixKeyCheck.error;
    }

    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors);
      return;
    }

    const record: BuyerFormRecord = {
      buyerName: nameCheck.value,
      buyerContactMasked: maskContact(phoneCheck.value),
      emailMasked: maskContact(emailClean),
      cpfMasked: maskCpf(cpfCheck.value),
      pixKeyMasked: maskPixKey(pixKeyCheck.value),
      submittedAt: new Date().toLocaleTimeString('pt-BR', {
        hour: '2-digit',
        minute: '2-digit',
      }),
    };

    void submitBuyerFormToApi(listing.id, {
      sessionId: visitorSessionId,
      buyerName: nameCheck.value,
      contact: phoneCheck.value,
      email: emailClean,
      cpf: cpfCheck.value,
      receivingPixKey: pixKeyCheck.value,
    });

    onFormComplete(record);
    onStepChange('qrcode');
  };

  const handleCopyPix = async () => {
    try {
      await navigator.clipboard.writeText(listing.pixPayload);
    } catch {
      // Fallback silencioso
    }
    setCopiedPix(true);
    onPixCopy();
    window.setTimeout(() => setCopiedPix(false), 2500);
  };

  // Proteção: impede acesso à aba do QR Code sem preenchimento prévio do formulário
  const canShowQrTab = step === 'qrcode' && formRecord !== null;

  return (
    <div className="min-h-screen bg-[#F4F5F7] py-4 px-3 sm:py-8 sm:px-4 flex justify-center items-start pb-24">
      <main className="w-full max-w-[540px] bg-white rounded-[18px] shadow-[0_2px_14px_rgba(16,24,40,0.06)] px-5 py-5 sm:px-8 sm:py-6">
        <TopHeader onAnnounceClick={onAnnounceClick} />

        {/* Topo de navegação no mesmo estilo da página */}
        <div className="flex items-center justify-between gap-2 pb-4 border-b border-[#ECEEF2]">
          <button
            type="button"
            onClick={onBackToDetails}
            className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 -ml-2 text-[13.5px] font-bold text-[#1A1C1E] hover:text-[#5B1F8A] hover:bg-[#F4F5F7] transition-colors cursor-pointer"
          >
            <ArrowLeft className="w-4 h-4" />
            Voltar aos detalhes
          </button>

          <span className="text-[12px] font-semibold text-[#D9822B] tabular-nums">
            {canShowQrTab ? 'Etapa 2 de 2 · QR Code' : 'Etapa 1 de 2 · Liberação'}
          </span>
        </div>

        {/* Indicador das 2 abas (Formulário -> QR Code bloqueado até liberar) */}
        <div className="mt-4 grid grid-cols-2 gap-2 rounded-[12px] bg-[#F4F5F7] p-1">
          <button
            type="button"
            onClick={() => onStepChange('form')}
            className={`rounded-[9px] py-2 px-3 text-[12.5px] font-bold transition-colors cursor-pointer ${
              !canShowQrTab
                ? 'bg-white text-[#5B1F8A] shadow-[0_1px_3px_rgba(0,0,0,0.08)]'
                : 'text-[#5F6368] hover:text-[#1A1C1E]'
            }`}
          >
            1. Dados para liberação
          </button>

          <button
            type="button"
            disabled={!formRecord}
            onClick={() => {
              if (formRecord) {
                onStepChange('qrcode');
              }
            }}
            className={`rounded-[9px] py-2 px-3 text-[12.5px] font-bold inline-flex items-center justify-center gap-1.5 transition-colors ${
              canShowQrTab
                ? 'bg-white text-[#0FA456] shadow-[0_1px_3px_rgba(0,0,0,0.08)] cursor-pointer'
                : formRecord
                  ? 'text-[#1A1C1E] hover:bg-white/60 cursor-pointer'
                  : 'text-[#9CA3AF] cursor-not-allowed'
            }`}
          >
            {!formRecord && <Lock className="w-3.5 h-3.5" />}
            2. QR Code Pix
          </button>
        </div>

        {/* Resumo compacto do pedido (mesmo estilo do card da página principal) */}
        <section className="mt-5 rounded-[12px] border border-[#EBECEF] bg-white shadow-[0_1px_4px_rgba(0,0,0,0.03)] px-4 py-3.5 sm:px-5">
          <div className="flex items-center justify-between text-[13px] text-[#5F6368]">
            <span className="inline-flex items-center gap-1.5">
              <FileText className="w-3.5 h-3.5 text-[#5F6368]" />
              Pedido <strong className="text-[#1A1C1E] tabular-nums">{listing.orderCode}</strong>
            </span>
            <span className="font-bold text-[#119B52] text-[15px] tabular-nums">
              {formatBRL(listing.finalPriceCents)}
            </span>
          </div>
          <p className="mt-1.5 text-[12.5px] text-[#7A8189] truncate">{listing.productName}</p>
        </section>

        {/* ABA 1: FORMULÁRIO DE 5 CAMPOS */}
        {!canShowQrTab ? (
          <section className="mt-5" aria-labelledby="liberation-form-title">
            <h1 id="liberation-form-title" className="text-[20px] font-bold text-[#1A1C1E]">
              Formulário de liberação
            </h1>
            <p className="mt-1.5 text-[13.5px] text-[#5F6368] leading-relaxed">
              Preencha os 5 campos abaixo para liberar a visualização do QR Code Pix e concluir os
              dados deste pedido.
            </p>

            {/* Banner lilás padrão da página */}
            <div className="mt-4 rounded-[10px] bg-[#F2E7FA] px-4 py-3 text-center">
              <p className="text-[11px] sm:text-[11.5px] font-bold tracking-[0.02em] text-[#5B1F8A] uppercase">
                PREENCHA TODOS OS 5 CAMPOS PARA LIBERAR O QR CODE
              </p>
              <p className="mt-0.5 text-[11px] font-semibold text-[#662696] uppercase">
                DADOS PROTEGIDOS · SEM SOLICITAÇÃO DE SENHAS OU CARTÕES
              </p>
            </div>

            <form onSubmit={handleSubmitForm} noValidate className="mt-5 space-y-3.5">
              {/* Campo 1: Nome completo */}
              <div>
                <label
                  htmlFor="lib-field-fullname"
                  className="block text-[13px] font-semibold text-[#1A1C1E] mb-1"
                >
                  1. Nome completo <span className="text-[#D9822B]">*</span>
                </label>
                <input
                  id="lib-field-fullname"
                  type="text"
                  maxLength={100}
                  value={values.fullName}
                  onChange={(e) => handleFieldChange('fullName', e.target.value)}
                  placeholder="Ex.: Valéria ramos de Souza"
                  className="w-full rounded-[10px] border border-[#D5D9E0] bg-white px-3.5 py-2.5 text-[14px] text-[#1A1C1E] focus:outline-none focus:border-[#0FA456]"
                />
                {errors.fullName && (
                  <p className="mt-1 text-[12px] text-[#C62828]" role="alert">
                    {errors.fullName}
                  </p>
                )}
              </div>

              {/* Campo 2: Telefone */}
              <div>
                <label
                  htmlFor="lib-field-phone"
                  className="block text-[13px] font-semibold text-[#1A1C1E] mb-1"
                >
                  2. Telefone <span className="text-[#D9822B]">*</span>
                </label>
                <input
                  id="lib-field-phone"
                  type="tel"
                  maxLength={40}
                  value={values.phone}
                  onChange={(e) => handleFieldChange('phone', e.target.value)}
                  placeholder="Ex.: (11) 99999-9999"
                  className="w-full rounded-[10px] border border-[#D5D9E0] bg-white px-3.5 py-2.5 text-[14px] text-[#1A1C1E] focus:outline-none focus:border-[#0FA456]"
                />
                {errors.phone && (
                  <p className="mt-1 text-[12px] text-[#C62828]" role="alert">
                    {errors.phone}
                  </p>
                )}
              </div>

              {/* Campo 3: E-mail */}
              <div>
                <label
                  htmlFor="lib-field-email"
                  className="block text-[13px] font-semibold text-[#1A1C1E] mb-1"
                >
                  3. E-mail <span className="text-[#D9822B]">*</span>
                </label>
                <input
                  id="lib-field-email"
                  type="email"
                  maxLength={120}
                  value={values.email}
                  onChange={(e) => handleFieldChange('email', e.target.value)}
                  placeholder="Ex.: cliente@exemplo.com"
                  className="w-full rounded-[10px] border border-[#D5D9E0] bg-white px-3.5 py-2.5 text-[14px] text-[#1A1C1E] focus:outline-none focus:border-[#0FA456]"
                />
                {errors.email && (
                  <p className="mt-1 text-[12px] text-[#C62828]" role="alert">
                    {errors.email}
                  </p>
                )}
              </div>

              {/* Campo 4: CPF */}
              <div>
                <label
                  htmlFor="lib-field-cpf"
                  className="block text-[13px] font-semibold text-[#1A1C1E] mb-1"
                >
                  4. CPF <span className="text-[#D9822B]">*</span>
                </label>
                <input
                  id="lib-field-cpf"
                  type="text"
                  inputMode="numeric"
                  maxLength={14}
                  value={values.cpf}
                  onChange={(e) => handleFieldChange('cpf', e.target.value)}
                  placeholder="000.000.000-00"
                  className="w-full rounded-[10px] border border-[#D5D9E0] bg-white px-3.5 py-2.5 text-[14px] text-[#1A1C1E] tabular-nums focus:outline-none focus:border-[#0FA456]"
                />
                {errors.cpf && (
                  <p className="mt-1 text-[12px] text-[#C62828]" role="alert">
                    {errors.cpf}
                  </p>
                )}
              </div>

              {/* Campo 5: Chave de recebimento (Pix) */}
              <div>
                <label
                  htmlFor="lib-field-pix-key"
                  className="block text-[13px] font-semibold text-[#1A1C1E] mb-1"
                >
                  5. Chave de recebimento (Pix) <span className="text-[#D9822B]">*</span>
                </label>
                <input
                  id="lib-field-pix-key"
                  type="text"
                  maxLength={77}
                  value={values.receivingPixKey}
                  onChange={(e) => handleFieldChange('receivingPixKey', e.target.value)}
                  placeholder="Ex.: CPF, e-mail, telefone ou chave aleatória"
                  className="w-full rounded-[10px] border border-[#D5D9E0] bg-white px-3.5 py-2.5 text-[14px] text-[#1A1C1E] focus:outline-none focus:border-[#0FA456]"
                />
                {errors.receivingPixKey && (
                  <p className="mt-1 text-[12px] text-[#C62828]" role="alert">
                    {errors.receivingPixKey}
                  </p>
                )}
              </div>

              <div className="rounded-[10px] border border-[#EBECEF] bg-[#F8F9FA] px-3.5 py-2.5 flex items-start gap-2 text-[12px] text-[#5F6368]">
                <ShieldCheck className="w-4 h-4 text-[#0FA456] shrink-0 mt-0.5" />
                <span>
                  Finalidade da coleta: utilizamos esses dados apenas para identificação deste
                  pedido e contato sobre a liberação. Nenhuma informação sensível fica salva após o
                  uso.
                </span>
              </div>

              {/* Botão verde de liberação (mesmo estilo da página principal) */}
              <button
                type="submit"
                className="w-full rounded-full bg-[#0FA456] hover:bg-[#0D914C] active:scale-[0.995] text-white text-[15px] font-bold py-3.5 px-6 shadow-[0_8px_18px_rgba(15,164,86,0.28)] transition-all cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0FA456]"
              >
                Liberar QR Code Pix
              </button>
            </form>
          </section>
        ) : (
          /* ABA 2: QR CODE PIX LIBERADO APÓS O FORMULÁRIO */
          <section className="mt-5" aria-labelledby="qr-unlocked-title">
            <div className="flex items-center justify-between gap-2">
              <h1 id="qr-unlocked-title" className="text-[20px] font-bold text-[#1A1C1E]">
                Pagamento via Pix
              </h1>
              <span className="inline-flex items-center gap-1 rounded-full bg-[#F2E7FA] text-[#5B1F8A] px-3 py-1 text-[11px] font-bold uppercase">
                <QrCode className="w-3.5 h-3.5" />
                QR v{listing.qrVersion}
              </span>
            </div>

            <div className="mt-3 flex items-center gap-2 text-[13px] text-[#5F6368]">
              <User className="w-4 h-4 text-[#0FA456] shrink-0" />
              <span>
                Liberado para <strong className="text-[#1A1C1E]">{formRecord.buyerName}</strong> (
                {formRecord.buyerContactMasked})
              </span>
            </div>

            {/* Cartão central do QR Code no mesmo estilo da foto */}
            <div className="mt-4 rounded-[12px] border border-[#EBECEF] bg-white shadow-[0_2px_8px_rgba(0,0,0,0.04)] px-5 py-6 flex flex-col items-center text-center">
              <PixQrCanvas
                payload={listing.pixPayload}
                imageUrl={listing.qrCodeImageUrl}
                size={184}
              />

              <span className="mt-4 inline-flex items-center gap-1.5 rounded-full bg-[#0FA456] px-5 py-1.5 text-[11.5px] font-bold tracking-[0.03em] text-white uppercase">
                <Tag className="w-3.5 h-3.5" />
                {formatBRL(listing.finalPriceCents)} · PIX LIBERADO
              </span>

              <div className="mt-4 w-full rounded-[10px] bg-[#F8F9FA] border border-[#EBECEF] p-3 text-left text-[12.5px] text-[#5F6368] space-y-1">
                <p>
                  Destinatário:{' '}
                  <strong className="text-[#1A1C1E]">{listing.pixRecipientName}</strong>
                </p>
                <p>Instituição: {listing.pixInstitution}</p>
                <p>Chave Pix: {listing.pixKey}</p>
              </div>
            </div>

            {/* Código Pix Copia e Cola */}
            <div className="mt-4">
              <label
                htmlFor="unlocked-pix-code"
                className="block text-[13px] font-semibold text-[#1A1C1E] mb-1.5"
              >
                Código Pix copia e cola
              </label>
              <input
                id="unlocked-pix-code"
                type="text"
                readOnly
                value={listing.pixPayload}
                className="w-full rounded-[10px] border border-[#D5D9E0] bg-[#F8F9FA] px-3 py-2.5 text-[11.5px] font-mono text-[#5F6368]"
              />

              <button
                type="button"
                onClick={handleCopyPix}
                className="mt-3 w-full inline-flex items-center justify-center gap-2 rounded-full bg-[#0FA456] hover:bg-[#0D914C] active:scale-[0.995] text-white text-[15px] font-bold py-3.5 px-6 shadow-[0_8px_18px_rgba(15,164,86,0.28)] transition-all cursor-pointer"
              >
                {copiedPix ? (
                  <>
                    <Check className="w-4 h-4" />
                    Código Pix copiado!
                  </>
                ) : (
                  <>
                    <Copy className="w-4 h-4" />
                    Copiar código Pix
                  </>
                )}
              </button>
            </div>

            {/* Banner lilás e status em laranja (cores roxo, verde e laranja da página) */}
            <div className="mt-5 rounded-[10px] bg-[#F2E7FA] px-4 py-3.5 text-center">
              <p className="text-[11.5px] font-bold tracking-[0.02em] text-[#5B1F8A] uppercase">
                O PAGAMENTO SOMENTE SERÁ CONFIRMADO APÓS VALIDAÇÃO REAL
              </p>
              <p className="mt-0.5 text-[11.5px] font-semibold text-[#D9822B] uppercase">
                AGUARDANDO CONFIRMAÇÃO DO MEIO DE PAGAMENTO UTILIZADO
              </p>
            </div>

            <div className="mt-5 flex items-center justify-between gap-3 pt-2 border-t border-[#ECEEF2]">
              <button
                type="button"
                onClick={() => onStepChange('form')}
                className="text-[13px] font-bold text-[#5B1F8A] hover:underline cursor-pointer"
              >
                Editar dados do formulário
              </button>
              <button
                type="button"
                onClick={onBackToDetails}
                className="text-[13px] font-bold text-[#1A1C1E] hover:text-[#0FA456] cursor-pointer"
              >
                Voltar ao pedido
              </button>
            </div>
          </section>
        )}
      </main>
    </div>
  );
}
