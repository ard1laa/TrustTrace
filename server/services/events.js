// Server-Sent Events hub. Every write to the database publishes a lightweight
// "something changed" event; web and mobile clients refetch on receipt.

const clients = new Set();
let revision = Date.now();

export function currentRevision() {
  return revision;
}

export function publishChange(topics = ['data']) {
  revision = Date.now();
  const message = `event: change\ndata: ${JSON.stringify({ revision, topics })}\n\n`;
  for (const res of clients) {
    try {
      res.write(message);
    } catch {
      clients.delete(res);
    }
  }
}

// Connection limits. The stream only carries "something changed" signals (no
// personal data), so it stays open to signed-out pages such as the public
// verification page; the limits stop one client from exhausting the server.
// Several devices can share one public address (e.g. exhibition Wi-Fi), so
// the per-address limit is generous.
const maxConnections = () => Math.max(1, Number(process.env.SSE_MAX_CONNECTIONS) || 500);
const maxPerAddress = () => Math.max(1, Number(process.env.SSE_MAX_PER_IP) || 20);
const perAddress = new Map();

export function sseStats() {
  return { connections: clients.size, addresses: perAddress.size };
}

export function sseHandler(req, res) {
  const address = req.ip || 'unknown';
  if (clients.size >= maxConnections()) {
    res.set('Retry-After', '30');
    return res.status(503).json({ error: 'Live updates are busy. The page will keep refreshing on its own.', code: 'SSE_CAPACITY' });
  }
  if ((perAddress.get(address) || 0) >= maxPerAddress()) {
    res.set('Retry-After', '30');
    return res.status(429).json({ error: 'Too many live-update connections from this address.', code: 'SSE_LIMIT' });
  }

  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  res.flushHeaders?.();
  res.write(`retry: 3000\nevent: hello\ndata: ${JSON.stringify({ revision })}\n\n`);
  clients.add(res);
  perAddress.set(address, (perAddress.get(address) || 0) + 1);

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    clearInterval(heartbeat);
    clients.delete(res);
    const left = (perAddress.get(address) || 1) - 1;
    if (left > 0) perAddress.set(address, left);
    else perAddress.delete(address);
  };

  // Keeps proxies and mobile radios from dropping an idle connection.
  const heartbeat = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      release();
    }
  }, 25000);

  req.on('close', release);
  res.on('close', release);
  res.on('error', release);
}
