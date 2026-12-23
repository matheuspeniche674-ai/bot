"""Esquemas para sessões independentes de atendimento e mensagens em tempo real."""

from datetime import datetime
from typing import List, Literal, Optional
from pydantic import BaseModel, Field, field_validator

from app.core.security import assert_no_unsafe_markup, normalize_listing_id


class ChatSessionCreateSchema(BaseModel):
    listingId: str = Field(..., min_length=4, max_length=32)
    clientLabel: Optional[str] = Field(default=None, max_length=80)

    @field_validator("listingId")
    @classmethod
    def check_listing_id(cls, value: str) -> str:
        return normalize_listing_id(value)

    @field_validator("clientLabel")
    @classmethod
    def check_label(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return None
        return assert_no_unsafe_markup(value, "clientLabel")


class ChatMessageCreateSchema(BaseModel):
    sender: Literal["client", "agent"]
    text: str = Field(..., min_length=1, max_length=500)

    @field_validator("text")
    @classmethod
    def check_text(cls, value: str) -> str:
        return assert_no_unsafe_markup(value, "text")


class ChatMessageResponseSchema(BaseModel):
    id: str
    sessionId: str
    sender: Literal["client", "agent", "system"]
    text: str
    timestamp: datetime


class ChatSessionResponseSchema(BaseModel):
    id: str
    listingId: str
    clientLabel: str
    status: Literal["active", "closed", "expired"]
    createdAt: datetime
    lastActivityAt: datetime
    expiresAt: datetime
    messages: List[ChatMessageResponseSchema] = Field(default_factory=list)


class ChatSessionCreatedResponseSchema(ChatSessionResponseSchema):
    sessionToken: str
