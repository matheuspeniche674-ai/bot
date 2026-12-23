"""Esquemas para grupos autorizados, permissões e funcionários do Telegram."""

from datetime import datetime
from typing import Literal, Optional
from pydantic import BaseModel, Field, field_validator

from app.core.security import assert_no_unsafe_markup


class TelegramGroupUpsertSchema(BaseModel):
    chatId: int
    title: str = Field(default="Grupo Autorizado", min_length=2, max_length=160)
    isActive: bool = True
    allowLanding: bool = True
    allowQrUpdate: bool = True
    allowNotifications: bool = True
    allowSupportReply: bool = True
    requireRegisteredEmployee: bool = True
    notifyCooldownSeconds: int = Field(default=45, ge=5, le=3600)

    @field_validator("title")
    @classmethod
    def check_title(cls, value: str) -> str:
        return assert_no_unsafe_markup(value, "title")


class TelegramGroupResponseSchema(BaseModel):
    chatId: int
    title: str
    isActive: bool
    allowLanding: bool
    allowQrUpdate: bool
    allowNotifications: bool
    allowSupportReply: bool
    requireRegisteredEmployee: bool
    notifyCooldownSeconds: int
    updatedAt: datetime


class TelegramEmployeeUpsertSchema(BaseModel):
    telegramUserId: int
    username: str = Field(..., min_length=2, max_length=80)
    role: Literal["admin", "operator"] = "operator"
    canCreateLanding: bool = True
    canUpdateQr: bool = True
    canManageChat: bool = True
    isActive: bool = True

    @field_validator("username")
    @classmethod
    def check_username(cls, value: str) -> str:
        cleaned = assert_no_unsafe_markup(value, "username").lstrip("@")
        return cleaned


class TelegramEmployeeResponseSchema(BaseModel):
    id: int
    groupChatId: int
    telegramUserId: int
    username: str
    role: str
    canCreateLanding: bool
    canUpdateQr: bool
    canManageChat: bool
    isActive: bool
