"""Gerenciador de conexões WebSocket com isolamento por sessão, anúncios ao vivo e suporte a Redis Pub/Sub."""

import asyncio
import json
from typing import Dict, Set
from fastapi import WebSocket

from app.db.database import get_redis


class ChatWebSocketManager:
    """Mantém conexões em tempo real separadas por sessão de cliente, atendentes e páginas de anúncios."""

    def __init__(self) -> None:
        self._client_sockets: Dict[str, Set[WebSocket]] = {}
        self._listing_sockets: Dict[str, Set[WebSocket]] = {}
        self._agent_sockets: Set[WebSocket] = set()
        self._lock = asyncio.Lock()

    async def connect_client(self, session_id: str, websocket: WebSocket) -> None:
        await websocket.accept()
        async with self._lock:
            self._client_sockets.setdefault(session_id, set()).add(websocket)

    async def disconnect_client(self, session_id: str, websocket: WebSocket) -> None:
        async with self._lock:
            bucket = self._client_sockets.get(session_id)
            if bucket:
                bucket.discard(websocket)
                if not bucket:
                    self._client_sockets.pop(session_id, None)

    async def connect_listing(self, listing_id: str, websocket: WebSocket) -> None:
        await websocket.accept()
        async with self._lock:
            self._listing_sockets.setdefault(listing_id, set()).add(websocket)

    async def disconnect_listing(self, listing_id: str, websocket: WebSocket) -> None:
        async with self._lock:
            bucket = self._listing_sockets.get(listing_id)
            if bucket:
                bucket.discard(websocket)
                if not bucket:
                    self._listing_sockets.pop(listing_id, None)

    async def connect_agent(self, websocket: WebSocket) -> None:
        await websocket.accept()
        async with self._lock:
            self._agent_sockets.add(websocket)

    async def disconnect_agent(self, websocket: WebSocket) -> None:
        async with self._lock:
            self._agent_sockets.discard(websocket)

    async def broadcast_session_event(self, session_id: str, event: dict) -> None:
        payload_text = json.dumps(event, default=str)

        async with self._lock:
            client_targets = list(self._client_sockets.get(session_id, set()))
            agent_targets = list(self._agent_sockets)

        for ws in client_targets:
            try:
                await ws.send_text(payload_text)
            except Exception:
                await self.disconnect_client(session_id, ws)

        for ws in agent_targets:
            try:
                await ws.send_text(payload_text)
            except Exception:
                await self.disconnect_agent(ws)

        redis = await get_redis()
        if redis is not None:
            try:
                await redis.publish(f"chat:session:{session_id}", payload_text)
            except Exception:
                pass

    async def broadcast_listing_updated(self, listing_id: str, listing_payload: dict) -> None:
        """Notifica em tempo real todas as abas abertas do anúncio sobre atualização de QR Code/dados."""
        payload_text = json.dumps(
            {"event": "listing:updated", "listing": listing_payload},
            default=str,
        )

        async with self._lock:
            listing_targets = list(self._listing_sockets.get(listing_id, set()))

        for ws in listing_targets:
            try:
                await ws.send_text(payload_text)
            except Exception:
                await self.disconnect_listing(listing_id, ws)

        redis = await get_redis()
        if redis is not None:
            try:
                await redis.publish(f"listing:updates:{listing_id}", payload_text)
            except Exception:
                pass

    async def broadcast_listing_deleted(self, listing_id: str) -> None:
        """Notifica imediatamente todas as abas abertas que a página temporária foi removida/cancelada."""
        payload_text = json.dumps(
            {"event": "listing:deleted", "listingId": listing_id},
            default=str,
        )

        async with self._lock:
            listing_targets = list(self._listing_sockets.get(listing_id, set()))

        for ws in listing_targets:
            try:
                await ws.send_text(payload_text)
            except Exception:
                await self.disconnect_listing(listing_id, ws)

        redis = await get_redis()
        if redis is not None:
            try:
                await redis.publish(f"listing:updates:{listing_id}", payload_text)
            except Exception:
                pass


ws_manager = ChatWebSocketManager()
