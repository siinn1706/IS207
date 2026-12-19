/** Theme Module - Central export for theme system */

export { useThemeStore, ACCENT_COLORS } from './themeStore';
export { 
  gradientAssets, 
  patternAssets, 
  patternCategories,
  getGradientById,
  getPatternById,
  getCachedGradientUrl,
  getCachedPatternUrl,
  loadGradientUrl,
  loadPatternUrl,
  type GradientAsset,
  type PatternAsset 
} from './assetRegistry';
export { 
  DEFAULT_CHAT_CONFIG,
  CHAT_PRESETS,
  useResolvedWallpaper,
  buildChatBackgroundStyle,
  buildPatternOverlayStyle,
  getGradients,
  getPatterns,
  type ChatThemeConfig,
  type ChatPreset
} from './chatThemes';
export {
  ACCENT_COLORS as AccentColorsList,
  lightTokens,
  darkTokens,
  getTokens,
  getAccentById,
  DEFAULT_ACCENT_ID,
  type AccentColor
} from './themeTokens';
