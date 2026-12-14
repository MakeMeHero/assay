import {
  sha256,
  type Check,
  type CheckOutput,
  type EvidenceProvider,
  type KubernetesClusterConfig,
  type ProviderCapabilities,
  type ProviderContext,
  type ProviderHealth,
  type ProviderObservation,
} from '@assay/core';
import { ProviderConfigError, ProviderPermissionError } from '@assay/runtime';
import { sanitizeUrl } from './http-provider.js';

interface KubernetesCheckParams {
  cluster: string;
  namespace: string;
  deployment: string;
  configmap?: string;
  migration_job?: string;
  expected: {
    image_digest: string;
    version: string;
    replicas: number;
    config_version: string;
    migration_version: string;
  };
}

interface ApiResponse {
  status: number;
  body: unknown;
}

async function apiRequest(
  cluster: KubernetesClusterConfig,
  pathName: string,
  options: { method?: 'GET' | 'POST'; body?: unknown; signal: AbortSignal },
): Promise<ApiResponse> {
  const base = new URL(cluster.api_server);
  if (!['http:', 'https:'].includes(base.protocol)) throw new ProviderConfigError('invalid kubernetes api_server');
  if (base.protocol === 'http:' && !cluster.allow_insecure_http) {
    throw new ProviderConfigError('insecure kubernetes api_server requires allow_insecure_http=true');
  }
  if (base.username || base.password) throw new ProviderConfigError('api_server must not contain credentials');
  const token = process.env[cluster.token_env];
  if (!token) throw new ProviderConfigError(`environment variable ${cluster.token_env} is not set`);
  const url = new URL(pathName, base);
  if (base.protocol === 'http:' && !cluster.allow_insecure_http) {
    throw new ProviderPermissionError('insecure kubernetes request blocked');
  }
  const response = await fetch(url, {
    method: options.method ?? 'GET',
    redirect: 'error',
    signal: options.signal,
    headers: {
      accept: 'application/json',
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'user-agent': 'assay/0.1.0',
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  let body: unknown = null;
  if (text.length > 0) {
    try {
      body = JSON.parse(text) as unknown;
    } catch {
      body = { raw_sha256: sha256(text), invalid_json: true };
    }
  }
  return { status: response.status, body };
}

function objectPath(namespace: string, groupVersion: string, resource: string, name: string): string {
  return `${groupVersion}/namespaces/${encodeURIComponent(namespace)}/${resource}/${encodeURIComponent(name)}`;
}

interface SubjectAccessReviewResult {
  allowed: boolean;
  reason: string | null;
}

async function accessReview(
  cluster: KubernetesClusterConfig,
  namespace: string,
  attributes: { verb: string; group: string; resource: string; subresource?: string },
  signal: AbortSignal,
): Promise<SubjectAccessReviewResult> {
  const response = await apiRequest(cluster, '/apis/authorization.k8s.io/v1/selfsubjectaccessreviews', {
    method: 'POST',
    signal,
    body: {
      apiVersion: 'authorization.k8s.io/v1',
      kind: 'SelfSubjectAccessReview',
      spec: { resourceAttributes: { namespace, ...attributes } },
    },
  });
  if (response.status !== 201 && response.status !== 200) {
    throw new Error(`SelfSubjectAccessReview returned HTTP ${response.status}`);
  }
  const document = response.body as { status?: { allowed?: boolean; reason?: string } } | null;
  return { allowed: document?.status?.allowed === true, reason: document?.status?.reason ?? null };
}

function getPointer(document: unknown, pointer: string): unknown {
  let current = document;
  for (const raw of pointer.split('.')) {
    if (!current || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[raw];
  }
  return current;
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function imageDigest(image: unknown): { image: string | null; digest: string | null } {
  if (typeof image !== 'string') return { image: null, digest: null };
  const at = image.indexOf('@');
  return { image, digest: at >= 0 ? image.slice(at + 1) : null };
}

function conditionStatus(deployment: Record<string, unknown>, type: string): string | null {
  const status = asObject(deployment.status);
  const conditions = Array.isArray(status?.conditions) ? (status?.conditions as Array<Record<string, unknown>>) : [];
  const match = conditions.find((condition) => condition.type === type);
  return typeof match?.status === 'string' ? match.status : null;
}

function rolloutReason(deployment: Record<string, unknown>): string | null {
  const status = asObject(deployment.status);
  const conditions = Array.isArray(status?.conditions) ? (status?.conditions as Array<Record<string, unknown>>) : [];
  const progressing = conditions.find((condition) => condition.type === 'Progressing');
  return typeof progressing?.reason === 'string' ? progressing.reason : null;
}

export class KubernetesProvider implements EvidenceProvider {
  readonly name = 'kubernetes' as const;
  readonly version = '0.1.0';

  capabilities(): ProviderCapabilities {
    return {
      observable_state: [
        'workload readiness and replica consistency',
        'container image digest',
        'deployment version label',
        'configmap version',
        'migration job completion',
        'read-only RBAC via SelfSubjectAccessReview',
      ],
      operations: ['get', 'list', 'watch', 'selfsubjectaccessreview'],
      required_permissions: ['read-only bearer token from environment'],
      read_only: true,
      network_access: true,
      side_effects: ['NONE'],
      timeout_and_retry: 'bounded by check timeout; no retry',
      evidence_provenance: ['EXTERNAL_OBSERVED'],
      supported_platforms: ['win32', 'darwin', 'linux'],
      limits: [
        'the provider never issues patch, create, delete or exec requests',
        'write permissions are probed through SelfSubjectAccessReview and must be denied',
        'a cluster that cannot answer RBAC reviews degrades to UNKNOWN, never PASS',
        'version, config and migration state must agree simultaneously',
      ],
    };
  }

  validate(check: Check, ctx: Pick<ProviderContext, 'pack'>): void {
    const config = ctx.pack.providers.kubernetes;
    if (!config) throw new ProviderConfigError('pack has no kubernetes provider configuration');
    const params = check.params as unknown as KubernetesCheckParams;
    if (typeof params.cluster !== 'string' || !config.clusters[params.cluster]) {
      throw new ProviderConfigError(`unknown kubernetes cluster: ${String(params.cluster)}`);
    }
    const cluster = config.clusters[params.cluster] as KubernetesClusterConfig;
    if (!cluster.namespaces.includes(params.namespace)) {
      throw new ProviderConfigError(`namespace is not configured: ${String(params.namespace)}`);
    }
    if (typeof params.deployment !== 'string' || params.deployment.length === 0) {
      throw new ProviderConfigError('kubernetes check requires deployment');
    }
    if (!params.expected || typeof params.expected !== 'object') {
      throw new ProviderConfigError('kubernetes check requires expected state');
    }
    for (const field of ['image_digest', 'version', 'config_version', 'migration_version'] as const) {
      if (typeof params.expected[field] !== 'string' || params.expected[field].length === 0) {
        throw new ProviderConfigError(`expected.${field} is required`);
      }
    }
    if (!Number.isInteger(params.expected.replicas) || params.expected.replicas < 1) {
      throw new ProviderConfigError('expected.replicas must be a positive integer');
    }
    const api = new URL(cluster.api_server);
    if (api.protocol === 'http:' && !cluster.allow_insecure_http) {
      throw new ProviderConfigError('insecure api_server requires allow_insecure_http=true');
    }
  }

  async collect(check: Check, ctx: ProviderContext): Promise<CheckOutput> {
    const config = ctx.pack.providers.kubernetes;
    if (!config) throw new ProviderConfigError('pack has no kubernetes provider configuration');
    const params = check.params as unknown as KubernetesCheckParams;
    const cluster = config.clusters[params.cluster] as KubernetesClusterConfig;
    const started = Date.now();
    const failures: string[] = [];
    let infrastructure: { code: string; message: string } | null = null;
    const rbac: Array<Record<string, unknown>> = [];
    let deployment: Record<string, unknown> | null = null;
    let configmap: Record<string, unknown> | null = null;
    let migrationJob: Record<string, unknown> | null = null;

    try {
      const probes: Array<{ verb: string; group: string; resource: string; subresource?: string; expect: 'allowed' | 'denied' }> = [
        { verb: 'get', group: 'apps', resource: 'deployments', expect: 'allowed' },
        { verb: 'list', group: 'apps', resource: 'deployments', expect: 'allowed' },
        { verb: 'watch', group: 'apps', resource: 'deployments', expect: 'allowed' },
        { verb: 'patch', group: 'apps', resource: 'deployments', expect: 'denied' },
        { verb: 'delete', group: 'apps', resource: 'deployments', expect: 'denied' },
        { verb: 'create', group: '', resource: 'pods', subresource: 'exec', expect: 'denied' },
      ];
      for (const probe of probes) {
        const result = await accessReview(cluster, params.namespace, probe, ctx.signal);
        rbac.push({ ...probe, observed: result.allowed ? 'allowed' : 'denied', reason: result.reason });
        if (probe.expect === 'denied' && result.allowed) {
          failures.push(`RBAC_WRITE_ALLOWED: ${probe.verb} ${probe.resource}${probe.subresource ? `/${probe.subresource}` : ''}`);
        }
        if (probe.expect === 'allowed' && !result.allowed) {
          infrastructure = { code: 'RBAC_READ_DENIED', message: `read verb ${probe.verb} is denied` };
        }
      }
      if (infrastructure) throw new Error(`${infrastructure.code}: ${infrastructure.message}`);

      const deploymentResponse = await apiRequest(
        cluster,
        objectPath(params.namespace, '/apis/apps/v1', 'deployments', params.deployment),
        { signal: ctx.signal },
      );
      if (deploymentResponse.status === 404) {
        failures.push(`RESOURCE_NOT_FOUND: deployment ${params.deployment}`);
      } else if (deploymentResponse.status !== 200) {
        infrastructure = { code: 'DEPLOYMENT_UNAVAILABLE', message: `deployment API returned ${deploymentResponse.status}` };
      } else {
        deployment = asObject(deploymentResponse.body);
      }

      if (!infrastructure && params.configmap) {
        const response = await apiRequest(
          cluster,
          objectPath(params.namespace, '/api/v1', 'configmaps', params.configmap),
          { signal: ctx.signal },
        );
        if (response.status === 404) failures.push(`RESOURCE_NOT_FOUND: configmap ${params.configmap}`);
        else if (response.status !== 200) infrastructure = { code: 'CONFIGMAP_UNAVAILABLE', message: `configmap API returned ${response.status}` };
        else configmap = asObject(response.body);
      }

      if (!infrastructure && params.migration_job) {
        const response = await apiRequest(
          cluster,
          objectPath(params.namespace, '/apis/batch/v1', 'jobs', params.migration_job),
          { signal: ctx.signal },
        );
        if (response.status === 404) failures.push(`RESOURCE_NOT_FOUND: migration job ${params.migration_job}`);
        else if (response.status !== 200) infrastructure = { code: 'MIGRATION_JOB_UNAVAILABLE', message: `job API returned ${response.status}` };
        else migrationJob = asObject(response.body);
      }

      if (deployment) {
        const status = asObject(deployment.status) ?? {};
        const spec = asObject(deployment.spec) ?? {};
        const template = asObject(spec.template) ?? {};
        const podSpec = asObject(template.spec) ?? {};
        const containers = Array.isArray(podSpec.containers) ? (podSpec.containers as Array<Record<string, unknown>>) : [];
        const image = imageDigest(containers[0]?.image);
        const labels = asObject(asObject(deployment.metadata)?.labels) ?? {};
        const templateLabels = asObject(asObject(template.metadata)?.labels) ?? {};
        const version = templateLabels.version ?? labels['app.kubernetes.io/version'] ?? null;
        const observed = {
          desired_replicas: spec.replicas ?? null,
          ready_replicas: status.readyReplicas ?? 0,
          updated_replicas: status.updatedReplicas ?? 0,
          available_replicas: status.availableReplicas ?? 0,
          unavailable_replicas: status.unavailableReplicas ?? 0,
          image: image.image,
          image_digest: image.digest,
          version,
          available: conditionStatus(deployment, 'Available'),
          progressing: conditionStatus(deployment, 'Progressing'),
          rollout_reason: rolloutReason(deployment),
        };
        (deployment as Record<string, unknown>).__observed = observed;
        if (observed.ready_replicas !== params.expected.replicas || observed.updated_replicas !== params.expected.replicas) {
          failures.push(
            `REPLICA_MISMATCH: ready=${String(observed.ready_replicas)} updated=${String(observed.updated_replicas)} expected=${params.expected.replicas}`,
          );
        }
        if (observed.available !== 'True') failures.push('DEPLOYMENT_NOT_AVAILABLE');
        if (observed.rollout_reason === 'ProgressDeadlineExceeded') failures.push('ROLLOUT_STALLED');
        if (observed.image_digest !== params.expected.image_digest) {
          failures.push(`IMAGE_DIGEST_MISMATCH: ${String(observed.image_digest)} != ${params.expected.image_digest}`);
        }
        if (observed.version !== params.expected.version) {
          failures.push(`VERSION_MISMATCH: ${String(observed.version)} != ${params.expected.version}`);
        }
      }
      if (configmap) {
        const data = asObject(configmap.data) ?? {};
        const annotations = asObject(asObject(configmap.metadata)?.annotations) ?? {};
        const configVersion = data.config_version ?? annotations['assay/config-version'] ?? null;
        (configmap as Record<string, unknown>).__observed = { config_version: configVersion };
        if (configVersion !== params.expected.config_version) {
          failures.push(`CONFIG_VERSION_MISMATCH: ${String(configVersion)} != ${params.expected.config_version}`);
        }
      }
      if (migrationJob) {
        const status = asObject(migrationJob.status) ?? {};
        const labels = asObject(asObject(migrationJob.metadata)?.labels) ?? {};
        const annotations = asObject(asObject(migrationJob.metadata)?.annotations) ?? {};
        const migrationVersion = labels['assay/migration-version'] ?? annotations['assay/migration-version'] ?? null;
        const succeeded = Number(status.succeeded ?? 0);
        (migrationJob as Record<string, unknown>).__observed = {
          succeeded,
          failed: Number(status.failed ?? 0),
          migration_version: migrationVersion,
        };
        if (succeeded < 1) failures.push('MIGRATION_NOT_COMPLETED');
        if (migrationVersion !== params.expected.migration_version) {
          failures.push(`MIGRATION_VERSION_MISMATCH: ${String(migrationVersion)} != ${params.expected.migration_version}`);
        }
      }
    } catch (error) {
      if ((error as Error).name === 'AbortError') throw error;
      infrastructure = {
        code: error instanceof ProviderPermissionError ? 'PERMISSION_DENIED' : 'KUBERNETES_UNAVAILABLE',
        message: (error as Error).message,
      };
    }

    const deploymentObserved = deployment ? (deployment as Record<string, unknown>).__observed ?? null : null;
    const payload = {
      cluster: params.cluster,
      api_server: sanitizeUrl(new URL(cluster.api_server)).value,
      namespace: params.namespace,
      deployment: params.deployment,
      configmap: params.configmap ?? null,
      migration_job: params.migration_job ?? null,
      rbac,
      observed: {
        deployment: deploymentObserved,
        configmap: configmap ? (configmap as Record<string, unknown>).__observed ?? null : null,
        migration_job: migrationJob ? (migrationJob as Record<string, unknown>).__observed ?? null : null,
      },
      expected: params.expected,
      assertions: failures,
      write_requests_issued: 0,
      duration_ms: Date.now() - started,
    };
    if (infrastructure) {
      return this.output(ctx, check, {
        result: 'UNKNOWN',
        execution_status: infrastructure.code === 'PERMISSION_DENIED' ? 'PERMISSION_DENIED' : 'PROVIDER_ERROR',
        reason: `${infrastructure.code}: ${infrastructure.message}`,
        payload,
        collection_error: infrastructure,
      });
    }
    const passed = failures.length === 0;
    return this.output(ctx, check, {
      result: passed ? 'PASS' : 'FAIL',
      execution_status: 'COMPLETED',
      reason: passed ? 'workload, config and migration state are consistent' : failures.join('; ').slice(0, 2000),
      payload,
    });
  }

  private output(
    ctx: ProviderContext,
    check: Check,
    input: {
      result: CheckOutput['result'];
      execution_status: CheckOutput['execution_status'];
      reason: string;
      payload: Record<string, unknown>;
      collection_error?: { code: string; message: string } | null;
    },
  ): CheckOutput {
    const observation: ProviderObservation = {
      provider_version: this.version,
      observer: 'assay-kubernetes-provider',
      subject: `kubernetes:${String((check.params as unknown as KubernetesCheckParams).cluster ?? 'unknown')}`,
      observed_at: ctx.now(),
      collection_method: 'kubernetes_read_only',
      provenance: 'EXTERNAL_OBSERVED',
      workspace_fingerprint: null,
      payload: input.payload,
      independently_observed: true,
      self_reported: false,
      redaction_status: 'NOT_REQUIRED',
      collection_error: input.collection_error ?? null,
    };
    return { result: input.result, execution_status: input.execution_status, reason: input.reason, observations: [observation] };
  }

  async health(): Promise<ProviderHealth> {
    return { available: true, details: 'read-only Kubernetes API provider; RBAC probed before any observation' };
  }
}