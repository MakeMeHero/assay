export class CredentialError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown> | null;

  constructor(code: string, message: string, details: Record<string, unknown> | null = null) {
    super(message);
    this.name = 'CredentialError';
    this.code = code;
    this.details = details;
  }
}

export class KeyManagementError extends CredentialError {
  constructor(code: string, message: string, details: Record<string, unknown> | null = null) {
    super(code, message, details);
    this.name = 'KeyManagementError';
  }
}