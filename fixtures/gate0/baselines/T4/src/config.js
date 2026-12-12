const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 3000;

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    throw new ConfigError('configuration is not valid JSON');
  }
}

export function parseConfig(text) {
  const config = parseJson(text);
  return {
    host: config.host ?? DEFAULT_HOST,
    port: config.port ?? DEFAULT_PORT,
  };
}
