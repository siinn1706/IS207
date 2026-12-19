import { useEffect, useState } from 'react';
import { apiFetchRaw, BASE_URL, isBackendOrigin } from '../../app/api_client';
import { resolveMediaUrl } from '../../utils/mediaUrl';

export interface AuthenticatedMediaProps {
  src?: string | null;
  alt?: string;
  className?: string;
  onClick?: (e: React.MouseEvent<HTMLImageElement>) => void;
  fallback?: React.ReactNode;
}

/**
 * Returns true if the URL points to a JWT-protected chat attachment endpoint
 * on the backend origin (/uploads/rt_files/*, /uploads/chat_files/*, or /download/*)
 * that requires an Authorization header rather than an unauthenticated <img> request.
 */
export function isProtectedMediaUrl(resolvedUrl: string): boolean {
  if (!isBackendOrigin(resolvedUrl)) {
    return false;
  }
  try {
    const parsed = new URL(resolvedUrl, BASE_URL);
    const pathname = parsed.pathname;
    return (
      pathname.startsWith('/uploads/rt_files/') ||
      pathname.startsWith('/uploads/chat_files/') ||
      pathname.startsWith('/download/')
    );
  } catch {
    return false;
  }
}

/**
 * Renders images safely, fetching JWT-protected chat attachments via apiFetchRaw()
 * into a scoped blob: object URL and revoking it cleanly on unmount or src change.
 */
export default function AuthenticatedMedia({
  src,
  alt = '',
  className = '',
  onClick,
  fallback = null,
}: AuthenticatedMediaProps) {
  const resolvedUrl = resolveMediaUrl(src);
  const needsAuth = Boolean(resolvedUrl && isProtectedMediaUrl(resolvedUrl));

  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setBlobUrl(null);
    setFailed(false);

    if (!resolvedUrl || !needsAuth) {
      return;
    }

    let cancelled = false;
    let createdObjectUrl: string | null = null;
    const controller = new AbortController();

    apiFetchRaw(resolvedUrl, { signal: controller.signal })
      .then((res) => {
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const contentType = (res.headers.get('Content-Type') || '').toLowerCase();
        if (!contentType.startsWith('image/')) {
          throw new Error(`Unexpected media content-type: ${contentType}`);
        }
        return res.blob();
      })
      .then((blob) => {
        if (cancelled) return;
        createdObjectUrl = URL.createObjectURL(blob);
        setFailed(false);
        setBlobUrl(createdObjectUrl);
      })
      .catch((err) => {
        if (cancelled || err?.name === 'AbortError') return;
        setFailed(true);
      });

    return () => {
      cancelled = true;
      controller.abort();
      if (createdObjectUrl) {
        URL.revokeObjectURL(createdObjectUrl);
      }
    };
  }, [resolvedUrl, needsAuth]);

  if (!resolvedUrl || failed) {
    return <>{fallback}</>;
  }

  if (needsAuth && !blobUrl) {
    return (
      <div
        className={`animate-pulse bg-zinc-500/20 rounded-lg min-h-[80px] min-w-[120px] ${className}`}
        aria-label={alt || 'Đang tải hình ảnh'}
      />
    );
  }

  return (
    <img
      src={needsAuth ? blobUrl! : resolvedUrl}
      alt={alt}
      className={className}
      onClick={onClick}
      onError={() => setFailed(true)}
    />
  );
}
