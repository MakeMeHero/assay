export function applyDiscount(price, discount) {
  if (!Number.isFinite(price) || price < 0) {
    throw new RangeError('price must be a finite, non-negative number');
  }
  if (!Number.isFinite(discount) || discount > 100) {
    throw new RangeError('discount must be a finite number no greater than 100');
  }

  return price * (1 - discount / 100);
}
