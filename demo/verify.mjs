import assert from 'node:assert/strict';
import { once } from 'node:events';
import { after, test } from 'node:test';
import { io } from 'socket.io-client';

let url = process.env.GATEWAY_URL;
if (!url) {
  const { createGateway } = await import('./gateway.mjs');
  const gateway = createGateway();
  gateway.http.listen(0, '127.0.0.1');
  await once(gateway.http, 'listening');
  url = `http://127.0.0.1:${gateway.http.address().port}`;
  after(() => gateway.io.close());
}

async function fixture(path = 'sessions') {
  const response = await fetch(`${url}/demo/${path}`, { method: 'POST', signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  return response.json();
}

const wait = (socket, event) => once(socket, event, { signal: AbortSignal.timeout(8000) });
const request = (device, event, ...args) => device.socket.timeout(3000).emitWithAck(event, ...args);

function client(t, token) {
  const socket = io(url, {
    auth: { token }, transports: ['websocket'], autoConnect: false, forceNew: true, reconnection: false
  });
  t.after(() => socket.disconnect());
  return socket;
}

async function signIn(t, token) {
  const socket = client(t, token);
  const reports = [];
  const audits = [];
  socket.on('report:ready', event => reports.push(event.reportId));
  socket.on('audit:sent', event => audits.push(event.reportId));
  const ready = wait(socket, 'session:ready');
  socket.connect();
  const [{ expiresAt }] = await ready;
  return { socket, reports, audits, expiresAt };
}

test('rejects a missing token and an expired token at the handshake', async t => {
  const { tokens } = await fixture();
  for (const token of [undefined, tokens.expired]) {
    const socket = client(t, token);
    const failure = wait(socket, 'connect_error');
    socket.connect();
    const [error] = await failure;
    assert.equal(error.message, 'Unauthorized');
    assert.equal(socket.connected, false);
  }
});

test('a member can read their verified identity but cannot notify anyone', async t => {
  const { tokens } = await fixture();
  const bob = await signIn(t, tokens.bob);
  const alice = await signIn(t, tokens.laptop);
  assert.deepEqual(await request(bob, 'session:me'), { userId: 'bob', role: 'member' });
  assert.deepEqual(await request(bob, 'report:notify', 'r1'), { ok: false, code: 'FORBIDDEN' });
  await request(alice, 'session:me');
  assert.deepEqual(alice.reports, []);
});

test('only the owner devices receive a reminder and only the admin sees the audit in this lab', async t => {
  const { tokens } = await fixture();
  const other = await fixture();
  const devices = await Promise.all([
    tokens.laptop, tokens.phone, tokens.bob, tokens.sam, other.tokens.laptop, other.tokens.sam
  ].map(token => signIn(t, token)));
  const [laptop, phone, bob, admin, otherAlice, otherAdmin] = devices;
  assert.deepEqual(await request(admin, 'report:notify', 'r1'), { ok: true });
  assert.deepEqual(await request(admin, 'report:notify', 'r2'), { ok: true });

  // Each acknowledgement follows all earlier events on that particular connection.
  const identities = await Promise.all(devices.map(device => request(device, 'session:me')));
  assert.deepEqual(identities.map(identity => identity.userId), ['alice', 'alice', 'bob', 'sam', 'alice', 'sam']);
  assert.deepEqual(laptop.reports, ['r1']);
  assert.deepEqual(phone.reports, ['r1']);
  assert.deepEqual(bob.reports, ['r2']);
  assert.deepEqual(admin.reports, []);
  assert.deepEqual(otherAlice.reports, []);
  assert.deepEqual(otherAdmin.reports, []);
  assert.deepEqual(devices.map(d => d.audits), [[], [], [], ['r1', 'r2'], [], []]);
});

test('unknown or malformed reports do not produce deliveries or audit entries', async t => {
  const { tokens } = await fixture();
  const admin = await signIn(t, tokens.sam);
  const alice = await signIn(t, tokens.phone);
  assert.deepEqual(await request(admin, 'report:notify', 'unknown'), { ok: false, code: 'NOT_FOUND' });
  assert.deepEqual(await request(admin, 'report:notify', null), { ok: false, code: 'INVALID_INPUT' });
  await Promise.all([admin, alice].map(device => request(device, 'session:me')));
  assert.deepEqual(alice.reports, []);
  assert.deepEqual(admin.audits, []);
});

test('an idle guest is disconnected by the server at token expiry', async t => {
  const { token } = await fixture('guest');
  const guest = await signIn(t, token);
  assert.ok(guest.expiresAt > Date.now());
  const [reason] = await wait(guest.socket, 'disconnect');
  assert.equal(reason, 'io server disconnect');
  assert.ok(Date.now() >= guest.expiresAt);
});
