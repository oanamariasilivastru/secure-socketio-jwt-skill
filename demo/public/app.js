const $ = selector => document.querySelector(selector);
const devices = [
  { id: 'laptop', user: 'alice', label: 'Laptop', icon: 'laptop' },
  { id: 'phone', user: 'alice', label: 'Phone', icon: 'phone' },
  { id: 'bob', user: 'bob', label: 'Laptop', icon: 'laptop' },
  { id: 'sam', user: 'sam', label: 'Admin', icon: 'shield' }
];
const clock = new Intl.DateTimeFormat('en-GB', { timeStyle: 'medium' });
const nameOf = id => id[0].toUpperCase() + id.slice(1);
const sender = () => devices.find(d => d.id === $('#dispatch').elements.sender.value);
const request = (socket, event, ...args) => socket.timeout(3000).emitWithAck(event, ...args);
let expiredToken;
let busy = false;
let selected;

function feedback(title, message, tone = '') {
  $('#outcome').textContent = title;
  $('#explanation').textContent = message;
  $('#feedback').dataset.tone = tone;
  const icon = tone === 'ok' ? 'check' : tone === 'blocked' ? 'lock' : 'info';
  $('#feedback-icon').setAttribute('href', `/icons.svg#${icon}`);
}

function updateLog() {
  const count = $('#log').rows.length;
  $('#log-count').textContent = count;
  $('#empty-log').hidden = count > 0;
  $('#clear').disabled = count === 0;
}

function log(session, event, result, tone = '') {
  const table = $('#log');
  const row = table.insertRow(0);
  row.dataset.tone = tone;
  row.insertCell().textContent = clock.format(new Date());
  row.insertCell().textContent = session;
  const code = document.createElement('code');
  code.textContent = event;
  row.insertCell().append(code);
  row.insertCell().textContent = result;
  if (table.rows.length > 60) table.deleteRow(-1);
  updateLog();
}

function clearLog() {
  $('#log').replaceChildren();
  updateLog();
}

function highlight(device, flow) {
  device.flow = flow;
  for (const node of [device.card, device.wire]) {
    if (flow) node.dataset.flow = flow;
    else delete node.dataset.flow;
  }
}

function clearHighlights() {
  for (const device of devices) highlight(device);
}

function renderDevice(device) {
  const { card, wire, online, identity, events } = device;
  const admin = identity?.role === 'admin';
  const noun = admin ? 'audit' : 'report';
  card.toggleAttribute('data-offline', !online);
  wire.toggleAttribute('data-offline', !online);
  const room = admin ? 'role:admin' : `user:${identity?.userId}`;
  card.querySelector('.room').textContent = online ? room : 'Not joined';
  card.querySelector('.received use').setAttribute('href', `/icons.svg#${admin ? 'audit' : 'bell'}`);
  const status = online ? `${events} ${noun}${events === 1 ? '' : 's'}` : 'Offline';
  card.querySelector('.received span').textContent = status;
  card.setAttribute('aria-label', `Inspect ${device.title}, ${status}`);
}

function refresh() {
  const count = devices.filter(d => d.online).length;
  const state = count ? 'online' : busy ? 'connecting' : 'offline';
  $('#status').dataset.state = state;
  $('#status').textContent = state === 'connecting' ? 'Connecting' : `Gateway ${state}`;
  $('#count').textContent = `${count} of ${devices.length} connected`;
  $('#count').toggleAttribute('data-live', count > 0);
  $('#controls').disabled = busy || !expiredToken;
  $('#reset').disabled = busy;
  $('#send').disabled = !sender().online;
  for (const device of devices) {
    device.card.disabled = busy || !device.identity;
    renderDevice(device);
  }
  if ($('#inspector').open) showDetails();
}

async function run(action) {
  if (busy) return;
  busy = true;
  refresh();
  try {
    await action();
  } catch (err) {
    feedback('Could not complete the check', `${err.message}. Reset the demo to try again.`, 'blocked');
    log('Lab', 'error', err.message, 'blocked');
  } finally {
    busy = false;
    refresh();
  }
}

async function fixture(path) {
  const response = await fetch(`/demo/${path}`, { method: 'POST', signal: AbortSignal.timeout(6000) });
  if (!response.ok) throw new Error(`Could not start the demo (HTTP ${response.status})`);
  return response.json();
}

