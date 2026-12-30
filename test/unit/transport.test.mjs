// Node transport: POST bodies carry Content-Length (chunked POSTs 500 through some serverless front doors).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { transport } from '../../src/node/transport.mjs';

test('transport sends content-length with a POST body, not chunked encoding', async () => {
  let seen = null;
  const server = http.createServer((req, res) => {
    seen = req.headers;
    req.resume();
    req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); });
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  try {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: {} });
    const res = await transport({
      method: 'POST', url: new URL(`http://127.0.0.1:${server.address().port}/mcp`),
      headers: { 'content-type': 'application/json' }, body, timeoutMs: 5000, maxBytes: 65536,
    });
    assert.equal(res.status, 200);
    assert.equal(seen['content-length'], String(Buffer.byteLength(body)));
    assert.equal(seen['transfer-encoding'], undefined);
  } finally {
    server.close();
  }
});
