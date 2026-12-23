/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useState } from 'react';
import {
  ArrowLeft,
  Headphones,
  MessageSquare,
  Package,
  Activity,
  Send,
  XCircle,
  Plus,
  Trash2,
  QrCode,
  Clock,
  CheckCircle2,
} from 'lucide-react';
import { ActivityEvent, ChatSession, Listing } from '../types/marketplace';
import {
  cleanupAgentSessionsWithKeyAsync,
  cleanupInactiveAndClosedSessions,
  closeAgentSessionWithKeyAsync,
  closeChatSession,
  connectAgentWebSocket,
  createChatSession,
  expireSessionNow,
  fetchAgentSessionsAsync,
  markSessionRead,
  sendAgentMessageWithKeyAsync,
  sendChatMessage,
  subscribeChatSessions,
} from '../services/chatService';
import {
  createDynamicListing,
  fetchAllListingsForOperatorAsync,
  setActiveListingId,
  subscribeListings,
  updateListingAndPix,
  updateListingPixViaApiAsync,
} from '../services/listingService';
import {
  clearActivityEvents,
  fetchActivityEventsForOperatorAsync,
  recordActivityEvent,
  subscribeActivityEvents,
} from '../services/activityService';
import { isExternalApiEnabled } from '../services/apiClient';
import { formatBRL, sanitizePlainText } from '../utils/security';
import { PixQrCanvas } from './PixQrCanvas';

interface SupportWorkspaceProps {
  onBackToPage: () => void;
}

type WorkspaceTab = 'atendimento' | 'anuncios' | 'monitoramento';

const EVENT_LABELS: Record<ActivityEvent['type'], string> = {
  page_view: 'Acesso à página',
  form_started: 'Início do formulário',
  form_submitted: 'Envio do formulário',
  pix_copied: 'Cópia do código Pix',
  chat_started: 'Início de conversa no chat',
};

