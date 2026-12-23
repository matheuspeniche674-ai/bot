"""Serviço de integração com Telegram: permissões por grupo, notificações com cooldown e download de QR."""

import time
from typing import Dict, List, Optional, Tuple
import httpx
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.core.security import sanitize_plain_text
from app.db.database import get_redis
from app.db.models import ListingModel, TelegramEmployeeModel, TelegramGroupModel
from app.schemas.telegram import (
    TelegramEmployeeResponseSchema,
    TelegramEmployeeUpsertSchema,
    TelegramGroupResponseSchema,
    TelegramGroupUpsertSchema,
)

_MAX_QR_BYTES = 2 * 1024 * 1024
_MEMORY_COOLDOWN_CACHE: Dict[str, float] = {}

_EVENT_TITLES: Dict[str, Tuple[str, str]] = {
    "page_view": ("NOVO ACESSO AO ANÚNCIO", "Cliente acessou a página."),
    "form_started": ("INÍCIO DE FORMULÁRIO", "Cliente iniciou o formulário."),
    "form_submitted": ("FORMULÁRIO ENVIADO", "Cliente enviou o formulário de confirmação."),
    "pix_copied": (
        "CÓDIGO PIX COPIADO",
        "Código Pix copiado pelo cliente.\nObservação: copiar o código Pix não confirma pagamento.",
    ),
    "chat_started": ("ATENDIMENTO INICIADO", "Cliente iniciou um atendimento pelo chat."),
}


def detect_raster_mime(content: bytes) -> Optional[str]:
    if content.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if content.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if content[:4] == b"RIFF" and content[8:12] == b"WEBP":
        return "image/webp"
    return None


async def send_telegram_message(
    chat_id: int,
    text: str,
    reply_to_message_id: Optional[int] = None,
) -> bool:
    settings = get_settings()
    token = settings.telegram_bot_token.strip()
    if not token:
        return False

    payload: dict = {
        "chat_id": chat_id,
        "text": text[:4000],
        "disable_web_page_preview": True,
    }
    if reply_to_message_id is not None:
        payload["reply_to_message_id"] = reply_to_message_id

    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(8.0)) as client:
            resp = await client.post(
                f"https://api.telegram.org/bot{token}/sendMessage",
                json=payload,
            )
            return resp.status_code == 200
    except Exception:
        return False


async def download_telegram_photo(file_id: str) -> Optional[Tuple[bytes, str]]:
    """Baixa imagem exclusivamente pela API oficial do Telegram e valida assinatura raster."""
    settings = get_settings()
    token = settings.telegram_bot_token.strip()
    if not token or not file_id:
        return None

    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(12.0)) as client:
            meta_resp = await client.get(
                f"https://api.telegram.org/bot{token}/getFile",
                params={"file_id": file_id},
            )
            if meta_resp.status_code != 200:
                return None
            file_path = meta_resp.json().get("result", {}).get("file_path")
            if not file_path or ".." in file_path:
                return None

            file_resp = await client.get(
                f"https://api.telegram.org/file/bot{token}/{file_path}"
            )
            if file_resp.status_code != 200:
                return None

            raw_bytes = file_resp.content
            if len(raw_bytes) == 0 or len(raw_bytes) > _MAX_QR_BYTES:
                return None

            mime = detect_raster_mime(raw_bytes)
            if mime is None:
                return None

            return raw_bytes, mime
    except Exception:
        return None


async def _acquire_notification_slot(cache_key: str, cooldown_seconds: int) -> bool:
    if cooldown_seconds <= 0:
        return True

    redis = await get_redis()
    if redis is not None:
        try:
            acquired = await redis.set(cache_key, "1", ex=cooldown_seconds, nx=True)
            return bool(acquired)
        except Exception:
            pass

    now = time.monotonic()
    expires_at = _MEMORY_COOLDOWN_CACHE.get(cache_key, 0.0)
    if now < expires_at:
        return False
    _MEMORY_COOLDOWN_CACHE[cache_key] = now + cooldown_seconds
    return True


