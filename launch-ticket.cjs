const { createServer } = require('node:net');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const path = require('node:path');
const { atomicWrite } = require('./install.cjs');

async function issueTicket(directory, authorize, onLaunch) {
  const nonce = randomBytes(32).toString('hex');
  const file = path.join(directory, '.catvisuals-launch');
  let consumed = false;
  let closed = false;
  let expiry;
  let closing;
  const sockets = new Set();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    socket.setTimeout(15_000, () => socket.destroy());
    socket.setEncoding('ascii');
    let received = '';
    socket.on('data', async chunk => {
      received += chunk;
      if (received.length > 80 || consumed || closed) return socket.destroy();
      if (!received.includes('\n')) return;
      const [key, pid, extra] = received.trim().split(' ');
      if (key !== nonce || !/^\d{1,10}$/.test(pid || '') || extra || Number(pid) < 1 || Number(pid) > 2147483647) {
        return socket.end(Buffer.from([0]));
      }
      consumed = true;
      const account = await authorize().catch(() => null);
      const username = typeof account === 'string' ? Buffer.from(account, 'utf8') : Buffer.alloc(0);
      const allowed = username.length > 0 && username.length <= 512;
      if (closed || socket.destroyed) return;
      socket.end(allowed ? Buffer.concat([Buffer.from([1]), username]) : Buffer.from([0]), () => {
        void close();
        if (allowed) onLaunch(Number(pid));
      });
    });
  });
  server.maxConnections = 8;
  function close() {
    if (closing) return closing;
    closed = true;
    clearTimeout(expiry);
    server.close();
    for (const socket of sockets) if (!socket.writableEnded) socket.destroy();
    closing = fs.rm(file, { force: true }).catch(() => {});
    return closing;
  }

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  server.on('error', () => { void close(); });
  try {
    await atomicWrite(file, `${server.address().port}\n${nonce}\n`);
  } catch (error) {
    await close();
    throw error;
  }
  expiry = setTimeout(() => { void close(); }, 10 * 60_000);
  expiry.unref();
  return close;
}

module.exports = { issueTicket };
