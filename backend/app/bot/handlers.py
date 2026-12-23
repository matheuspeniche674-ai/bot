"""Manipulador de comandos e fluxo conversacional (/landing, /qr, permissões e atendimento) do Bot do Telegram."""

import base64
import secrets
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, Optional
from fastapi import HTTPException
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.core.security import (
    normalize_listing_id,
    sanitize_plain_text,
    validate_pix_copia_e_cola,
)
from app.db.models import TelegramBotStateModel
from app.schemas.chat import ChatMessageCreateSchema
from app.schemas.listing import ListingCreateSchema, ListingPhotoSchema
from app.schemas.telegram import TelegramEmployeeUpsertSchema, TelegramGroupUpsertSchema
from app.services import chat_service, listing_service, telegram_service
from app.services.pix_service import generate_pix_qr_png_bytes, parse_pix_emv_summary
from app.services.scraper_service import extract_listing_from_url

_STATE_TTL_MINUTES = 15


def _state_key(chat_id: int, user_id: int) -> str:
    return f"{chat_id}:{user_id}"


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _format_brl(cents: int) -> str:
    return f"R$ {cents / 100:,.2f}".replace(",", "X").replace(".", ",").replace("X", ".")


def _extract_image_file_id(message: Dict[str, Any]) -> Optional[str]:
    photos = message.get("photo")
    if isinstance(photos, list) and photos:
        largest = photos[-1]
        if isinstance(largest, dict) and largest.get("file_id"):
            return str(largest["file_id"])

    document = message.get("document")
    if isinstance(document, dict):
        mime = str(document.get("mime_type", "")).lower()
        if mime in {"image/png", "image/jpeg", "image/webp"} and document.get("file_id"):
            return str(document["file_id"])
    return None


async def _get_active_state(
    db: AsyncSession, chat_id: int, user_id: int
) -> Optional[TelegramBotStateModel]:
    state = await db.get(TelegramBotStateModel, _state_key(chat_id, user_id))
    if state is None:
        return None
    if _utc_now() >= state.expires_at:
        await db.delete(state)
        await db.commit()
        return None
    return state


async def _set_state(
    db: AsyncSession,
    chat_id: int,
    user_id: int,
    command: str,
    step: str,
    payload: Dict[str, Any],
) -> None:
    key = _state_key(chat_id, user_id)
    expires_at = _utc_now() + timedelta(minutes=_STATE_TTL_MINUTES)
    existing = await db.get(TelegramBotStateModel, key)
    if existing is None:
        existing = TelegramBotStateModel(
            state_key=key,
            command=command,
            step=step,
            payload=payload,
            expires_at=expires_at,
        )
        db.add(existing)
    else:
        existing.command = command
        existing.step = step
        existing.payload = payload
        existing.expires_at = expires_at
    await db.commit()


async def _clear_state(db: AsyncSession, chat_id: int, user_id: int) -> None:
    existing = await db.get(TelegramBotStateModel, _state_key(chat_id, user_id))
    if existing is not None:
        await db.delete(existing)
        await db.commit()


