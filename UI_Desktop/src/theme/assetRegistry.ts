/** Asset Registry - Lazy-load theme assets using Vite's import.meta.glob
 *  Discovers gradients/patterns via lightweight path metadata and loads URLs on demand.
 */

const gradientLoaders = import.meta.glob<string>(
  '../assets/themes/bg-gradient/*.png',
  { eager: false, query: '?url', import: 'default' }
);

const patternLightLoaders = import.meta.glob<string>(
  '../assets/themes/light/**/*.svg',
  { eager: false, query: '?url', import: 'default' }
);

const patternDarkLoaders = import.meta.glob<string>(
  '../assets/themes/dark/**/*.svg',
  { eager: false, query: '?url', import: 'default' }
);

export interface GradientAsset {
  id: string;
  label: string;
  loadSrc: () => Promise<string>;
}

export interface PatternAsset {
  id: string;
  label: string;
  category: string;
  loadSrcLight: () => Promise<string>;
  loadSrcDark: () => Promise<string>;
}

const resolvedUrlCache = new Map<string, string>();
const inFlightLoads = new Map<string, Promise<string>>();

function cachedLoad(cacheKey: string, loader: () => Promise<string>): Promise<string> {
  const existing = resolvedUrlCache.get(cacheKey);
  if (existing) {
    return Promise.resolve(existing);
  }
  const pending = inFlightLoads.get(cacheKey);
  if (pending) {
    return pending;
  }
  const promise = loader()
    .then((url) => {
      resolvedUrlCache.set(cacheKey, url);
      inFlightLoads.delete(cacheKey);
      return url;
    })
    .catch((err) => {
      inFlightLoads.delete(cacheKey);
      throw err;
    });
  inFlightLoads.set(cacheKey, promise);
  return promise;
}

function extractSlug(path: string): string {
  const filename = path.split('/').pop() || '';
  const nameWithoutExt = filename.replace(/\.(png|svg)$/i, '');
  const cleanName = nameWithoutExt
    .replace(/^(Gradient|Theme)=/i, '')
    .trim();
  return cleanName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

function extractLabel(path: string): string {
  const filename = path.split('/').pop() || '';
  const nameWithoutExt = filename.replace(/\.(png|svg)$/i, '');
  return nameWithoutExt
    .replace(/^(Gradient|Theme)=/i, '')
    .trim();
}

function extractCategory(path: string): string {
  const match = path.match(/\/(tg-pattern-\d*-?)/);
  return match ? match[1].replace(/-$/, '') : 'default';
}

function findDarkMatchLoader(lightPath: string): { key: string; loader: () => Promise<string> } | null {
  const filename = lightPath.split('/').pop() || '';
  for (const [darkPath, loader] of Object.entries(patternDarkLoaders)) {
    if (darkPath.endsWith(filename)) {
      return { key: darkPath, loader };
    }
  }
  return null;
}

// Keep all gradients including defaults for internal lookup
export const allGradientAssets: GradientAsset[] = Object.entries(gradientLoaders)
  .map(([path, loader]) => {
    const id = extractSlug(path);
    const cacheKey = `gradient:${id}`;
    return {
      id,
      label: extractLabel(path),
      loadSrc: () => cachedLoad(cacheKey, loader),
    };
  })
  .sort((a, b) => a.label.localeCompare(b.label));

// Build gradient registry - filter out default variants (handled separately)
export const gradientAssets: GradientAsset[] = allGradientAssets.filter(
  (g) => g.id !== 'default-dark' && g.id !== 'default-light'
);

// Build pattern registry (matched light/dark pairs)
export const patternAssets: PatternAsset[] = Object.entries(patternLightLoaders)
  .map(([lightPath, lightLoader]) => {
    const id = `pattern-${extractSlug(lightPath)}`;
    const darkMatch = findDarkMatchLoader(lightPath);
    const loadSrcLight = () => cachedLoad(`pattern:light:${id}`, lightLoader);
    const loadSrcDark = darkMatch
      ? () => cachedLoad(`pattern:dark:${id}`, darkMatch.loader)
      : loadSrcLight;

    return {
      id,
      label: extractLabel(lightPath),
      category: extractCategory(lightPath),
      loadSrcLight,
      loadSrcDark,
    };
  })
  .sort((a, b) => a.label.localeCompare(b.label));

export const patternCategories: string[] = [
  ...new Set(patternAssets.map((p) => p.category)),
].sort();

export function getGradientById(id: string): GradientAsset | undefined {
  return allGradientAssets.find((g) => g.id === id);
}

export function getPatternById(id: string): PatternAsset | undefined {
  return patternAssets.find((p) => p.id === id);
}

export function getCachedGradientUrl(id: string): string | null {
  return resolvedUrlCache.get(`gradient:${id}`) ?? null;
}

export async function loadGradientUrl(id: string): Promise<string | null> {
  const asset = getGradientById(id);
  if (!asset) return null;
  try {
    return await asset.loadSrc();
  } catch {
    return null;
  }
}

export function getCachedPatternUrl(id: string, isDarkMode: boolean): string | null {
  const key = isDarkMode ? `pattern:dark:${id}` : `pattern:light:${id}`;
  return resolvedUrlCache.get(key) ?? null;
}

export async function loadPatternUrl(id: string, isDarkMode: boolean): Promise<string | null> {
  const asset = getPatternById(id);
  if (!asset) return null;
  try {
    return await (isDarkMode ? asset.loadSrcDark() : asset.loadSrcLight());
  } catch {
    return null;
  }
}

export const DEFAULT_GRADIENT_ID = 'default-light';
export const DEFAULT_PATTERN_ID = patternAssets[0]?.id || '';
