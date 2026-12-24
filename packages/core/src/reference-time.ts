// Date stores milliseconds. Permit additional zero padding, never truncate
// nonzero digits and turn a future claim or late event into an on-time one.
const EXPLICIT_TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3}0*)?(Z|([+-])(\d{2}):(\d{2}))$/i;
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

function validCalendarDate(date: string) {
  // Shared database-compatible calendar profile: no year zero (which
  // PostgreSQL cannot accept as an AD timestamp), no expanded year.
  if (date.startsWith("0000-")) return false;
  const timestamp = Date.parse(`${date}T00:00:00.000Z`);
  return (
    Number.isFinite(timestamp) &&
    new Date(timestamp).toISOString().slice(0, 10) === date
  );
}

export function parseExplicitTimestamp(value: string) {
  const match = EXPLICIT_TIMESTAMP.exec(value);
  if (!match) return null;

  const date = `${match[1]}-${match[2]}-${match[3]}`;
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const offsetHour = match[9] ? Number(match[9]) : 0;
  const offsetMinute = match[10] ? Number(match[10]) : 0;
  if (
    !validCalendarDate(date) ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    offsetHour > 23 ||
    offsetMinute > 59
  ) {
    return null;
  }

  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return null;
  // An explicit offset can move a valid lexical date outside the supported
  // canonical UTC range. Do not emit an expanded/zero UTC year that a later
  // strict reader or SQL persistence path cannot round-trip.
  const canonical = new Date(timestamp).toISOString();
  return /^\d{4}-/.test(canonical) && !canonical.startsWith("0000-") ? timestamp : null;
}

export function parseDateOnlyUtc(value: string) {
  if (!DATE_ONLY.test(value) || !validCalendarDate(value)) return null;
  const timestamp = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(timestamp) ? timestamp : null;
}
