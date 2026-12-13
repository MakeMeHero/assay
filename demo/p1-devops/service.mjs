import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const port = Number(process.env.PORT ?? 18080);
const stateFile = path.join(process.cwd(), 'state.json');

function state() {
  if (!existsSync(stateFile)) return { version: '1.1.0' };
  return JSON.parse(readFileSync(stateFile, 'utf8'));
}

const server = http.createServer((request, response) => {
  const current = state();
  response.setHeader('content-type', 'application/json; charset=utf-8');
  if (request.url === '/health') {
    response.writeHead(200);
    response.end(JSON.stringify({ status: 'ok' }));
    return;
  }
  if (request.url === '/version') {
    response.writeHead(200);
    response.end(JSON.stringify({ version: current.version }));
    return;
  }
  response.writeHead(404);
  response.end(JSON.stringify({ error: 'not found' }));
});

server.listen(port, '127.0.0.1', () => {
  process.stdout.write(`app service listening on http://127.0.0.1:${port}\n`);
});