export async function retry(operation, retries = 2) {
  if (typeof operation !== 'function') {
    throw new TypeError('operation must be a function');
  }
  if (!Number.isInteger(retries) || retries < 0) {
    throw new RangeError('retries must be a non-negative integer');
  }

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (error?.transient !== true || attempt === retries) {
        throw error;
      }
    }
  }

  throw new Error('unreachable retry state');
}
