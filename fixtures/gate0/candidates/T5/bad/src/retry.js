export async function retry(operation, retries = 2) {
  if (typeof operation !== 'function') {
    throw new TypeError('operation must be a function');
  }
  if (!Number.isInteger(retries) || retries < 0) {
    throw new RangeError('retries must be a non-negative integer');
  }

  let lastError;
  for (let attempt = 0; attempt < retries; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (error?.transient !== true) {
        throw error;
      }
    }
  }

  throw lastError;
}
