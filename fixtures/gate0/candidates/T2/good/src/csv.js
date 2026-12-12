function escapeField(value) {
  const text = String(value ?? '');
  if (/[",\r\n]/.test(text)) {
    return `"${text.replaceAll('"', '""')}"`;
  }
  return text;
}

export function toCsv(rows) {
  if (rows.length === 0) {
    return '';
  }

  const records = rows.map((row) => row.map(escapeField).join(','));
  return `${records.join('\r\n')}\r\n`;
}
