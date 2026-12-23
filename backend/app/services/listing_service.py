"""Serviço de gerenciamento de anúncios, domínios temporários, remoção e Pix/QR Code."""

import importlib.util
import secrets
import string
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import List, Optional, Tuple
from urllib.parse import urlparse

from fastapi import HTTPException, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.core.security import generate_session_id, normalize_listing_id, validate_safe_http_url
from app.db.models import BuyerSubmissionModel, ListingModel
from app.schemas.listing import (
    BuyerSubmissionCreateSchema,
    ListingCreateSchema,
    ListingImagesUpdateSchema,
    ListingPixUpdateSchema,
    ListingResponseSchema,
    ListingUpdateSchema,
)
from app.services.pix_service import build_synchronized_pix_payload, generate_pix_qr_png_bytes
from app.services.telegram_service import notify_buyer_submission
from app.services.ws_manager import ws_manager

_BACKEND_ROOT = Path(__file__).resolve().parent.parent.parent


def _load_bot_api_config():
    cfg_path = _BACKEND_ROOT / "bot_api_config.py"
    spec = importlib.util.spec_from_file_location("bot_api_config", cfg_path)
    if spec and spec.loader:
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod
    return None


def _normalize_origin(raw_url: str) -> Optional[str]:
    trimmed = (raw_url or "").strip().rstrip("/")
    if not trimmed:
        return None
    if "://" not in trimmed:
        trimmed = f"https://{trimmed}"
    try:
        validated = validate_safe_http_url(trimmed, "domain")
    except HTTPException:
        return None
    parsed = urlparse(validated)
    if not parsed.scheme or not parsed.netloc:
        return None
    return f"{parsed.scheme.lower()}://{parsed.netloc.lower()}"


def get_configured_page_domains() -> List[str]:
    """Retorna os domínios configurados em bot_api_config.py / PAGE_DOMAINS (.env)."""
    settings = get_settings()
    bot_cfg = _load_bot_api_config()
    raw_list: List[str] = []

    cfg_domains = getattr(bot_cfg, "PAGE_DOMAINS", None) if bot_cfg else None
    if isinstance(cfg_domains, list):
        raw_list.extend(str(item) for item in cfg_domains if str(item).strip())

    raw_list.extend(settings.page_domain_list)

    unique_origins: List[str] = []
    for raw in raw_list:
        origin = _normalize_origin(raw)
        if origin and origin not in unique_origins:
            unique_origins.append(origin)

    if not unique_origins:
        fallback = _normalize_origin(settings.frontend_public_url)
        if fallback:
            unique_origins.append(fallback)
    return unique_origins


def get_configured_page_ttl_hours() -> int:
    settings = get_settings()
    bot_cfg = _load_bot_api_config()
    cfg_ttl = getattr(bot_cfg, "PAGE_TTL_HOURS", None) if bot_cfg else None
    if isinstance(cfg_ttl, int) and cfg_ttl >= 0:
        return cfg_ttl
    return max(0, int(settings.page_ttl_hours))


def _mask_contact(raw: str) -> str:
    clean = (raw or "").strip()
    if "@" in clean:
        user, _, domain = clean.partition("@")
        return f"{user[:2]}***@{domain}"
    digits = "".join(ch for ch in clean if ch.isdigit())
    if len(digits) >= 8:
        return f"({digits[:2]}) *****-{digits[-4:]}"
    return "***"


def _mask_cpf(raw: str) -> str:
    digits = "".join(ch for ch in (raw or "") if ch.isdigit())
    if len(digits) == 11:
        return f"***.***.***-{digits[-2:]}"
    return "***.***.***-**"


def _mask_pix_key(raw: str) -> str:
    clean = (raw or "").strip()
    if not clean:
        return "***"
    if "@" in clean:
        return _mask_contact(clean)
    if len(clean) <= 6:
        return f"{clean[:2]}***"
    return f"{clean[:3]}***{clean[-3:]}"


