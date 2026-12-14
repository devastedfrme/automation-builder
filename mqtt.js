'use strict';
// Minimal MQTT 3.1.1 client (QoS 0 publish/subscribe) with automatic reconnect.
// No dependencies: uses Node's net/tls sockets directly.

const net = require('net');
const tls = require('tls');
const crypto = require('crypto');
const { EventEmitter } = require('events');

function encodeLength(n) {
  const out = [];
  do {
    let b = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) b |= 0x80;
    out.push(b);
  } while (n > 0);
  return Buffer.from(out);
}

function mqttString(s) {
  const b = Buffer.from(String(s), 'utf8');
  const len = Buffer.alloc(2);
  len.writeUInt16BE(b.length);
  return Buffer.concat([len, b]);
}

function packet(type, flags, body) {
  return Buffer.concat([Buffer.from([(type << 4) | flags]), encodeLength(body.length), body]);
}

const id16 = (id) => Buffer.from([id >> 8, id & 0xff]);

// MQTT topic filter matching: "+" matches one level, "#" matches the rest.
function topicMatches(filter, topic) {
  const f = filter.split('/');
  const t = topic.split('/');
  if (topic.startsWith('$') && (f[0] === '+' || f[0] === '#')) return false;
  for (let i = 0; i < f.length; i++) {
    if (f[i] === '#') return true;
    if (i >= t.length) return false;
    if (f[i] !== '+' && f[i] !== t[i]) return false;
  }
  return f.length === t.length;
}

function validFilter(filter) {
  if (!filter || filter.length > 500) return false;
  const parts = filter.split('/');
  return parts.every((p, i) =>
    (p === '#' && i === parts.length - 1) || p === '+' || (!p.includes('#') && !p.includes('+')));
}

function validTopic(topic) {
  return !!topic && topic.length <= 500 && !topic.includes('+') && !topic.includes('#');
}

class MqttClient extends EventEmitter {
  constructor(url, opts = {}) {
    super();
    this.url = new URL(url);
    if (!['mqtt:', 'mqtts:', 'tcp:', 'ssl:'].includes(this.url.protocol)) {
      throw new Error('MQTT_URL must start with mqtt:// or mqtts://');
    }
    this.clientId = opts.clientId || `automation-builder-${crypto.randomBytes(4).toString('hex')}`;
    this.keepalive = opts.keepalive || 30;
    this.subs = new Set();
    this.connected = false;
    this.closed = false;
    this.buf = Buffer.alloc(0);
    this.packetId = 0;
    this.backoff = 1000;
    this.lastError = null;
  }

  get secure() {
    return ['mqtts:', 'ssl:'].includes(this.url.protocol);
  }

  get port() {
    return Number(this.url.port) || (this.secure ? 8883 : 1883);
  }

  // Broker address without the username/password.
  get broker() {
    return `${this.url.protocol}//${this.url.hostname}:${this.port}`;
  }

  connect() {
    if (this.closed) return;
    const opts = { host: this.url.hostname, port: this.port };
    const sock = this.secure ? tls.connect({ ...opts, servername: this.url.hostname }) : net.connect(opts);
    this.sock = sock;
    this.buf = Buffer.alloc(0);
    sock.setNoDelay(true);
    sock.on(this.secure ? 'secureConnect' : 'connect', () => sock.write(this.connectPacket()));
    sock.on('data', (d) => this.onData(d));
    sock.on('error', (e) => { this.lastError = e.message; });
    sock.on('close', () => {
      const was = this.connected;
      this.connected = false;
      clearInterval(this.pingTimer);
      if (was) this.emit('disconnect');
      if (!this.closed) {
        this.reconnectTimer = setTimeout(() => this.connect(), this.backoff);
        this.backoff = Math.min(this.backoff * 2, 30_000);
      }
    });
  }

  connectPacket() {
    const user = decodeURIComponent(this.url.username || '');
    const pass = decodeURIComponent(this.url.password || '');
    let flags = 0x02; // clean session
    if (user) flags |= 0x80;
    if (pass) flags |= 0x40;
    const ka = Buffer.alloc(2);
    ka.writeUInt16BE(this.keepalive);
    const parts = [mqttString('MQTT'), Buffer.from([4, flags]), ka, mqttString(this.clientId)];
    if (user) parts.push(mqttString(user));
    if (pass) parts.push(mqttString(pass));
    return packet(1, 0, Buffer.concat(parts));
  }