function formatDateTime(iso: string | number): string {
  try {
    return new Date(iso).toLocaleString('pt-BR', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return '—';
  }
}

export function SupportWorkspace({ onBackToPage }: SupportWorkspaceProps) {
  const externalApi = isExternalApiEnabled();
  const [operatorKey, setOperatorKey] = useState<string>('');
  const [operatorKeyInput, setOperatorKeyInput] = useState<string>('');
  const [authError, setAuthError] = useState<string>('');
  const [agentWsConnected, setAgentWsConnected] = useState<boolean>(false);

  const [tab, setTab] = useState<WorkspaceTab>('atendimento');
  const [sessions, setSessions] = useState<ChatSession[]>([]);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(() => {
    if (typeof window !== 'undefined') {
      const fromUrl = new URLSearchParams(window.location.search).get('session');
      return fromUrl ? sanitizePlainText(fromUrl, 40) : null;
    }
    return null;
  });
  const [agentReply, setAgentReply] = useState('');
  const [replyError, setReplyError] = useState('');

  const [listings, setListings] = useState<Listing[]>([]);
  const [activeListingId, setActiveId] = useState<string>('');
  const [editingListingId, setEditingListingId] = useState<string>('');
  const [editForm, setEditForm] = useState({
    productName: '',
    description: '',
    priceReais: '1650.00',
    pixRecipientName: '',
    pixInstitution: '',
    pixKey: '',
    customPixPayload: '',
    paymentConfirmed: true,
  });
  const [listingSaveFeedback, setListingSaveFeedback] = useState('');

  const [newAdForm, setNewAdForm] = useState({
    id: '',
    productName: '',
    description: '',
    priceReais: '450.00',
    pixRecipientName: 'Vendedor Demonstração',
    pixInstitution: 'Banco Demonstração S.A.',
    pixKey: 'vendas@demo.exemplo',
  });
  const [showNewAd, setShowNewAd] = useState(false);

  const [events, setEvents] = useState<ActivityEvent[]>([]);

  useEffect(() => {
    const unsubChat = subscribeChatSessions((all) => {
      setSessions(all);
      if (all.length > 0 && !selectedSessionId) {
        setSelectedSessionId(all[0].id);
      }
    });
    const unsubListings = subscribeListings((all, currentActiveId) => {
      setListings(all);
      setActiveId(currentActiveId);
      setEditingListingId((prev) => prev || currentActiveId);
    });
    const unsubEvents = subscribeActivityEvents(setEvents);

    return () => {
      unsubChat();
      unsubListings();
      unsubEvents();
    };
  }, [selectedSessionId]);

  useEffect(() => {
    if (!externalApi || !operatorKey) {
      setAgentWsConnected(false);
      return;
    }

    const syncAllFromBackend = () => {
      void fetchAgentSessionsAsync(operatorKey).catch(() => undefined);
      void fetchAllListingsForOperatorAsync(operatorKey).catch(() => undefined);
      void fetchActivityEventsForOperatorAsync(operatorKey).catch(() => undefined);
    };

    syncAllFromBackend();
    const agentSocket = connectAgentWebSocket(
      operatorKey,
      syncAllFromBackend,
      setAgentWsConnected
    );

    return () => {
      agentSocket?.close();
    };
  }, [externalApi, operatorKey]);

  const handleOperatorAuthenticate = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError('');
    const candidate = operatorKeyInput.trim();
    if (!candidate) {
      setAuthError('Informe a chave de acesso do operador.');
      return;
    }
    try {
      await fetchAgentSessionsAsync(candidate);
      await fetchAllListingsForOperatorAsync(candidate);
      await fetchActivityEventsForOperatorAsync(candidate);
      setOperatorKey(candidate);
      setOperatorKeyInput('');
    } catch {
      setAuthError('Chave de operador inválida ou servidor indisponível.');
    }
  };

  const selectedSession = sessions.find((s) => s.id === selectedSessionId) ?? sessions[0] ?? null;

  useEffect(() => {
    if (selectedSession && selectedSession.unreadForAgent > 0) {
      markSessionRead(selectedSession.id, 'agent');
    }
  }, [selectedSession?.id, selectedSession?.unreadForAgent]);

  const editingListing =
    listings.find((l) => l.id === editingListingId) ?? listings[0] ?? null;

  useEffect(() => {
    if (!editingListing) {
      return;
    }
    setEditForm({
      productName: editingListing.productName,
      description: editingListing.description,
      priceReais: (editingListing.finalPriceCents / 100).toFixed(2),
      pixRecipientName: editingListing.pixRecipientName,
      pixInstitution: editingListing.pixInstitution,
      pixKey: editingListing.pixKey,
      customPixPayload: '',
      paymentConfirmed: editingListing.paymentConfirmed,
    });
  }, [editingListing?.id, editingListing?.qrVersion]);

  const handleSendAgentReply = async (e: React.FormEvent) => {
    e.preventDefault();
    setReplyError('');
    if (!selectedSession) {
      return;
    }

    if (externalApi && operatorKey) {
      try {
        const res = await sendAgentMessageWithKeyAsync({
          integrationKey: operatorKey,
          sessionId: selectedSession.id,
          rawText: agentReply,
        });
        if (!res.ok) {
          setReplyError(res.error || 'Erro ao enviar resposta.');
          return;
        }
        setAgentReply('');
        return;
      } catch {
        setReplyError('Falha ao enviar resposta ao servidor.');
        return;
      }
    }

    const res = sendChatMessage({
      sessionId: selectedSession.id,
      sender: 'agent',
      rawText: agentReply,
    });

    if (!res.ok) {
      setReplyError(res.error || 'Erro ao enviar resposta.');
      return;
    }
    setAgentReply('');
  };

  const handleSimulateClientSession = () => {
    const targetListing = activeListingId || listings[0]?.id || 'HOZOISJLT';
    const created = createChatSession(targetListing, {
      bindToCurrentClientTab: false,
      clientLabel: `Visitante ${Math.floor(100 + Math.random() * 900)}`,
    });
    sendChatMessage({
      sessionId: created.id,
      sender: 'client',
      rawText: `Olá, gostaria de tirar uma dúvida sobre o anúncio ${targetListing}.`,
      clientToken: created.sessionToken,
    });
    recordActivityEvent('chat_started', targetListing, created.id);
    setSelectedSessionId(created.id);
  };

  const handleSaveListingChanges = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingListing) {
      return;
    }
    const parsedPrice = Math.round(Number(editForm.priceReais.replace(',', '.')) * 100);

    if (externalApi && operatorKey) {
      try {
        const updatedRemote = await updateListingPixViaApiAsync(operatorKey, editingListing.id, {
          pixRecipientName: editForm.pixRecipientName,
          pixInstitution: editForm.pixInstitution,
          pixKey: editForm.pixKey,
          pixPayload: editForm.customPixPayload || undefined,
          finalPriceCents: Number.isFinite(parsedPrice) && parsedPrice > 0 ? parsedPrice : undefined,
        });
        setListingSaveFeedback(
          `Anúncio ${updatedRemote.id} e QR Code Pix atualizados na API (v${updatedRemote.qrVersion}).`
        );
        window.setTimeout(() => setListingSaveFeedback(''), 3500);
        return;
      } catch {
        setListingSaveFeedback('Erro ao salvar alterações na API.');
        return;
      }
    }

    const updated = updateListingAndPix(editingListing.id, {
      productName: editForm.productName,
      description: editForm.description,
      finalPriceCents: Number.isFinite(parsedPrice) && parsedPrice > 0 ? parsedPrice : undefined,
      pixRecipientName: editForm.pixRecipientName,
      pixInstitution: editForm.pixInstitution,
      pixKey: editForm.pixKey,
      customPixPayload: editForm.customPixPayload,
      paymentConfirmed: editForm.paymentConfirmed,
    });

    if (updated) {
      setListingSaveFeedback(
        `Anúncio ${updated.id} e QR Code Pix atualizados (v${updated.qrVersion}).`
      );
      window.setTimeout(() => setListingSaveFeedback(''), 3500);
    }
  };

  const handleCreateNewListing = (e: React.FormEvent) => {
    e.preventDefault();
    const parsedPrice = Math.round(Number(newAdForm.priceReais.replace(',', '.')) * 100);
    const created = createDynamicListing({
      id: sanitizePlainText(newAdForm.id, 32) || `OLX${Date.now().toString().slice(-6)}`,
      productName: newAdForm.productName,
      description: newAdForm.description,
      priceCents: Number.isFinite(parsedPrice) && parsedPrice > 0 ? parsedPrice : 15000,
      photoUrl: '/src/assets/images/product_espresso_demo_1796899653297.jpg',
      pixRecipientName: newAdForm.pixRecipientName,
      pixInstitution: newAdForm.pixInstitution,
      pixKey: newAdForm.pixKey,
    });

    setEditingListingId(created.id);
    setShowNewAd(false);
    setNewAdForm({
      id: '',
      productName: '',
      description: '',
      priceReais: '450.00',
      pixRecipientName: 'Vendedor Demonstração',
      pixInstitution: 'Banco Demonstração S.A.',
      pixKey: 'vendas@demo.exemplo',
    });
    setListingSaveFeedback(`Novo anúncio ${created.id} criado e ativado na página.`);
  };

  const activeCount = sessions.filter((s) => s.status === 'active').length;

  if (externalApi && !operatorKey) {
    return (
      <div className="min-h-screen bg-[#F4F5F7] py-10 px-4 flex justify-center items-start">
        <div className="w-full max-w-[440px] bg-white rounded-[18px] shadow-[0_2px_14px_rgba(16,24,40,0.06)] p-6 sm:p-8">
          <div className="flex items-center gap-3 mb-4">
            <div className="w-10 h-10 rounded-full bg-[#F2E7FA] text-[#5B1F8A] flex items-center justify-center shrink-0">
              <Headphones className="w-5 h-5" />
            </div>
            <div>
              <h1 className="text-[18px] font-bold text-[#1A1C1E]">
                Acesso ao Painel de Atendimento
              </h1>
              <p className="text-[12.5px] text-[#5F6368]">
                Informe a chave de integração do operador para responder em tempo real.
              </p>
            </div>
          </div>

          <form onSubmit={handleOperatorAuthenticate} className="space-y-3">
            <input
              type="password"
              value={operatorKeyInput}
              onChange={(e) => setOperatorKeyInput(e.target.value)}
              placeholder="Chave de integração do servidor"
              aria-label="Chave de integração do servidor"
              className="w-full rounded-[10px] border border-[#D5D9E0] px-3.5 py-2.5 text-[14px] focus:outline-none focus:border-[#0FA456]"
            />
            {authError && (
              <p className="text-[12.5px] text-[#B91C1C]" role="alert">
                {authError}
              </p>
            )}
            <button
              type="submit"
              className="w-full rounded-full bg-[#0FA456] hover:bg-[#0D914C] text-white text-[14px] font-bold py-2.5 px-5 cursor-pointer"
            >
              Entrar no atendimento
            </button>
          </form>

          <button
            type="button"
            onClick={onBackToPage}
            className="mt-4 w-full text-center text-[13px] font-semibold text-[#5F6368] hover:text-[#1A1C1E] cursor-pointer"
          >
            Voltar à página do pedido
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#F4F5F7] py-4 px-3 sm:py-8 sm:px-6">
      <div className="max-w-[960px] mx-auto space-y-5">
        {/* Cabeçalho da Interface Separada no mesmo estilo da página */}
        <header className="bg-white rounded-[18px] shadow-[0_2px_14px_rgba(16,24,40,0.06)] px-5 py-5 sm:px-7 flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-full bg-[#F2E7FA] text-[#5B1F8A] flex items-center justify-center shrink-0">
              <Headphones className="w-5 h-5" />
            </div>
            <div>
              <h1 className="text-[19px] sm:text-[21px] font-bold tracking-tight text-[#1A1C1E]">
                Central de Atendimento e Gestão
              </h1>
              <p className="text-[13px] text-[#5F6368]">
                <span className="font-semibold text-[#D9822B]">{activeCount} atendimento(s) ativo(s)</span>
                {' · '}Anúncio ativo:{' '}
                <strong className="text-[#5B1F8A]">{activeListingId}</strong>
                {externalApi && (
                  <span> · {agentWsConnected ? 'Tempo real ativo' : 'Sincronizando...'}</span>
                )}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onBackToPage}
            className="inline-flex items-center gap-2 rounded-full bg-[#0FA456] hover:bg-[#0D914C] text-white text-[13.5px] font-bold px-5 py-2.5 shadow-[0_8px_18px_rgba(15,164,86,0.28)] transition-all cursor-pointer"
          >
            <ArrowLeft className="w-4 h-4" />
            Voltar à página do pedido
          </button>
        </header>

        {/* Navegação por abas no estilo roxo/verde/laranja */}
        <nav
          aria-label="Módulos de atendimento"
          className="bg-white rounded-[16px] p-1.5 border border-[#EBECEF] shadow-[0_1px_6px_rgba(0,0,0,0.03)] flex flex-wrap gap-1.5"
        >
          <button
            type="button"
            onClick={() => setTab('atendimento')}
            className={`flex-1 min-w-[160px] inline-flex items-center justify-center gap-2 rounded-[12px] px-4 py-2.5 text-[13.5px] font-bold transition-colors cursor-pointer ${
              tab === 'atendimento'
                ? 'bg-[#0FA456] text-white shadow-[0_4px_12px_rgba(15,164,86,0.22)]'
                : 'text-[#5F6368] hover:bg-[#F2E7FA]/60 hover:text-[#5B1F8A]'
            }`}
          >
            <MessageSquare className="w-4 h-4" />
            Conversas ({sessions.length})
          </button>

          <button
            type="button"
            onClick={() => setTab('anuncios')}
            className={`flex-1 min-w-[160px] inline-flex items-center justify-center gap-2 rounded-[12px] px-4 py-2.5 text-[13.5px] font-bold transition-colors cursor-pointer ${
              tab === 'anuncios'
                ? 'bg-[#5B1F8A] text-white shadow-[0_4px_12px_rgba(91,31,138,0.22)]'
                : 'text-[#5F6368] hover:bg-[#F2E7FA]/60 hover:text-[#5B1F8A]'
            }`}
          >
            <Package className="w-4 h-4" />
            Anúncios e QR Code Pix ({listings.length})
          </button>

          <button
            type="button"
            onClick={() => setTab('monitoramento')}
            className={`flex-1 min-w-[160px] inline-flex items-center justify-center gap-2 rounded-[12px] px-4 py-2.5 text-[13.5px] font-bold transition-colors cursor-pointer ${
              tab === 'monitoramento'
                ? 'bg-[#D9822B] text-white shadow-[0_4px_12px_rgba(217,130,43,0.22)]'
                : 'text-[#5F6368] hover:bg-[#FFF7ED] hover:text-[#D9822B]'
            }`}
          >
            <Activity className="w-4 h-4" />
            Monitoramento ({events.length})
          </button>
        </nav>

        {/* ABA 1: ATENDIMENTO MULTI-CLIENTES */}
        {tab === 'atendimento' && (
          <div className="grid grid-cols-1 lg:grid-cols-[320px_1fr] gap-5 items-start">
            {/* Lista de sessões */}
            <aside className="bg-white rounded-[16px] border border-[#EBECEF] p-4 shadow-[0_2px_10px_rgba(16,24,40,0.04)]">
              <div className="flex items-center justify-between gap-2 mb-3">
                <h2 className="text-[15px] font-bold text-[#1A1C1E]">Sessões de clientes</h2>
                <button
                  type="button"
                  onClick={handleSimulateClientSession}
                  className="inline-flex items-center gap-1 rounded-full bg-[#F2E7FA] hover:bg-[#E7D4F6] text-[#5B1F8A] text-[12px] font-semibold px-3 py-1 transition-colors cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  Simular cliente
                </button>
              </div>

              <div className="space-y-2 max-h-[380px] overflow-y-auto">
                {sessions.length === 0 ? (
                  <p className="text-[13px] text-[#5F6368] py-6 text-center">
                    Nenhuma conversa iniciada ainda. Clique em "Atendimento" no canto da página ou
                    simule um cliente acima.
                  </p>
                ) : (
                  sessions.map((s) => {
                    const isSelected = selectedSession?.id === s.id;
                    return (
                      <button
                        key={s.id}
                        type="button"
                        onClick={() => {
                          setSelectedSessionId(s.id);
                          markSessionRead(s.id, 'agent');
                        }}
                        className={`w-full text-left rounded-[12px] border p-3 transition-colors cursor-pointer ${
                          isSelected
                            ? 'border-[#0FA456] bg-[#F0FDF4]'
                            : 'border-[#EBECEF] bg-white hover:bg-[#F8F9FA]'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[13.5px] font-bold text-[#1A1C1E] truncate">
                            {s.clientLabel}
                          </span>
                          <span
                            className={`text-[11px] font-semibold ${
                              s.status === 'active'
                                ? 'text-[#0FA456]'
                                : s.status === 'expired'
                                  ? 'text-[#D9822B]'
                                  : 'text-[#6B7280]'
                            }`}
                          >
                            {s.status === 'active'
                              ? 'Ativo'
                              : s.status === 'expired'
                                ? 'Expirado'
                                : 'Encerrado'}
                          </span>
                        </div>
                        <div className="mt-1 flex items-center justify-between text-[11.5px] text-[#5F6368]">
                          <span>
                            {s.id} · {s.listingId}
                          </span>
                          {s.unreadForAgent > 0 && (
                            <span className="min-w-[18px] h-[18px] px-1 rounded-full bg-[#0FA456] text-white text-[10.5px] font-bold inline-flex items-center justify-center tabular-nums">
                              {s.unreadForAgent}
                            </span>
                          )}
                        </div>
                      </button>
                    );
                  })
                )}
              </div>

              {sessions.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    if (externalApi && operatorKey) {
                      void cleanupAgentSessionsWithKeyAsync(operatorKey).then(() =>
                        fetchAgentSessionsAsync(operatorKey)
                      );
                    } else {
                      cleanupInactiveAndClosedSessions();
                    }
                  }}
                  className="mt-3 w-full inline-flex items-center justify-center gap-1.5 rounded-lg border border-[#EBECEF] py-2 px-3 text-[12px] font-medium text-[#5F6368] hover:text-[#1A1C1E] hover:bg-[#F8F9FA] transition-colors cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  Limpar encerradas / expiradas
                </button>
              )}
            </aside>

            {/* Conversa selecionada */}
            <section className="bg-white rounded-[16px] border border-[#EBECEF] shadow-[0_2px_10px_rgba(16,24,40,0.04)] overflow-hidden flex flex-col min-h-[460px]">
              {selectedSession ? (
                <>
                  <div className="px-5 py-3.5 border-b border-[#EBECEF] flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <h2 className="text-[15.5px] font-bold text-[#1A1C1E]">
                        {selectedSession.clientLabel} · Sessão {selectedSession.id}
                      </h2>
                      <p className="text-[12px] text-[#5F6368]">
                        Anúncio {selectedSession.listingId} · Última atividade:{' '}
                        {formatDateTime(selectedSession.lastActivityAt)}
                      </p>
                    </div>

                    {selectedSession.status === 'active' && (
                      <div className="flex items-center gap-2">
                        {!externalApi && (
                          <button
                            type="button"
                            onClick={() => expireSessionNow(selectedSession.id)}
                            className="inline-flex items-center gap-1 rounded-lg border border-[#EBECEF] px-2.5 py-1.5 text-[12px] font-medium text-[#5F6368] hover:bg-[#F8F9FA] cursor-pointer"
                          >
                            <Clock className="w-3.5 h-3.5" />
                            Testar expiração
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => {
                            if (externalApi && operatorKey) {
                              void closeAgentSessionWithKeyAsync(operatorKey, selectedSession.id);
                            } else {
                              closeChatSession(selectedSession.id);
                            }
                          }}
                          className="inline-flex items-center gap-1 rounded-lg bg-[#FEE2E2] hover:bg-[#FECACA] text-[#B91C1C] px-3 py-1.5 text-[12px] font-semibold cursor-pointer"
                        >
                          <XCircle className="w-3.5 h-3.5" />
                          Encerrar conversa
                        </button>
                      </div>
                    )}
                  </div>

                  <div className="flex-1 bg-[#F8F9FA] p-4 space-y-3 overflow-y-auto max-h-[340px]">
                    {selectedSession.messages.map((msg) => {
                      if (msg.sender === 'system') {
                        return (
                          <div
                            key={msg.id}
                            className="rounded-[10px] bg-[#F2E7FA] px-3.5 py-2 text-[12px] text-[#5B1F8A] text-center"
                          >
                            {msg.text}
                          </div>
                        );
                      }
                      const isAgent = msg.sender === 'agent';
                      return (
                        <div
                          key={msg.id}
                          className={`flex flex-col ${isAgent ? 'items-end' : 'items-start'}`}
                        >
                          <div
                            className={`max-w-[78%] rounded-[12px] px-3.5 py-2 text-[13.5px] break-words ${
                              isAgent
                                ? 'bg-[#1A1C1E] text-white'
                                : 'bg-white border border-[#EBECEF] text-[#1A1C1E]'
                            }`}
                          >
                            {msg.text}
                          </div>
                          <span className="mt-1 text-[11px] text-[#7A8189] tabular-nums">
                            {isAgent ? 'Atendente' : selectedSession.clientLabel} ·{' '}
                            {formatDateTime(msg.timestamp)}
                          </span>
                        </div>
                      );
                    })}
                  </div>

                  {selectedSession.status === 'active' ? (
                    <form
                      onSubmit={handleSendAgentReply}
                      className="p-3.5 border-t border-[#EBECEF] bg-white"
                    >
                      {replyError && (
                        <p className="mb-2 text-[12px] font-medium text-[#B91C1C]" role="alert">
                          {replyError}
                        </p>
                      )}
                      <div className="flex items-center gap-2">
                        <input
                          type="text"
                          value={agentReply}
                          onChange={(e) => setAgentReply(e.target.value)}
                          maxLength={500}
                          placeholder="Responder ao cliente..."
                          className="flex-1 rounded-full border border-[#D5D9E0] bg-[#F8F9FA] px-4 py-2.5 text-[13.5px] focus:outline-none focus:border-[#0FA456]"
                        />
                        <button
                          type="submit"
                          className="inline-flex items-center gap-1.5 rounded-full bg-[#0FA456] hover:bg-[#0D914C] text-white text-[13.5px] font-bold px-5 py-2.5 cursor-pointer"
                        >
                          <Send className="w-4 h-4" />
                          Enviar
                        </button>
                      </div>
                    </form>
                  ) : (
                    <div className="p-4 border-t border-[#EBECEF] text-center text-[13px] text-[#5F6368]">
                      Conversa {selectedSession.status === 'expired' ? 'expirada' : 'encerrada'}.
                      Histórico preservado apenas até a limpeza temporária.
                    </div>
                  )}
                </>
              ) : (
                <div className="flex-1 flex items-center justify-center p-8 text-[14px] text-[#5F6368]">
                  Selecione uma conversa ao lado para visualizar o histórico e responder.
                </div>
              )}
            </section>
          </div>
        )}

        {/* ABA 2: ANÚNCIOS E QR CODE PIX */}
        {tab === 'anuncios' && (
          <div className="grid grid-cols-1 lg:grid-cols-[320px_1fr] gap-5 items-start">
            <aside className="bg-white rounded-[16px] border border-[#EBECEF] p-4 shadow-[0_2px_10px_rgba(16,24,40,0.04)] space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-[15px] font-bold text-[#1A1C1E]">Anúncios disponíveis</h2>
                <button
                  type="button"
                  onClick={() => setShowNewAd((v) => !v)}
                  className="inline-flex items-center gap-1 rounded-full bg-[#F2E7FA] text-[#5B1F8A] text-[12px] font-semibold px-3 py-1 cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  Novo
                </button>
              </div>

              <div className="space-y-2">
                {listings.map((item) => {
                  const isActiveOnPage = item.id === activeListingId;
                  const isEditing = item.id === editingListing?.id;
                  return (
                    <div
                      key={item.id}
                      className={`rounded-[12px] border p-3 transition-colors ${
                        isEditing ? 'border-[#0FA456] bg-[#F0FDF4]' : 'border-[#EBECEF] bg-white'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <button
                          type="button"
                          onClick={() => setEditingListingId(item.id)}
                          className="text-left cursor-pointer flex-1"
                        >
                          <p className="text-[13.5px] font-bold text-[#1A1C1E]">
                            {item.productName}
                          </p>
                          <p className="text-[12px] text-[#5F6368] mt-0.5 tabular-nums">
                            {item.id} · {formatBRL(item.finalPriceCents)}
                          </p>
                        </button>
                      </div>

                      <div className="mt-2.5 flex items-center justify-between">
                        <span className="text-[11px] text-[#7A8189]">
                          QR v{item.qrVersion}
                        </span>
                        <button
                          type="button"
                          onClick={() => setActiveListingId(item.id)}
                          className={`rounded-full px-3 py-1 text-[11.5px] font-bold cursor-pointer ${
                            isActiveOnPage
                              ? 'bg-[#0FA456] text-white'
                              : 'bg-[#F4F5F7] text-[#1A1C1E] hover:bg-[#E5E7EB]'
                          }`}
                        >
                          {isActiveOnPage ? 'Exibindo na página' : 'Exibir na página'}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>

              {showNewAd && (
                <form
                  onSubmit={handleCreateNewListing}
                  className="pt-3 border-t border-[#EBECEF] space-y-2.5"
                >
                  <h3 className="text-[13.5px] font-bold text-[#1A1C1E]">Criar novo anúncio</h3>
                  <input
                    type="text"
                    required
                    placeholder="ID (ex.: OLX9920ABC)"
                    value={newAdForm.id}
                    onChange={(e) => setNewAdForm((p) => ({ ...p, id: e.target.value }))}
                    className="w-full rounded-lg border border-[#D5D9E0] px-3 py-2 text-[13px]"
                  />
                  <input
                    type="text"
                    required
                    placeholder="Nome do produto"
                    value={newAdForm.productName}
                    onChange={(e) => setNewAdForm((p) => ({ ...p, productName: e.target.value }))}
                    className="w-full rounded-lg border border-[#D5D9E0] px-3 py-2 text-[13px]"
                  />
                  <input
                    type="text"
                    required
                    placeholder="Valor (ex.: 450.00)"
                    value={newAdForm.priceReais}
                    onChange={(e) => setNewAdForm((p) => ({ ...p, priceReais: e.target.value }))}
                    className="w-full rounded-lg border border-[#D5D9E0] px-3 py-2 text-[13px]"
                  />
                  <input
                    type="text"
                    required
                    placeholder="Chave Pix do recebedor"
                    value={newAdForm.pixKey}
                    onChange={(e) => setNewAdForm((p) => ({ ...p, pixKey: e.target.value }))}
                    className="w-full rounded-lg border border-[#D5D9E0] px-3 py-2 text-[13px]"
                  />
                  <button
                    type="submit"
                    className="w-full rounded-full bg-[#0FA456] text-white text-[13px] font-bold py-2 cursor-pointer"
                  >
                    Salvar e ativar anúncio
                  </button>
                </form>
              )}
            </aside>

            {/* Editor de Anúncio e QR Code sincronizado */}
            {editingListing && (
              <section className="bg-white rounded-[16px] border border-[#EBECEF] p-5 shadow-[0_2px_10px_rgba(16,24,40,0.04)]">
                <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
                  <div>
                    <h2 className="text-[16px] font-bold text-[#1A1C1E]">
                      Atualizar anúncio e QR Code Pix ({editingListing.id})
                    </h2>
                    <p className="text-[12.5px] text-[#5F6368]">
                      Ao atualizar destinatário, chave Pix ou valor, o QR Code e o código copia e
                      cola são sincronizados automaticamente na página.
                    </p>
                  </div>
                  <span className="inline-flex items-center gap-1 text-[12px] font-semibold text-[#5B1F8A]">
                    <QrCode className="w-4 h-4" />
                    Versão QR {editingListing.qrVersion}
                  </span>
                </div>

                {listingSaveFeedback && (
                  <div className="mb-4 rounded-[10px] bg-[#ECFDF5] border border-[#A7F3D0] px-4 py-2.5 text-[13px] font-medium text-[#065F46] flex items-center gap-2">
                    <CheckCircle2 className="w-4 h-4 shrink-0" />
                    <span>{listingSaveFeedback}</span>
                  </div>
                )}

                <div className="grid grid-cols-1 md:grid-cols-[1fr_220px] gap-5 items-start">
                  <form onSubmit={handleSaveListingChanges} className="space-y-3">
                    <div>
                      <label className="block text-[12.5px] font-semibold text-[#1A1C1E] mb-1">
                        Nome do produto
                      </label>
                      <input
                        type="text"
                        value={editForm.productName}
                        onChange={(e) =>
                          setEditForm((p) => ({ ...p, productName: e.target.value }))
                        }
                        className="w-full rounded-lg border border-[#D5D9E0] px-3 py-2 text-[13.5px]"
                      />
                    </div>

                    <div>
                      <label className="block text-[12.5px] font-semibold text-[#1A1C1E] mb-1">
                        Descrição do produto
                      </label>
                      <textarea
                        rows={2}
                        value={editForm.description}
                        onChange={(e) =>
                          setEditForm((p) => ({ ...p, description: e.target.value }))
                        }
                        className="w-full rounded-lg border border-[#D5D9E0] px-3 py-2 text-[13.5px]"
                      />
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <label className="block text-[12.5px] font-semibold text-[#1A1C1E] mb-1">
                          Valor (R$)
                        </label>
                        <input
                          type="text"
                          value={editForm.priceReais}
                          onChange={(e) =>
                            setEditForm((p) => ({ ...p, priceReais: e.target.value }))
                          }
                          className="w-full rounded-lg border border-[#D5D9E0] px-3 py-2 text-[13.5px] tabular-nums"
                        />
                      </div>
                      <div>
                        <label className="block text-[12.5px] font-semibold text-[#1A1C1E] mb-1">
                          Chave Pix do destinatário
                        </label>
                        <input
                          type="text"
                          value={editForm.pixKey}
                          onChange={(e) => setEditForm((p) => ({ ...p, pixKey: e.target.value }))}
                          className="w-full rounded-lg border border-[#D5D9E0] px-3 py-2 text-[13.5px]"
                        />
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <label className="block text-[12.5px] font-semibold text-[#1A1C1E] mb-1">
                          Destinatário do pagamento
                        </label>
                        <input
                          type="text"
                          value={editForm.pixRecipientName}
                          onChange={(e) =>
                            setEditForm((p) => ({ ...p, pixRecipientName: e.target.value }))
                          }
                          className="w-full rounded-lg border border-[#D5D9E0] px-3 py-2 text-[13.5px]"
                        />
                      </div>
                      <div>
                        <label className="block text-[12.5px] font-semibold text-[#1A1C1E] mb-1">
                          Instituição financeira
                        </label>
                        <input
                          type="text"
                          value={editForm.pixInstitution}
                          onChange={(e) =>
                            setEditForm((p) => ({ ...p, pixInstitution: e.target.value }))
                          }
                          className="w-full rounded-lg border border-[#D5D9E0] px-3 py-2 text-[13.5px]"
                        />
                      </div>
                    </div>

                    <label className="flex items-center gap-2 text-[13px] text-[#5F6368] pt-1 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={editForm.paymentConfirmed}
                        onChange={(e) =>
                          setEditForm((p) => ({ ...p, paymentConfirmed: e.target.checked }))
                        }
                        className="rounded border-[#D5D9E0] accent-[#0FA456]"
                      />
                      <span>
                        Pagamento confirmado pelo meio de pagamento (desmarcado = aguardando
                        validação real)
                      </span>
                    </label>

                    <button
                      type="submit"
                      className="w-full rounded-full bg-[#0FA456] hover:bg-[#0D914C] text-white text-[14px] font-bold py-2.5 px-5 transition-colors cursor-pointer"
                    >
                      Atualizar anúncio e sincronizar QR Code Pix
                    </button>
                  </form>

                  {/* Pré-visualização sincronizada do QR Code + Copia e Cola */}
                  <div className="rounded-[12px] border border-[#EBECEF] bg-[#F8F9FA] p-4 flex flex-col items-center text-center">
                    <PixQrCanvas
                      payload={editingListing.pixPayload}
                      imageUrl={editingListing.qrCodeImageUrl}
                      size={156}
                    />
                    <p className="mt-2.5 text-[12px] font-bold text-[#1A1C1E]">
                      {editingListing.pixRecipientName}
                    </p>
                    <p className="text-[11.5px] text-[#5F6368] tabular-nums">
                      {formatBRL(editingListing.finalPriceCents)} · {editingListing.pixKey}
                    </p>
                    <textarea
                      readOnly
                      rows={3}
                      value={editingListing.pixPayload}
                      aria-label="Código Pix sincronizado atual"
                      className="mt-2.5 w-full rounded-lg border border-[#EBECEF] bg-white p-2 text-[10.5px] font-mono text-[#5F6368]"
                    />
                  </div>
                </div>
              </section>
            )}
          </div>
        )}

        {/* ABA 3: MONITORAMENTO DE ATIVIDADES */}
        {tab === 'monitoramento' && (
          <section className="bg-white rounded-[16px] border border-[#EBECEF] p-5 shadow-[0_2px_10px_rgba(16,24,40,0.04)]">
            <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
              <div>
                <h2 className="text-[16px] font-bold text-[#1A1C1E]">
                  Monitoramento de atividades
                </h2>
                <p className="text-[12.5px] text-[#5F6368]">
                  Registra acessos, início e envio de formulário, cópia do Pix e abertura de chat —
                  sem coletar dados pessoais desnecessários e sem duplicações.
                </p>
              </div>
              {events.length > 0 && (
                <button
                  type="button"
                  onClick={clearActivityEvents}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[#EBECEF] px-3 py-1.5 text-[12.5px] font-medium text-[#5F6368] hover:text-[#1A1C1E] hover:bg-[#F8F9FA] cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  Limpar histórico
                </button>
              )}
            </div>

            {events.length === 0 ? (
              <p className="py-10 text-center text-[13.5px] text-[#5F6368]">
                Nenhum evento registrado nesta sessão até o momento.
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-[13px]">
                  <thead>
                    <tr className="border-b border-[#EBECEF] text-[#5F6368]">
                      <th className="py-2.5 pr-4 font-semibold">Evento</th>
                      <th className="py-2.5 pr-4 font-semibold">Anúncio</th>
                      <th className="py-2.5 pr-4 font-semibold">Sessão</th>
                      <th className="py-2.5 font-semibold">Data e horário</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#F1F3F5]">
                    {events.map((evt) => (
                      <tr key={evt.id}>
                        <td className="py-2.5 pr-4 font-medium text-[#1A1C1E]">
                          {EVENT_LABELS[evt.type]}
                        </td>
                        <td className="py-2.5 pr-4 font-mono text-[12px] text-[#5F6368]">
                          {evt.listingId}
                        </td>
                        <td className="py-2.5 pr-4 font-mono text-[12px] text-[#5F6368]">
                          {evt.sessionId}
                        </td>
                        <td className="py-2.5 text-[#5F6368] tabular-nums">
                          {formatDateTime(evt.timestamp)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        )}
      </div>
    </div>
  );
}