def to_group_schema(model: TelegramGroupModel) -> TelegramGroupResponseSchema:
    return TelegramGroupResponseSchema(
        chatId=model.chat_id,
        title=model.title,
        isActive=model.is_active,
        allowLanding=model.allow_landing,
        allowQrUpdate=model.allow_qr_update,
        allowNotifications=model.allow_notifications,
        allowSupportReply=model.allow_support_reply,
        requireRegisteredEmployee=model.require_registered_employee,
        notifyCooldownSeconds=model.notify_cooldown_seconds,
        updatedAt=model.updated_at,
    )


def to_employee_schema(model: TelegramEmployeeModel) -> TelegramEmployeeResponseSchema:
    return TelegramEmployeeResponseSchema(
        id=model.id,
        groupChatId=model.group_chat_id,
        telegramUserId=model.telegram_user_id,
        username=model.username,
        role=model.role,
        canCreateLanding=model.can_create_landing,
        canUpdateQr=model.can_update_qr,
        canManageChat=model.can_manage_chat,
        isActive=model.is_active,
    )


async def list_groups(db: AsyncSession) -> List[TelegramGroupModel]:
    result = await db.execute(select(TelegramGroupModel).order_by(TelegramGroupModel.updated_at.desc()))
    return list(result.scalars().all())


async def upsert_group(
    db: AsyncSession, payload: TelegramGroupUpsertSchema
) -> TelegramGroupModel:
    existing = await db.get(TelegramGroupModel, payload.chatId)
    if existing is None:
        existing = TelegramGroupModel(
            chat_id=payload.chatId,
            title=payload.title,
            is_active=payload.isActive,
            allow_landing=payload.allowLanding,
            allow_qr_update=payload.allowQrUpdate,
            allow_notifications=payload.allowNotifications,
            allow_support_reply=payload.allowSupportReply,
            require_registered_employee=payload.requireRegisteredEmployee,
            notify_cooldown_seconds=payload.notifyCooldownSeconds,
        )
        db.add(existing)
    else:
        existing.title = payload.title
        existing.is_active = payload.isActive
        existing.allow_landing = payload.allowLanding
        existing.allow_qr_update = payload.allowQrUpdate
        existing.allow_notifications = payload.allowNotifications
        existing.allow_support_reply = payload.allowSupportReply
        existing.require_registered_employee = payload.requireRegisteredEmployee
        existing.notify_cooldown_seconds = payload.notifyCooldownSeconds

    await db.commit()
    await db.refresh(existing)
    return existing


async def upsert_employee(
    db: AsyncSession, group_chat_id: int, payload: TelegramEmployeeUpsertSchema
) -> TelegramEmployeeModel:
    stmt = select(TelegramEmployeeModel).where(
        TelegramEmployeeModel.group_chat_id == group_chat_id,
        TelegramEmployeeModel.telegram_user_id == payload.telegramUserId,
    )
    employee = (await db.execute(stmt)).scalar_one_or_none()
    if employee is None:
        employee = TelegramEmployeeModel(
            group_chat_id=group_chat_id,
            telegram_user_id=payload.telegramUserId,
            username=payload.username,
            role=payload.role,
            can_create_landing=payload.canCreateLanding,
            can_update_qr=payload.canUpdateQr,
            can_manage_chat=payload.canManageChat,
            is_active=payload.isActive,
        )
        db.add(employee)
    else:
        employee.username = payload.username
        employee.role = payload.role
        employee.can_create_landing = payload.canCreateLanding
        employee.can_update_qr = payload.canUpdateQr
        employee.can_manage_chat = payload.canManageChat
        employee.is_active = payload.isActive

    await db.commit()
    await db.refresh(employee)
    return employee


async def list_group_employees(
    db: AsyncSession, group_chat_id: int
) -> List[TelegramEmployeeModel]:
    stmt = (
        select(TelegramEmployeeModel)
        .where(TelegramEmployeeModel.group_chat_id == group_chat_id)
        .order_by(TelegramEmployeeModel.created_at.desc())
    )
    return list((await db.execute(stmt)).scalars().all())


