/**
 * Third-party Provider submission template.
 *
 * 1. Copy this directory outside the Assay repository.
 * 2. Implement the five-part contract against doc/P7_Pack规范_v1.0.md §4.
 * 3. Fill acceptance-samples-template.json with at least 5 known_good,
 *    5 known_bad, 3 exception cases, 4 invalid checks and a canary secret.
 * 4. Run:
 *      assay provider conformance --module ./provider.mjs --samples ./acceptance-samples.json
 *      assay provider certify --module ./provider.mjs --samples ./acceptance-samples.json --out ./certification.json
 *      assay provider verify-certification ./certification.json --samples ./acceptance-samples.json --require-certified
 * 5. Submit certification.json + acceptance-samples.json + this module for intake.
 *
 * A certified Provider is still audit-only until the runtime loading and supply
 * chain sign-off described in the RC.1 specification are complete.
 */
export const manifest = {
  sdk_version: '1.0.0-rc.1',
  name: 'x-vendor-capability',
  version: '1.0.0',
  vendor: 'Your organization',
  description: 'Describe exactly what state is observed and what is not',
  read_only: true,
  network_access: false,
  side_effects: ['NONE'],
  required_permissions: ['read access under allowed_roots'],
  supported_platforms: ['win32', 'linux', 'darwin'],
  check_types: ['capability.check'],
  limitations: ['list every blind spot here'],
};

export const provider = {
  name: manifest.name,
  version: manifest.version,
  capabilities() {
    return {
      observable_state: [],
      operations: [...manifest.check_types],
      required_permissions: [...manifest.required_permissions],
      read_only: manifest.read_only,
      network_access: manifest.network_access,
      side_effects: [...manifest.side_effects],
      timeout_and_retry: 'bounded by check timeout; no retry',
      evidence_provenance: ['LOCAL_OBSERVED'],
      supported_platforms: [...manifest.supported_platforms],
      limits: [...manifest.limitations],
    };
  },
  validate(check, ctx) {
    throw new Error('implement parameter, permission and path validation');
  },
  async collect(check, ctx) {
    throw new Error('implement collection and return a CheckOutput');
  },
  async health() {
    return { available: true, details: 'implement dependency health' };
  },
};