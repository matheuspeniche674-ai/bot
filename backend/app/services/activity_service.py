"""Serviço de monitoramento de atividades com proteção contra duplicações."""

from datetime import datetime, timedelta, timezone
from typing import List, Optional
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.security import generate_session_id, normalize_listing_id
from app.db.models import ActivityEventModel
from app.schemas.activity import ActivityCreateSchema, ActivityResponseSchema
from app.services.telegram_service import notify_listing_activity

_COOLDOWN_SECONDS_BY_TYPE = {
    "page_view": 300,
    "form_started": 300,
    "chat_started": 300,
    "pix_copied": 3,
    "form_submitted": 3,
}


def to_activity_response(model: ActivityEventModel) -> ActivityResponseSchema:
    return ActivityResponseSchema(
        id=model.id,
        type=model.event_type,  # type: ignore[arg-type]
        listingId=model.listing_id,
        sessionId=model.session_id,
        timestamp=model.created_at,
    )


async def record_activity(
    db: AsyncSession, payload: ActivityCreateSchema
) -> Optional[ActivityEventModel]:
    cooldown = _COOLDOWN_SECONDS_BY_TYPE.get(payload.type, 5)
    cutoff = datetime.now(timezone.utc) - timedelta(seconds=cooldown)

    stmt = (
        select(ActivityEventModel)
        .where(
            ActivityEventModel.event_type == payload.type,
            ActivityEventModel.listing_id == payload.listingId,
            ActivityEventModel.session_id == payload.sessionId,
            ActivityEventModel.created_at >= cutoff,
        )
        .limit(1)
    )
    existing = await db.execute(stmt)
    if existing.scalar_one_or_none() is not None:
        return None

    event = ActivityEventModel(
        id=generate_session_id("EVT"),
        event_type=payload.type,
        listing_id=payload.listingId,
        session_id=payload.sessionId,
    )
    db.add(event)
    await db.commit()
    await db.refresh(event)

    if payload.type not in {"chat_started", "form_submitted"}:
        try:
            await notify_listing_activity(db, payload.type, payload.listingId, payload.sessionId)
        except Exception:
            pass

    return event


async def list_activities(
    db: AsyncSession,
    listing_id: Optional[str] = None,
    event_type: Optional[str] = None,
    limit: int = 100,
) -> List[ActivityEventModel]:
    stmt = select(ActivityEventModel).order_by(ActivityEventModel.created_at.desc()).limit(
        min(max(limit, 1), 500)
    )
    if listing_id:
        stmt = stmt.where(ActivityEventModel.listing_id == normalize_listing_id(listing_id))
    if event_type:
        stmt = stmt.where(ActivityEventModel.event_type == event_type)
    result = await db.execute(stmt)
    return list(result.scalars().all())
