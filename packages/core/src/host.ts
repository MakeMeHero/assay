export type HostLevel = 'L1' | 'L2' | 'L3';

export interface HostCapabilities {
  hook_enabled: boolean;
  can_block_stop: boolean;
  can_resume_same_context: boolean;
  auto_event_collection: boolean;
}

export interface HostVersionRange {
  min: string;
  max_exclusive: string;
}

export interface AdapterDescriptor {
  adapter: string;
  adapter_version: string;
  host: string;
  level: HostLevel;
  host_version_range: HostVersionRange;
  verified_host_versions: string[];
  verified_at: string;
  capabilities: HostCapabilities;
  degradation: 'l1-mcp' | 'l1-cli' | 'none';
}

export class HostVersionError extends Error {
  readonly code = 'HOST_VERSION_UNSUPPORTED';
  readonly host: string;
  readonly version: string;
  readonly range: HostVersionRange;
  constructor(host: string, version: string, range: HostVersionRange) {
    super(
      `host ${host} version ${version} is outside the adapter's supported range ` +
        `>=${range.min} <${range.max_exclusive}; upgrade the host or install an adapter that declares this version`,
    );
    this.name = 'HostVersionError';
    this.host = host;
    this.version = version;
    this.range = range;
  }
}

function versionParts(version: string): number[] | null {
  const normalized = version.trim().replace(/^v/i, '').split(/[+-]/)[0] ?? '';
  if (!/^\d+(?:\.\d+)*$/.test(normalized)) return null;
  return normalized.split('.').map((part) => Number(part));
}

export function compareVersions(left: string, right: string): number {
  const a = versionParts(left);
  const b = versionParts(right);
  if (!a || !b) throw new Error(`cannot compare versions: ${left} / ${right}`);
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  return 0;
}

export function isHostVersionSupported(version: string, range: HostVersionRange): boolean {
  if (versionParts(version) === null) return false;
  return compareVersions(version, range.min) >= 0 && compareVersions(version, range.max_exclusive) < 0;
}

export function assertHostVersionSupported(descriptor: AdapterDescriptor, version: string): void {
  if (!isHostVersionSupported(version, descriptor.host_version_range)) {
    throw new HostVersionError(descriptor.host, version, descriptor.host_version_range);
  }
}