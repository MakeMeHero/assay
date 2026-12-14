/**
 * Minimal stdio MCP client for the installed Claude-Mem server.
 *
 * The integration deliberately talks to the same `mcp-server.cjs` that
 * Claude Code launches, using newline-delimited JSON-RPC 2.0. No Claude-Mem
 * internals are imported; the only contract is the advertised MCP tools.
 */
import { spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_TIMEOUT_MS = 30_000;
const CLIENT_INFO = {
  name: 'assay-p5-claude-mem-integration',
  version: '1.0.0',
};

export class McpError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'McpError';
    this.code = code;
  }
}

function sortVersionsDesc(a, b) {
  return b.localeCompare(a, undefined, { numeric: true, sensitivity: 'base' });
}

export function claudeMemPaths(env = process.env) {
  const home = os.homedir();
  return {
    home,
    dbPath: env.CLAUDE_MEM_DB ?? path.join(home, '.claude-mem', 'claude-mem.db'),
    pluginRoot:
      env.CLAUDE_MEM_PLUGIN_ROOT ??
      path.join(home, '.claude', 'plugins', 'cache', 'thedotmack', 'claude-mem'),
  };
}

export function discoverMcpServer(env = process.env) {
  if (env.CLAUDE_MEM_MCP_SERVER) {
    return {
      path: env.CLAUDE_MEM_MCP_SERVER,
      version: env.CLAUDE_MEM_VERSION ?? null,
      source: 'env',
    };
  }
  const { pluginRoot } = claudeMemPaths(env);
  if (!existsSync(pluginRoot)) {
    throw new McpError(
      'MCP_SERVER_NOT_FOUND',
      `Claude-Mem plugin cache not found at ${pluginRoot}; set CLAUDE_MEM_MCP_SERVER to scripts/mcp-server.cjs`,
    );
  }
  const versions = readdirSync(pluginRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort(sortVersionsDesc);
  for (const version of versions) {
    const candidate = path.join(pluginRoot, version, 'scripts', 'mcp-server.cjs');
    if (existsSync(candidate)) {
      return { path: candidate, version, source: 'plugin-cache' };
    }
  }
  throw new McpError(
    'MCP_SERVER_NOT_FOUND',
    `No scripts/mcp-server.cjs found under ${pluginRoot}; set CLAUDE_MEM_MCP_SERVER`,
  );
}

export function displayPath(absolute, home = os.homedir()) {
  if (!absolute) return absolute;
  const resolved = path.resolve(absolute);
  const resolvedHome = path.resolve(home);
  if (resolved === resolvedHome) return '~';
  if (resolved.startsWith(resolvedHome + path.sep)) {
    return `~/${path.relative(resolvedHome, resolved).split(path.sep).join('/')}`;
  }
  return resolved.split(path.sep).join('/');
}

function textOf(result) {
  const content = Array.isArray(result?.content) ? result.content : [];
  return content
    .filter((item) => item && item.type === 'text' && typeof item.text === 'string')
    .map((item) => item.text)
    .join('\n');
}

export function parseObservationIds(text) {
  const ids = new Set();
  for (const match of text.matchAll(/###\s*\[(\d+)\]/g)) ids.add(Number(match[1]));
  for (const match of text.matchAll(/^\|\s*#(\d+)\s*\|/gm)) ids.add(Number(match[1]));
  for (const match of text.matchAll(/^#(\d+)\s+—/gm)) ids.add(Number(match[1]));
  return [...ids];
}

export class ClaudeMemMcpClient {
  constructor({ server, timeoutMs = DEFAULT_TIMEOUT_MS, env = process.env }) {
    this.server = server;
    this.timeoutMs = timeoutMs;
    this.env = env;
    this.child = null;
    this.nextId = 0;
    this.pending = new Map();
    this.stdoutBuffer = '';
    this.stderrLines = [];
    this.exited = false;
    this.serverInfo = null;
    this.protocolVersion = null;
    this.instructions = '';
  }

  async start() {
    if (this.child) return this;
    this.child = spawn(process.execPath, [this.server.path], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: this.env,
      windowsHide: true,
    });
    this.child.stdout.on('data', (chunk) => this.#onStdout(chunk));
    this.child.stderr.on('data', (chunk) => {
      const text = chunk.toString();
      this.stderrLines.push(...text.split(/\r?\n/).filter(Boolean));
      if (this.stderrLines.length > 40) this.stderrLines.splice(0, this.stderrLines.length - 40);
    });
    this.child.on('exit', (code, signal) => {
      this.exited = true;
      const detail = this.stderrLines.slice(-5).join(' | ');
      const error = new McpError(
        'MCP_SERVER_EXITED',
        `Claude-Mem MCP server exited (code=${String(code)}, signal=${String(signal)})${detail ? `: ${detail}` : ''}`,
      );
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(error);
      }
      this.pending.clear();
    });
    this.child.on('error', (error) => {
      if (this.pending.size === 0) return;
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(new McpError('MCP_SPAWN_FAILED', error.message));
      }
      this.pending.clear();
    });
    const initialized = await this.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: CLIENT_INFO,
    });
    this.serverInfo = initialized?.serverInfo ?? null;
    this.protocolVersion = initialized?.protocolVersion ?? null;
    this.instructions = typeof initialized?.instructions === 'string' ? initialized.instructions : '';
    this.child.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`,
    );
    return this;
  }

  #onStdout(chunk) {
    this.stdoutBuffer += chunk.toString();
    let index;
    while ((index = this.stdoutBuffer.indexOf('\n')) >= 0) {
      const line = this.stdoutBuffer.slice(0, index).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(index + 1);
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (message.id === undefined) continue;
      const pending = this.pending.get(message.id);
      if (!pending) continue;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) {
        pending.reject(
          new McpError(
            'MCP_RPC_ERROR',
            `${pending.method}: ${message.error.message ?? JSON.stringify(message.error)}`,
          ),
        );
      } else {
        pending.resolve(message.result);
      }
    }
  }

  request(method, params) {
    if (!this.child || this.exited) {
      return Promise.reject(new McpError('MCP_NOT_RUNNING', 'Claude-Mem MCP server is not running'));
    }
    const id = ++this.nextId;
    const payload = { jsonrpc: '2.0', id, method, params };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new McpError('MCP_TIMEOUT', `${method} timed out after ${this.timeoutMs}ms`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this.child.stdin.write(`${JSON.stringify(payload)}\n`);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new McpError('MCP_WRITE_FAILED', error.message));
      }
    });
  }

  async callTool(name, args) {
    const result = await this.request('tools/call', { name, arguments: args });
    const text = textOf(result);
    if (result?.isError) {
      throw new McpError('MCP_TOOL_ERROR', `${name}: ${text || 'tool returned isError'}`);
    }
    return { text, result };
  }

  async saveMemory({ title, project, text, metadata }) {
    const response = await this.callTool('save_memory', {
      title,
      project,
      text,
      metadata,
    });
    const match = response.text.match(/Saved memory #(\d+)/);
    if (!match) {
      throw new McpError('MCP_SAVE_UNCONFIRMED', `save_memory did not return an observation id: ${response.text}`);
    }
    return { id: Number(match[1]), text: response.text };
  }

  async dumbSearch({ query, project, limit = 10 }) {
    const response = await this.callTool('dumb_search', {
      query,
      project,
      limit,
      maxDetails: 3,
    });
    return {
      ids: parseObservationIds(response.text),
      text: response.text,
      empty: response.text.includes('No matching memories found.'),
    };
  }

  async getObservations({ ids, project }) {
    if (ids.length === 0) {
      return { text: 'No selected observations found.', empty: true };
    }
    const response = await this.callTool('get_observations', {
      ids,
      project,
      orderBy: 'date_asc',
      limit: Math.max(1, ids.length),
    });
    return {
      text: response.text,
      empty: response.text.includes('No selected observations found.'),
    };
  }

  async trySmartSearch({ query, project }) {
    const response = await this.callTool('search', { query, project });
    const unavailable =
      response.text.includes('Semantic search failed') ||
      response.text.includes('transport error') ||
      response.text.includes('Falling back to keyword search');
    return {
      available: !unavailable,
      ids: parseObservationIds(response.text),
      text: response.text,
    };
  }

  close() {
    if (!this.child) return;
    try {
      this.child.stdin.end();
    } catch {
      // best effort
    }
    this.child.kill();
    this.child = null;
  }
}