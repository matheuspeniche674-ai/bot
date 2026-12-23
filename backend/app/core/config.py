"""Configurações da aplicação carregadas exclusivamente via variáveis de ambiente."""

from functools import lru_cache
from typing import List, Optional, Set
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    app_name: str = "VendaDireta API"
    api_prefix: str = "/api/v1"
    debug: bool = False

    # Conexões de infraestrutura (configuradas em .env)
    database_url: str = "postgresql+asyncpg://postgres:postgres@localhost:5432/vendadireta_db"
    redis_url: str = "redis://localhost:6379/0"

    # Chave de integração externa para Bot do Telegram / Painel Administrativo
    api_integration_key: str = ""

    # Origens CORS separadas por vírgula e URL pública da página web
    cors_origins: str = "http://localhost:3000"
    frontend_public_url: str = "http://localhost:3000"

    # Integração com Telegram Bot API
    telegram_bot_token: str = ""
    telegram_webhook_secret: str = ""
    telegram_admin_user_ids: str = ""
    telegram_default_group_id: str = ""
    telegram_access_notify_cooldown_seconds: int = 45
    enable_telegram_polling: bool = False

    # Expiração automática de sessões inativas (padrão: 10 minutos)
    chat_session_ttl_seconds: int = 600
    cleanup_interval_seconds: int = 60

    # Espaço para configurar a logo do topo (canto superior esquerdo) e link do botão "Anunciar grátis"
    brand_logo_url: str = ""
    brand_logo_alt: str = "Logo"
    announce_button_url: str = ""

    # Domínios disponíveis para páginas temporárias (separados por vírgula) e validade padrão (horas)
    page_domains: str = ""
    page_ttl_hours: int = 24

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    @property
    def cors_origin_list(self) -> List[str]:
        return [
            origin.strip()
            for origin in self.cors_origins.split(",")
            if origin.strip()
        ]

    @property
    def page_domain_list(self) -> List[str]:
        return [
            domain.strip().rstrip("/")
            for domain in self.page_domains.split(",")
            if domain.strip()
        ]

    @property
    def admin_user_id_set(self) -> Set[int]:
        ids: Set[int] = set()
        for raw in self.telegram_admin_user_ids.split(","):
            clean = raw.strip()
            if clean.lstrip("-").isdigit():
                ids.add(int(clean))
        return ids

    @property
    def default_group_chat_id(self) -> Optional[int]:
        clean = self.telegram_default_group_id.strip()
        if clean.lstrip("-").isdigit():
            return int(clean)
        return None


@lru_cache
def get_settings() -> Settings:
    return Settings()
