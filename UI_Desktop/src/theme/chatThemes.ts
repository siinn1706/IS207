/** Chat Themes - Model for chat gradient/pattern selection
 *  Telegram-like wallpaper system - ONLY for chat background
 */

import { useEffect, useState } from 'react';
import {
  gradientAssets,
  patternAssets,
  getCachedGradientUrl,
  getCachedPatternUrl,
  loadGradientUrl,
  loadPatternUrl,
  type GradientAsset,
  type PatternAsset,
} from './assetRegistry';

export interface ChatThemeConfig {
  gradientId: string;
  patternId: string | null;
  patternOpacity: number;
  patternSizePx: number;
  patternTint: string;
}

export interface ChatPreset {
  id: string;
  label: string;
  config: ChatThemeConfig;
}

export const DEFAULT_CHAT_CONFIG: ChatThemeConfig = {
  gradientId: 'default',
  patternId: null,
  patternOpacity: 0.08,
  patternSizePx: 300,
  patternTint: 'rgba(255, 255, 255, 0.6)',
};

export function generatePresets(): ChatPreset[] {
  const presets: ChatPreset[] = [];

  presets.push({
    id: 'preset-default',
    label: 'Mặc định',
    config: {
      gradientId: 'default',
      patternId: null,
      patternOpacity: 0,
      patternSizePx: 300,
      patternTint: 'rgba(255, 255, 255, 0.5)',
    },
  });

  const gradients = gradientAssets.slice(0, 6);
  const patterns = patternAssets.slice(0, 6);

  gradients.forEach((gradient, idx) => {
    const pattern = patterns[idx % patterns.length];
    if (pattern) {
      presets.push({
        id: `preset-${gradient.id}-${pattern.id}`,
        label: gradient.label,
        config: {
          gradientId: gradient.id,
          patternId: pattern.id,
          patternOpacity: 0.06,
          patternSizePx: 280,
          patternTint: 'rgba(255, 255, 255, 0.5)',
        },
      });
    }
  });

  return presets;
}

function resolveGradientId(gradientId: string, isDarkMode: boolean): string {
  return gradientId === 'default'
    ? (isDarkMode ? 'default-dark' : 'default-light')
    : gradientId;
}

/**
 * Resolve lazy-loaded gradient and pattern URLs for the given chat config.
 */
export function useResolvedWallpaper(
  config: ChatThemeConfig,
  isDarkMode: boolean
): { gradientUrl: string | null; patternUrl: string | null } {
  const resolvedGradId = resolveGradientId(config.gradientId, isDarkMode);
  const patternId = config.patternId;

  const [gradientUrl, setGradientUrl] = useState<string | null>(() =>
    getCachedGradientUrl(resolvedGradId)
  );
  const [patternUrl, setPatternUrl] = useState<string | null>(() =>
    patternId ? getCachedPatternUrl(patternId, isDarkMode) : null
  );

  useEffect(() => {
    let cancelled = false;
    const cached = getCachedGradientUrl(resolvedGradId);
    if (cached) {
      setGradientUrl(cached);
      return;
    }
    setGradientUrl(null);
    loadGradientUrl(resolvedGradId).then((url) => {
      if (!cancelled) {
        setGradientUrl(url);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [resolvedGradId]);

  useEffect(() => {
    let cancelled = false;
    if (!patternId) {
      setPatternUrl(null);
      return;
    }
    const cached = getCachedPatternUrl(patternId, isDarkMode);
    if (cached) {
      setPatternUrl(cached);
      return;
    }
    setPatternUrl(null);
    loadPatternUrl(patternId, isDarkMode).then((url) => {
      if (!cancelled) {
        setPatternUrl(url);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [patternId, isDarkMode]);

  return { gradientUrl, patternUrl };
}

export function buildChatBackgroundStyle(
  config: ChatThemeConfig,
  isDarkMode: boolean,
  resolvedGradientUrl?: string | null
): React.CSSProperties {
  const resolvedId = resolveGradientId(config.gradientId, isDarkMode);
  const src = resolvedGradientUrl ?? getCachedGradientUrl(resolvedId);

  const backgroundImage = src
    ? `url(${src})`
    : isDarkMode
      ? 'linear-gradient(135deg, #1a1a2e 0%, #16213e 100%)'
      : 'linear-gradient(135deg, #f0f4f8 0%, #d9e2ec 100%)';

  return {
    backgroundImage,
    backgroundSize: 'cover',
    backgroundPosition: 'center',
    backgroundRepeat: 'no-repeat',
  };
}

export function buildPatternOverlayStyle(
  config: ChatThemeConfig,
  isDarkMode: boolean,
  resolvedPatternUrl?: string | null
): React.CSSProperties {
  if (!config.patternId) {
    return { display: 'none' };
  }

  const patternSrc = resolvedPatternUrl ?? getCachedPatternUrl(config.patternId, isDarkMode);
  if (!patternSrc) {
    return { display: 'none' };
  }

  const defaultTint = isDarkMode
    ? 'rgba(255, 255, 255, 0.7)'
    : 'rgba(0, 0, 0, 0.4)';
  const tint = config.patternTint || defaultTint;

  return {
    position: 'absolute',
    inset: 0,
    backgroundColor: tint,
    opacity: config.patternOpacity,
    WebkitMaskImage: `url(${patternSrc})`,
    maskImage: `url(${patternSrc})`,
    WebkitMaskSize: `${config.patternSizePx}px`,
    maskSize: `${config.patternSizePx}px`,
    WebkitMaskRepeat: 'repeat',
    maskRepeat: 'repeat',
    pointerEvents: 'none',
  };
}

export function getGradients(): GradientAsset[] {
  return gradientAssets;
}

export function getPatterns(): PatternAsset[] {
  return patternAssets;
}

export const CHAT_PRESETS = generatePresets();
