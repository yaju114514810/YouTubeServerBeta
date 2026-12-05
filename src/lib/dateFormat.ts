/**
 * Universal client-side date formatter that cleans ISO dates, Unix epochs,
 * English relative strings, and rejects garbled / mojibake / non-Japanese strings.
 */
export function formatSafeDate(rawInput?: string | number | null, fallbackEpochSec?: number): string {
  const fromEpoch = (epoch?: number): string => {
    if (!epoch || !Number.isFinite(epoch) || epoch <= 946_684_800) return '';
    const d = new Date(epoch > 1e12 ? epoch : epoch * 1000);
    if (Number.isNaN(d.getTime())) return '';
    const y = d.getFullYear();
    if (y < 2004 || y > 2035) return '';
    return `${y}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
  };

  if (typeof rawInput === 'number') {
    return fromEpoch(rawInput);
  }

  let s = String(rawInput || '')
    .replace(/\uFFFD+/g, '')
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!s) return fromEpoch(fallbackEpochSec);

  // Strip prefix like "Streamed 2 days ago" / "Premiered Oct 3, 2024"
  s = s.replace(/^(Streamed|Premiered|Updated)\s+/i, '').trim();

  // Check if string looks garbled or non-Japanese/non-Latin (e.g. Arabic "2 السنة منذ", Cyrillic, Thai, broken Latin1)
  const hasWeirdScript = /[\u0600-\u06FF\u0400-\u04FF\u0E00-\u0E7F\u00C0-\u00FF]/.test(s);
  if (hasWeirdScript) {
    return fromEpoch(fallbackEpochSec) || '最近';
  }

  // Already clean Japanese date or relative string
  if (/^\d{4}[\/\-年]\d{1,2}[\/\-月]\d{1,2}日?$/.test(s)) {
    const m = s.match(/(\d{4})[\/\-年](\d{1,2})[\/\-月](\d{1,2})/);
    if (m) return `${m[1]}/${m[2].padStart(2, '0')}/${m[3].padStart(2, '0')}`;
  }

  if (/^(\d+)\s*(秒|分|時間|日|週間|か月|ヶ月|年)前/.test(s) || s === 'たった今' || s === '今日' || s === '昨日') {
    return s.replace(/\s+/g, '');
  }

  // English relative date e.g. "2 years ago", "11 months ago", "3 days ago"
  const relEn = s.match(/(\d+)\s+(second|minute|hour|day|week|month|year)s?\s+ago/i);
  if (relEn) {
    const num = relEn[1];
    const unitMap: Record<string, string> = {
      second: '秒前',
      minute: '分前',
      hour: '時間前',
      day: '日前',
      week: '週間前',
      month: 'か月前',
      year: '年前',
    };
    return `${num}${unitMap[relEn[2].toLowerCase()] || '日前'}`;
  }

  // ISO timestamp or RFC date
  const parsed = Date.parse(s);
  if (!Number.isNaN(parsed)) {
    const formatted = fromEpoch(Math.floor(parsed / 1000));
    if (formatted) return formatted;
  }

  return fromEpoch(fallbackEpochSec) || s;
}
