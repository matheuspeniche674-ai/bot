"""Ponto de entrada da aplicação FastAPI."""

import asyncio
import importlib.util
import re
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Optional, Tuple

from fastapi import FastAPI, HTTPException, Response, status
from fastapi.middleware.cors import CORSMiddleware

from app.api.routes_activity import router as activity_router
from app.api.routes_chat import router as chat_router
from app.api.routes_listings import router as listings_router
from app.api.routes_telegram import router as telegram_router
from app.api.routes_ws import router as ws_router
from app.bot.runner import run_polling
from app.core.config import get_settings
from app.core.security import sanitize_plain_text, validate_safe_http_url
from app.db.database import AsyncSessionFactory, Base, close_connections, engine
from app.services.chat_service import cleanup_temporary_sessions
from app.services.listing_service import cleanup_expired_listings, get_configured_page_domains

settings = get_settings()

_BACKEND_ROOT = Path(__file__).resolve().parent.parent


def _load_bot_api_config():
    cfg_path = _BACKEND_ROOT / "bot_api_config.py"
    spec = importlib.util.spec_from_file_location("bot_api_config", cfg_path)
    if spec and spec.loader:
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod
    return None


bot_api_config = _load_bot_api_config()
_ASSETS_DIR = (_BACKEND_ROOT / "assets").resolve()
_ALLOWED_LOCAL_LOGO_EXTS = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
}
_DATA_URI_LOGO_RE = re.compile(
    r"^data:image/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$",
    re.IGNORECASE,
)


def _resolve_local_logo_file(raw_value: str) -> Optional[Tuple[Path, str]]:
    trimmed = (raw_value or "").strip()
    if not trimmed:
        for default_name in ("logo.png", "logo.jpg", "logo.jpeg", "logo.webp"):
            candidate = (_ASSETS_DIR / default_name).resolve()
            if candidate.is_file():
                ext = candidate.suffix.lower()
                mime = _ALLOWED_LOCAL_LOGO_EXTS.get(ext)
                if mime:
                    return candidate, mime
        return None

    clean_name = Path(trimmed).name
    if not clean_name or clean_name != trimmed:
        return None
    ext = Path(clean_name).suffix.lower()
    mime = _ALLOWED_LOCAL_LOGO_EXTS.get(ext)
    if not mime:
        return None
    candidate = (_ASSETS_DIR / clean_name).resolve()
    try:
        if not candidate.is_relative_to(_ASSETS_DIR) or not candidate.is_file():
            return None
    except AttributeError:
        return None
    return candidate, mime


async def _periodic_cleanup_loop() -> None:
    while True:
        await asyncio.sleep(settings.cleanup_interval_seconds)
        try:
            async with AsyncSessionFactory() as db:
                await cleanup_temporary_sessions(db)
                await cleanup_expired_listings(db)
        except Exception:
            pass


@asynccontextmanager
async def lifespan(_app: FastAPI):
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    cleanup_task = asyncio.create_task(_periodic_cleanup_loop())
    polling_task: Optional[asyncio.Task] = None
    if settings.enable_telegram_polling and settings.telegram_bot_token.strip():
        polling_task = asyncio.create_task(run_polling(manage_lifecycle=False))
    try:
        yield
    finally:
        cleanup_task.cancel()
        if polling_task is not None:
            polling_task.cancel()
        await close_connections()


app = FastAPI(
    title=settings.app_name,
    version="1.0.0",
    lifespan=lifespan,
)

_allowed_cors_origins = list(
    dict.fromkeys([*settings.cors_origin_list, *get_configured_page_domains()])
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=_allowed_cors_origins,
    allow_credentials=True,
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allow_headers=["*"],
)


@app.get("/health", tags=["Sistema"])
async def health_check() -> dict:
    return {"status": "ok", "service": settings.app_name}


@app.get(f"{settings.api_prefix}/branding", tags=["Sistema"])
async def get_branding() -> dict:
    raw_logo = (
        settings.brand_logo_url or str(getattr(bot_api_config, "LOGO_URL", "") or "")
    ).strip()
    logo_url = ""
    if _resolve_local_logo_file(raw_logo):
        logo_url = f"{settings.api_prefix}/branding/logo"
    elif raw_logo:
        if _DATA_URI_LOGO_RE.match(raw_logo):
            logo_url = raw_logo
        else:
            try:
                logo_url = validate_safe_http_url(raw_logo, "brand_logo_url")
            except Exception:
                logo_url = ""

    raw_announce = (
        settings.announce_button_url
        or str(getattr(bot_api_config, "BOTAO_ANUNCIAR_URL", "") or "")
    ).strip()
    announce_url = ""
    if raw_announce:
        try:
            announce_url = validate_safe_http_url(raw_announce, "announce_button_url")
        except Exception:
            announce_url = ""

    logo_alt = (
        sanitize_plain_text(
            settings.brand_logo_alt or str(getattr(bot_api_config, "LOGO_ALT", "") or ""),
            80,
        )
        or "Logo"
    )
    return {
        "logoUrl": logo_url,
        "logoAlt": logo_alt,
        "announceButtonUrl": announce_url,
    }


@app.get(f"{settings.api_prefix}/branding/logo", tags=["Sistema"])
async def get_local_branding_logo() -> Response:
    raw_logo = (
        settings.brand_logo_url or str(getattr(bot_api_config, "LOGO_URL", "") or "")
    ).strip()
    resolved = _resolve_local_logo_file(raw_logo)
    if not resolved:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Logo local não configurada.",
        )
    file_path, mime = resolved
    return Response(
        content=file_path.read_bytes(),
        media_type=mime,
        headers={"Cache-Control": "public, max-age=300"},
    )


app.include_router(listings_router, prefix=settings.api_prefix)
app.include_router(activity_router, prefix=settings.api_prefix)
app.include_router(chat_router, prefix=settings.api_prefix)
app.include_router(telegram_router, prefix=settings.api_prefix)
app.include_router(ws_router)