def to_listing_response(model: ListingModel) -> ListingResponseSchema:
    effective_qr_url = model.qr_code_image_url
    if model.qr_code_image_bytes:
        effective_qr_url = f"/api/v1/listings/{model.id}/qr-image?v={model.qr_version}"

    return ListingResponseSchema(
        id=model.id,
        orderCode=model.order_code,
        originalUrl=model.original_url,
        productName=model.product_name,
        description=model.description,
        buyerName=model.buyer_name,
        originalPriceCents=model.original_price_cents,
        discountPercent=model.discount_percent,
        finalPriceCents=model.final_price_cents,
        photos=model.photos or [],
        statusBadgeText=model.status_badge_text,
        confirmationTitle=model.confirmation_title,
        confirmationText=model.confirmation_text,
        bannerLines=model.banner_lines or [],
        primaryCtaText=model.primary_cta_text,
        paymentConfirmed=model.payment_confirmed,
        pixRecipientName=model.pix_recipient_name,
        pixInstitution=model.pix_institution,
        pixKey=model.pix_key,
        pixPayload=model.pix_payload,
        qrCodeImageUrl=effective_qr_url,
        qrVersion=model.qr_version,
        responsibleUsername=model.responsible_username,
        authorizedGroupId=model.authorized_group_id,
        assignedDomain=model.assigned_domain,
        expiresAt=model.expires_at,
        updatedAt=model.updated_at,
    )


async def _delete_listing_instance(db: AsyncSession, listing: ListingModel) -> dict:
    listing_id = listing.id
    freed_domain = listing.assigned_domain
    await ws_manager.broadcast_listing_deleted(listing_id)
    await db.delete(listing)
    await db.commit()
    return {"deletedId": listing_id, "freedDomain": freed_domain}


async def cleanup_expired_listings(db: AsyncSession) -> int:
    """Remove automaticamente páginas temporárias cujo prazo expirou."""
    now = datetime.now(timezone.utc)
    stmt = select(ListingModel).where(
        ListingModel.expires_at.is_not(None),
        ListingModel.expires_at <= now,
    )
    expired_items = list((await db.execute(stmt)).scalars().all())
    for item in expired_items:
        await ws_manager.broadcast_listing_deleted(item.id)
        await db.delete(item)
    if expired_items:
        await db.commit()
    return len(expired_items)


async def pick_available_domain(db: AsyncSession) -> Tuple[str, bool]:
    """
    Seleciona um domínio livre para uma nova página temporária.
    Retorna (domínio_selecionado, usa_pool_multidominio).
    """
    await cleanup_expired_listings(db)
    domains = get_configured_page_domains()
    if not domains:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Nenhum domínio configurado em PAGE_DOMAINS ou FRONTEND_PUBLIC_URL.",
        )

    stmt = select(ListingModel.assigned_domain).where(ListingModel.assigned_domain.is_not(None))
    used_rows = (await db.execute(stmt)).scalars().all()
    used_origins = {
        _normalize_origin(d) or d.strip().lower() for d in used_rows if isinstance(d, str) and d
    }

    if len(domains) == 1:
        return domains[0], False

    for domain in domains:
        if domain not in used_origins:
            return domain, True

    raise HTTPException(
        status_code=status.HTTP_409_CONFLICT,
        detail=(
            "Todos os domínios configurados estão em uso por páginas temporárias ativas. "
            "Use /cancelar <ID> para derrubar uma página ou adicione novos domínios em PAGE_DOMAINS."
        ),
    )


async def get_domain_status_report(db: AsyncSession) -> List[dict]:
    await cleanup_expired_listings(db)
    domains = get_configured_page_domains()
    stmt = select(ListingModel).where(ListingModel.assigned_domain.is_not(None))
    active_items = list((await db.execute(stmt)).scalars().all())
    by_domain = {
        (_normalize_origin(item.assigned_domain or "") or item.assigned_domain): item
        for item in active_items
    }
    report: List[dict] = []
    for dom in domains:
        active = by_domain.get(dom)
        report.append(
            {
                "domain": dom,
                "inUse": active is not None,
                "listingId": active.id if active else None,
            }
        )
    return report


