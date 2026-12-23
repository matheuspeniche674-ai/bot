"""Endpoints de registro e consulta de monitoramento de atividades."""

from typing import List, Optional
from fastapi import APIRouter, Depends, Query, status
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.security import require_integration_key
from app.db.database import get_db_session
from app.schemas.activity import ActivityCreateSchema, ActivityResponseSchema
from app.services import activity_service

router = APIRouter(prefix="/activity", tags=["Monitoramento"])


@router.post("", status_code=status.HTTP_202_ACCEPTED)
async def track_activity(
    payload: ActivityCreateSchema,
    db: AsyncSession = Depends(get_db_session),
) -> dict:
    """Registra acessos, início/envio de formulário, cópia de Pix e início de chat."""
    created = await activity_service.record_activity(db, payload)
    if created is None:
        return {"recorded": False, "deduplicated": True}
    return {"recorded": True, "event": activity_service.to_activity_response(created)}


@router.get(
    "",
    response_model=List[ActivityResponseSchema],
    dependencies=[Depends(require_integration_key)],
)
async def get_activities_external(
    listing_id: Optional[str] = Query(default=None),
    event_type: Optional[str] = Query(default=None),
    limit: int = Query(default=100, ge=1, le=500),
    db: AsyncSession = Depends(get_db_session),
) -> List[ActivityResponseSchema]:
    """Consulta eventos registrados para o bot do Telegram ou painel externo."""
    rows = await activity_service.list_activities(
        db=db, listing_id=listing_id, event_type=event_type, limit=limit
    )
    return [activity_service.to_activity_response(row) for row in rows]
