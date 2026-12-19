import { BASE_URL } from '../app/api_client';

const SAFE_RASTER_DATA_URL_RE = /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i;

function resolveHttpOrUploadUrl(inputUrl: string | undefined | null): string | null {
  if (!inputUrl) return null;
  const trimmed = inputUrl.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('/uploads/')) {
    if (trimmed.includes('..') || trimmed.includes('\\')) return null;
    return `${BASE_URL}${trimmed}`;
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.href;
    }
  } catch {
    return null;
  }

  return null;
}

export function resolveMediaUrl(inputUrl: string | undefined | null): string | null {
  if (!inputUrl) return null;
  const trimmed = inputUrl.trim();
  if (!trimmed) return null;

  if (SAFE_RASTER_DATA_URL_RE.test(trimmed)) {
    return trimmed;
  }

  return resolveHttpOrUploadUrl(trimmed);
}

export function resolveDownloadUrl(inputUrl: string | undefined | null): string | null {
  return resolveHttpOrUploadUrl(inputUrl);
}

export function sanitizeExternalUrl(inputUrl: string | undefined | null): string | null {
  if (!inputUrl) return null;
  const trimmed = inputUrl.trim();
  if (!trimmed) return null;

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'mailto:') {
      return parsed.href;
    }
  } catch {
    return null;
  }

  return null;
}

export function getInitials(name: string | undefined): string {
  if (!name) return '?';
  
  const parts = name.trim().split(/\s+/);
  if (parts.length >= 2) {
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  }
  
  return name.slice(0, 2).toUpperCase();
}
