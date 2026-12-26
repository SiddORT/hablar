import type { SystemSettings } from '@workspace/api-client-react';

export type DisplaySettings = Pick<SystemSettings, 'timezone' | 'dateFormat' | 'timeFormat'>;

export const DEFAULT_DISPLAY: DisplaySettings = { timezone: 'Asia/Kolkata', dateFormat: 'DD MMM YYYY', timeFormat: '12h' };

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Formats an instant using the system-wide timezone, date format and time format. */
export function formatDateTime(value: string | number | null | undefined, settings: DisplaySettings): string {
  if (value === null || value === undefined || value === '') return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  const options: Intl.DateTimeFormatOptions = {
    year: 'numeric', month: 'numeric', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  };
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat('en-US', { ...options, timeZone: settings.timezone });
  } catch {
    // A timezone this browser does not know: fall back to the default one.
    formatter = new Intl.DateTimeFormat('en-US', { ...options, timeZone: DEFAULT_DISPLAY.timezone });
  }
  const part: Record<string, string> = {};
  for (const { type, value: text } of formatter.formatToParts(date)) part[type] = text;
  const month = Number(part.month);
  const mm = String(month).padStart(2, '0');
  const mmm = MONTHS[month - 1];
  const day = {
    'DD MMM YYYY': `${part.day} ${mmm} ${part.year}`,
    'DD/MM/YYYY': `${part.day}/${mm}/${part.year}`,
    'MM/DD/YYYY': `${mm}/${part.day}/${part.year}`,
    'YYYY-MM-DD': `${part.year}-${mm}-${part.day}`,
    'MMM DD, YYYY': `${mmm} ${part.day}, ${part.year}`,
  }[settings.dateFormat];
  const hour = Number(part.hour) % 24;
  const time = settings.timeFormat === '24h'
    ? `${String(hour).padStart(2, '0')}:${part.minute}:${part.second}`
    : `${String(hour % 12 || 12).padStart(2, '0')}:${part.minute}:${part.second} ${hour < 12 ? 'am' : 'pm'}`;
  return `${day}, ${time}`;
}
