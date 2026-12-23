"""Modelos relacionais PostgreSQL para anúncios, formulários, eventos e atendimentos."""

from datetime import datetime, timezone
from typing import Any, Dict, List, Optional
from sqlalchemy import BigInteger, Boolean, DateTime, ForeignKey, Integer, LargeBinary, String, Text
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.db.database import Base


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


class ListingModel(Base):
    __tablename__ = "listings"

    id: Mapped[str] = mapped_column(String(32), primary_key=True)
    order_code: Mapped[str] = mapped_column(String(32), unique=True, index=True)
    original_url: Mapped[str] = mapped_column(Text, nullable=False)
    product_name: Mapped[str] = mapped_column(String(160), nullable=False)
    description: Mapped[str] = mapped_column(Text, nullable=False)
    buyer_name: Mapped[str] = mapped_column(String(120), default="Informe os dados do comprador")

    original_price_cents: Mapped[int] = mapped_column(Integer, nullable=False)
    discount_percent: Mapped[int] = mapped_column(Integer, default=0)
    final_price_cents: Mapped[int] = mapped_column(Integer, nullable=False)

    # Lista de fotos: [{id, label, src, aspectClass, cropViewBox?}]
    photos: Mapped[List[Dict[str, Any]]] = mapped_column(JSONB, default=list)

    status_badge_text: Mapped[str] = mapped_column(String(64), default="AGUARDANDO PAGAMENTO PIX")
    confirmation_title: Mapped[str] = mapped_column(String(120), default="Conferência do pedido")
    confirmation_text: Mapped[str] = mapped_column(Text, default="")
    banner_lines: Mapped[List[str]] = mapped_column(JSONB, default=list)
    primary_cta_text: Mapped[str] = mapped_column(String(80), default="Estamos preparando seu pedido")
    payment_confirmed: Mapped[bool] = mapped_column(Boolean, default=False)

    # Dados sincronizados de pagamento Pix
    pix_recipient_name: Mapped[str] = mapped_column(String(120), nullable=False)
    pix_institution: Mapped[str] = mapped_column(String(120), nullable=False)
    pix_key: Mapped[str] = mapped_column(String(120), nullable=False)
    pix_payload: Mapped[str] = mapped_column(Text, nullable=False)
    qr_code_image_url: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    qr_code_image_bytes: Mapped[Optional[bytes]] = mapped_column(LargeBinary, nullable=True)
    qr_code_mime_type: Mapped[Optional[str]] = mapped_column(String(32), nullable=True)
    qr_version: Mapped[int] = mapped_column(Integer, default=1)

    # Responsável pelo anúncio e grupo autorizado do Telegram
    responsible_telegram_id: Mapped[Optional[int]] = mapped_column(BigInteger, nullable=True, index=True)
    responsible_username: Mapped[Optional[str]] = mapped_column(String(80), nullable=True)
    authorized_group_id: Mapped[Optional[int]] = mapped_column(BigInteger, nullable=True, index=True)

    # Domínio atribuído e expiração automática da página temporária
    assigned_domain: Mapped[Optional[str]] = mapped_column(String(255), nullable=True, index=True)
    expires_at: Mapped[Optional[datetime]] = mapped_column(DateTime(timezone=True), nullable=True, index=True)

    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utc_now, onupdate=utc_now
    )


class BuyerSubmissionModel(Base):
    __tablename__ = "buyer_submissions"

    id: Mapped[str] = mapped_column(String(40), primary_key=True)
    listing_id: Mapped[str] = mapped_column(
        String(32), ForeignKey("listings.id", ondelete="CASCADE"), index=True
    )
    session_id: Mapped[str] = mapped_column(String(40), index=True)
    buyer_name: Mapped[str] = mapped_column(String(120), nullable=False)
    contact_masked: Mapped[str] = mapped_column(String(120), nullable=False)
    email_masked: Mapped[str] = mapped_column(String(120), nullable=False)
    cpf_masked: Mapped[str] = mapped_column(String(32), default="***.***.***-**")
    receiving_pix_key_masked: Mapped[str] = mapped_column(String(120), default="")
    city_state: Mapped[str] = mapped_column(String(140), default="")
    notes: Mapped[str] = mapped_column(String(240), default="")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)


