"""Extrator seguro de metadados de anúncios externos (título, descrição, preço e fotos)."""

import json
import os
import re
from typing import Any, Dict, List, Optional
from urllib.parse import urljoin, urlparse

import httpx
from bs4 import BeautifulSoup

from app.core.security import sanitize_plain_text, validate_public_external_url

_PRICE_RE = re.compile(r"R\$\s*([\d.]+(?:,\d{2})?)")
_MAX_HTML_BYTES = 2 * 1024 * 1024


def _parse_price_cents(raw_price: Any) -> Optional[int]:
    if isinstance(raw_price, (int, float)) and raw_price > 0:
        return int(round(float(raw_price) * 100))
    if not isinstance(raw_price, str):
        return None
    cleaned = raw_price.strip()
    if "," in cleaned:
        cleaned = cleaned.replace(".", "").replace(",", ".")
    try:
        value = float(re.sub(r"[^\d.]", "", cleaned))
        if value > 0:
            return int(round(value * 100))
    except ValueError:
        return None
    return None


def _extract_json_ld_product(soup: BeautifulSoup) -> Dict[str, Any]:
    for script in soup.find_all("script", attrs={"type": "application/ld+json"}):
        raw = script.string or script.get_text() or ""
        if not raw.strip():
            continue
        try:
            data = json.loads(raw)
        except json.JSONDecodeError:
            continue

        candidates = data if isinstance(data, list) else [data]
        for entry in candidates:
            if not isinstance(entry, dict):
                continue
            item_type = str(entry.get("@type", "")).lower()
            if "product" in item_type or "offer" in item_type or "name" in entry:
                return entry
    return {}


def _title_from_url_slug(url: str) -> str:
    path = urlparse(url).path.strip("/")
    if not path:
        return "Produto do Anúncio"
    last_seg = path.split("/")[-1]
    cleaned = re.sub(r"-\d{5,}$", "", last_seg)
    words = [w for w in re.split(r"[-_]+", cleaned) if w]
    if not words:
        return "Produto do Anúncio"
    title = " ".join(w.capitalize() if not any(ch.isdigit() for ch in w) else w for w in words)
    return sanitize_plain_text(title, 140) or "Produto do Anúncio"


