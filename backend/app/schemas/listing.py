"""Esquemas de validação para anúncios, imagens, QR Code Pix e formulários."""

from datetime import datetime
from typing import List, Optional
from pydantic import BaseModel, Field, field_validator

from app.core.security import (
    assert_no_unsafe_markup,
    normalize_listing_id,
    validate_safe_http_url,
)


class ListingPhotoSchema(BaseModel):
    id: int = Field(..., ge=1)
    label: str = Field(..., min_length=1, max_length=120)
    src: str = Field(..., min_length=1, max_length=1000)
    aspectClass: str = Field(default="aspect-[4/3]", max_length=40)
    cropViewBox: Optional[str] = Field(default=None, max_length=64)

    @field_validator("label")
    @classmethod
    def check_label(cls, value: str) -> str:
        return assert_no_unsafe_markup(value, "label")

    @field_validator("src")
    @classmethod
    def check_src(cls, value: str) -> str:
        return validate_safe_http_url(value, "src")


class ListingCreateSchema(BaseModel):
    id: str = Field(..., min_length=4, max_length=32)
    orderCode: Optional[str] = Field(default=None, max_length=32)
    originalUrl: str = Field(..., min_length=5, max_length=1000)
    productName: str = Field(..., min_length=2, max_length=160)
    description: str = Field(..., min_length=2, max_length=1500)
    buyerName: str = Field(default="Informe os dados do comprador", max_length=120)
    originalPriceCents: int = Field(..., gt=0, le=100_000_000)
    discountPercent: int = Field(default=0, ge=0, le=99)
    finalPriceCents: int = Field(..., gt=0, le=100_000_000)
    photos: List[ListingPhotoSchema] = Field(default_factory=list)

    pixRecipientName: str = Field(..., min_length=2, max_length=120)
    pixInstitution: str = Field(..., min_length=2, max_length=120)
    pixKey: str = Field(..., min_length=3, max_length=120)
    pixPayload: Optional[str] = Field(default=None, max_length=512)
    qrCodeImageUrl: Optional[str] = Field(default=None, max_length=4000)
    responsibleTelegramId: Optional[int] = None
    responsibleUsername: Optional[str] = Field(default=None, max_length=80)
    authorizedGroupId: Optional[int] = None
    assignedDomain: Optional[str] = Field(default=None, max_length=255)
    expiresAt: Optional[datetime] = None

    @field_validator("id")
    @classmethod
    def check_id(cls, value: str) -> str:
        return normalize_listing_id(value)

    @field_validator("originalUrl")
    @classmethod
    def check_original_url(cls, value: str) -> str:
        return validate_safe_http_url(value, "originalUrl")

    @field_validator("productName", "description", "buyerName", "pixRecipientName", "pixInstitution", "pixKey")
    @classmethod
    def check_texts(cls, value: str) -> str:
        return assert_no_unsafe_markup(value, "texto")

    @field_validator("responsibleUsername")
    @classmethod
    def check_responsible_username(cls, value: Optional[str]) -> Optional[str]:
        if value is None or not value.strip():
            return None
        return assert_no_unsafe_markup(value, "responsibleUsername")

    @field_validator("qrCodeImageUrl")
    @classmethod
    def check_qr_url(cls, value: Optional[str]) -> Optional[str]:
        if value is None or not value.strip():
            return None
        trimmed = value.strip()
        if trimmed.lower().startswith("data:image/"):
            if not any(trimmed.lower().startswith(p) for p in ("data:image/png;base64,", "data:image/jpeg;base64,", "data:image/webp;base64,")):
                raise ValueError("Formato de imagem base64 não permitido para QR Code.")
            return trimmed
        return validate_safe_http_url(trimmed, "qrCodeImageUrl")


