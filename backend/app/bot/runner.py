"""Worker assíncrono opcional (long polling) para executar o Bot do Telegram diretamente."""

import asyncio
import logging
import httpx

from app.bot.handlers import process_telegram_update
from app.core.config import get_settings
from app.db.database import AsyncSessionFactory, Base, close_connections, engine

logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(message)s")
logger = logging.getLogger("vendadireta.telegram_bot")


async def run_polling(manage_lifecycle: bool = True) -> None:
    settings = get_settings()
    token = settings.telegram_bot_token.strip()
    if not token:
        raise RuntimeError("TELEGRAM_BOT_TOKEN não configurado no ambiente.")

    if manage_lifecycle:
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)

    offset = 0
    logger.info("Bot do Telegram iniciado em modo polling.")

    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(35.0)) as client:
            while True:
                try:
                    resp = await client.get(
                        f"https://api.telegram.org/bot{token}/getUpdates",
                        params={"offset": offset, "timeout": 25},
                    )
                    if resp.status_code != 200:
                        await asyncio.sleep(3)
                        continue
                    data = resp.json()
                    for update in data.get("result", []):
                        offset = int(update["update_id"]) + 1
                        async with AsyncSessionFactory() as db:
                            await process_telegram_update(db, update)
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    logger.warning("Erro temporário no polling do Telegram: %s", exc)
                    await asyncio.sleep(3)
    finally:
        if manage_lifecycle:
            await close_connections()


if __name__ == "__main__":
    asyncio.run(run_polling())
