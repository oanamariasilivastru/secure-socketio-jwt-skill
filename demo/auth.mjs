import { randomBytes, randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';

const scope = { issuer: 'lab-issuer', audience: 'socket-gateway' };
const configuredKey = process.env.SOCKET_LAB_KEY;
const key = configuredKey === undefined ? randomBytes(32) : Buffer.from(configuredKey, 'base64');
if (key.length !== 32) throw new Error('SOCKET_LAB_KEY must encode 32 bytes in Base64');

function issue(lab, subject, role, expiresIn = 1800) {
  return jwt.sign({ lab, role }, key, {
    ...scope, subject, expiresIn, algorithm: 'HS256', jwtid: randomUUID()
  });
}

// These are fixed teaching fixtures, not an endpoint for choosing a role or a room.
export function demoTokens() {
  const lab = randomUUID();
  return {
    laptop: issue(lab, 'alice', 'member'),
    phone: issue(lab, 'alice', 'member'),
    bob: issue(lab, 'bob', 'member'),
    sam: issue(lab, 'sam', 'admin'),
    expired: issue(lab, 'guest', 'member', -10)
  };
}

export function guestToken() {
  return issue(randomUUID(), 'guest', 'member', 5);
}

export function authenticate(socket, next) {
  const token = socket.handshake.auth?.token;
  const reject = () => next(new Error('Unauthorized'));
  if (typeof token !== 'string' || !token) return reject();

  jwt.verify(token, key, { ...scope, algorithms: ['HS256'] }, (err, claims) => {
    if (err || !claims || typeof claims !== 'object') return reject();
    const { sub, role, exp, lab } = claims;
    const now = Math.floor(Date.now() / 1000);
    if (typeof sub !== 'string' || !sub.trim() || typeof lab !== 'string' || !lab) return reject();
    if (role !== 'member' && role !== 'admin') return reject();
    if (!Number.isSafeInteger(exp) || exp <= now || exp > now + 3600) return reject();

    socket.data = { lab, userId: sub, role, expiresAt: exp * 1000 };
    next();
  });
}
