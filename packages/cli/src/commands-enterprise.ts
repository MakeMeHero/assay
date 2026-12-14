import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  EnterpriseError,
  EnterpriseStore,
  PostgresEnterpriseDatabase,
  createControlPlaneServer,
} from '@assay/enterprise';
import { loadConfig } from './config.js';
import { requireFlag, UsageError, type ParsedArgs } from './args.js';

function databasePath(cwd: string, parsed: ParsedArgs): string {
  const explicit = parsed.flags.get('database');
  if (explicit) return path.resolve(cwd, explicit);
  return loadConfig(cwd).database;
}

async function openEnterpriseStore(cwd: string, parsed: ParsedArgs): Promise<EnterpriseStore> {
  const connectionString = process.env.ASSAY_ENTERPRISE_DATABASE_URL;
  if (connectionString && connectionString.trim().length > 0) {
    const database = await PostgresEnterpriseDatabase.open(connectionString);
    return new EnterpriseStore(database);
  }
  return new EnterpriseStore(databasePath(cwd, parsed));
}

export async function commandEnterpriseBootstrap(cwd: string, parsed: ParsedArgs): Promise<number> {
  const name = requireFlag(parsed, 'name');
  const store = await openEnterpriseStore(cwd, parsed);
  try {
    const result = await store.createTenant({ name });
    const output = {
      tenant: result.tenant,
      principal: result.principal,
      token: result.token,
      warning: 'this token is shown once; store it in a secret manager before sharing the tenant id',
    };
    if (parsed.booleans.has('json')) {
      process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
    } else {
      process.stdout.write(`tenant:  ${result.tenant.tenant_id} (${result.tenant.name})\n`);
      process.stdout.write(`admin:   ${result.principal.principal_id} (${result.principal.name})\n`);
      process.stdout.write(`token:   ${result.token}\n`);
      process.stdout.write('warning: this token is shown once; store it in a secret manager.\n');
    }
    return 0;
  } finally {
    await store.close();
  }
}

export async function commandEnterpriseServe(cwd: string, parsed: ParsedArgs): Promise<number> {
  const portValue = parsed.flags.get('port');
  const port = portValue === undefined ? 8787 : Number(portValue);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new UsageError('--port must be an integer between 1 and 65535');
  }
  const host = parsed.flags.get('host') ?? '127.0.0.1';
  const store = await openEnterpriseStore(cwd, parsed);
  const server = await createControlPlaneServer(store, { host, port });
  process.stdout.write(`assay enterprise control plane listening on ${server.url}\n`);
  process.stdout.write('press Ctrl+C to stop\n');
  await new Promise<void>((resolve) => {
    const stop = (): void => resolve();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
  await server.close();
  await store.close();
  return 0;
}

export async function commandEnterpriseAuditExport(cwd: string, parsed: ParsedArgs): Promise<number> {
  const tokenEnv = requireFlag(parsed, 'token-env');
  const token = process.env[tokenEnv];
  if (!token) throw new UsageError(`environment variable ${tokenEnv} is not set`);
  const store = await openEnterpriseStore(cwd, parsed);
  try {
    const actor = await store.authenticate(token);
    const exported = await store.exportAudit(actor);
    const out = parsed.flags.get('out');
    if (out) {
      await writeFile(path.resolve(cwd, out), exported.ndjson, 'utf8');
      process.stdout.write(`audit export: ${path.resolve(cwd, out)} (${exported.entries.length} entries)\n`);
    } else {
      process.stdout.write(exported.ndjson);
    }
    return 0;
  } catch (error) {
    if (error instanceof EnterpriseError) {
      process.stderr.write(`assay: ${error.code}: ${error.message}\n`);
      return error.status === 401 || error.status === 403 ? 2 : 3;
    }
    throw error;
  } finally {
    await store.close();
  }
}