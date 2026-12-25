const HTML_ESCAPE_MAP = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export function escHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch]);
}

export function fmtCardHours(totalSec) {
  const totalMin = Math.max(0, Math.round((Number(totalSec) || 0) / 60));
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  return `${hours}h${String(mins).padStart(2, '0')}`;
}

export function fmtDurationClock(totalSec) {
  const sec = Math.max(0, Math.round(Number(totalSec) || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function localDateString(input = new Date()) {
  const d = input instanceof Date ? input : new Date(input || Date.now());
  const valid = Number.isNaN(d.getTime()) ? new Date() : d;
  const pad = (n) => String(n).padStart(2, '0');
  return `${valid.getFullYear()}-${pad(valid.getMonth() + 1)}-${pad(valid.getDate())}`;
}

export function cleanIpcError(err, fallback = 'Något gick fel.') {
  const msg = String(err?.message || err || '');
  const stripped = msg
    .replace(/^Error invoking remote method '[^']+':\s*(?:\w*Error:\s*)?/, '')
    .trim();
  return stripped || fallback;
}

export function detailToText(detail) {
  if (!detail) return '';
  if (typeof detail === 'string') return detail;
  if (Array.isArray(detail)) {
    return detail
      .map((d) => (typeof d === 'string' ? d : d?.msg || d?.message || ''))
      .filter(Boolean)
      .join(', ');
  }
  if (typeof detail === 'object') {
    return String(detail.message || detail.msg || detail.error || '');
  }
  return String(detail);
}

export function toNetworkError(err, service = 'RoburformaAI') {
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
    return new Error(
      `Anslutningen till ${service} tog för lång tid (timeout). Kontrollera internetanslutningen och försök igen.`,
      { cause: err }
    );
  }
  return new Error(`Kunde inte nå ${service}. Kontrollera internetanslutningen.`, { cause: err });
}
