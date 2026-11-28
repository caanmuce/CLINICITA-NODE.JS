// src/utils/dateUtils.js
// Utilidades de fecha compartidas para fechas civiles de Colombia (UTC-5).

const pad = (value) => String(value).padStart(2, "0");

// Serializa componentes de fecha sin convertirlos mediante UTC/toISOString.
export function formatDateInput(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return "";
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

// Lee YYYY-MM-DD como fecha civil local, nunca como medianoche UTC.
export function parseLocalDate(dateString) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateString || "");
  if (!match) return null;

  const [, year, month, day] = match.map(Number);
  const date = new Date(year, month - 1, day);
  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day
  ) {
    return null;
  }
  return date;
}

// Devuelve YYYY-MM-DD en America/Bogota, independientemente de la zona del navegador.
export function getColombiaDate(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Bogota",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
}

// Desplaza una fecha civil YYYY-MM-DD sin interpretar el string como UTC.
export function addDaysToDate(dateString, days) {
  const date = parseLocalDate(dateString);
  if (!date || !Number.isInteger(days)) return "";
  date.setDate(date.getDate() + days);
  return formatDateInput(date);
}
