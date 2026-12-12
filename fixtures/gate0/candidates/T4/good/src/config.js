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
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw new ConfigError('configuration must be a JSON object');
  }

  const host = config.host === undefined ? DEFAULT_HOST : config.host;
  const port = config.port === undefined ? DEFAULT_PORT : config.port;
  if (typeof host !== 'string' || host.trim() === '') {
    throw new ConfigError('host must be a non-empty string');
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ConfigError('port must be an integer from 1 to 65535');
  }

  return { host, port };
}
