import { mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson, sha256, type Evidence } from '@assay/core';

export class EvidenceStoreError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'EvidenceStoreError';
    this.code = code;
  }
}

function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

export class EvidenceStore {
  readonly root: string;
  private readonly workspaceRoots: string[];
  readonly maxPayloadBytes: number;
  private initialized = false;

  constructor(root: string, workspaceRoots: string[], maxPayloadBytes: number) {
    this.root = path.resolve(root);
    this.workspaceRoots = workspaceRoots.map((workspace) => path.resolve(workspace));
    this.maxPayloadBytes = maxPayloadBytes;
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    await mkdir(this.root, { recursive: true });
    const realRoot = await realpath(this.root);
    for (const workspace of this.workspaceRoots) {
      let realWorkspace: string;
      try {
        realWorkspace = await realpath(workspace);
      } catch {
        realWorkspace = workspace;
      }
      if (isInside(realWorkspace, realRoot)) {
        throw new EvidenceStoreError(
          'EVIDENCE_INSIDE_WORKSPACE',
          `Evidence directory ${realRoot} must be outside workspace ${realWorkspace}`,
        );
      }
    }
    this.initialized = true;
  }

  private async ensureInitialized(): Promise<void> {
    if (!this.initialized) await this.init();
  }

  async write(
    runId: string,
    evidenceId: string,
    payload: unknown,
  ): Promise<{ payload_ref: string; payload_digest: string }> {
    await this.ensureInitialized();
    const serialized = canonicalJson(payload);
    const bytes = Buffer.byteLength(serialized, 'utf8');
    const stored =
      bytes <= this.maxPayloadBytes
        ? serialized
        : canonicalJson({
            assay_truncated: true,
            original_bytes: bytes,
            original_digest: sha256(serialized),
            preview: serialized.slice(0, Math.max(0, this.maxPayloadBytes - 512)),
          });
    const directory = path.join(this.root, runId);
    await mkdir(directory, { recursive: true });
    const realDirectory = await realpath(directory);
    const realRoot = await realpath(this.root);
    if (!isInside(realRoot, realDirectory)) {
      throw new EvidenceStoreError('EVIDENCE_PATH_ESCAPE', `Evidence directory escaped store root: ${directory}`);
    }
    const file = path.join(realDirectory, `${evidenceId}.json`);
    if (!isInside(realRoot, file)) {
      throw new EvidenceStoreError('EVIDENCE_PATH_ESCAPE', `Evidence path escaped store root: ${file}`);
    }
    const temporary = `${file}.${process.pid}.tmp`;
    await writeFile(temporary, stored, 'utf8');
    await rename(temporary, file);
    const persisted = await readFile(file, 'utf8');
    const digest = sha256(persisted);
    if (persisted !== stored) {
      throw new EvidenceStoreError('EVIDENCE_WRITE_UNSTABLE', `Evidence payload changed after write: ${evidenceId}`);
    }
    return {
      payload_ref: `${runId}/${evidenceId}.json`,
      payload_digest: digest,
    };
  }

  resolve(payloadRef: string): string {
    const candidate = path.resolve(this.root, payloadRef);
    if (!isInside(this.root, candidate)) {
      throw new EvidenceStoreError('EVIDENCE_PATH_ESCAPE', `Payload reference escapes store root: ${payloadRef}`);
    }
    return candidate;
  }

  async readVerified(evidence: Pick<Evidence, 'evidence_id' | 'payload_ref' | 'payload_digest'>): Promise<{
    payload: unknown;
    text: string;
  }> {
    const file = this.resolve(evidence.payload_ref);
    const realRoot = await realpath(this.root);
    const realFile = await realpath(file);
    if (!isInside(realRoot, realFile)) {
      throw new EvidenceStoreError('EVIDENCE_PATH_ESCAPE', `Payload symlink escapes store root: ${evidence.payload_ref}`);
    }
    const text = await readFile(realFile, 'utf8');
    const digest = sha256(text);
    if (digest !== evidence.payload_digest) {
      throw new EvidenceStoreError(
        'EVIDENCE_DIGEST_MISMATCH',
        `Evidence ${evidence.evidence_id} digest mismatch: expected ${evidence.payload_digest}, computed ${digest}`,
      );
    }
    return { payload: JSON.parse(text) as unknown, text };
  }
}
