function escapeField(value) {
  const text = String(value ?? '');
  if (text.includes(',')) {
    return `"${text}"`;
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
