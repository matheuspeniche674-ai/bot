"""Endpoints para Webhook do Telegram e gerenciamento de grupos/permissões."""

from typing import Any, Dict, List, Optional
from fastapi import APIRouter, Depends, Header, HTTPException, status
from sqlalchemy.ext.asyncio import AsyncSession

from app.bot.handlers import process_telegram_update
from app.core.security import require_integration_key, verify_telegram_webhook_secret
from app.db.database import get_db_session
from app.schemas.telegram import (
    TelegramEmployeeResponseSchema,
    TelegramEmployeeUpsertSchema,
    TelegramGroupResponseSchema,
    TelegramGroupUpsertSchema,
)
from app.services import telegram_service

router = APIRouter(prefix="/telegram", tags=["Telegram Bot e Permissões"])


@router.post("/webhook")
async def telegram_webhook(
    update: Dict[str, Any],
    x_telegram_bot_api_secret_token: Optional[str] = Header(
        default=None, alias="X-Telegram-Bot-Api-Secret-Token"
    ),
    db: AsyncSession = Depends(get_db_session),
) -> dict:
    """Recebe atualizações do Telegram Bot API validadas por secret token."""
    if not verify_telegram_webhook_secret(x_telegram_bot_api_secret_token):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Secret token do webhook do Telegram inválido.",
        )
    await process_telegram_update(db, update)
    return {"ok": True}


@router.get(
    "/groups",
    response_model=List[TelegramGroupResponseSchema],
    dependencies=[Depends(require_integration_key)],
)
async def list_authorized_groups(
    db: AsyncSession = Depends(get_db_session),
) -> List[TelegramGroupResponseSchema]:
    groups = await telegram_service.list_groups(db)
    return [telegram_service.to_group_schema(g) for g in groups]


@router.put(
    "/groups",
    response_model=TelegramGroupResponseSchema,
    dependencies=[Depends(require_integration_key)],
)
async def upsert_authorized_group(
    payload: TelegramGroupUpsertSchema,
    db: AsyncSession = Depends(get_db_session),
) -> TelegramGroupResponseSchema:
    group = await telegram_service.upsert_group(db, payload)
    return telegram_service.to_group_schema(group)


@router.get(
    "/groups/{chat_id}/employees",
    response_model=List[TelegramEmployeeResponseSchema],
    dependencies=[Depends(require_integration_key)],
)
async def list_group_employees(
    chat_id: int,
    db: AsyncSession = Depends(get_db_session),
) -> List[TelegramEmployeeResponseSchema]:
    rows = await telegram_service.list_group_employees(db, chat_id)
    return [telegram_service.to_employee_schema(r) for r in rows]


@router.post(
    "/groups/{chat_id}/employees",
    response_model=TelegramEmployeeResponseSchema,
    dependencies=[Depends(require_integration_key)],
)
async def upsert_group_employee(
    chat_id: int,
    payload: TelegramEmployeeUpsertSchema,
    db: AsyncSession = Depends(get_db_session),
) -> TelegramEmployeeResponseSchema:
    employee = await telegram_service.upsert_employee(db, chat_id, payload)
    return telegram_service.to_employee_schema(employee)