async def _handle_landing_step(
    db: AsyncSession,
    state: TelegramBotStateModel,
    message: Dict[str, Any],
    chat_id: int,
    user_id: int,
    username: str,
    reply_to_id: Optional[int],
) -> None:
    text = str(message.get("text") or "").strip()

    if state.step == "awaiting_link":
        if not text:
            await telegram_service.send_telegram_message(
                chat_id,
                "Envie o link HTTP/HTTPS do anúncio original.",
                reply_to_id,
            )
            return
        try:
            extracted = await extract_listing_from_url(text)
        except HTTPException as exc:
            await telegram_service.send_telegram_message(
                chat_id,
                f"Link inválido: {exc.detail}\nEnvie novamente o link do anúncio original (ou /cancelar).",
                reply_to_id,
            )
            return

        next_payload = {
            "originalUrl": extracted["originalUrl"],
            "productName": extracted["productName"],
            "description": extracted["description"],
            "priceCents": extracted["priceCents"],
            "photos": extracted["photos"],
        }
        await _set_state(db, chat_id, user_id, "landing", "awaiting_buyer", next_payload)
        await telegram_service.send_telegram_message(
            chat_id,
            (
                "Link validado com sucesso.\n"
                f"Produto identificado: {extracted['productName']}\n"
                f"Valor detectado: {_format_brl(extracted['priceCents'])}\n\n"
                "Pergunta 2/3:\n"
                "Qual é o nome do comprador para exibir no pedido? (ou envie pular)"
            ),
            reply_to_id,
        )
        return

    if state.step == "awaiting_buyer":
        next_payload = dict(state.payload or {})
        cleaned_buyer = sanitize_plain_text(text, 120)
        if not cleaned_buyer or cleaned_buyer.lower() in {"pular", "padrao", "padrão", "-"}:
            next_payload["buyerName"] = "Informe os dados do comprador"
        else:
            next_payload["buyerName"] = cleaned_buyer

        await _set_state(db, chat_id, user_id, "landing", "awaiting_pix", next_payload)
        await telegram_service.send_telegram_message(
            chat_id,
            (
                "Pergunta 3/3:\n"
                "Qual é o código Pix copia e cola? (Ele será transformado automaticamente em QR Code Pix na página.)"
            ),
            reply_to_id,
        )
        return

    if state.step == "awaiting_pix":
        try:
            pix_code = validate_pix_copia_e_cola(text)
        except HTTPException as exc:
            await telegram_service.send_telegram_message(
                chat_id,
                f"{exc.detail}\nEnvie novamente o código Pix copia e cola (ou /cancelar).",
                reply_to_id,
            )
            return

        try:
            assigned_domain, uses_multi_domain = await listing_service.pick_available_domain(db)
        except HTTPException as exc:
            await _clear_state(db, chat_id, user_id)
            await telegram_service.send_telegram_message(
                chat_id,
                f"Não foi possível publicar agora:\n{exc.detail}",
                reply_to_id,
            )
            return

        payload_data = state.payload or {}
        emv_info = parse_pix_emv_summary(pix_code)
        recipient = emv_info.get("recipientName") or "Destinatário Pix"
        final_price = emv_info.get("amountCents") or int(payload_data.get("priceCents") or 10000)

        listing_id = await listing_service.generate_unique_listing_id(db)
        qr_bytes = generate_pix_qr_png_bytes(pix_code)
        qr_mime = "image/png"

        photos = [ListingPhotoSchema(**p) for p in payload_data.get("photos", [])]
        create_schema = ListingCreateSchema(
            id=listing_id,
            orderCode=listing_id,
            originalUrl=str(payload_data["originalUrl"]),
            productName=str(payload_data.get("productName") or "Produto Anunciado"),
            description=str(payload_data.get("description") or "Anúncio criado via Telegram."),
            buyerName=str(payload_data.get("buyerName") or "Informe os dados do comprador"),
            originalPriceCents=final_price,
            discountPercent=0,
            finalPriceCents=final_price,
            photos=photos,
            pixRecipientName=recipient,
            pixInstitution="Pix",
            pixKey="Chave vinculada ao QR Code",
            pixPayload=pix_code,
            responsibleTelegramId=user_id,
            responsibleUsername=username,
            authorizedGroupId=chat_id,
            assignedDomain=assigned_domain,
        )

        created = await listing_service.create_listing(
            db, create_schema, qr_image_bytes=qr_bytes, qr_mime_type=qr_mime
        )
        await _clear_state(db, chat_id, user_id)

        page_url = f"{assigned_domain}/pag?id={created.id}"
        domain_label = "Domínio atribuído" if uses_multi_domain else "Domínio"

        await telegram_service.send_telegram_message(
            chat_id,
            (
                "PÁGINA TEMPORÁRIA CRIADA COM SUCESSO\n\n"
                f"ID da página: {created.id}\n"
                f"Produto: {created.product_name}\n"
                f"Valor: {_format_brl(created.final_price_cents)}\n"
                f"Destinatário Pix: {created.pix_recipient_name}\n"
                f"QR Code: Gerado automaticamente a partir do código Pix\n"
                f"{domain_label}: {assigned_domain}\n"
                f"Responsável: @{username}\n"
                f"Link da página: {page_url}\n\n"
                f"Para derrubar e apagar esta página depois: /cancelar {created.id}"
            ),
            reply_to_id,
        )


