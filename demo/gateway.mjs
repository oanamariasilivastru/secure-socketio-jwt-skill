import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { Server } from 'socket.io';
import { authenticate, demoTokens, guestToken } from './auth.mjs';

const owners = new Map([['r1', 'alice'], ['r2', 'bob']]);
const assets = new Map([
  ['/', 'text/html'],
  ['/app.js', 'text/javascript'],
  ['/styles.css', 'text/css'],
  ['/icons.svg', 'image/svg+xml'],
  ['/mark.svg', 'image/svg+xml']
]);

function sameOrigin(req) {
  const { origin, host } = req.headers;
  return !origin || origin === `http://${host}` || origin === `https://${host}`;
}

function handleRequest(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', "default-src 'self'; connect-src 'self' ws://127.0.0.1:* ws://localhost:*; frame-ancestors 'none'; base-uri 'none'; object-src 'none'");

  const path = req.url.split('?')[0];
  if (req.method === 'GET' && path === '/health') return res.writeHead(200).end('OK');
  if (req.method === 'GET' && assets.has(path)) {
    const file = path === '/' ? '/index.html' : path;
    const body = readFileSync(new URL(`./public${file}`, import.meta.url));
    return res.writeHead(200, { 'Content-Type': `${assets.get(path)}; charset=utf-8` }).end(body);
  }

  if (req.method === 'POST' && (path === '/demo/sessions' || path === '/demo/guest')) {
    if (!sameOrigin(req)) return res.writeHead(403).end('Forbidden');
    const body = path === '/demo/guest'
      ? { token: guestToken() }
      : { tokens: demoTokens(), reports: Object.fromEntries(owners) };
    return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
  }
  res.writeHead(404).end('Not found');
}

function joinSession(socket) {
  const { lab, userId, role, expiresAt } = socket.data;
  const remaining = expiresAt - Date.now();
  if (remaining <= 0) return socket.disconnect(true);

  // Scope both kinds of rooms to this demonstration, even across tabs on the same server.
  const room = name => `${lab}:${name}`;
  socket.join([room(`user:${userId}`), room(`role:${role}`)]);
  const timer = setTimeout(() => socket.disconnect(true), remaining);
  socket.once('disconnect', () => clearTimeout(timer));

  socket.use((_packet, next) => {
    if (Date.now() >= expiresAt) return socket.disconnect(true);
    next();
  });

  socket.on('session:me', reply => {
    if (typeof reply !== 'function') return socket.emit('request:error', 'ACK_REQUIRED');
    reply({ userId, role });
  });

  socket.on('report:notify', (reportId, reply) => {
    if (typeof reply !== 'function') return socket.emit('request:error', 'ACK_REQUIRED');
    if (role !== 'admin') return reply({ ok: false, code: 'FORBIDDEN' });
    if (typeof reportId !== 'string') return reply({ ok: false, code: 'INVALID_INPUT' });
    const ownerId = owners.get(reportId);
    if (!ownerId) return reply({ ok: false, code: 'NOT_FOUND' });

    socket.nsp.to(room(`user:${ownerId}`)).emit('report:ready', { reportId });
    socket.nsp.to(room('role:admin')).emit('audit:sent', { reportId });
    reply({ ok: true });
  });

  socket.emit('session:ready', { expiresAt });
}

export function createGateway() {
  const http = createServer(handleRequest);
  const io = new Server(http, {
    transports: ['websocket'],
    allowRequest: (req, done) => done(null, sameOrigin(req))
  });
  io.use(authenticate);
  io.on('connection', joinSession);
  return { http, io };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { http, io } = createGateway();
  const host = process.env.BIND_ADDRESS ?? '127.0.0.1';
  http.listen(3000, host, () => console.log(`SocketLab listening at http://${host}:3000`));
  process.once('SIGINT', () => io.close());
  process.once('SIGTERM', () => io.close());
}
