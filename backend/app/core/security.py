"""Utilitários de autenticação, tokens de sessão e sanitização contra XSS."""

import hmac
import ipaddress
import re
import secrets
import socket
from typing import Optional
from urllib.parse import urlparse
from fastapi import Header, HTTPException, status

from app.core.config import get_settings

_UNSAFE_MARKUP_RE = re.compile(
    r"([<>`]|javascript:|vbscript:|data:text/html|on\w+\s*=)",
    re.IGNORECASE,
)
_CONTROL_CHARS_RE = re.compile(r"[\x00-\x1f\x7f]")
_LISTING_ID_RE = re.compile(r"^[A-Z0-9-]{4,32}$")


def sanitize_plain_text(value: str, max_length: int = 500) -> str:
    cleaned = _CONTROL_CHARS_RE.sub(" ", value or "")
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    return cleaned[:max_length]


def assert_no_unsafe_markup(value: str, field_name: str) -> str:
    cleaned = sanitize_plain_text(value, 1000)
    if _UNSAFE_MARKUP_RE.search(cleaned):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=f"O campo '{field_name}' contém caracteres ou esquemas não permitidos.",
        )
    return cleaned


def validate_safe_http_url(url: str, field_name: str = "url") -> str:
    trimmed = (url or "").strip()
    if trimmed.startswith("/") and not trimmed.startswith("//"):
        return trimmed
    parsed = urlparse(trimmed)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=f"URL inválida em '{field_name}'. Apenas HTTP/HTTPS ou caminhos relativos são aceitos.",
        )
    return trimmed


def validate_public_external_url(url: str, field_name: str = "url") -> str:
    """Valida URL externa para fetch no servidor, bloqueando IPs privados/loopback/link-local."""
    trimmed = (url or "").strip()
    parsed = urlparse(trimmed)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc or not parsed.hostname:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=f"Endereço inválido em '{field_name}'. Envie um link HTTP ou HTTPS completo.",
        )

    hostname = parsed.hostname.lower()
    if hostname in {"localhost", "127.0.0.1", "::1", "0.0.0.0"} or hostname.endswith(".local"):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Endereços locais ou internos não são permitidos.",
        )

    try:
        addr_info = socket.getaddrinfo(hostname, parsed.port or (443 if parsed.scheme == "https" else 80))
    except socket.gaierror as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Não foi possível resolver o domínio informado.",
        ) from exc

    for entry in addr_info:
        ip_str = entry[4][0].split("%")[0]
        ip_obj = ipaddress.ip_address(ip_str)
        if (
            ip_obj.is_private
            or ip_obj.is_loopback
            or ip_obj.is_link_local
            or ip_obj.is_multicast
            or ip_obj.is_reserved
            or ip_obj.is_unspecified
        ):
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="Endereço de rede privado ou reservado bloqueado por segurança.",
            )

    return trimmed


def validate_pix_copia_e_cola(raw_code: str) -> str:
    cleaned = sanitize_plain_text(raw_code, 512)
    for prefix in ("https://", "http://"):
        if cleaned.lower().startswith(prefix):
            candidate = cleaned[len(prefix) :].strip()
            if candidate.startswith("0002"):
                cleaned = candidate
            break

    if _UNSAFE_MARKUP_RE.search(cleaned):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Código Pix contém caracteres inválidos.",
        )
    # Código Pix EMV válido inicia com 000201 e possui ao menos 25 caracteres
    if len(cleaned) < 25 or not cleaned.startswith("0002"):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Código Pix copia e cola inválido. Envie o código EMV completo (iniciado por 000201...).",
        )
    return cleaned


def normalize_listing_id(raw_id: str) -> str:
    candidate = sanitize_plain_text(raw_id, 32).upper().lstrip("#")
    if not _LISTING_ID_RE.match(candidate):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Identificador de anúncio inválido. Use 4 a 32 caracteres alfanuméricos ou hífen.",
        )
    return candidate


def generate_session_id(prefix: str = "SES") -> str:
    return f"{prefix}-{secrets.token_hex(4).upper()}"


def generate_session_token() -> str:
    return secrets.token_urlsafe(32)


def verify_integration_key_value(provided_key: Optional[str]) -> bool:
    settings = get_settings()
    expected = settings.api_integration_key.strip()
    if not expected or not provided_key:
        return False
    return hmac.compare_digest(provided_key.strip(), expected)


def verify_telegram_webhook_secret(provided_secret: Optional[str]) -> bool:
    settings = get_settings()
    expected = settings.telegram_webhook_secret.strip()
    if not expected or not provided_secret:
        return False
    return hmac.compare_digest(provided_secret.strip(), expected)


async def require_integration_key(
    x_integration_key: Optional[str] = Header(default=None, alias="X-Integration-Key"),
) -> str:
    """Protege endpoints administrativos e rotas usadas pelo bot do Telegram."""
    if not verify_integration_key_value(x_integration_key):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Chave de integração ausente ou inválida.",
        )
    return x_integration_key or ""