function createSocket(token) {
  return window.io({
    auth: { token }, transports: ['websocket'], autoConnect: false, forceNew: true, reconnection: false
  });
}

function openSocket(socket) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => failed(new Error('Gateway timed out')), 6000);
    function cleanup() {
      clearTimeout(timer);
      socket.off('session:ready', ready);
      socket.off('connect_error', failed);
    }
    function ready(session) {
      cleanup();
      resolve(session);
    }
    function failed(error) {
      cleanup();
      socket.disconnect();
      reject(error);
    }
    socket.once('session:ready', ready);
    socket.once('connect_error', failed);
    socket.connect();
  });
}

async function connectDevice(device) {
  const { socket } = device;
  const { expiresAt } = await openSocket(socket);
  const identity = await request(socket, 'session:me');
  if (identity.userId !== device.user) throw new Error('Unexpected account for this device');
  device.identity = identity;
  device.expiresAt = expiresAt;
  device.online = true;
  log(device.title, 'session:ready', `Joined user:${identity.userId} and role:${identity.role}`, 'ok');
}

function receive(device, event, reportId) {
  const audit = event === 'audit:sent';
  device.events++;
  device.last = `${event} / ${reportId.toUpperCase()}`;
  highlight(device, audit ? 'audit' : 'report');
  renderDevice(device);
  log(device.title, event, `${audit ? 'Audit recorded' : 'Reminder received'} for ${reportId.toUpperCase()}`, 'ok');
}

async function reset() {
  expiredToken = undefined;
  for (const device of devices) {
    device.socket?.removeAllListeners();
    device.socket?.disconnect();
    Object.assign(device, { identity: null, online: false, events: 0, last: 'None' });
  }
  clearHighlights();
  clearLog();
  $('#dispatch').reset();
  $('#report').replaceChildren();
  feedback('Opening secure sessions', 'Waiting for the gateway to verify each token.');
  refresh();

  const { tokens, reports } = await fixture('sessions');
  expiredToken = tokens.expired;
  for (const [id, owner] of Object.entries(reports)) {
    $('#report').add(new Option(`${nameOf(owner)}'s report (${id.toUpperCase()})`, id));
  }
  const connections = await Promise.allSettled(devices.map(device => {
    const socket = createSocket(tokens[device.id]);
    device.socket = socket;
    socket.on('report:ready', ({ reportId }) => receive(device, 'report:ready', reportId));
    socket.on('audit:sent', ({ reportId }) => receive(device, 'audit:sent', reportId));
    socket.on('disconnect', reason => {
      device.online = false;
      highlight(device);
      const expired = reason === 'io server disconnect';
      log(device.title, 'disconnect', expired ? 'Token expired' : 'Disconnected');
      feedback(`${device.title} disconnected`, expired
        ? 'The token expired. Reset the demo for fresh sessions.'
        : 'This device will not receive new events while offline.');
      refresh();
    });
    return connectDevice(device);
  }));
  const failure = connections.find(result => result.status === 'rejected');
  if (failure) throw failure.reason;
  feedback('Ready to send', 'Try sending a reminder as Sam, or select a device to inspect its session.');
}

async function sendReminder() {
  const device = sender();
  const id = $('#report').value;
  clearHighlights();
  const result = await request(device.socket, 'report:notify', id);
  if (!result.ok) {
    highlight(device, 'denied');
    log(device.title, 'report:notify', result.code, 'blocked');
    feedback(`Request denied: ${result.code}`, result.code === 'FORBIDDEN'
      ? 'Bob is signed in, but only administrators can send reminders.'
      : 'The gateway rejected this report.', 'blocked');
    return;
  }
  log(device.title, 'report:notify', `Accepted ${id.toUpperCase()}`, 'ok');
  // A server acknowledgement is not a receipt. Count the events observed on each socket.
  await Promise.all(devices.filter(d => d.online).map(d => request(d.socket, 'session:me')));
  const reports = devices.filter(d => d.flow === 'report').length;
  const audit = devices.some(d => d.flow === 'audit');
  const title = reports ? `Reminder received on ${reports} device${reports === 1 ? '' : 's'}` : 'No device received the reminder';
  const detail = audit ? 'Sam received a separate admin audit.' : 'No audit was observed.';
  feedback(title, `${id.toUpperCase()} was sent to the owner's room. ${detail}`, reports ? 'ok' : '');
}

