"""Endpoints de anúncios, imagens, QR Code Pix e envio do formulário de liberação."""

from typing import List
from fastapi import APIRouter, Depends, HTTPException, Query, Response, status
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.security import require_integration_key
from app.db.database import get_db_session
from app.schemas.listing import (
    BuyerSubmissionCreateSchema,
    ListingCreateSchema,
    ListingImagesUpdateSchema,
    ListingPixUpdateSchema,
    ListingResponseSchema,
    ListingUpdateSchema,
)
from app.services import listing_service

router = APIRouter(prefix="/listings", tags=["Anúncios e Pix"])


@router.get("/by-domain", response_model=ListingResponseSchema)
async def get_listing_by_domain(
    domain: str = Query(..., min_length=3, max_length=255),
    db: AsyncSession = Depends(get_db_session),
) -> ListingResponseSchema:
    """Resolve automaticamente a página temporária ativa vinculada a um domínio."""
    model = await listing_service.get_listing_by_domain(db, domain)
    return listing_service.to_listing_response(model)


@router.get("/{listing_id}", response_model=ListingResponseSchema)
async def get_listing(
    listing_id: str,
    db: AsyncSession = Depends(get_db_session),
) -> ListingResponseSchema:
    """Consulta pública de anúncio por identificador para carregamento dinâmico da página."""
    model = await listing_service.get_listing_by_id(db, listing_id)
    return listing_service.to_listing_response(model)


@router.get("/{listing_id}/qr-image")
async def get_listing_qr_image(
    listing_id: str,
    db: AsyncSession = Depends(get_db_session),
) -> Response:
    """Serve a imagem binária do QR Code enviada via bot do Telegram."""
    model = await listing_service.get_listing_by_id(db, listing_id)
    if not model.qr_code_image_bytes:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="QR Code em imagem não cadastrado para este anúncio.",
        )
    return Response(
        content=model.qr_code_image_bytes,
        media_type=model.qr_code_mime_type or "image/png",
        headers={"Cache-Control": "public, max-age=300"},
    )


@router.post(
    "/{listing_id}/submissions",
    status_code=status.HTTP_201_CREATED,
)
async def submit_buyer_form(
    listing_id: str,
    payload: BuyerSubmissionCreateSchema,
    db: AsyncSession = Depends(get_db_session),
) -> dict:
    """Recebe os 5 campos do formulário de liberação (nome, telefone, e-mail, CPF e chave Pix)."""
    submission = await listing_service.record_buyer_submission(db, listing_id, payload)
    return {
        "id": submission.id,
        "listingId": submission.listing_id,
        "buyerName": submission.buyer_name,
        "submittedAt": submission.created_at,
    }


@router.get(
    "",
    response_model=List[ListingResponseSchema],
    dependencies=[Depends(require_integration_key)],
)
async def list_listings_external(
    db: AsyncSession = Depends(get_db_session),
) -> List[ListingResponseSchema]:
    """Lista todos os anúncios para painel/bot externo."""
    items = await listing_service.list_all_listings(db)
    return [listing_service.to_listing_response(item) for item in items]


@router.post(
    "",
    response_model=ListingResponseSchema,
    status_code=status.HTTP_201_CREATED,
    dependencies=[Depends(require_integration_key)],
)
async def create_listing_external(
    payload: ListingCreateSchema,
    db: AsyncSession = Depends(get_db_session),
) -> ListingResponseSchema:
    """Cria novo anúncio a partir de integração externa (ex.: Bot do Telegram)."""
    model = await listing_service.create_listing(db, payload)
    return listing_service.to_listing_response(model)


@router.patch(
    "/{listing_id}",
    response_model=ListingResponseSchema,
    dependencies=[Depends(require_integration_key)],
)
async def update_listing_external(
    listing_id: str,
    payload: ListingUpdateSchema,
    db: AsyncSession = Depends(get_db_session),
) -> ListingResponseSchema:
    """Atualiza dados cadastrais ou valor de um anúncio existente."""
    model = await listing_service.update_listing(db, listing_id, payload)
    return listing_service.to_listing_response(model)


@router.put(
    "/{listing_id}/images",
    response_model=ListingResponseSchema,
    dependencies=[Depends(require_integration_key)],
)
async def update_listing_images_external(
    listing_id: str,
    payload: ListingImagesUpdateSchema,
    db: AsyncSession = Depends(get_db_session),
) -> ListingResponseSchema:
    """Atualiza a galeria de imagens de um anúncio."""
    model = await listing_service.update_listing_images(db, listing_id, payload)
    return listing_service.to_listing_response(model)


@router.put(
    "/{listing_id}/pix",
    response_model=ListingResponseSchema,
    dependencies=[Depends(require_integration_key)],
)
async def update_listing_pix_external(
    listing_id: str,
    payload: ListingPixUpdateSchema,
    db: AsyncSession = Depends(get_db_session),
) -> ListingResponseSchema:
    """Atualiza QR Code e código Pix Copia e Cola de forma sincronizada."""
    model = await listing_service.update_listing_pix(db, listing_id, payload)
    return listing_service.to_listing_response(model)


@router.delete(
    "/{listing_id}",
    dependencies=[Depends(require_integration_key)],
)
async def delete_listing_external(
    listing_id: str,
    db: AsyncSession = Depends(get_db_session),
) -> dict:
    """Derruba e remove imediatamente uma página temporária, liberando o domínio atribuído."""
    return await listing_service.delete_listing(db, listing_id)
