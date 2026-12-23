"""Serviço de gerenciamento de sessões independentes de atendimento, expiração e limpeza."""

import hmac
from datetime import datetime, timedelta, timezone
from typing import List, Optional
from fastapi import HTTPException, status
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.core.config import get_settings
from app.core.security import generate_session_id, generate_session_token
from app.db.models import ChatMessageModel, ChatSessionModel
from app.schemas.chat import (
    ChatMessageCreateSchema,
    ChatMessageResponseSchema,
    ChatSessionCreateSchema,
    ChatSessionCreatedResponseSchema,
    ChatSessionResponseSchema,
)
from app.services.telegram_service import notify_chat_event
from app.services.ws_manager import ws_manager


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def to_message_schema(msg: ChatMessageModel) -> ChatMessageResponseSchema:
    return ChatMessageResponseSchema(
        id=msg.id,
        sessionId=msg.session_id,
        sender=msg.sender,  # type: ignore[arg-type]
        text=msg.text,
        timestamp=msg.created_at,
    )


def to_session_schema(session: ChatSessionModel) -> ChatSessionResponseSchema:
    return ChatSessionResponseSchema(
        id=session.id,
        listingId=session.listing_id,
        clientLabel=session.client_label,
        status=session.status,  # type: ignore[arg-type]
        createdAt=session.created_at,
        lastActivityAt=session.last_activity_at,
        expiresAt=session.expires_at,
        messages=[to_message_schema(m) for m in session.messages],
    )


async def get_session_with_messages(
    db: AsyncSession, session_id: str
) -> ChatSessionModel:
    stmt = (
        select(ChatSessionModel)
        .options(selectinload(ChatSessionModel.messages))
        .where(ChatSessionModel.id == session_id)
    )
    result = await db.execute(stmt)
    session = result.scalar_one_or_none()
    if session is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Sessão de atendimento não encontrada.",
        )

    if session.status == "active" and _utc_now() >= session.expires_at:
        session.status = "expired"
        expiry_msg = ChatMessageModel(
            id=generate_session_id("MSG"),
            session_id=session.id,
            sender="system",
            text="Sessão encerrada automaticamente por inatividade.",
        )
        db.add(expiry_msg)
        await db.commit()
        await db.refresh(session)

    return session


async def verify_session_token(
    db: AsyncSession, session_id: str, provided_token: Optional[str]
) -> ChatSessionModel:
    session = await get_session_with_messages(db, session_id)
    if not provided_token or not hmac.compare_digest(provided_token, session.session_token):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Token de sessão inválido para esta conversa.",
        )
    return session


async def create_chat_session(
    db: AsyncSession, payload: ChatSessionCreateSchema
) -> ChatSessionCreatedResponseSchema:
    settings = get_settings()
    now = _utc_now()
    session_id = generate_session_id("SES")
    session_token = generate_session_token()
    expires_at = now + timedelta(seconds=settings.chat_session_ttl_seconds)

    session = ChatSessionModel(
        id=session_id,
        session_token=session_token,
        listing_id=payload.listingId,
        client_label=payload.clientLabel or f"Cliente {session_id[-4:]}",
        status="active",
        created_at=now,
        last_activity_at=now,
        expires_at=expires_at,
    )
    welcome = ChatMessageModel(
        id=generate_session_id("MSG"),
        session_id=session_id,
        sender="system",
        text=f"Olá! Bem-vindo ao atendimento do anúncio {payload.listingId}. Envie sua dúvida aqui mesmo.",
        created_at=now,
    )

    db.add(session)
    db.add(welcome)
    await db.commit()
    created = await get_session_with_messages(db, session_id)

    await ws_manager.broadcast_session_event(
        created.id,
        {"event": "session:created", "session": to_session_schema(created).model_dump(mode="json")},
    )

    try:
        await notify_chat_event(
            db=db,
            listing_id=created.listing_id,
            session_id=created.id,
            client_label=created.client_label,
        )
    except Exception:
        pass

    base = to_session_schema(created)
    return ChatSessionCreatedResponseSchema(**base.model_dump(), sessionToken=session_token)


async def add_chat_message(
    db: AsyncSession,
    session_id: str,
    payload: ChatMessageCreateSchema,
    client_token: Optional[str] = None,
    is_authorized_agent: bool = False,
) -> ChatMessageResponseSchema:
    if payload.sender == "client" and not is_authorized_agent:
        session = await verify_session_token(db, session_id, client_token)
    else:
        session = await get_session_with_messages(db, session_id)

    if session.status != "active":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Esta conversa já foi encerrada ou expirou.",
        )

    settings = get_settings()
    now = _utc_now()
    msg = ChatMessageModel(
        id=generate_session_id("MSG"),
        session_id=session.id,
        sender=payload.sender,
        text=payload.text,
        created_at=now,
    )
    session.last_activity_at = now
    session.expires_at = now + timedelta(seconds=settings.chat_session_ttl_seconds)

    db.add(msg)
    await db.commit()
    await db.refresh(msg)

    msg_schema = to_message_schema(msg)
    await ws_manager.broadcast_session_event(
        session.id,
        {"event": "message:created", "message": msg_schema.model_dump(mode="json")},
    )

    if payload.sender == "client":
        try:
            await notify_chat_event(
                db=db,
                listing_id=session.listing_id,
                session_id=session.id,
                client_label=session.client_label,
                message_preview=payload.text,
            )
        except Exception:
            pass

    return msg_schema


async def close_chat_session(db: AsyncSession, session_id: str) -> ChatSessionResponseSchema:
    session = await get_session_with_messages(db, session_id)
    if session.status == "active":
        now = _utc_now()
        session.status = "closed"
        session.last_activity_at = now
        closing_msg = ChatMessageModel(
            id=generate_session_id("MSG"),
            session_id=session.id,
            sender="system",
            text="Atendimento encerrado. Caso precise novamente, inicie uma nova conversa.",
            created_at=now,
        )
        db.add(closing_msg)
        await db.commit()
        session = await get_session_with_messages(db, session_id)

        await ws_manager.broadcast_session_event(
            session.id,
            {"event": "session:closed", "session": to_session_schema(session).model_dump(mode="json")},
        )
    return to_session_schema(session)


async def list_chat_sessions(
    db: AsyncSession, status_filter: Optional[str] = None
) -> List[ChatSessionResponseSchema]:
    stmt = (
        select(ChatSessionModel)
        .options(selectinload(ChatSessionModel.messages))
        .order_by(ChatSessionModel.last_activity_at.desc())
    )
    if status_filter:
        stmt = stmt.where(ChatSessionModel.status == status_filter)
    result = await db.execute(stmt)
    return [to_session_schema(item) for item in result.scalars().all()]


async def cleanup_temporary_sessions(db: AsyncSession) -> int:
    now = _utc_now()
    # Marca expiradas primeiro
    active_stmt = select(ChatSessionModel).where(
        ChatSessionModel.status == "active", ChatSessionModel.expires_at <= now
    )
    expired_items = (await db.execute(active_stmt)).scalars().all()
    for item in expired_items:
        item.status = "expired"
    if expired_items:
        await db.commit()

    # Remove sessões temporárias já encerradas ou expiradas
    del_stmt = delete(ChatSessionModel).where(ChatSessionModel.status.in_(["closed", "expired"]))
    result = await db.execute(del_stmt)
    await db.commit()
    return int(result.rowcount or 0)
