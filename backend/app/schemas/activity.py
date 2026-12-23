"""Esquemas de monitoramento de atividades sem dados pessoais sensíveis."""

from datetime import datetime
from typing import Literal
from pydantic import BaseModel, Field, field_validator

from app.core.security import assert_no_unsafe_markup, normalize_listing_id

AllowedEventType = Literal[
    "page_view",
    "form_started",
    "form_submitted",
    "pix_copied",
    "chat_started",
]


class ActivityCreateSchema(BaseModel):
    type: AllowedEventType
    listingId: str = Field(..., min_length=4, max_length=32)
    sessionId: str = Field(..., min_length=4, max_length=40)

    @field_validator("listingId")
    @classmethod
    def check_listing(cls, value: str) -> str:
        return normalize_listing_id(value)

    @field_validator("sessionId")
    @classmethod
    def check_session(cls, value: str) -> str:
        return assert_no_unsafe_markup(value, "sessionId")


class ActivityResponseSchema(BaseModel):
    id: str
    type: AllowedEventType
    listingId: str
    sessionId: str
    timestamp: datetime