class ActivityEventModel(Base):
    __tablename__ = "activity_events"

    id: Mapped[str] = mapped_column(String(40), primary_key=True)
    event_type: Mapped[str] = mapped_column(String(32), index=True, nullable=False)
    listing_id: Mapped[str] = mapped_column(String(32), index=True, nullable=False)
    session_id: Mapped[str] = mapped_column(String(40), index=True, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now, index=True)


class ChatSessionModel(Base):
    __tablename__ = "chat_sessions"

    id: Mapped[str] = mapped_column(String(40), primary_key=True)
    session_token: Mapped[str] = mapped_column(String(128), nullable=False)
    listing_id: Mapped[str] = mapped_column(String(32), index=True, nullable=False)
    client_label: Mapped[str] = mapped_column(String(80), nullable=False)
    status: Mapped[str] = mapped_column(String(16), default="active", index=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)
    last_activity_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)

    messages: Mapped[List["ChatMessageModel"]] = relationship(
        back_populates="session",
        cascade="all, delete-orphan",
        order_by="ChatMessageModel.created_at",
    )


class ChatMessageModel(Base):
    __tablename__ = "chat_messages"

    id: Mapped[str] = mapped_column(String(40), primary_key=True)
    session_id: Mapped[str] = mapped_column(
        String(40), ForeignKey("chat_sessions.id", ondelete="CASCADE"), index=True
    )
    sender: Mapped[str] = mapped_column(String(16), nullable=False)
    text: Mapped[str] = mapped_column(Text, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)

    session: Mapped[ChatSessionModel] = relationship(back_populates="messages")


class TelegramGroupModel(Base):
    """Configuração independente de autorização, permissões e cadência por grupo do Telegram."""

    __tablename__ = "telegram_groups"

    chat_id: Mapped[int] = mapped_column(BigInteger, primary_key=True)
    title: Mapped[str] = mapped_column(String(160), default="Grupo Autorizado")
    is_active: Mapped[bool] = mapped_column(Boolean, default=True, index=True)
    allow_landing: Mapped[bool] = mapped_column(Boolean, default=True)
    allow_qr_update: Mapped[bool] = mapped_column(Boolean, default=True)
    allow_notifications: Mapped[bool] = mapped_column(Boolean, default=True)
    allow_support_reply: Mapped[bool] = mapped_column(Boolean, default=True)
    require_registered_employee: Mapped[bool] = mapped_column(Boolean, default=True)
    notify_cooldown_seconds: Mapped[int] = mapped_column(Integer, default=45)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utc_now, onupdate=utc_now
    )


class TelegramEmployeeModel(Base):
    """Funcionários autorizados por grupo para comandos /landing, /qr e atendimento."""

    __tablename__ = "telegram_employees"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    group_chat_id: Mapped[int] = mapped_column(
        BigInteger, ForeignKey("telegram_groups.chat_id", ondelete="CASCADE"), index=True
    )
    telegram_user_id: Mapped[int] = mapped_column(BigInteger, index=True, nullable=False)
    username: Mapped[str] = mapped_column(String(80), nullable=False)
    role: Mapped[str] = mapped_column(String(24), default="operator")  # admin | operator
    can_create_landing: Mapped[bool] = mapped_column(Boolean, default=True)
    can_update_qr: Mapped[bool] = mapped_column(Boolean, default=True)
    can_manage_chat: Mapped[bool] = mapped_column(Boolean, default=True)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)


class TelegramBotStateModel(Base):
    """Estado de conversação multi-etapas (/landing e /qr) isolado por grupo e funcionário."""

    __tablename__ = "telegram_bot_states"

    state_key: Mapped[str] = mapped_column(String(80), primary_key=True)  # "{chat_id}:{user_id}"
    command: Mapped[str] = mapped_column(String(24), nullable=False)  # landing | qr
    step: Mapped[str] = mapped_column(String(48), nullable=False)
    payload: Mapped[Dict[str, Any]] = mapped_column(JSONB, default=dict)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utc_now, onupdate=utc_now
    )
