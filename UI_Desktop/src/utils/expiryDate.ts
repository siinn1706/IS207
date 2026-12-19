const ISO_DATE_PREFIX_RE = /^(\d{4})-(\d{2})-(\d{2})/;
const MS_PER_DAY = 86_400_000;

/**
 * Parse a YYYY-MM-DD (or ISO-prefixed) expiry date string as local end-of-day
 * (23:59:59.999) so items remain valid throughout their listed expiry date.
 */
export function parseExpiryEndOfDay(expiryDate?: string | null): Date | null {
  if (!expiryDate) return null;
  const trimmed = expiryDate.trim();
  if (!trimmed) return null;

  const match = trimmed.match(ISO_DATE_PREFIX_RE);
  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const date = new Date(year, month - 1, day, 23, 59, 59, 999);
    if (
      date.getFullYear() === year &&
      date.getMonth() === month - 1 &&
      date.getDate() === day
    ) {
      return date;
    }
    return null;
  }

  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return null;
  return new Date(
    parsed.getFullYear(),
    parsed.getMonth(),
    parsed.getDate(),
    23,
    59,
    59,
    999
  );
}

/**
 * Return signed calendar days remaining until expiry at local end-of-day:
 * - Immediately returns <= -1 once now > endOfDay (avoiding Math.ceil -0 suppression).
 * - Returns 0 on the expiry date itself (up to 23:59:59.999 local time).
 * - Returns positive integer calendar days for future dates.
 */
export function getCalendarDaysUntilExpiry(
  expiryDate?: string | null,
  now: Date = new Date()
): number | null {
  const endOfDay = parseExpiryEndOfDay(expiryDate);
  if (!endOfDay) return null;

  const diffMs = endOfDay.getTime() - now.getTime();
  if (diffMs < 0) {
    return Math.min(-1, Math.floor(diffMs / MS_PER_DAY));
  }

  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const expiryStart = new Date(
    endOfDay.getFullYear(),
    endOfDay.getMonth(),
    endOfDay.getDate()
  ).getTime();
  return Math.round((expiryStart - todayStart) / MS_PER_DAY);
}
