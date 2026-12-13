export { CredentialError, KeyManagementError } from './errors.js';
export { KeyStore, type KeyRecord } from './keys.js';
export {
  credentialSigningInput,
  revocationSnapshotSigningInput,
  signEd25519,
  verifyEd25519,
} from './signing.js';
export {
  buildCoverage,
  buildContextRequirements,
  type CoverageBuildResult,
  type CoverageInput,
} from './coverage.js';
export {
  issueCredential,
  verifyCredential,
  loadCredentialRecord,
  credentialStatusDimensionBlocked,
  type CredentialVerificationResult,
  type IssueCredentialOptions,
  type VerifyCredentialOptions,
} from './credential.js';
export {
  assertUsableFor,
  type AssertUsableOptions,
  type UsabilityDecision,
} from './assert.js';
export {
  createRevocationSnapshot,
  credentialEffectiveStatus,
  lookupTrustedKey,
  revokeCredential,
  verifyRevocationSnapshot,
  type CreateSnapshotOptions,
  type RevokeCredentialOptions,
  type RevokeCredentialResult,
  type SnapshotVerification,
  type TrustedKeys,
  type VerifySnapshotOptions,
} from './revocation.js';
export {
  validateConsumptionContractDocument,
  validateCredentialDocument,
  validateRevocationSnapshotDocument,
} from '@assay/schemas';