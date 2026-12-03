/**
 * Isolated Mock Webhook Receiver for Phase 9 Step 4 Multi-Container Scale Testing.
 * Records every received webhook delivery ID, hit counts, signatures, and timestamps,
 * and supports controllable fault injection modes (ok, slow, fail500, gone410, hang).
 */

import http from 'node:http';

const PORT = Number(process.env.RECEIVER_PORT || 9000);
let mode = 'ok'; // 'ok' | 'slow' | 'fail500' | 'gone410' | 'hang' | 'fail_once'
let delayMs = 0;
let totalHits = 0;
const hitsByDeliveryId = new Map();
const signaturesByDeliveryId = new Map();
const bodiesByDeliveryId = new Map();
const failedOnceIds = new Set();

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(''));
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (req.method === 'GET' && url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, mode }));
    return;
  }

  if (req.method === 'GET' && url.pathname === '/stats') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        mode,
        delayMs,
        totalHits,
        uniqueDeliveries: hitsByDeliveryId.size,
        hitsByDeliveryId: Object.fromEntries(hitsByDeliveryId),
        signaturesByDeliveryId: Object.fromEntries(signaturesByDeliveryId),
        bodiesByDeliveryId: Object.fromEntries(bodiesByDeliveryId),
      })
    );
    return;
  }

  if (req.method === 'POST' && url.pathname === '/reset') {
    mode = 'ok';
    delayMs = 0;
    totalHits = 0;
    hitsByDeliveryId.clear();
    signaturesByDeliveryId.clear();
    bodiesByDeliveryId.clear();
    failedOnceIds.clear();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ reset: true }));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/mode') {
    const raw = await readBody(req);
    try {
      const parsed = JSON.parse(raw || '{}');
      if (parsed.mode) mode = parsed.mode;
      if (typeof parsed.delayMs === 'number') delayMs = parsed.delayMs;
      if (parsed.clearFailedOnce) failedOnceIds.clear();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ mode, delayMs }));
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Invalid JSON' }));
    }
    return;
  }

  if (req.method === 'POST' && url.pathname.startsWith('/hook')) {
    const rawBody = await readBody(req);
    const deliveryId = String(req.headers['x-webhook-id'] || `anon_${totalHits + 1}`);
    const sig = String(req.headers['x-webhook-signature'] || '');
    const seqNum = totalHits + 1;
    totalHits++;
    hitsByDeliveryId.set(deliveryId, (hitsByDeliveryId.get(deliveryId) || 0) + 1);
    const sigs = signaturesByDeliveryId.get(deliveryId) || [];
    sigs.push(sig);
    signaturesByDeliveryId.set(deliveryId, sigs);
    bodiesByDeliveryId.set(deliveryId, rawBody);

    const routeMode = url.searchParams.get('mode') || mode;
    const routeDelay = Number(url.searchParams.get('delayMs') || delayMs || 0);

    if (routeMode === 'hang') {
      // Deliberately hold socket open without responding until client aborts or times out
      return;
    }

    if (routeDelay > 0) {
      await new Promise((r) => setTimeout(r, routeDelay));
    }

    if (routeMode === 'gone410') {
      res.writeHead(410, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Endpoint permanently gone', deliveryId }));
      return;
    }

    if (routeMode === 'fail500') {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Injected failure', deliveryId }));
      return;
    }

    if (routeMode === 'fail_once' && !failedOnceIds.has(deliveryId)) {
      failedOnceIds.add(deliveryId);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Injected first-attempt failure', deliveryId }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ received: true, deliveryId, seqNum }));
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not found' }));
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`HookForge mock receiver listening on 0.0.0.0:${PORT}`);
});
