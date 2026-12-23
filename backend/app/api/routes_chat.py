"""Endpoints REST para sessões de atendimento ao cliente e gerenciamento."""

from typing import List, Optional
from fastapi import APIRouter, Depends, Header, Query, status
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.security import require_integration_key, verify_integration_key_value
from app.db.database import get_db_session
from app.schemas.chat import (
    ChatMessageCreateSchema,
    ChatMessageResponseSchema,
    ChatSessionCreateSchema,
    ChatSessionCreatedResponseSchema,
    ChatSessionResponseSchema,
)
from app.services import chat_service

router = APIRouter(prefix="/chat", tags=["Atendimento"])


@router.post(
    "/sessions",
    response_model=ChatSessionCreatedResponseSchema,
    status_code=status.HTTP_201_CREATED,
)
async def create_session(
    payload: ChatSessionCreateSchema,
    db: AsyncSession = Depends(get_db_session),
) -> ChatSessionCreatedResponseSchema:
    """Cria uma sessão independente de chat para o cliente."""
    return await chat_service.create_chat_session(db, payload)


@router.get("/sessions/{session_id}", response_model=ChatSessionResponseSchema)
async def get_session(
    session_id: str,
    x_session_token: Optional[str] = Header(default=None, alias="X-Session-Token"),
    x_integration_key: Optional[str] = Header(default=None, alias="X-Integration-Key"),
    db: AsyncSession = Depends(get_db_session),
) -> ChatSessionResponseSchema:
    """Retorna a conversa apenas se o token da sessão ou a chave de integração for válida."""
    if verify_integration_key_value(x_integration_key):
        model = await chat_service.get_session_with_messages(db, session_id)
    else:
        model = await chat_service.verify_session_token(db, session_id, x_session_token)
    return chat_service.to_session_schema(model)


@router.post(
    "/sessions/{session_id}/messages",
    response_model=ChatMessageResponseSchema,
    status_code=status.HTTP_201_CREATED,
)
async def post_message(
    session_id: str,
    payload: ChatMessageCreateSchema,
    x_session_token: Optional[str] = Header(default=None, alias="X-Session-Token"),
    x_integration_key: Optional[str] = Header(default=None, alias="X-Integration-Key"),
    db: AsyncSession = Depends(get_db_session),
) -> ChatMessageResponseSchema:
    """Envia mensagem como cliente (token da sessão) ou atendente/bot (chave de integração)."""
    is_agent = verify_integration_key_value(x_integration_key)
    return await chat_service.add_chat_message(
        db=db,
        session_id=session_id,
        payload=payload,
        client_token=x_session_token,
        is_authorized_agent=is_agent,
    )


@router.post("/sessions/{session_id}/close", response_model=ChatSessionResponseSchema)
async def close_session(
    session_id: str,
    x_session_token: Optional[str] = Header(default=None, alias="X-Session-Token"),
    x_integration_key: Optional[str] = Header(default=None, alias="X-Integration-Key"),
    db: AsyncSession = Depends(get_db_session),
) -> ChatSessionResponseSchema:
    """Encerra uma sessão de atendimento (cliente autorizado ou integração)."""
    if not verify_integration_key_value(x_integration_key):
        await chat_service.verify_session_token(db, session_id, x_session_token)
    return await chat_service.close_chat_session(db, session_id)


@router.get(
    "/sessions",
    response_model=List[ChatSessionResponseSchema],
    dependencies=[Depends(require_integration_key)],
)
async def list_sessions_external(
    status_filter: Optional[str] = Query(default=None, alias="status"),
    db: AsyncSession = Depends(get_db_session),
) -> List[ChatSessionResponseSchema]:
    """Lista sessões de atendimento para painel externo ou bot do Telegram."""
    return await chat_service.list_chat_sessions(db, status_filter=status_filter)


@router.post(
    "/cleanup",
    dependencies=[Depends(require_integration_key)],
)
async def cleanup_sessions_external(
    db: AsyncSession = Depends(get_db_session),
) -> dict:
    """Remove sessões temporárias encerradas ou expiradas por inatividade."""
    removed = await chat_service.cleanup_temporary_sessions(db)
    return {"removedSessions": removed}