async def _handle_qr_step(
    db: AsyncSession,
    state: TelegramBotStateModel,
    message: Dict[str, Any],
    chat_id: int,
    user_id: int,
    reply_to_id: Optional[int],
) -> None:
    text = str(message.get("text") or "").strip()

    if state.step == "awaiting_listing_id":
        try:
            listing_id = normalize_listing_id(text)
            listing = await listing_service.get_listing_by_id(db, listing_id)
        except HTTPException as exc:
            await telegram_service.send_telegram_message(
                chat_id,
                f"{exc.detail}\nInforme novamente o identificador do anúncio (ex.: HOZOISJLT) ou /cancelar.",
                reply_to_id,
            )
            return

        await _set_state(
            db, chat_id, user_id, "qr", "awaiting_code_or_qr", {"listingId": listing.id}
        )
        await telegram_service.send_telegram_message(
            chat_id,
            (
                f"Anúncio #{listing.id} localizado ({listing.product_name}).\n\n"
                "Qual é o novo código Pix copia e cola?\n"
                "(O sistema transformará o código em um novo QR Code automaticamente — ou envie uma imagem se preferir.)"
            ),
            reply_to_id,
        )
        return

    if state.step == "awaiting_code_or_qr":
        file_id = _extract_image_file_id(message)
        if file_id:
            downloaded = await telegram_service.download_telegram_photo(file_id)
            if not downloaded:
                await telegram_service.send_telegram_message(
                    chat_id,
                    "Imagem inválida ou acima de 2 MB. Envie o código Pix copia e cola ou uma imagem válida.",
                    reply_to_id,
                )
                return

            raw_bytes, mime_type = downloaded
            next_payload = dict(state.payload or {})
            next_payload["qrBytesB64"] = base64.b64encode(raw_bytes).decode("ascii")
            next_payload["qrMime"] = mime_type
            await _set_state(db, chat_id, user_id, "qr", "awaiting_pix", next_payload)
            await telegram_service.send_telegram_message(
                chat_id,
                "Novo QR Code recebido. Agora envie o código Pix copia e cola correspondente.",
                reply_to_id,
            )
            return

        try:
            pix_code = validate_pix_copia_e_cola(text)
        except HTTPException as exc:
            await telegram_service.send_telegram_message(
                chat_id,
                f"{exc.detail}\nEnvie o código Pix copia e cola (ou uma imagem do QR Code, ou /cancelar).",
                reply_to_id,
            )
            return

        payload_data = state.payload or {}
        listing_id = str(payload_data["listingId"])
        qr_bytes = generate_pix_qr_png_bytes(pix_code)
        emv_info = parse_pix_emv_summary(pix_code)

        updated = await listing_service.update_listing_qr_binary(
            db=db,
            raw_id=listing_id,
            qr_image_bytes=qr_bytes,
            qr_mime_type="image/png",
            pix_payload=pix_code,
            recipient_name=emv_info.get("recipientName"),
            amount_cents=emv_info.get("amountCents"),
        )
        await _clear_state(db, chat_id, user_id)

        public_base = (updated.assigned_domain or get_settings().frontend_public_url).rstrip("/")
        page_url = f"{public_base}/pag?id={updated.id}"
        await telegram_service.send_telegram_message(
            chat_id,
            (
                "QR CODE ATUALIZADO COM SUCESSO\n\n"
                f"Anúncio: #{updated.id}\n"
                f"Versão QR: v{updated.qr_version}\n"
                f"QR Code gerado automaticamente a partir do código Pix.\n"
                f"Endereço mantido: {page_url}"
            ),
            reply_to_id,
        )
        return

    if state.step == "awaiting_pix":
        try:
            pix_code = validate_pix_copia_e_cola(text)
        except HTTPException as exc:
            await telegram_service.send_telegram_message(
                chat_id,
                f"{exc.detail}\nEnvie novamente o código Pix copia e cola (ou /cancelar).",
                reply_to_id,
            )
            return

        payload_data = state.payload or {}
        listing_id = str(payload_data["listingId"])
        qr_bytes = base64.b64decode(payload_data["qrBytesB64"])
        qr_mime = str(payload_data.get("qrMime") or "image/png")
        emv_info = parse_pix_emv_summary(pix_code)

        updated = await listing_service.update_listing_qr_binary(
            db=db,
            raw_id=listing_id,
            qr_image_bytes=qr_bytes,
            qr_mime_type=qr_mime,
            pix_payload=pix_code,
            recipient_name=emv_info.get("recipientName"),
            amount_cents=emv_info.get("amountCents"),
        )
        await _clear_state(db, chat_id, user_id)

        public_base = (updated.assigned_domain or get_settings().frontend_public_url).rstrip("/")
        page_url = f"{public_base}/pag?id={updated.id}"
        await telegram_service.send_telegram_message(
            chat_id,
            (
                "QR CODE ATUALIZADO COM SUCESSO\n\n"
                f"Anúncio: #{updated.id}\n"
                f"Versão QR: v{updated.qr_version}\n"
                f"Endereço mantido: {page_url}\n"
                "Clientes com a página aberta e novos acessos já exibem o novo QR Code."
            ),
            reply_to_id,
        )


