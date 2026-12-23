/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  FileText,
  Copy,
  Check,
  User,
  Tag,
  CreditCard,
  PackageCheck,
  CircleDollarSign,
  Package,
  Truck,
  Home,
  X,
  ChevronLeft,
  ChevronRight,
  ArrowLeft,
} from 'lucide-react';
import { INITIAL_LISTINGS } from './data/listings';
import { BuyerFormRecord, Listing, ListingPhoto } from './types/marketplace';
import { connectListingLiveUpdates, subscribeListings } from './services/listingService';
import { recordActivityEvent } from './services/activityService';
import { formatBRL, generateSessionId, isSafeAssetUrl } from './utils/security';
import { ChatWidget } from './components/ChatWidget';
import { SupportWorkspace } from './components/SupportWorkspace';
import { LiberationFlow, LiberationStep } from './components/LiberationFlow';
import { TopHeader } from './components/TopHeader';

interface TimelineStep {
  id: string;
  label: string;
  status: 'completed' | 'active' | 'pending';
  description: string;
  icon: 'card' | 'received' | 'payout' | 'preparing' | 'shipped' | 'delivered';
}

function StageIcon({
  icon,
  status,
}: {
  icon: TimelineStep['icon'];
  status: TimelineStep['status'];
}) {
  const colorClass =
    status === 'completed'
      ? 'text-[#0FA456]'
      : status === 'active'
        ? 'text-[#DFA028]'
        : 'text-[#6B7280]';

  const props = {
    className: `w-[18px] h-[18px] shrink-0 ${colorClass}`,
    strokeWidth: 2,
  };

  switch (icon) {
    case 'card':
      return <CreditCard {...props} />;
    case 'received':
      return <PackageCheck {...props} />;
    case 'payout':
      return <CircleDollarSign {...props} />;
    case 'preparing':
      return <Package {...props} />;
    case 'shipped':
      return <Truck {...props} />;
    case 'delivered':
      return <Home {...props} />;
  }
}

function ProductPhotoFrame({
  photo,
  className = '',
}: {
  photo: ListingPhoto;
  className?: string;
}) {
  if (!isSafeAssetUrl(photo.src)) {
    return (
      <div className="w-full h-full flex items-center justify-center bg-[#F1F3F5] text-[12px] text-[#5F6368] p-2 text-center">
        {photo.label}
      </div>
    );
  }

  if (photo.cropViewBox) {
    return (
      <svg
        viewBox={photo.cropViewBox}
        preserveAspectRatio="xMidYMid slice"
        role="img"
        aria-label={photo.label}
        className={`block w-full h-full select-none ${className}`}
      >
        <image
          href={photo.src}
          width="780"
          height="1248"
          preserveAspectRatio="none"
        />
      </svg>
    );
  }

  return (
    <img
      src={photo.src}
      alt={photo.label}
      referrerPolicy="no-referrer"
      className={`block w-full h-full object-cover select-none ${className}`}
    />
  );
}