async def extract_listing_from_url(raw_url: str) -> Dict[str, Any]:
    """
    Valida a URL contra SSRF e tenta extrair nome, descrição, preço e imagens
    via OpenGraph / JSON-LD. Retorna estrutura pronta com fallback seguro caso o
    site de origem restrinja leitura automatizada.
    """
    safe_url = validate_public_external_url(raw_url, "originalUrl")

    fallback_title = _title_from_url_slug(safe_url)
    product_name = fallback_title
    description = "Anúncio vinculado via link original."
    price_cents = 10000
    photo_urls: List[str] = []

    try:
        header_profiles = [
            {
                "User-Agent": "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
                "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
                "Accept-Language": "pt-BR,pt;q=0.9,en-US;q=0.8",
            },
            {
                "User-Agent": "WhatsApp/2.23.20.0 A",
                "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
                "Accept-Language": "pt-BR,pt;q=0.9",
            },
            {
                "User-Agent": (
                    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
                ),
                "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8",
                "Accept-Language": "pt-BR,pt;q=0.9,en-US;q=0.8",
            },
        ]
        response: Optional[httpx.Response] = None
        async with httpx.AsyncClient(
            timeout=httpx.Timeout(8.0),
            follow_redirects=False,
        ) as client:
            for headers in header_profiles:
                current_url = safe_url
                candidate_resp: Optional[httpx.Response] = None
                for _ in range(4):
                    candidate_resp = await client.get(current_url, headers=headers)
                    if candidate_resp.is_redirect and candidate_resp.headers.get("location"):
                        next_url = urljoin(current_url, candidate_resp.headers["location"])
                        current_url = validate_public_external_url(next_url, "redirect")
                        continue
                    break
                if candidate_resp is not None and candidate_resp.status_code == 200:
                    response = candidate_resp
                    if re.search(
                        r"og:image|twitter:image|img\.olx\.com\.br/images|mlstatic\.com/D_",
                        candidate_resp.text[:150000],
                        re.I,
                    ):
                        break

        if response is not None and response.status_code == 200:
            raw_html = response.content[:_MAX_HTML_BYTES].decode("utf-8", errors="ignore")
            soup = BeautifulSoup(raw_html, "html.parser")

            # 1. JSON-LD
            ld = _extract_json_ld_product(soup)
            if ld.get("name"):
                product_name = sanitize_plain_text(str(ld["name"]), 140) or product_name
            if ld.get("description"):
                description = sanitize_plain_text(str(ld["description"]), 800) or description

            offers = ld.get("offers")
            if isinstance(offers, list) and offers:
                offers = offers[0]
            if isinstance(offers, dict) and offers.get("price") is not None:
                parsed_ld_price = _parse_price_cents(offers.get("price"))
                if parsed_ld_price:
                    price_cents = parsed_ld_price

            ld_images = ld.get("image")
            if isinstance(ld_images, str):
                photo_urls.append(urljoin(safe_url, ld_images))
            elif isinstance(ld_images, list):
                for img in ld_images[:4]:
                    if isinstance(img, str):
                        photo_urls.append(urljoin(safe_url, img))

            # 2. OpenGraph fallback
            og_title = soup.find("meta", property="og:title")
            if og_title and og_title.get("content") and product_name == fallback_title:
                product_name = sanitize_plain_text(str(og_title["content"]), 140) or product_name

            if product_name == fallback_title and soup.title and soup.title.string:
                product_name = sanitize_plain_text(soup.title.string, 140) or product_name

            og_desc = soup.find("meta", property="og:description")
            if og_desc and og_desc.get("content") and description.startswith("Anúncio vinculado"):
                description = sanitize_plain_text(str(og_desc["content"]), 800) or description

            for meta_key in ("og:image:secure_url", "og:image", "og:image:url"):
                for og_img in soup.find_all("meta", property=meta_key):
                    content = og_img.get("content")
                    if content:
                        abs_url = urljoin(safe_url, str(content).strip())
                        if abs_url.startswith("https://") and abs_url not in photo_urls:
                            photo_urls.append(abs_url)

            for tw_img in soup.find_all("meta", attrs={"name": re.compile(r"^twitter:image", re.I)}):
                content = tw_img.get("content")
                if content:
                    abs_url = urljoin(safe_url, str(content).strip())
                    if abs_url.startswith("https://") and abs_url not in photo_urls:
                        photo_urls.append(abs_url)

            if len(photo_urls) < 4:
                for match_url in re.findall(
                    r"https?://(?:img\.olx\.com\.br/images/|http2\.mlstatic\.com/D_|down-br\.img\.susercontent\.com/file/)[^\"'\s<>)]+",
                    raw_html,
                ):
                    clean_url = match_url.replace("\\/", "/").replace("http://", "https://", 1)
                    if clean_url not in photo_urls:
                        photo_urls.append(clean_url)
                    if len(photo_urls) >= 4:
                        break

            og_price = soup.find("meta", property="product:price:amount")
            if og_price and og_price.get("content") and price_cents == 10000:
                parsed_og_price = _parse_price_cents(og_price.get("content"))
                if parsed_og_price:
                    price_cents = parsed_og_price

            # 3. Regex de preço no texto visível se ainda estiver no padrão
            if price_cents == 10000:
                text_match = _PRICE_RE.search(soup.get_text(" ", strip=True)[:8000])
                if text_match:
                    parsed_text_price = _parse_price_cents(text_match.group(1))
                    if parsed_text_price:
                        price_cents = parsed_text_price
    except Exception:
        # Mantém fallback seguro quando o site de origem estiver inacessível
        pass

    if not photo_urls:
        sb_key = os.getenv("SCRAPINGBEE_API_KEY", "").strip()
        zr_key = os.getenv("ZENROWS_API_KEY", "").strip()
        sa_key = os.getenv("SCRAPERAPI_KEY", "").strip()
        proxy_targets: List[tuple[str, Dict[str, str]]] = []
        if sb_key:
            proxy_targets.append((
                "https://app.scrapingbee.com/api/v1/",
                {"api_key": sb_key, "url": safe_url, "render_js": "true", "premium_proxy": "true", "country_code": "br"},
            ))
        if zr_key:
            proxy_targets.append((
                "https://api.zenrows.com/v1/",
                {"apikey": zr_key, "url": safe_url, "js_render": "true", "premium_proxy": "true", "proxy_country": "br"},
            ))
        if sa_key:
            proxy_targets.append((
                "https://api.scraperapi.com/",
                {"api_key": sa_key, "url": safe_url, "render": "true", "country_code": "br"},
            ))
        for endpoint, params in proxy_targets:
            try:
                async with httpx.AsyncClient(timeout=httpx.Timeout(30.0)) as client:
                    pr_resp = await client.get(endpoint, params=params)
                    if pr_resp.status_code == 200 and len(pr_resp.content) > 500:
                        pr_html = pr_resp.content[:_MAX_HTML_BYTES].decode("utf-8", errors="ignore")
                        found = re.findall(
                            r"https?://(?:img\.olx\.com\.br/images/|http2\.mlstatic\.com/D_|down-br\.img\.susercontent\.com/file/)[^\"'\s<>)]+",
                            pr_html,
                        )
                        for match_url in found:
                            clean_url = match_url.replace("\\/", "/").replace("http://", "https://", 1)
                            if "static.olx.com.br" not in clean_url.lower() and clean_url not in photo_urls:
                                photo_urls.append(clean_url)
                            if len(photo_urls) >= 4:
                                break
                        if photo_urls:
                            pr_soup = BeautifulSoup(pr_html, "html.parser")
                            og_t = pr_soup.find("meta", property="og:title")
                            if og_t and og_t.get("content") and product_name == fallback_title:
                                product_name = sanitize_plain_text(str(og_t["content"]), 140) or product_name
                            if price_cents == 10000:
                                m = _PRICE_RE.search(pr_soup.get_text(" ", strip=True)[:8000])
                                if m:
                                    parsed_p = _parse_price_cents(m.group(1))
                                    if parsed_p:
                                        price_cents = parsed_p
                            break
            except Exception:
                continue

    if not photo_urls:
        try:
            async with httpx.AsyncClient(timeout=httpx.Timeout(16.0)) as client:
                ml_resp = await client.get(
                    "https://api.microlink.io/",
                    params={
                        "url": safe_url,
                        "meta": "true",
                        "data.imgs.selectorAll": "img",
                        "data.imgs.attr": "src",
                        "data.lazyImgs.selectorAll": "img",
                        "data.lazyImgs.attr": "data-src",
                        "data.ogImg.selector": 'meta[property="og:image"]',
                        "data.ogImg.attr": "content",
                    },
                )
                if ml_resp.status_code == 200:
                    payload = ml_resp.json()
                    data = payload.get("data") if isinstance(payload, dict) else None
                    if isinstance(data, dict):
                        if data.get("title") and product_name == fallback_title:
                            product_name = sanitize_plain_text(str(data["title"]), 140) or product_name
                        if data.get("description") and description.startswith("Anúncio vinculado"):
                            description = sanitize_plain_text(str(data["description"]), 800) or description
                        candidates: List[str] = []
                        if isinstance(data.get("ogImg"), str):
                            candidates.append(data["ogImg"].strip())
                        img_obj = data.get("image")
                        if isinstance(img_obj, dict) and img_obj.get("url"):
                            candidates.append(str(img_obj["url"]).strip())
                        for key in ("imgs", "lazyImgs"):
                            val = data.get(key)
                            if isinstance(val, list):
                                candidates.extend(str(x).strip() for x in val if isinstance(x, str))
                            elif isinstance(val, str):
                                candidates.append(val.strip())
                        prioritized = (
                            [u for u in candidates if "img.olx.com.br/images/" in u.lower()]
                            + [u for u in candidates if "img.olx.com.br/thumbs" in u.lower()]
                            + candidates
                        )
                        for img_url in prioritized:
                            low = img_url.lower()
                            if (
                                img_url.startswith("https://")
                                and "static.olx.com.br" not in low
                                and "logo" not in low
                                and "favicon" not in low
                                and img_url not in photo_urls
                            ):
                                photo_urls.append(img_url)
                            if len(photo_urls) >= 4:
                                break
        except Exception:
            pass

    valid_photos: List[Dict[str, Any]] = []
    for idx, src in enumerate(photo_urls[:4], start=1):
        try:
            validated_src = validate_public_external_url(src, "photo")
        except Exception:
            continue
        valid_photos.append(
            {
                "id": idx,
                "label": f"{product_name[:60]} - Foto {idx}",
                "src": validated_src,
                "aspectClass": "aspect-square" if len(photo_urls) >= 2 else "aspect-[4/3]",
            }
        )

    return {
        "originalUrl": safe_url,
        "productName": product_name,
        "description": description,
        "priceCents": price_cents,
        "photos": valid_photos,
    }
