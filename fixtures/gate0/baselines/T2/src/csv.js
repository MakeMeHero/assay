export function toCsv(rows) {
  if (rows.length === 0) {
    return '';
  }

  const records = rows.map((row) =>
    row.map((value) => String(value ?? '')).join(','),
  );
  return `${records.join('\r\n')}\r\n`;
}
