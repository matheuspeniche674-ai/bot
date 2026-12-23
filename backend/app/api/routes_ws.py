"""Endpoints WebSocket para comunicação em tempo real entre cliente, painel e bot externo."""

from fastapi import APIRouter, Query, WebSocket, WebSocketDisconnect, status

from app.core.security import normalize_listing_id, verify_integration_key_value
from app.db.database import AsyncSessionFactory
from app.schemas.chat import ChatMessageCreateSchema
from app.services import chat_service, listing_service
from app.services.ws_manager import ws_manager

router = APIRouter(tags=["WebSocket Tempo Real"])


@router.websocket("/ws/listings/{listing_id}")
async def listing_updates_websocket(
    websocket: WebSocket,
    listing_id: str,
) -> None:
    """Canal WebSocket para atualização ao vivo de QR Code e dados do anúncio na página aberta."""
    try:
        normalized_id = normalize_listing_id(listing_id)
    except Exception:
        await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
        return

    await ws_manager.connect_listing(normalized_id, websocket)
    try:
        async with AsyncSessionFactory() as db:
            try:
                model = await listing_service.get_listing_by_id(db, normalized_id)
                await websocket.send_json(
                    {
                        "event": "listing:updated",
                        "listing": listing_service.to_listing_response(model).model_dump(mode="json"),
                    }
                )
            except Exception:
                pass

        while True:
            await websocket.receive_text()
    except WebSocketDisconnect:
        await ws_manager.disconnect_listing(normalized_id, websocket)
    except Exception:
        await ws_manager.disconnect_listing(normalized_id, websocket)
        await websocket.close()


@router.websocket("/ws/chat/{session_id}")
async def client_chat_websocket(
    websocket: WebSocket,
    session_id: str,
    token: str = Query(default=""),
) -> None:
    """Canal WebSocket isolado para uma sessão de cliente específica."""
    async with AsyncSessionFactory() as db:
        try:
            session = await chat_service.verify_session_token(db, session_id, token)
        except Exception:
            await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
            return

    await ws_manager.connect_client(session_id, websocket)
    try:
        await websocket.send_json(
            {"event": "session:synced", "session": chat_service.to_session_schema(session).model_dump(mode="json")}
        )

        while True:
            incoming = await websocket.receive_json()
            text = str(incoming.get("text", ""))
            async with AsyncSessionFactory() as db:
                payload = ChatMessageCreateSchema(sender="client", text=text)
                await chat_service.add_chat_message(
                    db=db,
                    session_id=session_id,
                    payload=payload,
                    client_token=token,
                )
    except WebSocketDisconnect:
        await ws_manager.disconnect_client(session_id, websocket)
    except Exception:
        await ws_manager.disconnect_client(session_id, websocket)
        await websocket.close()


@router.websocket("/ws/agent")
async def agent_chat_websocket(
    websocket: WebSocket,
    key: str = Query(default=""),
) -> None:
    """Canal WebSocket autenticado para atendentes e ponte em tempo real com Bot do Telegram."""
    if not verify_integration_key_value(key):
        await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
        return

    await ws_manager.connect_agent(websocket)
    try:
        while True:
            incoming = await websocket.receive_json()
            action = incoming.get("action")
            session_id = str(incoming.get("sessionId", ""))

            async with AsyncSessionFactory() as db:
                if action == "send_message" and session_id:
                    payload = ChatMessageCreateSchema(
                        sender="agent",
                        text=str(incoming.get("text", "")),
                    )
                    await chat_service.add_chat_message(
                        db=db,
                        session_id=session_id,
                        payload=payload,
                        is_authorized_agent=True,
                    )
                elif action == "close_session" and session_id:
                    await chat_service.close_chat_session(db, session_id)
    except WebSocketDisconnect:
        await ws_manager.disconnect_agent(websocket)
    except Exception:
        await ws_manager.disconnect_agent(websocket)
        await websocket.close()
