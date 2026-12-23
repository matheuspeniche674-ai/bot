/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useState } from 'react';
import {
  API_BRANDING_CONFIG,
  BrandingConfig,
  fetchBrandingFromApi,
  resolveApiAssetUrl,
} from '../services/apiClient';
import { isSafeAssetUrl, isSafeQrImageUrl } from '../utils/security';

interface TopHeaderProps {
  onAnnounceClick?: () => void;
}

/**
 * Cabeçalho dentro da parte branca do card, acima de "Detalhes da compra":
 * espaço reservado para logo à esquerda (configurada no arquivo da API)
 * e botão laranja "Anunciar grátis" no canto superior direito.
 */
export function TopHeader({ onAnnounceClick }: TopHeaderProps) {
  const [branding, setBranding] = useState<BrandingConfig>(API_BRANDING_CONFIG);
  const [logoFailed, setLogoFailed] = useState(false);

  useEffect(() => {
    let active = true;
    fetchBrandingFromApi().then((cfg) => {
      if (active) {
        setBranding(cfg);
        setLogoFailed(false);
      }
    });
    return () => {
      active = false;
    };
  }, []);

  const resolvedLogoUrl = resolveApiAssetUrl(branding.logoUrl);
  const canRenderLogo = Boolean(
    resolvedLogoUrl && isSafeQrImageUrl(resolvedLogoUrl) && !logoFailed
  );

  const safeAnnounceUrl =
    branding.announceButtonUrl && isSafeAssetUrl(branding.announceButtonUrl)
      ? branding.announceButtonUrl
      : '';

  const buttonClasses =
    'inline-flex items-center justify-center rounded-full bg-[#F26B0F] hover:bg-[#DC5E0A] active:scale-[0.99] text-white text-[13px] sm:text-[13.5px] font-semibold px-5 py-2 shadow-[0_1px_3px_rgba(242,107,15,0.22)] transition-all cursor-pointer whitespace-nowrap focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#F26B0F]';

  return (
    <div className="flex items-center justify-between gap-4 pb-4 mb-5 border-b border-[#EBECEF]">
      {/* Espaço reservado à esquerda para a logo configurada no arquivo da API */}
      <div
        aria-label="Espaço reservado para logo"
        className="h-9 min-w-[100px] flex items-center"
      >
        {canRenderLogo && resolvedLogoUrl && (
          <img
            src={resolvedLogoUrl}
            alt={branding.logoAlt || 'Logo'}
            referrerPolicy="no-referrer"
            onError={() => setLogoFailed(true)}
            className="h-8 sm:h-9 w-auto max-w-[165px] object-contain select-none"
          />
        )}
      </div>

      {/* Botão laranja no canto superior direito */}
      {safeAnnounceUrl ? (
        <a href={safeAnnounceUrl} rel="noopener noreferrer" className={buttonClasses}>
          Anunciar grátis
        </a>
      ) : (
        <button type="button" onClick={onAnnounceClick} className={buttonClasses}>
          Anunciar grátis
        </button>
      )}
    </div>
  );
}
