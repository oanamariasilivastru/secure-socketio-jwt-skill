---
name: secure-socketio-jwt
description: Use this skill to authenticate Socket.IO connections with JWTs, authorize individual events, isolate private rooms and disconnect clients when their access tokens expire.
---

# Tutorial: Securing WebSocket Connections with JWT and Socket.IO

Alice is signed in on a laptop and a phone. When an administrator sends a reminder about
Alice's report, both devices should receive it. Bob is signed in too, but he should neither
see Alice's reminder nor be able to send one himself.

This tutorial builds that scenario from an empty directory. You will verify a JWT when a
client connects, decide which actions it may perform, and close an already open connection
when the token expires. No existing application, database or cloud account is required.

**Try it in the browser:** [SocketLab](demo/) implements the same handshake, event permissions,
private rooms and expiry checks as the tutorial. [Run the interactive demo](#run-the-interactive-demo)
or follow the five-file walkthrough below.

## 1. What the example demonstrates

An HTTP API can check an access token on every request. A WebSocket connection can stay open
for hours. A token that was valid when the connection opened may expire while the client is
still receiving messages.

The gateway makes three separate decisions:

1. **Authentication:** Who is connecting? Verify the JWT signature, issuer, audience, subject,
   role and expiration before accepting the Socket.IO connection.
2. **Authorization:** May this user perform this action? Check the role on `report:notify`,
   even though the caller has already signed in.
3. **Delivery:** Who should receive the result? Look up the report owner on the server and
   send the reminder only to that account's room. Send a separate audit event to administrators.

```mermaid
sequenceDiagram
    participant C as Client
    participant G as Socket.IO gateway
    participant U as Alice's devices
    participant A as Admin room
    C->>G: Connect with auth.token
    G->>G: Verify JWT and required claims
    alt Missing, invalid or expired token
        G-->>C: connect_error: Unauthorized
    else Valid token
        G->>G: Join personal and role rooms
        G-->>C: session:ready
        C->>G: report:notify with report ID
        alt Member
            G-->>C: FORBIDDEN
        else Administrator and known report
            G->>G: Look up owner
            G-->>U: report:ready
            G-->>A: audit:sent
            G-->>C: Acknowledge request
        end
        G-->>C: Disconnect at token expiry
    end
```

**Socket.IO is not a raw WebSocket API.** This example uses WebSocket as its only transport.
The token travels in the Socket.IO connection packet, not in the URL. The middleware runs
after the transport opens but before the application accepts the socket. A rejected connection
therefore produces `connect_error`, not necessarily an HTTP `401`.

## 2. Start the working system

### Run the interactive demo

From the root of this repository, use Node.js 22+ and npm:

```powershell
Set-Location .\demo
npm ci
npm test
npm start
```

Open <http://127.0.0.1:3000> and leave the terminal running. Press `Ctrl+C` to stop it.
The tests use a separate temporary port. Alternatively, from `demo` use Docker Compose:

```powershell
docker compose up -d --build --wait gateway
docker compose run --rm --build verify
# After the demonstration:
docker compose --profile test down
```

One page represents four separate WebSocket clients. Use the **Event log** to check what the
server actually accepted and what each socket received.

| Try this | What to look for |
|---|---|
| Send Alice's report as Sam | A `report:ready` on each Alice device, an `audit:sent` for Sam and nothing for Bob. |
| Select Alice's phone and disconnect it, then send again | Only the laptop gets the next reminder. Reconnecting rejoins the rooms without replaying missed events. |
| Send Bob's report as Sam | The server resolves `r2` to Bob. Neither Alice device gets a reminder. |
| Switch the sender to Bob | `FORBIDDEN` on the same event. Bob is authenticated but lacks the admin role. |
| Choose **No token** or **Expired token** | `connect_error: Unauthorized` on a separate connection, before any rooms are joined. |
| Start the five-second guest session | The guest connects, stays idle and is disconnected by the server at expiry. |

**Local lab only.** The [demo issuer](demo/auth.mjs) creates a fixed set of synthetic identities,
including an administrator, for anyone who opens the page. This is not a production login service.
The [gateway](demo/gateway.mjs) scopes rooms to a random signed lab ID, so separate tabs and resets
do not share events. The page shows the logical room names without the lab prefix. Regular tokens
last 30 minutes. **Reset demo** creates new sessions; **Clear log** only clears the displayed rows.

The demo generates an in-memory signing key on startup unless `SOCKET_LAB_KEY` is set.
Unlike the manual lab below, the [verifier](demo/verify.mjs) receives only demo tokens, not
the key. The browser port is bound to loopback. Do not expose this demo to a public network.

### Build the tutorial from scratch

The remaining steps are an alternative, terminal-only exercise. Use a separate directory;
you do not need to recreate these files to use the browser demo.

**Requirements:** Docker with Docker Compose v2 or newer and a PowerShell terminal.
The lab runs Node.js inside containers. Keep the same terminal open for all steps.

```powershell
New-Item -ItemType Directory -Path secure-socketio-lab
Set-Location .\secure-socketio-lab
```

Create the following five files as you work through the tutorial. You will start the gateway
after writing the JavaScript modules.

```text
secure-socketio-lab/
├── Dockerfile
├── compose.yaml
├── auth.mjs
├── gateway.mjs
└── verify.mjs
```

### Define the Node.js runtime

Create **`Dockerfile`**. The gateway and the test runner use the same image and different
startup commands.

```dockerfile
FROM node:22-alpine
WORKDIR /lab
RUN npm init -y && npm install --no-audit --no-fund \
    socket.io@4 socket.io-client@4 jsonwebtoken@9
COPY auth.mjs gateway.mjs verify.mjs ./
USER node
CMD ["node", "gateway.mjs"]
```

### Define the services

Create **`compose.yaml`**. The gateway listens on a private Docker network. The test runner
simulates both a trusted token issuer and several clients. Only the issuer needs to sign
tokens; the simulated clients receive access tokens, never the signing key.

```yaml
services:
  gateway:
    build: .
    environment:
      SOCKET_LAB_KEY: ${SOCKET_LAB_KEY:?Generate the lab key first}
      BIND_ADDRESS: 0.0.0.0
    healthcheck:
      test: ["CMD", "wget", "-qO-", "http://127.0.0.1:3000/health"]
      interval: 2s
      timeout: 2s
      retries: 15

  verify:
    build: .
    profiles: ["test"]
    command: ["node", "verify.mjs"]
    environment:
      SOCKET_LAB_KEY: ${SOCKET_LAB_KEY:?Generate the lab key first}
      GATEWAY_URL: http://gateway:3000
    depends_on:
      gateway:
        condition: service_healthy

networks:
  default:
    internal: true
```

### Generate a temporary signing key

The lab uses HS256 with a random 32-byte key. Generate it once in PowerShell and validate
the Compose file without printing the resolved environment:

```powershell
$bytes = New-Object byte[] 32
$rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
$env:SOCKET_LAB_KEY = [Convert]::ToBase64String($bytes)
Remove-Variable bytes, rng
docker compose --profile test config --quiet
```

The key is not written to a source file or baked into the image. If you generate a different
key, recreate the gateway before running the verifier again.

## 3. Understand the event contract

The client sends `auth: { token }`. It does not supply a trusted user ID, role or room name.
The gateway obtains those values from the verified claims.

| Claim | Meaning | Lab policy |
|---|---|---|
| `iss` | Who issued the token | Must equal `lab-issuer`. |
| `aud` | Intended recipient | Must include `socket-gateway`. |
| `sub` | Stable account ID | Must be a non-empty string. |
| `role` | Application permissions | Must be `member` or `admin`. |
| `exp` | Expiration in Unix seconds | Required, in the future, with at most one hour remaining. |

Create **`auth.mjs`**. This is server-side code. Use `jwt.verify` rather than simply decoding
the token: decoding alone does not establish who signed it. Pin the algorithm and explicitly
require `exp`, because checking an expiration date when present is not the same as requiring one.

```js
import jwt from 'jsonwebtoken';

export const scope = { issuer: 'lab-issuer', audience: 'socket-gateway' };
export const key = Buffer.from(process.env.SOCKET_LAB_KEY ?? '', 'base64');
if (key.length !== 32) throw new Error('Expected a 32-byte lab key');

export function authenticate(socket, next) {
  const token = socket.handshake.auth?.token;
  const reject = () => next(new Error('Unauthorized'));
  if (typeof token !== 'string' || !token) return reject();

  jwt.verify(token, key, { ...scope, algorithms: ['HS256'] }, (err, claims) => {
    if (err || !claims || typeof claims !== 'object') return reject();
    const { sub, role, exp } = claims;
    const now = Math.floor(Date.now() / 1000);
    if (typeof sub !== 'string' || !sub.trim()) return reject();
    if (role !== 'member' && role !== 'admin') return reject();
    if (!Number.isSafeInteger(exp) || exp <= now || exp > now + 3600) {
      return reject();
    }

    socket.data = { userId: sub, role, expiresAt: exp * 1000 };
    next();
  });
}
```

After authentication, the following events form the public interface:

| Event | Direction | Meaning |
|---|---|---|
| `session:ready` | Gateway to client | The socket has joined its rooms. |
| `session:me` | Client to gateway | Returns the caller's verified ID and role through an acknowledgement. |
| `report:notify` | Client to gateway | An administrator asks to notify the owner of a report by ID. |
| `report:ready` | Gateway to owner | All connected devices of the report owner receive the report ID. |
| `audit:sent` | Gateway to administrators | The gateway issued the reminder. This is not a delivery receipt. |

## 4. How Compose connects the services

| Configuration | Used by | Purpose |
|---|---|---|
| `SOCKET_LAB_KEY` | Gateway and trusted test issuer | Supplies the same temporary HS256 key to both processes. |
| `BIND_ADDRESS` | Gateway | Listens on the container network. No port is published to the host. |
| `GATEWAY_URL` | Verifier | Uses the Compose DNS name `gateway`, not the verifier's own `localhost`. |
| `test` profile | Compose | Runs the verifier on demand, separately from the long-running gateway. |

Create **`gateway.mjs`**. A map stands in for a database: report `r1` belongs to Alice.
The sender provides only the report ID. Allowing the sender to choose a recipient or join an
arbitrary room would bypass the server's ownership decision.

```js
import { createServer } from 'node:http';
import { Server } from 'socket.io';
import { authenticate } from './auth.mjs';

const owners = new Map([['r1', 'alice']]);
const http = createServer((req, res) => {
  if (req.url !== '/health') return res.writeHead(404).end();
  res.writeHead(200).end('OK');
});
const io = new Server(http, { transports: ['websocket'] });
io.use(authenticate);

io.on('connection', socket => {
  const { userId, role, expiresAt } = socket.data;
  const remaining = expiresAt - Date.now();
  if (remaining <= 0) return socket.disconnect(true);

  socket.join([`user:${userId}`, `role:${role}`]);
  const timer = setTimeout(() => socket.disconnect(true), remaining);
  socket.once('disconnect', () => clearTimeout(timer));

  socket.use((packet, next) => {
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

    io.to(`user:${ownerId}`).emit('report:ready', { reportId });
    io.to('role:admin').emit('audit:sent', { reportId });
    reply({ ok: true });
  });

  socket.emit('session:ready');
});

http.listen(3000, process.env.BIND_ADDRESS ?? '127.0.0.1');
process.once('SIGTERM', () => io.close());
```

**Why two expiration checks?** The timer disconnects an idle socket even if the client never
sends another event. The per-packet middleware also rejects work if the event loop is busy
and the timer has not fired yet. `io.use` alone runs only when a socket connects.

**Why both rooms and role checks?** Rooms select outgoing recipients. They do not authorize
incoming actions. Bob can connect and inspect his own identity, but `report:notify` must still
reject him. This lab uses Socket.IO's default in-memory adapter, which joins rooms synchronously.

## 5. Exercise and verify the full path

Create **`verify.mjs`**. The `issue` function stands in for an identity provider. In a real
client, obtain a short-lived token over HTTPS after signing in. Never ship `issue` or the key
to a browser.

```js
import assert from 'node:assert/strict';
import { once } from 'node:events';
import jwt from 'jsonwebtoken';
import { io } from 'socket.io-client';
import { key, scope } from './auth.mjs';

const now = () => Math.floor(Date.now() / 1000);
const issue = (subject, role, exp = now() + 60) =>
  jwt.sign({ role, exp }, key, { ...scope, subject, algorithm: 'HS256' });

const sockets = [];
const wait = (socket, event) =>
  once(socket, event, { signal: AbortSignal.timeout(8000) });

function client(token) {
  const socket = io(process.env.GATEWAY_URL, {
    auth: { token },
    transports: ['websocket'],
    autoConnect: false,
    forceNew: true,
    reconnection: false
  });
  sockets.push(socket);
  return socket;
}

async function expectRejected(token) {
  const socket = client(token);
  const failure = wait(socket, 'connect_error');
  socket.connect();
  const [error] = await failure;
  assert.equal(error.message, 'Unauthorized');
  assert.equal(socket.connected, false);
}

async function signIn(token) {
  const socket = client(token);
  const reports = [];
  const audits = [];
  socket.on('report:ready', event => reports.push(event.reportId));
  socket.on('audit:sent', event => audits.push(event.reportId));
  socket.on('connect_error', err => console.error(err.message));
  const ready = wait(socket, 'session:ready');
  socket.connect();
  await ready;
  return { socket, reports, audits };
}

const request = (device, event, ...args) =>
  device.socket.timeout(3000).emitWithAck(event, ...args);

try {
  await expectRejected(undefined);
  await expectRejected(issue('alice', 'member', now() - 10));
  console.log('PASS: missing and expired tokens rejected');

  const devices = await Promise.all([
    signIn(issue('alice', 'member')),
    signIn(issue('alice', 'member')),
    signIn(issue('bob', 'member')),
    signIn(issue('sam', 'admin'))
  ]);
  const [laptop, phone, bob, admin] = devices;
  const denied = await request(bob, 'report:notify', 'r1');
  assert.deepEqual(denied, { ok: false, code: 'FORBIDDEN' });
  assert.deepEqual(await request(admin, 'report:notify', 'r1'), { ok: true });
  console.log('PASS: only the administrator can send a reminder');

  const identities = await Promise.all(devices.map(d => request(d, 'session:me')));
  assert.deepEqual(identities.map(u => u.userId), ['alice', 'alice', 'bob', 'sam']);
  assert.deepEqual(laptop.reports, ['r1']);
  assert.deepEqual(phone.reports, ['r1']);
  assert.deepEqual(bob.reports, []);
  assert.deepEqual(admin.reports, []);
  assert.deepEqual(devices.map(d => d.audits), [[], [], [], ['r1']]);
  console.log('PASS: both owner devices receive the reminder; only admins see the audit');

  const deadline = now() + 4;
  const temporary = await signIn(issue('guest', 'member', deadline));
  const [reason] = await wait(temporary.socket, 'disconnect');
  assert.equal(reason, 'io server disconnect');
  assert.ok(now() >= deadline);
  console.log('PASS: the gateway closed an idle connection at token expiry');
} finally {
  sockets.forEach(socket => socket.disconnect());
}
```

Build the gateway and run the test from the lab directory:

```powershell
docker compose up -d --build --wait gateway
docker compose ps
docker compose run --rm --build verify
```

Expected output:

```text
PASS: missing and expired tokens rejected
PASS: only the administrator can send a reminder
PASS: both owner devices receive the reminder; only admins see the audit
PASS: the gateway closed an idle connection at token expiry
```

The `session:me` calls are part of the test. The gateway sends the notifications before
acknowledging the administrator's request. Socket.IO preserves message order on each connection,
so every device processes earlier messages before its own `session:me` reply. This checks that
Bob's inbox is empty while he is connected, without relying on an arbitrary sleep.

## 6. Failure behavior and production considerations

Inspect the gateway without printing access tokens or the resolved Compose environment:

```powershell
docker compose ps
docker compose logs --tail 40 gateway
```

| Symptom | What to check |
|---|---|
| `connect_error: Unauthorized` | Check token lifetime, issuer, audience, signing key and allowed roles. Recreate the gateway if the lab key changed. |
| `FORBIDDEN` acknowledgement | Authentication succeeded, but the caller lacks the role required for this action. |
| A request times out | Check the event name, acknowledgement callback and whether the socket is still connected. |
| A private event reaches the wrong user | Verify that room membership comes from the signed subject and ownership comes from server-side data. |
| An idle client remains connected | Check the seconds-to-milliseconds conversion and the disconnect timer. |

**Renewal and revocation.** A server-initiated disconnect does not trigger automatic Socket.IO
reconnection. Obtain a fresh token through the normal sign-in or refresh flow, update `socket.auth`,
then call `socket.connect()`. A previously signed role can become outdated before expiry. For
sensitive operations, check current permissions and disconnect revoked sessions promptly.

**Transport and credentials.** The isolated lab uses HTTP internally. Use HTTPS and WSS in
production, restrict browser origins, and never put tokens in query strings or logs. Signing
protects integrity, not confidentiality. Keep sensitive data out of JWT claims. With HS256,
every verifier holding the key can sign tokens; use an asymmetric issuer if gateways should
only verify them.

**Scaling.** Room membership is local to this gateway. Multiple gateways need a shared Socket.IO
adapter for cross-instance delivery. Every gateway must still authenticate its own connections
and authorize incoming events.

**Cleanup.** From the lab directory, stop the services and discard the temporary key:

```powershell
docker compose --profile test down
Remove-Item Env:\SOCKET_LAB_KEY
```