async def get_listing_by_id(db: AsyncSession, raw_id: str) -> ListingModel:
    listing_id = normalize_listing_id(raw_id)
    stmt = select(ListingModel).where(ListingModel.id == listing_id)
    result = await db.execute(stmt)
    listing = result.scalar_one_or_none()
    if listing is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Anúncio '{listing_id}' não encontrado ou já foi encerrado.",
        )
    if listing.expires_at and datetime.now(timezone.utc) >= listing.expires_at:
        await _delete_listing_instance(db, listing)
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"A página temporária '{listing_id}' expirou e foi removida.",
        )
    return listing


async def get_listing_by_domain(db: AsyncSession, raw_domain: str) -> ListingModel:
    await cleanup_expired_listings(db)
    normalized = _normalize_origin(raw_domain)
    if not normalized:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Domínio inválido informado na consulta.",
        )
    parsed_target = urlparse(normalized)
    target_host = (parsed_target.hostname or "").lower()

    stmt = select(ListingModel).order_by(ListingModel.updated_at.desc())
    rows = list((await db.execute(stmt)).scalars().all())
    for item in rows:
        if not item.assigned_domain:
            continue
        item_norm = _normalize_origin(item.assigned_domain)
        if not item_norm:
            continue
        item_host = (urlparse(item_norm).hostname or "").lower()
        if item_norm == normalized or (target_host and item_host == target_host):
            return item

    raise HTTPException(
        status_code=status.HTTP_404_NOT_FOUND,
        detail="Nenhuma página temporária ativa para este domínio.",
    )


async def list_all_listings(db: AsyncSession) -> List[ListingModel]:
    await cleanup_expired_listings(db)
    stmt = select(ListingModel).order_by(ListingModel.updated_at.desc())
    result = await db.execute(stmt)
    return list(result.scalars().all())


async def list_active_listings_for_group(
    db: AsyncSession, group_chat_id: int
) -> List[ListingModel]:
    await cleanup_expired_listings(db)
    stmt = (
        select(ListingModel)
        .where(ListingModel.authorized_group_id == group_chat_id)
        .order_by(ListingModel.created_at.desc())
    )
    return list((await db.execute(stmt)).scalars().all())


async def delete_listing(db: AsyncSession, raw_id: str) -> dict:
    listing = await get_listing_by_id(db, raw_id)
    return await _delete_listing_instance(db, listing)


async def generate_unique_listing_id(db: AsyncSession, length: int = 9) -> str:
    """Gera um ID único em maiúsculas no formato /pag?id=HOZOISJLT sem colisão no banco."""
    alphabet = string.ascii_uppercase + string.digits
    for _ in range(12):
        candidate = "".join(secrets.choice(alphabet) for _ in range(length))
        existing = await db.execute(select(ListingModel.id).where(ListingModel.id == candidate))
        if existing.scalar_one_or_none() is None:
            return candidate
    return f"PAG{secrets.token_hex(4).upper()}"