async def process_telegram_update(db: AsyncSession, update: Dict[str, Any]) -> None:
    """Processa mensagens e comandos recebidos do Telegram."""
    message = update.get("message")
    if not isinstance(message, dict):
        return

    chat = message.get("chat") or {}
    sender = message.get("from") or {}
    if not chat.get("id") or not sender.get("id"):
        return

    chat_id = int(chat["id"])
    chat_title = sanitize_plain_text(str(chat.get("title") or "Grupo Telegram"), 140)
    user_id = int(sender["id"])
    username = sanitize_plain_text(
        str(sender.get("username") or sender.get("first_name") or f"user_{user_id}"),
        80,
    ).lstrip("@")
    reply_to_id = message.get("message_id")
    raw_text = str(message.get("text") or "").strip()

    # Comando /cancelar (derruba e apaga página temporária ou cancela criação em andamento)
    if raw_text.startswith("/cancelar") or raw_text.startswith("/apagar"):
        parts = raw_text.split(maxsplit=1)
        if len(parts) > 1 and parts[1].strip():
            allowed, reason = await telegram_service.check_group_and_employee_permission(
                db, chat_id, user_id, "landing"
            )
            if not allowed:
                await telegram_service.send_telegram_message(chat_id, reason or "Sem permissão.", reply_to_id)
                return
            try:
                res = await listing_service.delete_listing(db, parts[1].strip())
            except HTTPException as exc:
                await telegram_service.send_telegram_message(chat_id, exc.detail, reply_to_id)
                return
            await telegram_service.send_telegram_message(
                chat_id,
                (
                    "PÁGINA TEMPORÁRIA ENCERRADA E APAGADA\n\n"
                    f"Anúncio: #{res['deletedId']}\n"
                    f"Domínio liberado: {res['freedDomain'] or 'padrão'}\n"
                    "A página caiu imediatamente e você já pode criar uma nova com /landing."
                ),
                reply_to_id,
            )
            return

        active_state = await _get_active_state(db, chat_id, user_id)
        if active_state is not None:
            await _clear_state(db, chat_id, user_id)
            await telegram_service.send_telegram_message(
                chat_id,
                "Operação em andamento cancelada.",
                reply_to_id,
            )
            return

        allowed, reason = await telegram_service.check_group_and_employee_permission(
            db, chat_id, user_id, "landing"
        )
        if not allowed:
            await telegram_service.send_telegram_message(chat_id, reason or "Sem permissão.", reply_to_id)
            return

        active_pages = await listing_service.list_active_listings_for_group(db, chat_id)
        if not active_pages:
            await telegram_service.send_telegram_message(
                chat_id,
                "Nenhuma operação em andamento ou página temporária ativa neste grupo.",
                reply_to_id,
            )
            return

        if len(active_pages) == 1:
            res = await listing_service.delete_listing(db, active_pages[0].id)
            await telegram_service.send_telegram_message(
                chat_id,
                (
                    "PÁGINA TEMPORÁRIA ENCERRADA E APAGADA\n\n"
                    f"Anúncio: #{res['deletedId']}\n"
                    f"Domínio liberado: {res['freedDomain'] or 'padrão'}\n"
                    "A página caiu imediatamente e você já pode criar uma nova com /landing."
                ),
                reply_to_id,
            )
            return

        lines = ["Há mais de uma página ativa neste grupo. Informe o ID para apagar:\n"]
        for page in active_pages[:10]:
            dom = page.assigned_domain or "padrão"
            lines.append(f"• #{page.id} — {dom} ({page.product_name[:40]})")
        lines.append("\nEnvie: /cancelar <ID_DO_ANUNCIO>")
        await telegram_service.send_telegram_message(chat_id, "\n".join(lines), reply_to_id)
        return

    if raw_text.startswith("/autorizar"):
        allowed, reason = await telegram_service.check_group_and_employee_permission(
            db, chat_id, user_id, "admin"
        )
        if not allowed:
            await telegram_service.send_telegram_message(chat_id, reason or "Sem permissão.", reply_to_id)
            return
        group = await telegram_service.upsert_group(
            db,
            TelegramGroupUpsertSchema(chatId=chat_id, title=chat_title, isActive=True),
        )
        await telegram_service.upsert_employee(
            db,
            group.chat_id,
            TelegramEmployeeUpsertSchema(
                telegramUserId=user_id,
                username=username,
                role="admin",
            ),
        )
        await telegram_service.send_telegram_message(
            chat_id,
            (
                f"Grupo autorizado: {group.title} ({group.chat_id}).\n"
                f"Administrador cadastrado: @{username}.\n"
                "Use /permissoes para ajustar regras deste grupo ou responda a um funcionário com /funcionario."
            ),
            reply_to_id,
        )
        return

    if raw_text.startswith("/funcionario"):
        allowed, reason = await telegram_service.check_group_and_employee_permission(
            db, chat_id, user_id, "admin"
        )
        if not allowed:
            await telegram_service.send_telegram_message(chat_id, reason or "Sem permissão.", reply_to_id)
            return

        replied = (message.get("reply_to_message") or {}).get("from")
        if isinstance(replied, dict) and replied.get("id"):
            target_id = int(replied["id"])
            target_username = sanitize_plain_text(
                str(replied.get("username") or replied.get("first_name") or f"user_{target_id}"),
                80,
            ).lstrip("@")
        else:
            parts = raw_text.split()
            if len(parts) < 3 or not parts[1].lstrip("-").isdigit():
                await telegram_service.send_telegram_message(
                    chat_id,
                    "Responda à mensagem do funcionário com /funcionario ou envie: /funcionario <telegram_user_id> <@username>",
                    reply_to_id,
                )
                return
            target_id = int(parts[1])
            target_username = sanitize_plain_text(parts[2], 80).lstrip("@")

        emp = await telegram_service.upsert_employee(
            db,
            chat_id,
            TelegramEmployeeUpsertSchema(
                telegramUserId=target_id,
                username=target_username,
                role="operator",
            ),
        )
        await telegram_service.send_telegram_message(
            chat_id,
            f"Funcionário @{emp.username} (ID {emp.telegram_user_id}) autorizado neste grupo.",
            reply_to_id,
        )
        return

    if raw_text.startswith("/permissoes"):
        allowed, reason = await telegram_service.check_group_and_employee_permission(
            db, chat_id, user_id, "admin"
        )
        if not allowed:
            await telegram_service.send_telegram_message(chat_id, reason or "Sem permissão.", reply_to_id)
            return

        parts = raw_text.split()
        groups = [g for g in await telegram_service.list_groups(db) if g.chat_id == chat_id]
        if not groups:
            await telegram_service.send_telegram_message(
                chat_id, "Execute /autorizar primeiro neste grupo.", reply_to_id
            )
            return
        group = groups[0]
        if len(parts) == 3 and parts[2].lower() in {"on", "off"}:
            flag = parts[1].lower()
            val = parts[2].lower() == "on"
            schema = TelegramGroupUpsertSchema(
                chatId=group.chat_id,
                title=group.title,
                isActive=group.is_active,
                allowLanding=val if flag == "landing" else group.allow_landing,
                allowQrUpdate=val if flag == "qr" else group.allow_qr_update,
                allowNotifications=val if flag == "notificacoes" else group.allow_notifications,
                allowSupportReply=val if flag == "chat" else group.allow_support_reply,
                requireRegisteredEmployee=group.require_registered_employee,
                notifyCooldownSeconds=group.notify_cooldown_seconds,
            )
            group = await telegram_service.upsert_group(db, schema)

        await telegram_service.send_telegram_message(
            chat_id,
            (
                f"Permissões do grupo {group.title}:\n"
                f"• landing: {'on' if group.allow_landing else 'off'}\n"
                f"• qr: {'on' if group.allow_qr_update else 'off'}\n"
                f"• notificacoes: {'on' if group.allow_notifications else 'off'}\n"
                f"• chat: {'on' if group.allow_support_reply else 'off'}\n\n"
                "Para alterar: /permissoes <landing|qr|notificacoes|chat> <on|off>"
            ),
            reply_to_id,
        )
        return

    if raw_text.startswith("/paginas"):
        allowed, reason = await telegram_service.check_group_and_employee_permission(
            db, chat_id, user_id, "landing"
        )
        if not allowed:
            await telegram_service.send_telegram_message(chat_id, reason or "Sem permissão.", reply_to_id)
            return
        active_pages = await listing_service.list_active_listings_for_group(db, chat_id)
        if not active_pages:
            await telegram_service.send_telegram_message(
                chat_id, "Nenhuma página temporária ativa no momento.", reply_to_id
            )
            return
        lines = ["PÁGINAS TEMPORÁRIAS ATIVAS\n"]
        for p in active_pages[:15]:
            dom = p.assigned_domain or "padrão"
            resp = f"@{p.responsible_username}" if p.responsible_username else "Equipe"
            lines.append(f"• #{p.id} | {dom} | {resp} | {p.product_name[:40]}")
        lines.append("\nPara encerrar e apagar uma página: /cancelar <ID>")
        await telegram_service.send_telegram_message(chat_id, "\n".join(lines), reply_to_id)
        return

    if raw_text.startswith("/dominios"):
        allowed, reason = await telegram_service.check_group_and_employee_permission(
            db, chat_id, user_id, "landing"
        )
        if not allowed:
            await telegram_service.send_telegram_message(chat_id, reason or "Sem permissão.", reply_to_id)
            return
        report = await listing_service.get_domain_status_report(db)
        if not report:
            await telegram_service.send_telegram_message(
                chat_id,
                "Nenhum domínio configurado em PAGE_DOMAINS (backend/bot_api_config.py).",
                reply_to_id,
            )
            return
        lines = ["STATUS DOS DOMÍNIOS\n"]
        for row in report:
            status_txt = f"EM USO (#{row['listingId']})" if row["inUse"] else "LIVRE"
            lines.append(f"• {row['domain']} — {status_txt}")
        await telegram_service.send_telegram_message(chat_id, "\n".join(lines), reply_to_id)
        return

    if raw_text.startswith("/help") or raw_text.startswith("/start"):
        await telegram_service.send_telegram_message(
            chat_id,
            (
                "Comandos disponíveis:\n"
                "/landing — Criar nova página temporária em um domínio livre\n"
                "/qr — Atualizar QR Code e Pix de um anúncio\n"
                "/paginas — Listar páginas temporárias ativas\n"
                "/dominios — Ver domínios livres e em uso\n"
                "/cancelar <ID> — Derrubar e apagar página temporária (ou cancelar etapa atual)\n"
                "/responder <SES-ID> <texto> — Responder atendimento ao vivo\n"
                "/autorizar — Autorizar este grupo\n"
                "/funcionario — Autorizar funcionário neste grupo\n"
                "/permissoes — Consultar/alterar permissões do grupo"
            ),
            reply_to_id,
        )
        return

    if raw_text.startswith("/responder"):
        allowed, reason = await telegram_service.check_group_and_employee_permission(
            db, chat_id, user_id, "chat"
        )
        if not allowed:
            await telegram_service.send_telegram_message(chat_id, reason or "Sem permissão.", reply_to_id)
            return
        parts = raw_text.split(maxsplit=2)
        if len(parts) < 3:
            await telegram_service.send_telegram_message(
                chat_id, "Uso: /responder <ID_DA_SESSAO> <mensagem>", reply_to_id
            )
            return
        session_id, reply_msg = parts[1].strip(), parts[2].strip()
        try:
            await chat_service.add_chat_message(
                db=db,
                session_id=session_id,
                payload=ChatMessageCreateSchema(sender="agent", text=reply_msg),
                is_authorized_agent=True,
            )
            await telegram_service.send_telegram_message(
                chat_id, f"Resposta enviada para a sessão {session_id}.", reply_to_id
            )
        except HTTPException as exc:
            await telegram_service.send_telegram_message(chat_id, exc.detail, reply_to_id)
        return

    # Comando /landing — 3 perguntas sequenciais
    if raw_text.startswith("/landing"):
        allowed, reason = await telegram_service.check_group_and_employee_permission(
            db, chat_id, user_id, "landing"
        )
        if not allowed:
            await telegram_service.send_telegram_message(chat_id, reason or "Sem permissão.", reply_to_id)
            return

        try:
            preview_domain, uses_multi_domain = await listing_service.pick_available_domain(db)
        except HTTPException as exc:
            await telegram_service.send_telegram_message(chat_id, exc.detail, reply_to_id)
            return

        await _set_state(db, chat_id, user_id, "landing", "awaiting_link", {})
        domain_note = (
            f"Domínio reservado para esta página: {preview_domain}\n\n"
            if uses_multi_domain
            else f"Domínio da página: {preview_domain} (novo ID único será gerado)\n\n"
        )
        await telegram_service.send_telegram_message(
            chat_id,
            (
                f"{domain_note}"
                "Pergunta 1/3:\n"
                "Envie o link do anúncio original (com as fotos, descrição e valor para criar a página)."
            ),
            reply_to_id,
        )
        return

    # Comando /qr — atualização de QR Code e código Pix existente
    if raw_text.startswith("/qr"):
        allowed, reason = await telegram_service.check_group_and_employee_permission(
            db, chat_id, user_id, "qr"
        )
        if not allowed:
            await telegram_service.send_telegram_message(chat_id, reason or "Sem permissão.", reply_to_id)
            return

        await _set_state(db, chat_id, user_id, "qr", "awaiting_listing_id", {})
        await telegram_service.send_telegram_message(
            chat_id,
            "Qual anúncio deseja atualizar? Informe o identificador (ex.: HOZOISJLT ou #1025).",
            reply_to_id,
        )
        return

    # Continuação de conversa ativa (/landing ou /qr)
    active_state = await _get_active_state(db, chat_id, user_id)
    if active_state is None:
        return

    if active_state.command == "landing":
        await _handle_landing_step(
            db, active_state, message, chat_id, user_id, username, reply_to_id
        )
    elif active_state.command == "qr":
        await _handle_qr_step(db, active_state, message, chat_id, user_id, reply_to_id)