  onData(d) {
    this.buf = Buffer.concat([this.buf, d]);
    while (this.buf.length >= 2) {
      let mult = 1;
      let len = 0;
      let i = 1;
      let b;
      do {
        if (i >= this.buf.length) return; // need more bytes
        if (i > 4) { this.sock.destroy(); return; } // malformed length
        b = this.buf[i++];
        len += (b & 0x7f) * mult;
        mult *= 128;
      } while (b & 0x80);
      if (this.buf.length < i + len) return;
      const header = this.buf[0];
      const body = this.buf.subarray(i, i + len);
      this.buf = this.buf.subarray(i + len);
      try {
        this.handle(header >> 4, header & 0x0f, body);
      } catch (e) {
        this.lastError = `Bad packet from broker: ${e.message}`;
      }
    }
  }

  handle(type, flags, body) {
    if (type === 2) { // CONNACK
      const rc = body[1];
      if (rc !== 0) {
        const why = { 1: 'unsupported protocol', 2: 'client id rejected', 3: 'server unavailable', 4: 'bad username or password', 5: 'not authorized' }[rc];
        this.lastError = `Broker refused connection (${why || `code ${rc}`})`;
        this.sock.destroy();
        return;
      }
      this.connected = true;
      this.backoff = 1000;
      this.lastError = null;
      for (const f of this.subs) this.sendSubscribe(f);
      clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => this.write(Buffer.from([0xc0, 0])), this.keepalive * 800);
      this.emit('connect');
    } else if (type === 3) { // PUBLISH
      const qos = (flags >> 1) & 3;
      const tl = body.readUInt16BE(0);
      const topic = body.subarray(2, 2 + tl).toString('utf8');
      let off = 2 + tl;
      if (qos > 0) {
        const id = body.readUInt16BE(off);
        off += 2;
        this.write(packet(qos === 1 ? 4 : 5, 0, id16(id))); // PUBACK or PUBREC
      }
      this.emit('message', topic, Buffer.from(body.subarray(off)), { retain: !!(flags & 1) });
    } else if (type === 6) { // PUBREL → PUBCOMP
      this.write(packet(7, 0, body.subarray(0, 2)));
    }
    // SUBACK, UNSUBACK, PINGRESP need no handling.
  }

  write(b) {
    if (this.sock && !this.sock.destroyed) this.sock.write(b);
  }

  nextId() {
    this.packetId = (this.packetId % 65535) + 1;
    return this.packetId;
  }

  sendSubscribe(filter) {
    this.write(packet(8, 2, Buffer.concat([id16(this.nextId()), mqttString(filter), Buffer.from([0])])));
  }

  subscribe(filter) {
    if (this.subs.has(filter)) return;
    this.subs.add(filter);
    if (this.connected) this.sendSubscribe(filter);
  }

  unsubscribe(filter) {
    if (!this.subs.delete(filter)) return;
    if (this.connected) this.write(packet(10, 2, Buffer.concat([id16(this.nextId()), mqttString(filter)])));
  }

  publish(topic, payload, { retain = false } = {}) {
    if (!this.connected) {
      throw new Error(`MQTT broker not connected${this.lastError ? ` (${this.lastError})` : ''}`);
    }
    this.write(packet(3, retain ? 1 : 0, Buffer.concat([mqttString(topic), Buffer.from(String(payload), 'utf8')])));
  }

  close() {
    this.closed = true;
    clearTimeout(this.reconnectTimer);
    clearInterval(this.pingTimer);
    if (this.connected) this.write(Buffer.from([0xe0, 0]));
    if (this.sock) this.sock.end();
  }

  status() {
    return {
      configured: true,
      connected: this.connected,
      broker: this.broker,
      error: this.lastError,
      subscriptions: [...this.subs],
    };
  }
}

module.exports = { MqttClient, topicMatches, validFilter, validTopic };