async def check_group_and_employee_permission(
    db: AsyncSession,
    chat_id: int,
    user_id: int,
    action: str,  # "landing" | "qr" | "chat" | "admin"
) -> Tuple[bool, Optional[str]]:
    """Valida permissões independentes do grupo e do funcionário no Telegram."""
    settings = get_settings()
    is_global_admin = user_id in settings.admin_user_id_set

    group = await db.get(TelegramGroupModel, chat_id)
    if group is None:
        if action == "admin" and (is_global_admin or chat_id == settings.default_group_chat_id):
            return True, None
        return False, "Este grupo ainda não está autorizado. Um administrador deve executar /autorizar."

    if not group.is_active:
        if action == "admin" and is_global_admin:
            return True, None
        return False, "Este grupo está temporariamente desativado nas configurações."

    if action == "landing" and not group.allow_landing:
        return False, "O comando /landing está desabilitado para este grupo."
    if action == "qr" and not group.allow_qr_update:
        return False, "O comando /qr está desabilitado para este grupo."
    if action == "chat" and not group.allow_support_reply:
        return False, "Respostas de atendimento pelo Telegram estão desabilitadas neste grupo."

    if is_global_admin:
        return True, None

    stmt = select(TelegramEmployeeModel).where(
        TelegramEmployeeModel.group_chat_id == chat_id,
        TelegramEmployeeModel.telegram_user_id == user_id,
        TelegramEmployeeModel.is_active.is_(True),
    )
    employee = (await db.execute(stmt)).scalar_one_or_none()

    if employee is None:
        if group.require_registered_employee or action == "admin":
            return (
                False,
                "Você não possui autorização de funcionário neste grupo. Solicite cadastro ao administrador.",
            )
        return True, None

    if action == "admin" and employee.role != "admin":
        return False, "Apenas administradores do grupo podem alterar permissões."
    if action == "landing" and not employee.can_create_landing:
        return False, "Seu usuário não tem permissão para criar páginas (/landing)."
    if action == "qr" and not employee.can_update_qr:
        return False, "Seu usuário não tem permissão para atualizar QR Code (/qr)."
    if action == "chat" and not employee.can_manage_chat:
        return False, "Seu usuário não tem permissão para gerenciar atendimentos."

    return True, None


async def _resolve_notification_target(
    db: AsyncSession, listing: Optional[ListingModel]
) -> Tuple[Optional[int], int, str]:
    settings = get_settings()
    responsible_display = "Equipe"
    target_group_id: Optional[int] = None

    if listing is not None:
        if listing.responsible_username:
            uname = sanitize_plain_text(listing.responsible_username, 80).lstrip("@")
            if uname:
                responsible_display = f"@{uname}"
        if listing.authorized_group_id is not None:
            target_group_id = listing.authorized_group_id

    group: Optional[TelegramGroupModel] = None
    if target_group_id is not None:
        group = await db.get(TelegramGroupModel, target_group_id)
    if group is None:
        stmt = (
            select(TelegramGroupModel)
            .where(
                TelegramGroupModel.is_active.is_(True),
                TelegramGroupModel.allow_notifications.is_(True),
            )
            .limit(1)
        )
        group = (await db.execute(stmt)).scalar_one_or_none()

    if group is not None:
        if not group.is_active or not group.allow_notifications:
            return None, 0, responsible_display
        return group.chat_id, group.notify_cooldown_seconds, responsible_display

    if settings.default_group_chat_id is not None:
        return (
            settings.default_group_chat_id,
            settings.telegram_access_notify_cooldown_seconds,
            responsible_display,
        )

    return None, 0, responsible_display