async function checkHandshake(token) {
  clearHighlights();
  const probe = createSocket(token);
  try {
    await openSocket(probe);
    throw new Error('The gateway unexpectedly accepted the test connection');
  } catch (err) {
    if (err.message !== 'Unauthorized') throw err;
    const label = token ? 'Expired token' : 'No token';
    log(label, 'connect_error', err.message, 'blocked');
    feedback('Handshake rejected', `${label}: the gateway returned Unauthorized. No rooms were joined.`, 'blocked');
  } finally {
    probe.disconnect();
  }
}

async function checkExpiry() {
  clearHighlights();
  const { token } = await fixture('guest');
  const guest = createSocket(token);
  const label = $('#guest-label');
  let ticker;
  try {
    const { expiresAt } = await openSocket(guest);
    log('Guest', 'session:ready', 'Short-lived session connected', 'ok');
    feedback('Guest connected', 'The gateway will disconnect this idle socket as soon as its JWT expires.');
    const countdown = () => {
      const seconds = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
      label.textContent = `Guest connected · ${seconds}s remaining`;
    };
    $('#guest').toggleAttribute('data-running', true);
    countdown();
    ticker = setInterval(countdown, 200);
    const reason = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Guest did not disconnect on time')), 8000);
      guest.once('disconnect', reason => {
        clearTimeout(timeout);
        resolve(reason);
      });
    });
    if (reason !== 'io server disconnect') throw new Error(`Guest connection lost: ${reason}`);
    log('Guest', 'disconnect', 'Server closed the expired session', 'ok');
    feedback('Guest disconnected', 'The JWT expired. The server closed the socket without waiting for another request.', 'ok');
  } finally {
    clearInterval(ticker);
    guest.disconnect();
    $('#guest').removeAttribute('data-running');
    label.textContent = 'Start 5-second guest session';
  }
}

function showDetails() {
  const { userId, role } = selected.identity;
  $('#inspect-title').textContent = selected.title;
  $('#inspect-state').textContent = selected.online ? 'Connected with a verified JWT' : 'Disconnected';
  const fields = {
    'Subject (sub)': userId,
    'Role': role,
    'Token expires': clock.format(selected.expiresAt),
    'Personal room': selected.online ? `user:${userId}` : 'Not joined',
    'Role room': selected.online ? `role:${role}` : 'Not joined',
    'Last event': selected.last
  };
  const list = $('#details');
  list.replaceChildren();
  for (const [key, value] of Object.entries(fields)) {
    const term = document.createElement('dt');
    const detail = document.createElement('dd');
    term.textContent = key;
    detail.textContent = value;
    list.append(term, detail);
  }
  $('#toggle-connection').textContent = selected.online ? 'Disconnect device' : 'Reconnect device';
  $('#toggle-connection').disabled = !selected.online && selected.expiresAt <= Date.now();
}

for (const device of devices) {
  const card = $('#device').content.firstElementChild.cloneNode(true);
  device.card = card;
  device.wire = $(`#wire-${device.id}`);
  device.title = `${nameOf(device.user)} · ${device.label}`;
  card.querySelector('.portrait use').setAttribute('href', `/icons.svg#${device.user}`);
  card.querySelector('.name').textContent = nameOf(device.user);
  card.querySelector('.device-kind use').setAttribute('href', `/icons.svg#${device.icon}`);
  card.querySelector('.device-kind span').textContent = device.label;
  card.addEventListener('click', () => {
    selected = device;
    showDetails();
    $('#inspector').showModal();
  });
  $('#devices').append(card);
}

$('#toggle-connection').addEventListener('click', () => {
  $('#inspector').close();
  clearHighlights();
  if (selected.online) return selected.socket.disconnect();
  run(async () => {
    await connectDevice(selected);
    feedback(`${selected.title} reconnected`, 'The gateway verified the token and restored room membership.', 'ok');
  });
});
$('#dispatch').addEventListener('change', refresh);
$('#dispatch').addEventListener('submit', event => {
  event.preventDefault();
  run(sendReminder);
});
$('#missing').addEventListener('click', () => run(() => checkHandshake(undefined)));
$('#expired').addEventListener('click', () => run(() => checkHandshake(expiredToken)));
$('#guest').addEventListener('click', () => run(checkExpiry));
$('#reset').addEventListener('click', () => run(reset));
$('#clear').addEventListener('click', clearLog);
$('#guide-open').addEventListener('click', () => $('#guide').showModal());
run(reset);