class ListingUpdateSchema(BaseModel):
    originalUrl: Optional[str] = Field(default=None, max_length=1000)
    productName: Optional[str] = Field(default=None, min_length=2, max_length=160)
    description: Optional[str] = Field(default=None, min_length=2, max_length=1500)
    buyerName: Optional[str] = Field(default=None, min_length=2, max_length=120)
    originalPriceCents: Optional[int] = Field(default=None, gt=0, le=100_000_000)
    discountPercent: Optional[int] = Field(default=None, ge=0, le=99)
    finalPriceCents: Optional[int] = Field(default=None, gt=0, le=100_000_000)
    paymentConfirmed: Optional[bool] = None

    @field_validator("originalUrl")
    @classmethod
    def check_original_url(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return None
        return validate_safe_http_url(value, "originalUrl")


class ListingImagesUpdateSchema(BaseModel):
    photos: List[ListingPhotoSchema] = Field(..., min_length=1, max_length=12)


class ListingPixUpdateSchema(BaseModel):
    pixRecipientName: str = Field(..., min_length=2, max_length=120)
    pixInstitution: str = Field(..., min_length=2, max_length=120)
    pixKey: str = Field(..., min_length=3, max_length=120)
    pixPayload: Optional[str] = Field(default=None, max_length=512)
    qrCodeImageUrl: Optional[str] = Field(default=None, max_length=4000)
    finalPriceCents: Optional[int] = Field(default=None, gt=0, le=100_000_000)

    @field_validator("pixRecipientName", "pixInstitution", "pixKey")
    @classmethod
    def check_pix_texts(cls, value: str) -> str:
        return assert_no_unsafe_markup(value, "pix")

    @field_validator("qrCodeImageUrl")
    @classmethod
    def check_pix_qr_url(cls, value: Optional[str]) -> Optional[str]:
        if value is None or not value.strip():
            return None
        trimmed = value.strip()
        if trimmed.lower().startswith("data:image/"):
            if not any(trimmed.lower().startswith(p) for p in ("data:image/png;base64,", "data:image/jpeg;base64,", "data:image/webp;base64,")):
                raise ValueError("Formato de imagem base64 não permitido para QR Code.")
            return trimmed
        return validate_safe_http_url(trimmed, "qrCodeImageUrl")


class BuyerSubmissionCreateSchema(BaseModel):
    sessionId: str = Field(..., min_length=4, max_length=40)
    buyerName: str = Field(..., min_length=3, max_length=120)
    contact: str = Field(..., min_length=8, max_length=120)
    email: str = Field(..., min_length=5, max_length=120)
    cpf: str = Field(..., min_length=11, max_length=20)
    receivingPixKey: str = Field(..., min_length=5, max_length=120)

    @field_validator("buyerName", "contact", "email", "cpf", "receivingPixKey")
    @classmethod
    def check_fields(cls, value: str) -> str:
        return assert_no_unsafe_markup(value, "campo")

    @field_validator("cpf")
    @classmethod
    def check_cpf_digits(cls, value: str) -> str:
        digits = "".join(ch for ch in value if ch.isdigit())
        if len(digits) != 11 or len(set(digits)) == 1:
            raise ValueError("CPF inválido.")
        return value


class ListingResponseSchema(BaseModel):
    id: str
    orderCode: str
    originalUrl: str
    productName: str
    description: str
    buyerName: str
    originalPriceCents: int
    discountPercent: int
    finalPriceCents: int
    photos: List[ListingPhotoSchema]
    statusBadgeText: str
    confirmationTitle: str
    confirmationText: str
    bannerLines: List[str]
    primaryCtaText: str
    paymentConfirmed: bool
    pixRecipientName: str
    pixInstitution: str
    pixKey: str
    pixPayload: str
    qrCodeImageUrl: Optional[str] = None
    qrVersion: int
    responsibleUsername: Optional[str] = None
    authorizedGroupId: Optional[int] = None
    assignedDomain: Optional[str] = None
    expiresAt: Optional[datetime] = None
    updatedAt: datetime