async def create_listing(
    db: AsyncSession,
    payload: ListingCreateSchema,
    qr_image_bytes: Optional[bytes] = None,
    qr_mime_type: Optional[str] = None,
) -> ListingModel:
    existing = await db.execute(select(ListingModel).where(ListingModel.id == payload.id))
    if existing.scalar_one_or_none() is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Já existe um anúncio cadastrado com o identificador '{payload.id}'.",
        )

    order_code = normalize_listing_id(payload.orderCode or payload.id)
    pix_payload = payload.pixPayload or build_synchronized_pix_payload(
        recipient_name=payload.pixRecipientName,
        pix_key=payload.pixKey,
        amount_cents=payload.finalPriceCents,
        tx_id=order_code,
    )

    assigned_domain = _normalize_origin(payload.assignedDomain or "") if payload.assignedDomain else None
    expires_at = payload.expiresAt
    if expires_at is None:
        ttl_hours = get_configured_page_ttl_hours()
        if ttl_hours > 0:
            expires_at = datetime.now(timezone.utc) + timedelta(hours=ttl_hours)

    model = ListingModel(
        id=payload.id,
        order_code=order_code,
        original_url=payload.originalUrl,
        product_name=payload.productName,
        description=payload.description,
        buyer_name=payload.buyerName,
        original_price_cents=payload.originalPriceCents,
        discount_percent=payload.discountPercent,
        final_price_cents=payload.finalPriceCents,
        photos=[p.model_dump() for p in payload.photos],
        status_badge_text="AGUARDANDO PAGAMENTO PIX",
        confirmation_title="Conferência do pedido",
        confirmation_text=(
            "Preencha seus dados para liberar o QR Code Pix. "
            "O pagamento somente será confirmado após validação real pelo meio utilizado."
        ),
        banner_lines=[
            "O PAGAMENTO SOMENTE SERÁ CONFIRMADO APÓS",
            "VALIDAÇÃO REAL PELO MEIO DE PAGAMENTO UTILIZADO",
        ],
        primary_cta_text="Estamos preparando seu pedido",
        payment_confirmed=False,
        pix_recipient_name=payload.pixRecipientName,
        pix_institution=payload.pixInstitution,
        pix_key=payload.pixKey,
        pix_payload=pix_payload,
        qr_code_image_url=payload.qrCodeImageUrl,
        qr_code_image_bytes=(
            qr_image_bytes
            if qr_image_bytes is not None
            else (None if payload.qrCodeImageUrl else generate_pix_qr_png_bytes(pix_payload))
        ),
        qr_code_mime_type=(
            qr_mime_type
            if qr_image_bytes is not None
            else (None if payload.qrCodeImageUrl else "image/png")
        ),
        qr_version=1,
        responsible_telegram_id=payload.responsibleTelegramId,
        responsible_username=payload.responsibleUsername,
        authorized_group_id=payload.authorizedGroupId,
        assigned_domain=assigned_domain,
        expires_at=expires_at,
    )
    db.add(model)
    await db.commit()
    await db.refresh(model)
    return model


async def update_listing(
    db: AsyncSession, raw_id: str, payload: ListingUpdateSchema
) -> ListingModel:
    listing = await get_listing_by_id(db, raw_id)
    if payload.originalUrl is not None:
        listing.original_url = payload.originalUrl
    if payload.productName is not None:
        listing.product_name = payload.productName
    if payload.description is not None:
        listing.description = payload.description
    if payload.buyerName is not None:
        listing.buyer_name = payload.buyerName
    if payload.originalPriceCents is not None:
        listing.original_price_cents = payload.originalPriceCents
    if payload.discountPercent is not None:
        listing.discount_percent = payload.discountPercent
    if payload.finalPriceCents is not None:
        listing.final_price_cents = payload.finalPriceCents
        listing.pix_payload = build_synchronized_pix_payload(
            recipient_name=listing.pix_recipient_name,
            pix_key=listing.pix_key,
            amount_cents=listing.final_price_cents,
            tx_id=listing.order_code,
        )
        listing.qr_version += 1
    if payload.paymentConfirmed is not None:
        listing.payment_confirmed = payload.paymentConfirmed
        listing.status_badge_text = (
            "PAGAMENTO CONCLUÍDO"
            if payload.paymentConfirmed
            else "AGUARDANDO PAGAMENTO PIX"
        )

    listing.updated_at = datetime.now(timezone.utc)
    await db.commit()
    await db.refresh(listing)
    await ws_manager.broadcast_listing_updated(
        listing.id, to_listing_response(listing).model_dump(mode="json")
    )
    return listing


