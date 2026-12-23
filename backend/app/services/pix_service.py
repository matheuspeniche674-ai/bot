"""Serviço gerador de código Pix EMV sincronizado no servidor."""

import io
import re
import unicodedata
import segno

from app.core.security import sanitize_plain_text


def _tlv(tag: str, value: str) -> str:
    return f"{tag}{len(value):02d}{value}"


def _crc16_ccitt(payload: str) -> str:
    crc = 0xFFFF
    for ch in payload:
        crc ^= ord(ch) << 8
        for _ in range(8):
            if crc & 0x8000:
                crc = ((crc << 1) ^ 0x1021) & 0xFFFF
            else:
                crc = (crc << 1) & 0xFFFF
    return f"{crc:04X}"


def build_synchronized_pix_payload(
    recipient_name: str,
    pix_key: str,
    amount_cents: int,
    tx_id: str,
) -> str:
    normalized_name = (
        unicodedata.normalize("NFD", sanitize_plain_text(recipient_name, 25))
        .encode("ascii", "ignore")
        .decode("ascii")
        .upper()
        or "DESTINATARIO"
    )
    safe_key = sanitize_plain_text(pix_key, 77)
    safe_tx_id = re.sub(r"[^A-Za-z0-9]", "", sanitize_plain_text(tx_id, 25)) or "PEDIDO"
    amount_str = f"{max(amount_cents, 1) / 100:.2f}"

    merchant_account = _tlv("00", "BR.GOV.BCB.PIX") + _tlv("01", safe_key)
    additional_data = _tlv("05", safe_tx_id)

    partial = (
        _tlv("00", "01")
        + _tlv("26", merchant_account)
        + _tlv("52", "0000")
        + _tlv("53", "986")
        + _tlv("54", amount_str)
        + _tlv("58", "BR")
        + _tlv("59", normalized_name)
        + _tlv("60", "SAO PAULO")
        + _tlv("62", additional_data)
        + "6304"
    )
    return f"{partial}{_crc16_ccitt(partial)}"


def parse_pix_emv_summary(emv_code: str) -> dict:
    """Extrai dados básicos (recebedor e valor em centavos, quando informados) de um código Pix EMV."""
    idx = 0
    tags: dict[str, str] = {}
    length = len(emv_code)
    while idx + 4 <= length:
        tag = emv_code[idx : idx + 2]
        len_str = emv_code[idx + 2 : idx + 4]
        if not len_str.isdigit():
            break
        val_len = int(len_str)
        val_start = idx + 4
        val_end = val_start + val_len
        if val_end > length:
            break
        tags[tag] = emv_code[val_start:val_end]
        idx = val_end

    amount_cents = None
    if "54" in tags:
        try:
            parsed = round(float(tags["54"].replace(",", ".")) * 100)
            if parsed > 0:
                amount_cents = parsed
        except ValueError:
            amount_cents = None

    recipient = sanitize_plain_text(tags.get("59", ""), 120) or None
    return {
        "recipientName": recipient,
        "amountCents": amount_cents,
    }


def generate_pix_qr_png_bytes(emv_code: str) -> bytes:
    """Converte o código Pix copia e cola em uma imagem PNG de QR Code escaneável."""
    qr = segno.make(emv_code.strip(), error="m")
    buffer = io.BytesIO()
    qr.save(buffer, kind="png", scale=8, border=2, dark="#1A1C1E", light="#FFFFFF")
    return buffer.getvalue()
