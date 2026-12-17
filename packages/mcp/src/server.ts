import {
  MCP_DEFAULT_PROTOCOL_VERSION,
  MCP_PROTOCOL_VERSIONS,
  RPC_ERRORS,
  isNotification,
  parseJsonRpcLine,
  rpcError,
  rpcSuccess,
  type JsonRpcRequest,
} from './protocol.js';
import { callMcpTool, MCP_TOOLS, type McpContext } from './tools.js';

export interface McpServerOptions {
  context: McpContext;
  input: NodeJS.ReadableStream;
  output: NodeJS.WritableStream;
}

function writeMessage(output: NodeJS.WritableStream, message: unknown): void {
  output.write(`${JSON.stringify(message)}\n`);
}

export async function handleMcpRequest(request: JsonRpcRequest, context: McpContext): Promise<unknown | null> {
  const params = request.params && typeof request.params === 'object' ? (request.params as Record<string, unknown>) : {};
  if (request.method === 'initialize') {
    const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
    const protocolVersion = (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
      ? requested
      : MCP_DEFAULT_PROTOCOL_VERSION;
    return {
      protocolVersion,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'assay', version: '0.2.0' },
      instructions:
        'Assay verifies completion claims and reply quality. Use assay_answer_verify before every final reply, including read-only Q&A and code lookups. If it returns status JUDGE_REQUIRED, open a fresh isolated conversation with the same model using only judge_request.system_prompt and judge_request.user_prompt, then call assay_answer_verify again with the returned judgment; the judge may answer UNKNOWN when evidence cannot cover the claims (for example git operations) and that verdict must be submitted unchanged. Paste footer_markdown verbatim as the reply footer. assay_claim_submit records SELF_REPORTED claims only; assay_verify returns a machine verdict. Approval tools are not exposed.',
    };
  }
  if (request.method === 'ping') return {};
  if (request.method === 'tools/list') return { tools: MCP_TOOLS };
  if (request.method === 'tools/call') {
    const name = params.name;
    if (typeof name !== 'string' || name.length === 0) {
      throw Object.assign(new Error('tools/call requires params.name'), { rpcCode: RPC_ERRORS.invalidParams });
    }
    return await callMcpTool(name, params.arguments, context);
  }
  if (request.method === 'notifications/initialized' || request.method === 'notifications/cancelled') {
    return null;
  }
  throw Object.assign(new Error(`method not found: ${request.method}`), { rpcCode: RPC_ERRORS.methodNotFound });
}

export async function runMcpServer(options: McpServerOptions): Promise<void> {
  const { input, output, context } = options;
  let buffer = '';
  let chain: Promise<void> = Promise.resolve();

  const processLine = async (line: string): Promise<void> => {
    const trimmed = line.trim();
    if (trimmed.length === 0) return;
    let request: JsonRpcRequest | null = null;
    try {
      request = parseJsonRpcLine(trimmed);
    } catch {
      request = null;
    }
    if (!request) {
      writeMessage(output, rpcError(null, RPC_ERRORS.parse, 'parse error'));
      return;
    }
    const notification = isNotification(request);
    try {
      const result = await handleMcpRequest(request, context);
      if (notification || result === null) return;
      writeMessage(output, rpcSuccess(request.id as string | number, result));
    } catch (error) {
      if (notification) return;
      const rpcCode = (error as { rpcCode?: number }).rpcCode ?? RPC_ERRORS.internal;
      const message = error instanceof Error ? error.message : String(error);
      writeMessage(output, rpcError(request.id as string | number, rpcCode, message));
    }
  };

  for await (const chunk of input) {
    buffer += chunk.toString('utf8');
    let index = buffer.indexOf('\n');
    while (index >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      chain = chain.then(() => processLine(line));
      index = buffer.indexOf('\n');
    }
  }
  if (buffer.trim().length > 0) {
    const finalLine = buffer;
    buffer = '';
    chain = chain.then(() => processLine(finalLine));
  }
  await chain;
}