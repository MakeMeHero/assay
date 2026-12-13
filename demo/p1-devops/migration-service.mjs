import http from 'node:http';

const port = Number(process.env.PORT ?? 18081);

const server = http.createServer((request, response) => {
  response.setHeader('content-type', 'application/json; charset=utf-8');
  if (request.url === '/migration-status') {
    response.writeHead(200);
    response.end(JSON.stringify({ ready: true }));
    return;
  }
  response.writeHead(404);
  response.end(JSON.stringify({ error: 'not found' }));
});

server.listen(port, '127.0.0.1', () => {
  process.stdout.write(`migration service listening on http://127.0.0.1:${port}\n`);
});