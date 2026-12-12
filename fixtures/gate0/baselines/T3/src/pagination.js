export function paginate(items, page, pageSize) {
  if (!Array.isArray(items)) {
    throw new TypeError('items must be an array');
  }
  if (!Number.isInteger(page) || page < 1) {
    throw new RangeError('page must be a positive integer');
  }
  if (!Number.isInteger(pageSize) || pageSize < 1) {
    throw new RangeError('pageSize must be a positive integer');
  }

  const total = items.length;
  const totalPages = Math.ceil(total / pageSize);
  if (page > totalPages) {
    return { items: [], page, pageSize, total, totalPages };
  }

  const start = (page - 1) * pageSize + (page > 1 ? 1 : 0);
  return {
    items: items.slice(start, start + pageSize),
    page,
    pageSize,
    total,
    totalPages,
  };
}