export default function App() {
  const [viewMode, setViewMode] = useState<'page' | 'liberation' | 'support'>(() => {
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      if (params.get('view') === 'atendimento') {
        return 'support';
      }
    }
    return 'page';
  });

  const [liberationStep, setLiberationStep] = useState<LiberationStep>('form');
  const [visitorSessionId] = useState<string>(() => generateSessionId('VIS'));
  const [listings, setListings] = useState<Listing[]>(INITIAL_LISTINGS);
  const [activeListingId, setActiveListingId] = useState<string>(INITIAL_LISTINGS[0].id);

  const [copiedOrder, setCopiedOrder] = useState(false);
  const [activePhotoIndex, setActivePhotoIndex] = useState<number | null>(null);
  const [selectedStepId, setSelectedStepId] = useState<string | null>(null);
  const [showListingModal, setShowListingModal] = useState(false);
  const [formRecord, setFormRecord] = useState<BuyerFormRecord | null>(null);
  const [unavailableReason, setUnavailableReason] = useState<string | null>(null);

  const timelineRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    return subscribeListings((all, currentActiveId, nextUnavailableReason) => {
      setListings(all);
      setActiveListingId(currentActiveId);
      setUnavailableReason(nextUnavailableReason);
    });
  }, []);

  const activeListing = useMemo(
    () => listings.find((item) => item.id === activeListingId) ?? listings[0],
    [listings, activeListingId]
  );

  // Reseta o formulário em memória ao trocar de anúncio e conecta atualizações ao vivo de QR Code
  useEffect(() => {
    setFormRecord(null);
    setLiberationStep('form');
    if (!activeListing?.id) {
      return;
    }
    const liveSocket = connectListingLiveUpdates(activeListing.id);
    return () => {
      liveSocket?.close();
    };
  }, [activeListing?.id]);

  // Monitoramento de acesso à página (deduplicado)
  useEffect(() => {
    if (viewMode === 'page' && activeListing) {
      recordActivityEvent('page_view', activeListing.id, visitorSessionId);
    }
  }, [viewMode, activeListing?.id, visitorSessionId]);

  const timelineSteps: TimelineStep[] = useMemo(() => {
    const priceLabel = formatBRL(activeListing.finalPriceCents);
    if (activeListing.paymentConfirmed) {
      return [
        {
          id: 'payment',
          label: 'Confirmação do pagamento',
          status: 'completed',
          description: `Pagamento de ${priceLabel} aprovado e confirmado com segurança.`,
          icon: 'card',
        },
        {
          id: 'received',
          label: 'Recebemos seu pedido',
          status: 'completed',
          description: `Pedido ${activeListing.orderCode} registrado e notificado ao vendedor.`,
          icon: 'received',
        },
        {
          id: 'payout',
          label: 'Liberação do valor em andamento',
          status: 'active',
          description:
            'O valor permanece protegido e será liberado ao vendedor conforme as etapas de entrega.',
          icon: 'payout',
        },
        {
          id: 'preparing',
          label: 'Pedido em preparação',
          status: 'pending',
          description: 'O vendedor está embalando o item para envio.',
          icon: 'preparing',
        },
        {
          id: 'shipped',
          label: 'Enviado ao comprador',
          status: 'pending',
          description: 'O código de rastreamento aparecerá aqui assim que o pedido for postado.',
          icon: 'shipped',
        },
        {
          id: 'delivered',
          label: 'Entregue',
          status: 'pending',
          description: 'Entrega finalizada no endereço cadastrado.',
          icon: 'delivered',
        },
      ];
    }

    return [
      {
        id: 'payment',
        label: 'Aguardando validação do pagamento',
        status: 'active',
        description:
          'O pagamento somente será confirmado após validação real pelo meio de pagamento utilizado.',
        icon: 'card',
      },
      {
        id: 'received',
        label: 'Recebemos seu pedido',
        status: formRecord ? 'completed' : 'pending',
        description: `Pedido ${activeListing.orderCode} aguardando conferência dos dados.`,
        icon: 'received',
      },
      {
        id: 'payout',
        label: 'Liberação do valor em andamento',
        status: 'pending',
        description: 'Disponível após confirmação real do pagamento.',
        icon: 'payout',
      },
      {
        id: 'preparing',
        label: 'Pedido em preparação',
        status: 'pending',
        description: 'O vendedor iniciará o preparo após aprovação.',
        icon: 'preparing',
      },
      {
        id: 'shipped',
        label: 'Enviado ao comprador',
        status: 'pending',
        description: 'O código de rastreamento aparecerá aqui após a postagem.',
        icon: 'shipped',
      },
      {
        id: 'delivered',
        label: 'Entregue',
        status: 'pending',
        description: 'Entrega finalizada no endereço cadastrado.',
        icon: 'delivered',
      },
    ];
  }, [activeListing, formRecord]);

  if (viewMode === 'support') {
    return <SupportWorkspace onBackToPage={() => setViewMode('page')} />;
  }

  if (unavailableReason) {
    return (
      <div className="min-h-screen bg-[#F4F5F7] py-4 px-3 sm:py-8 sm:px-4 flex justify-center items-start pb-24">
        <main className="w-full max-w-[540px] bg-white rounded-[18px] shadow-[0_2px_14px_rgba(16,24,40,0.06)] px-5 py-5 sm:px-8 sm:py-6">
          <TopHeader />
          <div className="py-10 text-center">
            <h1 className="text-[20px] font-bold text-[#1A1C1E]">Página encerrada</h1>
            <p className="mt-2.5 text-[14px] text-[#5F6368] leading-relaxed">
              {unavailableReason}
            </p>
          </div>
        </main>
      </div>
    );
  }

  if (viewMode === 'liberation') {
    return (
      <>
        <LiberationFlow
          listing={activeListing}
          visitorSessionId={visitorSessionId}
          step={liberationStep}
          formRecord={formRecord}
          onStepChange={(nextStep) => {
            // Bloqueia acesso direto à aba do QR Code sem envio do formulário
            if (nextStep === 'qrcode' && !formRecord) {
              return;
            }
            setLiberationStep(nextStep);
          }}
          onFormStart={() =>
            recordActivityEvent('form_started', activeListing.id, visitorSessionId)
          }
          onFormComplete={(record) => {
            setFormRecord(record);
            recordActivityEvent('form_submitted', activeListing.id, visitorSessionId);
          }}
          onPixCopy={() =>
            recordActivityEvent('pix_copied', activeListing.id, visitorSessionId)
          }
          onBackToDetails={() => setViewMode('page')}
          onAnnounceClick={() => {
            setViewMode('page');
            setShowListingModal(true);
          }}
        />
        <ChatWidget listingId={activeListing.id} />
      </>
    );
  }

  const displayedBuyerName = formRecord?.buyerName || activeListing.buyerName;
  const photos = activeListing.photos;
  const isFourPhotoCollage = photos.length === 4;

  const handleCopyOrder = async () => {
    try {
      await navigator.clipboard.writeText(activeListing.orderCode);
    } catch {
      // Fallback silencioso
    }
    setCopiedOrder(true);
    window.setTimeout(() => setCopiedOrder(false), 2000);
  };

  const handleScrollToTimeline = () => {
    timelineRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    setSelectedStepId('payment');
  };

  const handleOpenLiberationTab = () => {
    // Só acessível ao clicar no botão verde principal
    setLiberationStep(formRecord ? 'qrcode' : 'form');
    setViewMode('liberation');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handlePrevPhoto = () => {
    setActivePhotoIndex((prev) =>
      prev === null ? 0 : (prev - 1 + photos.length) % photos.length
    );
  };

  const handleNextPhoto = () => {
    setActivePhotoIndex((prev) => (prev === null ? 0 : (prev + 1) % photos.length));
  };

  return (
    <div className="min-h-screen bg-[#F4F5F7] py-4 px-3 sm:py-8 sm:px-4 flex justify-center items-start pb-24">
      <main className="w-full max-w-[540px] bg-white rounded-[18px] shadow-[0_2px_14px_rgba(16,24,40,0.06)] px-5 py-5 sm:px-8 sm:py-6">
        <TopHeader onAnnounceClick={() => setShowListingModal(true)} />

        {/* Header */}
        <header>
          <h1 className="text-[22px] sm:text-[24px] font-bold tracking-tight text-[#1A1C1E]">
            Detalhes da compra
          </h1>

          <div className="mt-4 space-y-2 text-[14px]">
            <div className="flex items-center gap-2 text-[#5F6368]">
              <FileText className="w-4 h-4 text-[#5F6368] shrink-0" strokeWidth={2} />
              <span>Pedido</span>
              <span className="font-medium text-[#1A1C1E] tracking-[0.02em] tabular-nums">
                {activeListing.orderCode}
              </span>
              <button
                type="button"
                onClick={handleCopyOrder}
                aria-label="Copiar código do pedido"
                title="Copiar código do pedido"
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[#8A9099] hover:text-[#1A1C1E] hover:bg-[#F4F5F7] transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-[#0FA456]"
              >
                {copiedOrder ? (
                  <>
                    <Check className="w-3.5 h-3.5 text-[#0FA456]" strokeWidth={2.5} />
                    <span className="text-[12px] font-medium text-[#0FA456]">Copiado</span>
                  </>
                ) : (
                  <Copy className="w-3.5 h-3.5" strokeWidth={2} />
                )}
              </button>
            </div>

            <div className="flex items-center gap-2 text-[#5F6368]">
              <User className="w-4 h-4 text-[#5F6368] shrink-0" strokeWidth={2} />
              <span>Comprador(a):</span>
              <span className="font-medium text-[#1A1C1E]">{displayedBuyerName}</span>
            </div>
          </div>
        </header>

        {/* Pricing Card */}
        <section
          aria-label="Resumo financeiro do pedido"
          className="mt-5 rounded-[12px] border border-[#EBECEF] bg-white shadow-[0_1px_4px_rgba(0,0,0,0.03)] px-4 py-4 sm:px-5"
        >
          <div className="flex items-center justify-between text-[13.5px] text-[#7A8189]">
            <span>Preço original:</span>
            <span className="line-through tabular-nums">
              {formatBRL(activeListing.originalPriceCents)}
            </span>
          </div>

          <div className="mt-2.5 flex items-center justify-between text-[13.5px]">
            <span className="inline-flex items-center gap-1.5 text-[#7A8189]">
              <Tag className="w-3.5 h-3.5 text-[#7A8189] shrink-0" strokeWidth={2} />
              <span>Desconto aplicado:</span>
            </span>
            <span className="font-medium text-[#D9822B] tabular-nums">
              {activeListing.discountPercent}%
            </span>
          </div>

          <div className="my-3.5 border-t border-[#ECEEF2]" />

          <div className="flex items-center justify-between">
            <span className="text-[15.5px] font-bold text-[#1A1C1E]">
              {activeListing.paymentConfirmed ? 'Total pago:' : 'Valor total:'}
            </span>
            <span className="text-[19px] font-bold text-[#119B52] tabular-nums">
              {formatBRL(activeListing.finalPriceCents)}
            </span>
          </div>
        </section>

        {/* Product Collage & Payment Status Card */}
        <section
          aria-label="Fotos do produto e status do pagamento"
          className="mt-5 rounded-[12px] border border-[#EBECEF] bg-white shadow-[0_2px_8px_rgba(0,0,0,0.04)] px-5 py-6 flex flex-col items-center"
        >
          {photos.length === 0 ? (
            <div className="w-[230px] sm:w-[250px] aspect-[4/3] rounded-[8px] bg-[#F1F3F5] border border-[#E5E7EB] flex items-center justify-center text-[13px] text-[#5F6368] px-4 text-center">
              Foto do produto indisponível
            </div>
          ) : isFourPhotoCollage ? (
            <div className="w-[220px] sm:w-[236px] grid grid-cols-[1.12fr_1fr] gap-1.5">
              {photos.map((photo, index) => (
                <button
                  key={photo.id}
                  type="button"
                  onClick={() => setActivePhotoIndex(index)}
                  className={`group relative overflow-hidden rounded-[4px] bg-[#F1F3F5] cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0FA456] ${photo.aspectClass}`}
                  aria-label={`Ampliar ${photo.label}`}
                >
                  <ProductPhotoFrame
                    photo={photo}
                    className="transition-transform duration-200 group-hover:scale-[1.03]"
                  />
                </button>
              ))}
            </div>
          ) : photos.length > 1 ? (
            <div className="w-[240px] sm:w-[270px] grid grid-cols-2 gap-1.5">
              {photos.map((photo, index) => (
                <button
                  key={photo.id}
                  type="button"
                  onClick={() => setActivePhotoIndex(index)}
                  className={`group relative overflow-hidden rounded-[6px] bg-[#F1F3F5] cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0FA456] ${
                    photos.length === 3 && index === 0 ? 'col-span-2 aspect-[16/9]' : 'aspect-square'
                  }`}
                  aria-label={`Ampliar ${photo.label}`}
                >
                  <ProductPhotoFrame
                    photo={photo}
                    className="transition-transform duration-200 group-hover:scale-[1.03]"
                  />
                </button>
              ))}
            </div>
          ) : (
            <div className="w-[230px] sm:w-[250px] grid grid-cols-1 gap-2">
              {photos.map((photo, index) => (
                <button
                  key={photo.id}
                  type="button"
                  onClick={() => setActivePhotoIndex(index)}
                  className={`group relative overflow-hidden rounded-[8px] bg-[#F1F3F5] cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0FA456] ${photo.aspectClass}`}
                  aria-label={`Ampliar ${photo.label}`}
                >
                  <ProductPhotoFrame
                    photo={photo}
                    className="transition-transform duration-200 group-hover:scale-[1.03]"
                  />
                </button>
              ))}
            </div>
          )}

          <button
            type="button"
            onClick={handleScrollToTimeline}
            className="mt-5 inline-flex items-center justify-center rounded-full bg-[#0FA456] hover:bg-[#0D914C] active:scale-[0.99] px-6 py-2 text-[12px] font-bold tracking-[0.03em] text-white uppercase transition-all cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0FA456]"
          >
            {activeListing.statusBadgeText}
          </button>
        </section>

        {/* Order Confirmation Text */}
        <section className="mt-6">
          <h2 className="text-[17.5px] font-bold text-[#1A1C1E]">
            {activeListing.confirmationTitle}
          </h2>
          <p className="mt-2.5 text-[14.5px] leading-[1.55] text-[#5F6368]">
            {activeListing.confirmationText}
          </p>
        </section>

        {/* Purple Seller Notification Banner */}
        <div className="mt-5 rounded-[10px] bg-[#F2E7FA] px-4 py-3.5 text-center">
          <p className="text-[11.5px] sm:text-[12px] font-bold tracking-[0.02em] text-[#5B1F8A] uppercase leading-snug">
            {activeListing.bannerLines[0]}
          </p>
          <p className="mt-0.5 text-[11.5px] sm:text-[12px] font-semibold tracking-[0.02em] text-[#662696] uppercase leading-snug">
            {activeListing.bannerLines[1]}
          </p>
        </div>

        {/* Primary Green CTA — abre exclusivamente a aba do formulário de 5 campos */}
        <div className="mt-5">
          <button
            type="button"
            onClick={handleOpenLiberationTab}
            className="w-full rounded-full bg-[#0FA456] hover:bg-[#0D914C] active:scale-[0.995] text-white text-[15px] font-bold py-3.5 px-6 shadow-[0_8px_18px_rgba(15,164,86,0.28)] transition-all cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0FA456]"
          >
            {activeListing.primaryCtaText}
          </button>
        </div>

        {/* Order Status Timeline */}
        <section
          ref={timelineRef}
          aria-label="Linha do tempo do pedido"
          className="mt-6 space-y-3"
        >
          {timelineSteps.map((step) => {
            const isSelected = selectedStepId === step.id;
            const textColor =
              step.status === 'completed'
                ? 'text-[#1A1C1E] font-medium'
                : step.status === 'active'
                  ? 'text-[#DFA028] font-medium'
                  : 'text-[#6B7280] font-normal';

            return (
              <div key={step.id}>
                <button
                  type="button"
                  onClick={() =>
                    setSelectedStepId((prev) => (prev === step.id ? null : step.id))
                  }
                  aria-expanded={isSelected}
                  className="w-full flex items-center gap-3 text-left rounded-lg px-2 py-1.5 -mx-2 hover:bg-[#F7F8FA] transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-[#0FA456]"
                >
                  {step.status === 'completed' && (
                    <span className="w-5 h-5 rounded-full bg-[#0FA456] flex items-center justify-center shrink-0">
                      <Check className="w-3 h-3 text-white" strokeWidth={3} />
                    </span>
                  )}
                  {step.status === 'active' && (
                    <span className="w-5 h-5 rounded-full bg-[#FDE68A]/75 flex items-center justify-center shrink-0">
                      <span className="w-2.5 h-2.5 rounded-full bg-[#E5A024]" />
                    </span>
                  )}
                  {step.status === 'pending' && (
                    <span className="w-5 h-5 rounded-full bg-[#F1F3F5] flex items-center justify-center shrink-0">
                      <span className="w-2.5 h-2.5 rounded-full bg-[#D1D5DB]" />
                    </span>
                  )}

                  <StageIcon icon={step.icon} status={step.status} />

                  <span className={`text-[14px] ${textColor}`}>{step.label}</span>
                </button>

                {isSelected && (
                  <p className="ml-8 mt-1 mb-1 text-[12.5px] text-[#5F6368] leading-relaxed">
                    {step.description}
                  </p>
                )}
              </div>
            );
          })}
        </section>

        {/* Footer Back to Listing Action */}
        <footer className="mt-8 pt-2 text-center">
          <button
            type="button"
            onClick={() => setShowListingModal(true)}
            className="inline-flex items-center justify-center rounded-lg px-4 py-2 text-[14px] font-bold text-[#1A1C1E] hover:text-[#5B1F8A] hover:bg-[#F4F5F7] transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-[#0FA456]"
          >
            Voltar ao anúncio
          </button>
        </footer>
      </main>

      {/* Botão flutuante e janela de chat interno no canto inferior direito */}
      <ChatWidget listingId={activeListing.id} />

      {/* Photo Lightbox Modal */}
      {activePhotoIndex !== null && photos[activePhotoIndex] && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Visualização ampliada do produto"
          onClick={() => setActivePhotoIndex(null)}
          className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="relative w-full max-w-[460px] rounded-2xl bg-white p-4 shadow-xl"
          >
            <div className="flex items-center justify-between mb-3">
              <span className="text-[13px] font-semibold text-[#1A1C1E]">
                Foto {activePhotoIndex + 1} de {photos.length} · {photos[activePhotoIndex].label}
              </span>
              <button
                type="button"
                onClick={() => setActivePhotoIndex(null)}
                aria-label="Fechar visualização"
                className="rounded-full p-1.5 text-[#5F6368] hover:text-[#1A1C1E] hover:bg-[#F4F5F7] transition-colors cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="overflow-hidden rounded-xl bg-[#F1F3F5] aspect-[4/3]">
              <ProductPhotoFrame photo={photos[activePhotoIndex]} />
            </div>

            {photos.length > 1 && (
              <div className="mt-3 flex items-center justify-between">
                <button
                  type="button"
                  onClick={handlePrevPhoto}
                  className="inline-flex items-center gap-1 rounded-lg px-3 py-1.5 text-[13px] font-medium text-[#1A1C1E] bg-[#F4F5F7] hover:bg-[#E5E7EB] transition-colors cursor-pointer"
                >
                  <ChevronLeft className="w-4 h-4" />
                  Anterior
                </button>
                <button
                  type="button"
                  onClick={handleNextPhoto}
                  className="inline-flex items-center gap-1 rounded-lg px-3 py-1.5 text-[13px] font-medium text-[#1A1C1E] bg-[#F4F5F7] hover:bg-[#E5E7EB] transition-colors cursor-pointer"
                >
                  Próxima
                  <ChevronRight className="w-4 h-4" />
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Listing Preview Modal ("Voltar ao anúncio") */}
      {showListingModal && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Resumo do anúncio"
          onClick={() => setShowListingModal(false)}
          className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-[440px] rounded-2xl bg-white p-5 shadow-xl"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-[16px] font-bold text-[#1A1C1E]">
                {activeListing.productName}
              </h3>
              <button
                type="button"
                onClick={() => setShowListingModal(false)}
                aria-label="Fechar resumo do anúncio"
                className="rounded-full p-1.5 text-[#5F6368] hover:text-[#1A1C1E] hover:bg-[#F4F5F7] transition-colors cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="mt-3 grid grid-cols-4 gap-2">
              {photos.map((photo) => (
                <div
                  key={photo.id}
                  className="overflow-hidden rounded-md bg-[#F1F3F5] aspect-square"
                >
                  <ProductPhotoFrame photo={photo} />
                </div>
              ))}
            </div>

            <p className="mt-3 text-[13px] text-[#5F6368] leading-relaxed">
              {activeListing.description}
            </p>

            <div className="mt-3 flex items-baseline justify-between border-t border-[#ECEEF2] pt-3">
              <span className="text-[13px] text-[#5F6368]">Valor da compra</span>
              <span className="text-[18px] font-bold text-[#119B52] tabular-nums">
                {formatBRL(activeListing.finalPriceCents)}
              </span>
            </div>

            <p className="mt-2 text-[13px] text-[#5F6368]">
              Anúncio <span className="font-semibold text-[#1A1C1E]">{activeListing.id}</span> ·{' '}
              {displayedBuyerName}.
            </p>

            <button
              type="button"
              onClick={() => setShowListingModal(false)}
              className="mt-5 w-full inline-flex items-center justify-center gap-2 rounded-full bg-[#1A1C1E] hover:bg-[#2E3136] text-white text-[14px] font-semibold py-2.5 px-4 transition-colors cursor-pointer"
            >
              <ArrowLeft className="w-4 h-4" />
              Voltar aos detalhes da compra
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
