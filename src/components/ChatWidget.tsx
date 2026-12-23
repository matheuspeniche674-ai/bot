/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useRef, useState } from 'react';
import { MessageCircle, Send, X, Headphones, RotateCcw, AlertCircle } from 'lucide-react';
import { ChatSession } from '../types/marketplace';
import {
  connectClientChatWebSocket,
  createChatSessionAsync,
  fetchAuthorizedClientSessionAsync,
  getAuthorizedClientSession,
  getStoredClientSessionAuth,
  markSessionRead,
  sendChatMessageAsync,
  subscribeChatSessions,
} from '../services/chatService';
import { isExternalApiEnabled } from '../services/apiClient';
import { recordActivityEvent } from '../services/activityService';

interface ChatWidgetProps {
  listingId: string;
}

function formatMessageTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString('pt-BR', {
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '--:--';
  }
}

export function ChatWidget({ listingId }: ChatWidgetProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [session, setSession] = useState<ChatSession | null>(null);
  const [inputValue, setInputValue] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const [wsConnected, setWsConnected] = useState(false);
  const messagesEndRef = useRef<HTMLDivElement>(null);

  // Sincroniza apenas a sessão autorizada pertencente ao token desta aba
  useEffect(() => {
    const syncOwnSession = () => {
      const auth = getStoredClientSessionAuth();
      if (!auth) {
        setSession(null);
        return;
      }
      const own = getAuthorizedClientSession(auth.id, auth.token);
      setSession(own);
    };

    syncOwnSession();
    const unsubscribe = subscribeChatSessions(syncOwnSession);

    const auth = getStoredClientSessionAuth();
    if (auth && isExternalApiEnabled()) {
      void fetchAuthorizedClientSessionAsync(auth.id, auth.token);
    }

    return unsubscribe;
  }, []);

  // Mantém canal WebSocket em tempo real quando conectado ao backend externo
  useEffect(() => {
    if (!session || session.status !== 'active' || !isExternalApiEnabled()) {
      setWsConnected(false);
      return;
    }
    const socket = connectClientChatWebSocket(
      session.id,
      session.sessionToken,
      setWsConnected
    );
    return () => {
      socket?.close();
    };
  }, [session?.id, session?.sessionToken, session?.status]);

  // Rola para a última mensagem e limpa não lidas quando aberto
  useEffect(() => {
    if (isOpen && session) {
      markSessionRead(session.id, 'client');
      messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [isOpen, session?.messages.length]);

  const ensureActiveSession = async (): Promise<ChatSession> => {
    const auth = getStoredClientSessionAuth();
    if (auth) {
      const existing = getAuthorizedClientSession(auth.id, auth.token);
      if (existing) {
        setSession(existing);
        return existing;
      }
    }
    const created = await createChatSessionAsync(listingId, { bindToCurrentClientTab: true });
    setSession(created);
    recordActivityEvent('chat_started', listingId, created.id);
    return created;
  };

  const handleToggleOpen = async () => {
    if (!isOpen) {
      setIsOpen(true);
      const current = await ensureActiveSession();
      recordActivityEvent('chat_started', listingId, current.id);
      markSessionRead(current.id, 'client');
    } else {
      setIsOpen(false);
    }
  };

  const handleStartNewConversation = async () => {
    setErrorMsg('');
    const created = await createChatSessionAsync(listingId, { bindToCurrentClientTab: true });
    setSession(created);
    recordActivityEvent('chat_started', listingId, created.id);
  };

  const handleSend = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg('');

    const activeSession = session ?? (await ensureActiveSession());
    const res = await sendChatMessageAsync({
      sessionId: activeSession.id,
      sender: 'client',
      rawText: inputValue,
      clientToken: activeSession.sessionToken,
    });

    if (!res.ok) {
      setErrorMsg(res.error || 'Não foi possível enviar a mensagem.');
      return;
    }

    setInputValue('');
  };

  const unreadCount = session?.unreadForClient ?? 0;
  const isClosedOrExpired = session && session.status !== 'active';

  const connectionLabel = !session
    ? 'Pronto para iniciar'
    : session.status === 'active'
      ? isExternalApiEnabled() && !wsConnected
        ? 'Conectando...'
        : 'Conectado'
      : session.status === 'expired'
        ? 'Sessão expirada'
        : 'Atendimento encerrado';

  const connectionColor = !session || session.status === 'active'
    ? 'text-[#0FA456]'
    : 'text-[#6B7280]';

  return (
    <div className="fixed bottom-4 right-4 z-40 flex flex-col items-end gap-2.5 sm:bottom-6 sm:right-6">
      {/* Janela de conversa interna */}
      {isOpen && (
        <section
          aria-label="Central de atendimento ao cliente"
          className="w-[calc(100vw-24px)] max-w-[360px] rounded-[16px] border border-[#EBECEF] bg-white shadow-[0_14px_38px_rgba(16,24,40,0.18)] overflow-hidden flex flex-col"
        >
          {/* Cabeçalho do chat */}
          <div className="bg-[#1A1C1E] text-white px-4 py-3 flex items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <Headphones className="w-4 h-4 text-[#0FA456] shrink-0" />
                <h3 className="text-[14px] font-bold truncate">Atendimento ao cliente</h3>
              </div>
              <p className="text-[11.5px] text-white/75 mt-0.5 truncate">
                <span className={session?.status === 'active' ? 'text-[#34D399] font-medium' : 'text-white/70'}>
                  {connectionLabel}
                </span>
                {session ? ` · Sessão ${session.id}` : ''}
              </p>
            </div>

            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                onClick={() => setIsOpen(false)}
                aria-label="Fechar atendimento"
                className="rounded-full p-1 text-white/80 hover:text-white hover:bg-white/10 transition-colors cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          {/* Área de visualização das mensagens */}
          <div className="h-[290px] overflow-y-auto bg-[#F8F9FA] p-3.5 space-y-2.5">
            {session?.messages.map((msg) => {
              if (msg.sender === 'system') {
                return (
                  <div
                    key={msg.id}
                    className="rounded-[10px] bg-[#F2E7FA] px-3 py-2 text-[12px] text-[#5B1F8A] text-center leading-relaxed"
                  >
                    <p>{msg.text}</p>
                    <span className="block mt-1 text-[10px] text-[#662696]/75 tabular-nums">
                      {formatMessageTime(msg.timestamp)}
                    </span>
                  </div>
                );
              }

              const isClient = msg.sender === 'client';
              return (
                <div
                  key={msg.id}
                  className={`flex flex-col ${isClient ? 'items-end' : 'items-start'}`}
                >
                  <div
                    className={`max-w-[82%] rounded-[12px] px-3 py-2 text-[13px] leading-snug break-words ${
                      isClient
                        ? 'bg-[#0FA456] text-white rounded-br-[4px]'
                        : 'bg-white border border-[#EBECEF] text-[#1A1C1E] rounded-bl-[4px]'
                    }`}
                  >
                    {msg.text}
                  </div>
                  <span className="mt-1 px-1 text-[10.5px] text-[#7A8189] tabular-nums">
                    {isClient ? 'Você' : 'Atendente'} · {formatMessageTime(msg.timestamp)}
                  </span>
                </div>
              );
            })}
            <div ref={messagesEndRef} />
          </div>

          {/* Aviso de atendimento encerrado ou expirado */}
          {isClosedOrExpired ? (
            <div className="border-t border-[#EBECEF] bg-white p-3.5 text-center">
              <div className="flex items-center justify-center gap-1.5 text-[12.5px] font-medium text-[#5F6368]">
                <AlertCircle className="w-4 h-4 text-[#D9822B] shrink-0" />
                <span>
                  {session?.status === 'expired'
                    ? 'Sessão expirada por inatividade.'
                    : 'Atendimento encerrado.'}
                </span>
              </div>
              <button
                type="button"
                onClick={handleStartNewConversation}
                className="mt-2.5 w-full inline-flex items-center justify-center gap-1.5 rounded-full bg-[#0FA456] hover:bg-[#0D914C] text-white text-[13px] font-semibold py-2 px-4 transition-colors cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                Iniciar nova conversa
              </button>
            </div>
          ) : (
            <form
              onSubmit={handleSend}
              className="border-t border-[#EBECEF] bg-white p-2.5"
            >
              {errorMsg && (
                <p className="mb-1.5 px-1 text-[11.5px] font-medium text-[#C62828]" role="alert">
                  {errorMsg}
                </p>
              )}
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={inputValue}
                  onChange={(e) => setInputValue(e.target.value)}
                  maxLength={500}
                  placeholder="Digite sua mensagem..."
                  aria-label="Digite sua mensagem"
                  className="flex-1 min-w-0 rounded-full border border-[#D5D9E0] bg-[#F8F9FA] px-3.5 py-2 text-[13px] text-[#1A1C1E] placeholder:text-[#7A8189] focus:outline-none focus:border-[#0FA456]"
                />
                <button
                  type="submit"
                  aria-label="Enviar mensagem"
                  className="w-9 h-9 rounded-full bg-[#0FA456] hover:bg-[#0D914C] text-white flex items-center justify-center shrink-0 transition-colors cursor-pointer"
                >
                  <Send className="w-4 h-4" />
                </button>
              </div>
              <div className="mt-1.5 px-1 flex items-center justify-between text-[10.5px] text-[#7A8189]">
                <span className={connectionColor}>{connectionLabel}</span>
                <span>Anúncio {listingId}</span>
              </div>
            </form>
          )}
        </section>
      )}

      {/* Botão flutuante discreto no canto inferior direito */}
      <button
        type="button"
        onClick={handleToggleOpen}
        aria-expanded={isOpen}
        aria-label="Abrir atendimento ao cliente"
        className="relative h-12 px-4 rounded-full bg-[#0FA456] hover:bg-[#0D914C] text-white shadow-[0_8px_20px_rgba(15,164,86,0.34)] inline-flex items-center gap-2 text-[13.5px] font-bold transition-all cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0FA456]"
      >
        <MessageCircle className="w-5 h-5" />
        <span>Atendimento</span>
        {unreadCount > 0 && !isOpen && (
          <span className="ml-0.5 min-w-[20px] h-5 px-1.5 rounded-full bg-[#5B1F8A] text-white text-[11px] font-bold inline-flex items-center justify-center tabular-nums">
            {unreadCount}
          </span>
        )}
      </button>
    </div>
  );
}
