/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import { isSafeQrImageUrl } from '../utils/security';
import { resolveApiAssetUrl } from '../services/apiClient';

interface PixQrCanvasProps {
  payload: string;
  imageUrl?: string;
  size?: number;
  className?: string;
}

/**
 * Exibe QR Code fornecido pela API ou gera automaticamente um QR Code
 * real e escaneável a partir do código Pix Copia e Cola.
 */
export function PixQrCanvas({ payload, imageUrl, size = 168, className = '' }: PixQrCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [imageFailed, setImageFailed] = useState(false);

  const resolvedUrl = resolveApiAssetUrl(imageUrl);
  const canRenderExternalImage = Boolean(
    resolvedUrl && isSafeQrImageUrl(resolvedUrl) && !imageFailed
  );

  useEffect(() => {
    setImageFailed(false);
  }, [resolvedUrl]);

  useEffect(() => {
    if (canRenderExternalImage) {
      return;
    }
    const canvas = canvasRef.current;
    if (!canvas) {
      return;
    }

    const code = (payload || 'PIX').trim();
    void QRCode.toCanvas(canvas, code, {
      width: size,
      margin: 2,
      errorCorrectionLevel: 'M',
      color: {
        dark: '#1A1C1E',
        light: '#FFFFFF',
      },
    }).catch(() => {
      // Silencioso caso payload exceda limites incomuns
    });
  }, [payload, size, canRenderExternalImage]);

  if (canRenderExternalImage && resolvedUrl) {
    return (
      <img
        src={resolvedUrl}
        alt="QR Code Pix sincronizado com o código copia e cola"
        width={size}
        height={size}
        onError={() => setImageFailed(true)}
        referrerPolicy="no-referrer"
        className={`rounded-lg border border-[#EBECEF] bg-white object-contain ${className}`}
      />
    );
  }

  return (
    <canvas
      ref={canvasRef}
      width={size}
      height={size}
      aria-label="QR Code Pix escaneável gerado a partir do código copia e cola"
      className={`rounded-lg border border-[#EBECEF] bg-white ${className}`}
    />
  );
}