async def notify_listing_activity(
    db: AsyncSession,
    event_type: str,
    listing_id: str,
    session_id: str,
) -> None:
    """Envia notificação formatada de evento ao grupo autorizado do Telegram com controle de frequência."""
    listing = await db.get(ListingModel, listing_id)
    group_id, group_cooldown, responsible_display = await _resolve_notification_target(db, listing)
    if group_id is None:
        return

    # Controle de frequência por tipo de evento para evitar excesso de mensagens no grupo
    if event_type in {"page_view", "form_started"}:
        throttle_key = f"tg:notify:{group_id}:{listing_id}:{event_type}"
        cooldown = max(group_cooldown, 10)
    else:
        throttle_key = f"tg:notify:{group_id}:{listing_id}:{session_id}:{event_type}"
        cooldown = 3

    allowed = await _acquire_notification_slot(throttle_key, cooldown)
    if not allowed:
        return

    title, description = _EVENT_TITLES.get(
        event_type, ("EVENTO NO ANÚNCIO", f"Evento registrado: {event_type}")
    )
    message_lines = [
        title,
        "",
        f"Anúncio: #{listing_id}",
        f"Responsável: {responsible_display}",
        f"Evento: {description}",
    ]
    await send_telegram_message(group_id, "\n".join(message_lines))


async def notify_chat_event(
    db: AsyncSession,
    listing_id: str,
    session_id: str,
    client_label: str,
    message_preview: Optional[str] = None,
) -> None:
    """Notifica o grupo autorizado sobre novo atendimento ou mensagem do cliente com link do painel."""
    settings = get_settings()
    listing = await db.get(ListingModel, listing_id)
    group_id, _, responsible_display = await _resolve_notification_target(db, listing)
    if group_id is None:
        return

    panel_base = settings.frontend_public_url.rstrip("/")
    panel_url = f"{panel_base}/?view=atendimento&session={session_id}"

    if message_preview:
        throttle_key = f"tg:chatmsg:{session_id}"
        allowed = await _acquire_notification_slot(throttle_key, 2)
        if not allowed:
            return
        safe_preview = sanitize_plain_text(message_preview, 220)
        text = (
            "NOVA MENSAGEM NO ATENDIMENTO\n\n"
            f"Anúncio: #{listing_id}\n"
            f"Responsável: {responsible_display}\n"
            f"Sessão: {session_id} ({client_label})\n"
            f"Mensagem: {safe_preview}\n\n"
            f"Painel: {panel_url}\n"
            f"Responder no grupo: /responder {session_id} sua resposta"
        )
    else:
        text = (
            "NOVO ATENDIMENTO NO CHAT\n\n"
            f"Anúncio: #{listing_id}\n"
            f"Responsável: {responsible_display}\n"
            f"Sessão: {session_id} ({client_label})\n"
            "Evento: Cliente iniciou um atendimento pelo chat.\n\n"
            f"Painel: {panel_url}"
        )

    await send_telegram_message(group_id, text)


async def notify_buyer_submission(
    db: AsyncSession,
    listing_id: str,
    buyer_name: str,
    contact: str,
    email: str,
    cpf: str,
    receiving_pix_key: str,
    session_id: str,
) -> None:
    """Envia ao grupo autorizado do Telegram os dados preenchidos no formulário de liberação."""
    listing = await db.get(ListingModel, listing_id)
    group_id, _, responsible_display = await _resolve_notification_target(db, listing)
    if group_id is None:
        return

    throttle_key = f"tg:submission:{group_id}:{listing_id}:{session_id}"
    allowed = await _acquire_notification_slot(throttle_key, 5)
    if not allowed:
        return

    text = (
        "FORMULÁRIO RECEBIDO\n\n"
        f"Anúncio: #{listing_id}\n"
        f"Responsável: {responsible_display}\n\n"
        f"Nome completo: {sanitize_plain_text(buyer_name, 120)}\n"
        f"Telefone: {sanitize_plain_text(contact, 40)}\n"
        f"E-mail: {sanitize_plain_text(email, 120)}\n"
        f"CPF: {sanitize_plain_text(cpf, 20)}\n"
        f"Chave de recebimento (Pix): {sanitize_plain_text(receiving_pix_key, 80)}"
    )
    await send_telegram_message(group_id, text)