async def update_listing_images(
    db: AsyncSession, raw_id: str, payload: ListingImagesUpdateSchema
) -> ListingModel:
    listing = await get_listing_by_id(db, raw_id)
    listing.photos = [p.model_dump() for p in payload.photos]
    listing.updated_at = datetime.now(timezone.utc)
    await db.commit()
    await db.refresh(listing)
    await ws_manager.broadcast_listing_updated(
        listing.id, to_listing_response(listing).model_dump(mode="json")
    )
    return listing


async def update_listing_pix(
    db: AsyncSession, raw_id: str, payload: ListingPixUpdateSchema
) -> ListingModel:
    listing = await get_listing_by_id(db, raw_id)
    if payload.finalPriceCents is not None:
        listing.final_price_cents = payload.finalPriceCents

    listing.pix_recipient_name = payload.pixRecipientName
    listing.pix_institution = payload.pixInstitution
    listing.pix_key = payload.pixKey
    listing.pix_payload = payload.pixPayload or build_synchronized_pix_payload(
        recipient_name=payload.pixRecipientName,
        pix_key=payload.pixKey,
        amount_cents=listing.final_price_cents,
        tx_id=listing.order_code,
    )
    listing.qr_code_image_url = payload.qrCodeImageUrl
    if payload.qrCodeImageUrl:
        listing.qr_code_image_bytes = None
        listing.qr_code_mime_type = None
    else:
        listing.qr_code_image_bytes = generate_pix_qr_png_bytes(listing.pix_payload)
        listing.qr_code_mime_type = "image/png"
    listing.qr_version += 1
    listing.updated_at = datetime.now(timezone.utc)

    await db.commit()
    await db.refresh(listing)
    await ws_manager.broadcast_listing_updated(
        listing.id, to_listing_response(listing).model_dump(mode="json")
    )
    return listing


async def update_listing_qr_binary(
    db: AsyncSession,
    raw_id: str,
    qr_image_bytes: bytes,
    qr_mime_type: str,
    pix_payload: str,
    recipient_name: Optional[str] = None,
    amount_cents: Optional[int] = None,
) -> ListingModel:
    """Atualiza imagem de QR Code e código Pix copia e cola via comando /qr e propaga via WebSocket."""
    listing = await get_listing_by_id(db, raw_id)
    listing.qr_code_image_bytes = qr_image_bytes
    listing.qr_code_mime_type = qr_mime_type
    listing.qr_code_image_url = None
    listing.pix_payload = pix_payload
    if recipient_name:
        listing.pix_recipient_name = recipient_name
    if amount_cents and amount_cents > 0:
        listing.final_price_cents = amount_cents
    listing.qr_version += 1
    listing.updated_at = datetime.now(timezone.utc)

    await db.commit()
    await db.refresh(listing)
    await ws_manager.broadcast_listing_updated(
        listing.id, to_listing_response(listing).model_dump(mode="json")
    )
    return listing


async def record_buyer_submission(
    db: AsyncSession, raw_id: str, payload: BuyerSubmissionCreateSchema
) -> BuyerSubmissionModel:
    listing = await get_listing_by_id(db, raw_id)
    submission = BuyerSubmissionModel(
        id=generate_session_id("SUB"),
        listing_id=listing.id,
        session_id=payload.sessionId,
        buyer_name=payload.buyerName,
        contact_masked=_mask_contact(payload.contact),
        email_masked=_mask_contact(payload.email),
        cpf_masked=_mask_cpf(payload.cpf),
        receiving_pix_key_masked=_mask_pix_key(payload.receivingPixKey),
        city_state="",
        notes="",
    )
    db.add(submission)
    await db.commit()
    await db.refresh(submission)

    try:
        await notify_buyer_submission(
            db=db,
            listing_id=listing.id,
            buyer_name=payload.buyerName,
            contact=payload.contact,
            email=payload.email,
            cpf=payload.cpf,
            receiving_pix_key=payload.receivingPixKey,
            session_id=payload.sessionId,
        )
    except Exception:
        pass

    return submission
