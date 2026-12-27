/**
 * HOCHSICHERE ENDE-ZU-ENDE VERSCHLÜSSELTE SYNCHRONISATION (E2EE v3)
 * Barrierefreie FinanzApp (Desktop <-> Android)
 * Standard: AES-256-GCM, PBKDF2-HMAC-SHA256 (150.000 Runden Konto / 100.000 Paket), Zero-Knowledge
 * Sync-Konto (Benutzername + Passwort) & Multi-Broker-Quorum (QoS 1 Retained + Self-Healing + Chunking)
 */

// =============================================================================
// ROBUSTER PURE-JS MQTT 3.1.1 CLIENT ÜBER WEBSOCKETS (STREAMING + QOS 1 + SUBACK)
// =============================================================================
// Globale sichere Escaping-Hilfsfunktionen bereitstellen
if (typeof escapeHTML === "undefined") {
  function escapeHTML(s) {
    if (s === null || s === undefined) return "";
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#039;");
  }
}
if (typeof escapeHtml === "undefined") {
  var escapeHtml = escapeHTML;
}
if (typeof window !== "undefined") {
  window.escapeHTML = escapeHTML;
  window.escapeHtml = escapeHTML;
}
if (typeof globalThis !== "undefined") {
  globalThis.escapeHTML = escapeHTML;
  globalThis.escapeHtml = escapeHTML;
}

class MiniMqttClient {
  constructor(brokerUrls) {
    this.brokerUrls = Array.isArray(brokerUrls) ? brokerUrls : [brokerUrls];
    this.currentBrokerIndex = 0;
    this.connectedUrl = null;
    this.ws = null;
    this.connected = false;
    this.msgId = 1;
    this.subscriptions = new Map();
    this.pendingPubacks = new Map();
    this.pendingSubacks = new Map();
    this.pingTimer = null;
    this.clientId = 'client_' + Math.random().toString(36).substring(2, 9);
    this.shouldReconnect = false;
    this.reconnectTimer = null;
    this._rxBuffer = new Uint8Array(0);
    this._textEncoder = new TextEncoder();
    this._textDecoder = new TextDecoder();
    this._awaitingPong = false;
    this._lastPingSentAt = 0;
    this._lastPongAt = 0;
  }

  isAlive() {
    if (!this.connected || !this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    if (this._awaitingPong && this._lastPingSentAt > 0 && (Date.now() - this._lastPingSentAt) > 15000) {
      return false;
    }
    return true;
  }

  _nextPacketId() {
    this.msgId = (this.msgId % 65535) + 1;
    return this.msgId;
  }

  _encodeRemainingLength(length) {
    const out = [];
    let x = length;
    do {
      let encodedByte = x % 128;
      x = Math.floor(x / 128);
      if (x > 0) encodedByte |= 0x80;
      out.push(encodedByte);
    } while (x > 0);
    return out;
  }

  _buildPacket(firstByte, ...chunks) {
    let remainingLength = 0;
    for (let i = 0; i < chunks.length; i++) {
      remainingLength += chunks[i].length;
    }
    const lenBytes = this._encodeRemainingLength(remainingLength);
    const totalLength = 1 + lenBytes.length + remainingLength;
    const packet = new Uint8Array(totalLength);
    packet[0] = firstByte;
    for (let i = 0; i < lenBytes.length; i++) {
      packet[1 + i] = lenBytes[i];
    }
    let offset = 1 + lenBytes.length;
    for (let i = 0; i < chunks.length; i++) {
      packet.set(chunks[i], offset);
      offset += chunks[i].length;
    }
    return packet;
  }

  _appendRxBytes(chunk) {
    if (!chunk || chunk.length === 0) return;
    if (this._rxBuffer.length === 0) {
      this._rxBuffer = chunk;
      return;
    }
    const combined = new Uint8Array(this._rxBuffer.length + chunk.length);
    combined.set(this._rxBuffer, 0);
    combined.set(chunk, this._rxBuffer.length);
    this._rxBuffer = combined;
  }

  _drainRxBuffer(onConnack) {
    while (this._rxBuffer.length >= 2) {
      const buf = this._rxBuffer;
      const firstByte = buf[0];
      const packetType = firstByte >> 4;

      // Variable-Length Remaining Length dekodieren (max. 4 Bytes nach MQTT 3.1.1)
      let offset = 1;
      let multiplier = 1;
      let remainingLen = 0;
      let completeHeader = false;
      let malformed = false;

      while (offset < buf.length && offset <= 4) {
        const byte = buf[offset++];
        remainingLen += (byte & 0x7f) * multiplier;
        if ((byte & 0x80) === 0) {
          completeHeader = true;
          break;
        }
        multiplier *= 128;
        if (multiplier > 128 * 128 * 128) {
          malformed = true;
          break;
        }
      }

      if (malformed) {
        this._rxBuffer = new Uint8Array(0);
        return;
      }
      if (!completeHeader) {
        return; // Warte auf weitere Bytes des Headers
      }

      const packetEnd = offset + remainingLen;
      if (buf.length < packetEnd) {
        return; // Vollständiges Paket noch nicht im Puffer
      }

      const body = buf.subarray(offset, packetEnd);
      this._rxBuffer = (packetEnd < buf.length) ? buf.slice(packetEnd) : new Uint8Array(0);

      // 2 = CONNACK
      if (packetType === 2) {
        const returnCode = body.length >= 2 ? body[1] : 255;
        if (onConnack) onConnack(returnCode);
      }

      // 3 = PUBLISH
      else if (packetType === 3) {
        const qos = (firstByte >> 1) & 0x03;
        const retain = (firstByte & 0x01) === 1;
        if (body.length < 2) continue;

        let p = 0;
        const topicLen = (body[p] << 8) | body[p + 1];
        p += 2;
        if (p + topicLen > body.length) continue;

        const topic = this._textDecoder.decode(body.subarray(p, p + topicLen));
        p += topicLen;

        let packetId = null;
        if (qos > 0) {
          if (p + 2 > body.length) continue;
          packetId = (body[p] << 8) | body[p + 1];
          p += 2;
          if (qos === 1 && this.ws && this.ws.readyState === WebSocket.OPEN) {
            try {
              this.ws.send(new Uint8Array([0x40, 0x02, (packetId >> 8) & 0xff, packetId & 0xff]));
            } catch (e) {}
          }
        }

        const payload = this._textDecoder.decode(body.subarray(p));
        for (const [subPattern, callback] of this.subscriptions.entries()) {
          if (this._matchesTopic(subPattern, topic)) {
            try {
              callback(topic, payload, { retain, qos });
            } catch (e) {
              console.warn('[MiniMqttClient] Sub callback error:', e);
            }
          }
        }
      }

      // 4 = PUBACK
      else if (packetType === 4 && body.length >= 2) {
        const packetId = (body[0] << 8) | body[1];
        const pending = this.pendingPubacks.get(packetId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingPubacks.delete(packetId);
          pending.resolve(true);
        }
      }

      // 9 = SUBACK
      else if (packetType === 9 && body.length >= 2) {
        const packetId = (body[0] << 8) | body[1];
        const pending = this.pendingSubacks.get(packetId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingSubacks.delete(packetId);
          pending.resolve(true);
        }
      }

      // 13 = PINGRESP (Watchdog für eingeschlafene Android/WebView-Sockets)
      else if (packetType === 13) {
        this._awaitingPong = false;
        this._lastPongAt = Date.now();
      }
    }
  }

  _rejectPendingAcks(reason) {
    for (const [pid, pending] of this.pendingPubacks.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
    }
    this.pendingPubacks.clear();
    for (const [pid, pending] of this.pendingSubacks.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
    }
    this.pendingSubacks.clear();
  }

  async connect(clientId, timeoutMs = 4500) {
    if (clientId) this.clientId = clientId;
    this.shouldReconnect = true;

    for (let attempt = 0; attempt < this.brokerUrls.length; attempt++) {
      const url = this.brokerUrls[this.currentBrokerIndex];
      try {
        await this._connectSingle(url, timeoutMs);
        this.connectedUrl = url;
        return url; // Erfolgreich verbunden!
      } catch (err) {
        console.warn(`[SyncEngine/Mqtt] Verbindung zu ${url} fehlgeschlagen:`, err.message);
        this.currentBrokerIndex = (this.currentBrokerIndex + 1) % this.brokerUrls.length;
      }
    }
    throw new Error('Keiner der Synchronisations-Server konnte erreicht werden.');
  }

  async connectDirect(url, clientId, timeoutMs = 4500) {
    if (clientId) this.clientId = clientId;
    this.shouldReconnect = false;
    await this._connectSingle(url, timeoutMs);
    this.connectedUrl = url;
    return url;
  }

  _connectSingle(url, timeoutMs = 4500) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const safeResolve = () => { if (!settled) { settled = true; resolve(); } };
      const safeReject = (err) => { if (!settled) { settled = true; reject(err); } };

      try {
        if (this.ws) {
          try { this.ws.close(); } catch (e) {}
        }
        this._rxBuffer = new Uint8Array(0);

        const ws = new WebSocket(url, ['mqtt']);
        ws.binaryType = 'arraybuffer';
        this.ws = ws;

        const connTimer = setTimeout(() => {
          if (!this.connected) {
            try { ws.close(); } catch (e) {}
            safeReject(new Error('Timeout bei Broker-Verbindung'));
          }
        }, timeoutMs);

        ws.onopen = () => {
          // MQTT 3.1.1 CONNECT Packet senden (Clean Session, Keepalive 60s)
          const cidBytes = this._textEncoder.encode(this.clientId);
          const varHeader = new Uint8Array([0x00, 0x04, 0x4d, 0x51, 0x54, 0x54, 0x04, 0x02, 0x00, 0x3c]);
          const cidLen = new Uint8Array([(cidBytes.length >> 8) & 0xff, cidBytes.length & 0xff]);
          const packet = this._buildPacket(0x10, varHeader, cidLen, cidBytes);
          ws.send(packet);
        };

        ws.onmessage = (event) => {
          const data = event.data instanceof ArrayBuffer
            ? new Uint8Array(event.data)
            : (event.data instanceof Uint8Array ? event.data : new Uint8Array(0));
          this._appendRxBytes(data);
          this._drainRxBuffer((returnCode) => {
            clearTimeout(connTimer);
            if (returnCode === 0) {
              this.connected = true;
              this._startPing();
              // Alle bestehenden Subscriptions erneut abonnieren (z. B. nach Reconnect)
              for (const [topic] of this.subscriptions.entries()) {
                this._sendSubscribePacket(topic, 1);
              }
              safeResolve();
            } else {
              safeReject(new Error('MQTT Verbindung abgelehnt mit Code: ' + returnCode));
            }
          });
        };

        ws.onerror = () => {
          clearTimeout(connTimer);
          if (!this.connected) {
            safeReject(new Error('WebSocket Netzwerkfehler'));
          }
        };

        ws.onclose = () => {
          clearTimeout(connTimer);
          this.connected = false;
          clearInterval(this.pingTimer);
          this._rejectPendingAcks('Verbindung zum Sync-Server getrennt');
          safeReject(new Error('Verbindung geschlossen'));

          if (this.shouldReconnect) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = setTimeout(() => {
              if (this.shouldReconnect) {
                this.connect().catch(() => {});
              }
            }, 3000);
          }
        };
      } catch (err) {
        safeReject(err);
      }
    });
  }

  _startPing() {
    clearInterval(this.pingTimer);
    this._awaitingPong = false;
    this._lastPongAt = Date.now();
    this.pingTimer = setInterval(() => {
      if (this.connected && this.ws && this.ws.readyState === WebSocket.OPEN) {
        // Wenn auf den vorherigen PINGREQ innerhalb von 20s kein PINGRESP kam -> Half-Open Socket (Android Standby) hart neu verbinden!
        if (this._awaitingPong && this._lastPingSentAt > 0 && (Date.now() - this._lastPingSentAt) >= 18000) {
          this._awaitingPong = false;
          try { this.ws.close(); } catch (e) {}
          return;
        }
        try {
          this._awaitingPong = true;
          this._lastPingSentAt = Date.now();
          this.ws.send(new Uint8Array([0xc0, 0x00])); // PINGREQ
        } catch (e) {
          try { this.ws.close(); } catch (_) {}
        }
      }
    }, 20000);
  }

  _sendSubscribePacket(topic, qos = 1) {
    if (!this.connected || !this.ws || this.ws.readyState !== WebSocket.OPEN) return null;
    const topicBytes = this._textEncoder.encode(topic);
    const packetId = this._nextPacketId();
    const varHeader = new Uint8Array([(packetId >> 8) & 0xff, packetId & 0xff]);
    const topicLen = new Uint8Array([(topicBytes.length >> 8) & 0xff, topicBytes.length & 0xff]);
    const qosByte = new Uint8Array([qos & 0x03]);
    const packet = this._buildPacket(0x82, varHeader, topicLen, topicBytes, qosByte);
    this.ws.send(packet);
    return packetId;
  }

  subscribe(topic, callback) {
    this.subscriptions.set(topic, callback);
    this._sendSubscribePacket(topic, 1);
  }

  subscribeAsync(topic, callback, timeoutMs = 4000) {
    this.subscriptions.set(topic, callback);
    if (!this.connected || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('Nicht mit dem Synchronisations-Server verbunden.'));
    }
    const packetId = this._sendSubscribePacket(topic, 1);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingSubacks.delete(packetId);
        resolve(false); // Broker antwortete spät, Subscription kann trotzdem aktiv sein
      }, timeoutMs);
      this.pendingSubacks.set(packetId, { resolve, reject, timer });
    });
  }

  _matchesTopic(pattern, topic) {
    if (pattern === topic) return true;
    if (pattern.endsWith('/#')) {
      const prefix = pattern.slice(0, -2);
      return topic === prefix || topic.startsWith(prefix + '/');
    }
    if (pattern === '#') return true;
    if (pattern.includes('+')) {
      const pParts = pattern.split('/');
      const tParts = topic.split('/');
      if (pParts.length !== tParts.length) return false;
      for (let i = 0; i < pParts.length; i++) {
        if (pParts[i] !== '+' && pParts[i] !== tParts[i]) return false;
      }
      return true;
    }
    return false;
  }

  unsubscribe(topic) {
    this.subscriptions.delete(topic);
    if (!this.connected || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const topicBytes = this._textEncoder.encode(topic);
    const packetId = this._nextPacketId();
    const varHeader = new Uint8Array([(packetId >> 8) & 0xff, packetId & 0xff]);
    const topicLen = new Uint8Array([(topicBytes.length >> 8) & 0xff, topicBytes.length & 0xff]);
    const packet = this._buildPacket(0xa2, varHeader, topicLen, topicBytes);
    this.ws.send(packet);
  }

  publish(topic, message, retain = false) {
    if (!this.connected || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('Nicht mit dem Synchronisations-Server verbunden.');
    }
    const topicBytes = this._textEncoder.encode(topic);
    const msgBytes = this._textEncoder.encode(message);
    const firstByte = retain ? 0x31 : 0x30; // PUBLISH QoS 0 (+ optional RETAIN)
    const topicLen = new Uint8Array([(topicBytes.length >> 8) & 0xff, topicBytes.length & 0xff]);
    const packet = this._buildPacket(firstByte, topicLen, topicBytes, msgBytes);
    this.ws.send(packet);
  }

  publishQoS1(topic, message, retain = true, timeoutMs = 7000) {
    if (!this.connected || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('Nicht mit dem Synchronisations-Server verbunden.'));
    }
    const topicBytes = this._textEncoder.encode(topic);
    const msgBytes = this._textEncoder.encode(message);
    const packetId = this._nextPacketId();
    const firstByte = retain ? 0x33 : 0x32; // PUBLISH QoS 1 (+ optional RETAIN)
    const topicLen = new Uint8Array([(topicBytes.length >> 8) & 0xff, topicBytes.length & 0xff]);
    const pidBytes = new Uint8Array([(packetId >> 8) & 0xff, packetId & 0xff]);
    const packet = this._buildPacket(firstByte, topicLen, topicBytes, pidBytes, msgBytes);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingPubacks.delete(packetId);
        reject(new Error('PUBACK Timeout vom Sync-Server'));
      }, timeoutMs);
      this.pendingPubacks.set(packetId, { resolve, reject, timer });
      try {
        this.ws.send(packet);
      } catch (err) {
        clearTimeout(timer);
        this.pendingPubacks.delete(packetId);
        reject(err);
      }
    });
  }

  close() {
    this.shouldReconnect = false;
    clearTimeout(this.reconnectTimer);
    clearInterval(this.pingTimer);
    this._rejectPendingAcks('Client geschlossen');
    if (this.ws) {
      try { this.ws.close(); } catch (e) {}
    }
    this.connected = false;
    this.subscriptions.clear();
    this._rxBuffer = new Uint8Array(0);
  }
}

// =============================================================================
// HAUPT-SYNCHRONISATIONS-ENGINE (E2EE v3 + SYNC-KONTO + MULTI-BROKER QUORUM)
// =============================================================================
const SyncEngine = {
  activeListener: null,
  isListening: false,
  lastSyncTime: null,
  processedMessageIds: new Set(),
  mqttClient: null,
  accountNotifyClient: null,
  accountNotifyClients: [],
  isImporting: false,
  mailboxPushTimer: null,
  isCheckingMailbox: false,
  isPostingMailbox: false,
  isAccountSyncing: false,
  _pendingPushAfterBusy: false,
  _pendingPushForceOverwrite: false,
  _pendingPullAfterBusy: false,
  _pendingPullForce: false,
  _brokerCooldownUntil: {},
  _livePullDebounceTimer: null,
  mailboxListenerActive: false,
  lastAutoPullAt: 0,
  lastServerStatus: '',
  CHUNK_THRESHOLD: 42000,
  CHUNK_SIZE: 36000,

  // Ausfallsichere Multi-Broker-Liste über WebSockets (HiveMQ zuerst: schnell & zuverlässige QoS-1-Retained-Speicherung)
  BROKERS: [
    'wss://broker.hivemq.com:8884/mqtt',
    'wss://broker.emqx.io:8084/mqtt',
    'wss://test.mosquitto.org:8081',
    'wss://mqtt.eclipseprojects.io:443/mqtt'
  ],

  getActivePairingCode() {
    const paired = this.getPairedDevices();
    if (paired.length > 0 && paired[0].code) {
      return paired[0].code;
    }
    return this.getPersistentItem('haushaltsbuch_sync_connected_code') || 
           this.getPersistentItem('haushaltsbuch_sync_code') || 
           (typeof window !== 'undefined' && window.__PAIRED_DEVICE__ && window.__PAIRED_DEVICE__.code) || 
           null;
  },

  getAllActivePairingCodes() {
    const codes = new Set();
    const addCode = (c) => {
      if (c && typeof c === 'string' && c.trim().length >= 4) {
        codes.add(c.trim().toUpperCase());
      }
    };
    const paired = this.getPairedDevices();
    paired.forEach(d => addCode(d.code));
    addCode(this.getPersistentItem('haushaltsbuch_sync_connected_code'));
    if (typeof window !== 'undefined' && window.__PAIRED_DEVICE__) {
      addCode(window.__PAIRED_DEVICE__.code);
      if (Array.isArray(window.__PAIRED_DEVICE__.devices)) {
        window.__PAIRED_DEVICE__.devices.forEach(d => d && addCode(d.code));
      }
    }
    addCode(this.getPersistentItem('haushaltsbuch_sync_code'));
    return Array.from(codes);
  },

  getDeviceId() {
    let id = this.getPersistentItem('haushaltsbuch_sync_device_id');
    if (!id && typeof window !== 'undefined' && window.__PAIRED_DEVICE__ && window.__PAIRED_DEVICE__.deviceId) {
      id = String(window.__PAIRED_DEVICE__.deviceId).trim();
      if (id) this.setPersistentItem('haushaltsbuch_sync_device_id', id);
    }
    if (!id) {
      const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
      const buf = new Uint8Array(12);
      try {
        crypto.getRandomValues(buf);
      } catch (e) {
        for (let i = 0; i < 12; i++) buf[i] = Math.floor(Math.random() * 256);
      }
      let suffix = '';
      for (let i = 0; i < 12; i++) suffix += chars[buf[i] % chars.length];
      id = 'dev_' + suffix;
      this.setPersistentItem('haushaltsbuch_sync_device_id', id);
    }
    return id;
  },

  getSyncAccount() {
    try {
      const raw = this.getPersistentItem('haushaltsbuch_sync_account');
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.channelId && parsed.syncSecret && parsed.username) {
          return parsed;
        }
      }
      if (typeof window !== 'undefined' && window.__PAIRED_DEVICE__ && window.__PAIRED_DEVICE__.syncAccount) {
        const diskAcc = window.__PAIRED_DEVICE__.syncAccount;
        if (diskAcc && diskAcc.channelId && diskAcc.syncSecret && diskAcc.username) {
          this.setPersistentItem('haushaltsbuch_sync_account', JSON.stringify(diskAcc));
          return diskAcc;
        }
      }
    } catch (e) {}
    return null;
  },

  hasSyncAccount() {
    return !!this.getSyncAccount();
  },

  _sanitizeCustomServerUrl(rawUrl) {
    const trimmed = String(rawUrl || '').trim();
    if (!trimmed) return '';
    try {
      const parsed = new URL(trimmed);
      const isHttps = parsed.protocol === 'https:';
      const isLocalHttp = parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost');
      if (!isHttps && !isLocalHttp) {
        throw new Error('Eigener Sync-Server muss HTTPS verwenden (nur localhost darf HTTP nutzen).');
      }
      return trimmed.replace(/\/+$/, '');
    } catch (e) {
      throw new Error(e.message && e.message.includes('HTTPS') ? e.message : 'Ungültige URL für eigenen Sync-Server.');
    }
  },

  _stripDangerousKeys(obj) {
    if (!obj || typeof obj !== 'object') return obj;
    if (Array.isArray(obj)) {
      return obj.map(item => this._stripDangerousKeys(item));
    }
    const clean = {};
    for (const key of Object.keys(obj)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      clean[key] = this._stripDangerousKeys(obj[key]);
    }
    return clean;
  },

  saveSyncAccount(accountObj) {
    if (!accountObj || !accountObj.channelId || !accountObj.syncSecret || !accountObj.username) return;
    let safeCustomUrl = '';
    if (accountObj.customServerUrl && String(accountObj.customServerUrl).trim()) {
      safeCustomUrl = this._sanitizeCustomServerUrl(accountObj.customServerUrl);
    }
    const clean = {
      version: 3,
      username: String(accountObj.username).trim().toLowerCase(),
      displayUsername: String(accountObj.displayUsername || accountObj.username).trim(),
      channelId: String(accountObj.channelId),
      syncSecret: String(accountObj.syncSecret),
      fingerprint: String(accountObj.fingerprint || (accountObj.channelId.substring(0, 4) + '-' + accountObj.channelId.substring(4, 8)).toUpperCase()),
      connectedAt: accountObj.connectedAt || new Date().toISOString(),
      autoSync: accountObj.autoSync !== false,
      customServerUrl: safeCustomUrl
    };
    this.setPersistentItem('haushaltsbuch_sync_account', JSON.stringify(clean));
    this._persistPairingToDisk(this.getPairedDevices());
    return clean;
  },

  getKnownAccountDevices() {
    try {
      const raw = this.getPersistentItem('haushaltsbuch_sync_account_devices');
      if (raw) {
        const arr = JSON.parse(raw);
        if (Array.isArray(arr)) return arr;
      }
    } catch (e) {}
    return [];
  },

  recordAccountDevice(info) {
    if (!info || (!info.deviceId && !info.name)) return;
    const myId = this.getDeviceId();
    if (info.deviceId && info.deviceId === myId) return;
    const list = this.getKnownAccountDevices();
    const key = info.deviceId ? String(info.deviceId) : String(info.name).trim().toLowerCase();
    const nowTs = Number(info.lastSeen || Date.now());
    const dName = String(info.name || info.sender || 'Gerät').trim();
    const dType = info.deviceType || info.type || this.getDeviceType(dName);
    const filtered = list.filter(item => {
      if (!item) return false;
      if (info.deviceId && item.deviceId) return item.deviceId !== info.deviceId;
      return String(item.name || '').trim().toLowerCase() !== dName.toLowerCase();
    });
    filtered.unshift({
      deviceId: info.deviceId || key,
      name: dName,
      type: dType,
      lastSeen: nowTs,
      timeStr: new Date(nowTs).toLocaleDateString('de-DE') + ' um ' + new Date(nowTs).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' })
    });
    const trimmed = filtered.slice(0, 20);
    this.setPersistentItem('haushaltsbuch_sync_account_devices', JSON.stringify(trimmed));
  },

  isPaired() {
    if (this.hasSyncAccount()) return true;
    const paired = this.getPairedDevices();
    if (paired.length > 0) return true;
    return !!this.getPersistentItem('haushaltsbuch_sync_connected') || 
           !!this.getPersistentItem('haushaltsbuch_sync_connected_code') || 
           (typeof window !== 'undefined' && window.__PAIRED_DEVICE__ && (!!window.__PAIRED_DEVICE__.code || !!window.__PAIRED_DEVICE__.syncAccount));
  },

  getRemovedDevices() {
    try {
      const raw = this.getPersistentItem('haushaltsbuch_sync_removed_devices');
      if (raw) {
        const arr = JSON.parse(raw);
        if (Array.isArray(arr)) return arr.map(s => String(s).toLowerCase());
      }
    } catch (e) {}
    return [];
  },

  markDeviceRemoved(deviceName) {
    if (!deviceName) return;
    const clean = String(deviceName).trim().toLowerCase();
    const list = this.getRemovedDevices();
    if (!list.includes(clean)) {
      list.push(clean);
      this.setPersistentItem('haushaltsbuch_sync_removed_devices', JSON.stringify(list));
    }
  },

  unmarkDeviceRemoved(deviceName) {
    if (!deviceName) return;
    const clean = String(deviceName).trim().toLowerCase();
    const list = this.getRemovedDevices().filter(n => n !== clean);
    this.setPersistentItem('haushaltsbuch_sync_removed_devices', JSON.stringify(list));
  },

  // Gerätetyp ermitteln (Handy, Laptop oder PC)
  getPersistentItem(key) {
    try {
      const localVal = (typeof localStorage !== 'undefined') ? localStorage.getItem(key) : null;
      if (localVal !== null && localVal !== undefined && localVal !== '') {
        return localVal;
      }
      if (typeof window !== 'undefined' && window.AndroidBiometrics && typeof window.AndroidBiometrics.getPreference === 'function') {
        const nativeVal = window.AndroidBiometrics.getPreference(key);
        if (nativeVal !== null && nativeVal !== undefined && typeof nativeVal === 'string' && nativeVal.length > 0) {
          try { if (typeof localStorage !== 'undefined') localStorage.setItem(key, nativeVal); } catch (e) {}
          return nativeVal;
        }
      }
      return null;
    } catch (e) {
      return null;
    }
  },

  setPersistentItem(key, val) {
    try {
      if (val === null || val === undefined) {
        if (typeof localStorage !== 'undefined') localStorage.removeItem(key);
        if (typeof window !== 'undefined' && window.AndroidBiometrics && typeof window.AndroidBiometrics.removePreference === 'function') {
          window.AndroidBiometrics.removePreference(key);
        }
      } else {
        const strVal = String(val);
        if (typeof localStorage !== 'undefined') localStorage.setItem(key, strVal);
        if (typeof window !== 'undefined' && window.AndroidBiometrics && typeof window.AndroidBiometrics.setPreference === 'function') {
          window.AndroidBiometrics.setPreference(key, strVal);
        }
      }
    } catch (e) {}
  },

  removePersistentItem(key) {
    this.setPersistentItem(key, null);
  },

  restorePersistentState() {
    try {
      // Desktop: Sync-Konto & Device-ID aus Rust-Disk-Datei wiederherstellen falls LocalStorage geleert wurde
      if (typeof window !== 'undefined' && window.__PAIRED_DEVICE__) {
        if (window.__PAIRED_DEVICE__.deviceId && typeof localStorage !== 'undefined' && !localStorage.getItem('haushaltsbuch_sync_device_id')) {
          localStorage.setItem('haushaltsbuch_sync_device_id', String(window.__PAIRED_DEVICE__.deviceId));
        }
        if (window.__PAIRED_DEVICE__.syncAccount && typeof localStorage !== 'undefined' && !localStorage.getItem('haushaltsbuch_sync_account')) {
          localStorage.setItem('haushaltsbuch_sync_account', JSON.stringify(window.__PAIRED_DEVICE__.syncAccount));
        }
        if (Array.isArray(window.__PAIRED_DEVICE__.accountDevices) && typeof localStorage !== 'undefined' && !localStorage.getItem('haushaltsbuch_sync_account_devices')) {
          localStorage.setItem('haushaltsbuch_sync_account_devices', JSON.stringify(window.__PAIRED_DEVICE__.accountDevices));
        }
      }

      if (typeof window !== 'undefined' && window.AndroidBiometrics && typeof window.AndroidBiometrics.getPreference === 'function') {
        const keys = [
          'haushaltsbuch_sync_account',
          'haushaltsbuch_sync_device_id',
          'haushaltsbuch_sync_account_devices',
          'haushaltsbuch_sync_revision',
          'haushaltsbuch_sync_dirty',
          'haushaltsbuch_sync_account_last_sync',
          'haushaltsbuch_sync_code',
          'haushaltsbuch_sync_devicename',
          'haushaltsbuch_sync_paired_devices',
          'haushaltsbuch_sync_connected',
          'haushaltsbuch_sync_connected_device',
          'haushaltsbuch_sync_connected_code',
          'haushaltsbuch_sync_connected_time',
          'haushaltsbuch_sync_removed_devices'
        ];
        for (const k of keys) {
          const nativeVal = window.AndroidBiometrics.getPreference(k);
          const localVal = (typeof localStorage !== 'undefined') ? localStorage.getItem(k) : null;
          if (nativeVal && typeof nativeVal === 'string' && nativeVal.trim()) {
            if (k === 'haushaltsbuch_sync_paired_devices') {
              if (!localVal || localVal === '[]' || localVal === 'null') {
                if (typeof localStorage !== 'undefined') localStorage.setItem(k, nativeVal);
              } else {
                // Beide Quellen haben Geräte -> zusammenführen ohne Verlust
                try {
                  const nList = JSON.parse(nativeVal);
                  const lList = JSON.parse(localVal);
                  if (Array.isArray(nList) && Array.isArray(lList)) {
                    const mergedMap = new Map();
                    lList.forEach(d => { if (d && d.name) mergedMap.set(d.name.toLowerCase(), d); });
                    nList.forEach(d => {
                      if (d && d.name && (!mergedMap.has(d.name.toLowerCase()) || !mergedMap.get(d.name.toLowerCase()).code)) {
                        mergedMap.set(d.name.toLowerCase(), d);
                      }
                    });
                    const mergedStr = JSON.stringify(Array.from(mergedMap.values()));
                    if (typeof localStorage !== 'undefined') localStorage.setItem(k, mergedStr);
                    window.AndroidBiometrics.setPreference(k, mergedStr);
                  }
                } catch (e) {}
              }
            } else if (k === 'haushaltsbuch_sync_code' || k === 'haushaltsbuch_sync_device_id' || k === 'haushaltsbuch_sync_account') {
              // Android SharedPreferences ist der unzerstörbare Master-Schlüssel
              if (!localVal || k === 'haushaltsbuch_sync_code') {
                if (typeof localStorage !== 'undefined') localStorage.setItem(k, nativeVal);
              }
            } else if (k === 'haushaltsbuch_sync_devicename') {
              if (!localVal || /^(PC|Handy)-[A-Z0-9]{4}$/i.test(localVal)) {
                if (typeof localStorage !== 'undefined') localStorage.setItem(k, nativeVal);
              }
            } else if (!localVal) {
              if (typeof localStorage !== 'undefined') localStorage.setItem(k, nativeVal);
            }
          } else if (localVal && (!nativeVal || !nativeVal.trim())) {
            window.AndroidBiometrics.setPreference(k, localVal);
          }
        }
      }
    } catch (e) {}
  },

  isPhoneDevice(name) {
    if (!name || typeof name !== 'string') return false;
    const phonePattern = /(?:handy|phone|smartphone|mobil|mobile|cell|android|iphone|ios|\ba\d{1,3}\b|\bs\d{1,3}\b|\bz\s*(?:flip|fold)\b|galaxy|samsung|pixel|nexus|redmi|xiaomi|poco|huawei|honor|moto|motorola|oneplus|oppo|vivo|realme|nokia|sony|xperia)/i;
    return phonePattern.test(name);
  },

  getDeviceType(deviceName) {
    if (!deviceName || typeof deviceName !== 'string') return 'laptop';
    const cleanName = deviceName.trim();
    const lower = cleanName.toLowerCase();
    try {
      const stored = localStorage.getItem('haushaltsbuch_sync_devtype_' + lower);
      if (stored && (stored === 'phone' || stored === 'laptop' || stored === 'pc')) {
        return stored;
      }
    } catch (e) {}
    if (this.isPhoneDevice(cleanName)) return 'phone';
    if (/(?:laptop|notebook|macbook|thinkpad|zenbook|surface|chromebook)/i.test(cleanName)) return 'laptop';
    if (/(?:pc|computer|rechner|desktop|tower|imac|workstation)/i.test(cleanName)) return 'pc';
    return 'laptop';
  },

  setPairedDeviceType(deviceName, type) {
    if (!deviceName || !type) return;
    const cleanName = deviceName.trim();
    const lower = cleanName.toLowerCase();
    try {
      this.setPersistentItem('haushaltsbuch_sync_devtype_' + lower, type);
    } catch (e) {}

    const current = this.getPairedDevices();
    let updated = false;
    for (const d of current) {
      if (d.name.toLowerCase() === lower) {
        d.type = type;
        updated = true;
      }
    }
    if (updated) {
      try {
        this.setPersistentItem('haushaltsbuch_sync_paired_devices', JSON.stringify(current));
      } catch (e) {}
      this._persistPairingToDisk(current);
    }
  },

  cleanObsoleteTestDevices() {
    try {
      this.restorePersistentState();
      const raw = this.getPersistentItem('haushaltsbuch_sync_paired_devices');
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed) || parsed.length === 0) return;

      const myName = (this.getDeviceName() || '').trim().toLowerCase();

      const beforeLen = parsed.length;
      const filtered = parsed.filter(d => {
        if (!d || !d.name) return false;
        const nLower = d.name.trim().toLowerCase();
        if (nLower === myName) return false;
        return true;
      });

      if (filtered.length !== beforeLen) {
        this.setPersistentItem('haushaltsbuch_sync_paired_devices', JSON.stringify(filtered));
        if (filtered.length > 0) {
          this.setPersistentItem('haushaltsbuch_sync_connected_device', filtered[0].name);
          this.setPersistentItem('haushaltsbuch_sync_connected_code', filtered[0].code);
          this.setPersistentItem('haushaltsbuch_sync_connected_time', filtered[0].time || 'Heute');
        } else {
          this.removePersistentItem('haushaltsbuch_sync_connected_device');
          this.removePersistentItem('haushaltsbuch_sync_connected_code');
          this.removePersistentItem('haushaltsbuch_sync_connected_time');
        }
        this._persistPairingToDisk(filtered);
      }
    } catch (e) {}
  },

  getPairedDevices() {
    this.cleanObsoleteTestDevices();
    const myDev = (this.getPersistentItem('haushaltsbuch_sync_devicename') || '').trim().toLowerCase();
    const removed = this.getRemovedDevices();
    const isAndroid = typeof window !== 'undefined' && (
      !!window.__IS_ANDROID__ || 
      (typeof Capacitor !== 'undefined' && Capacitor.isNativePlatform && Capacitor.isNativePlatform()) || 
      (typeof navigator !== 'undefined' && /Android|iPhone|iPad|iPod/i.test(navigator.userAgent))
    );

    const map = new Map();
    const addEntry = (name, code, time, type = null) => {
      if (!name || typeof name !== 'string') return;
      const cleanName = name.trim();
      if (!cleanName) return;
      const lower = cleanName.toLowerCase();
      if (myDev && lower === myDev) return;
      if (!isAndroid && (lower === 'computer' || lower === 'pc')) return;
      if (removed.includes(lower)) return;

      const cleanCode = (code && typeof code === 'string') ? code.trim().toUpperCase() : '';
      const cleanTime = (time && typeof time === 'string') ? time.trim() : 'Heute';
      const effectiveType = type || (this.getDeviceType ? this.getDeviceType(cleanName) : (this.isPhoneDevice(cleanName) ? 'phone' : 'laptop'));

      if (!map.has(lower)) {
        map.set(lower, { name: cleanName, code: cleanCode, time: cleanTime, type: effectiveType });
      } else {
        const existing = map.get(lower);
        if (cleanCode && !existing.code) existing.code = cleanCode;
        if (cleanTime && cleanTime !== 'Heute') existing.time = cleanTime;
        if (effectiveType && !existing.type) existing.type = effectiveType;
      }
    };

    try {
      const raw = this.getPersistentItem('haushaltsbuch_sync_paired_devices');
      if (raw !== null) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          parsed.forEach(d => {
            if (d && d.name) addEntry(d.name, d.code, d.time, d.type);
          });
        }
        return Array.from(map.values()).filter(d => !!d.code);
      }
    } catch (e) {}

    const legacyDev = this.getPersistentItem('haushaltsbuch_sync_connected_device');
    const legacyCode = this.getPersistentItem('haushaltsbuch_sync_connected_code');
    const legacyTime = this.getPersistentItem('haushaltsbuch_sync_connected_time');
    if (legacyDev) {
      addEntry(legacyDev, legacyCode || this.getPairingCode() || '', legacyTime);
    }

    if (typeof window !== 'undefined' && window.__PAIRED_DEVICE__) {
      if (Array.isArray(window.__PAIRED_DEVICE__.devices)) {
        window.__PAIRED_DEVICE__.devices.forEach(d => {
          if (d && d.name) addEntry(d.name, d.code, d.time, d.type);
        });
      }
      if (window.__PAIRED_DEVICE__.device) {
        addEntry(window.__PAIRED_DEVICE__.device, window.__PAIRED_DEVICE__.code, window.__PAIRED_DEVICE__.time, window.__PAIRED_DEVICE__.type);
      }
    }

    const result = Array.from(map.values()).filter(d => !!d.code);
    return result;
  },

  savePairedDevice(deviceName, pairingCode, timeStr = null, isExplicitUserAction = false, deviceType = null) {
    if (!deviceName || typeof deviceName !== 'string') return;
    const cleanName = deviceName.trim();
    if (!cleanName) return;

    const myDev = this.getDeviceName();
    if (cleanName.toLowerCase() === myDev.toLowerCase()) return;

    const isAndroid = typeof window !== 'undefined' && (
      !!window.__IS_ANDROID__ || 
      (typeof Capacitor !== 'undefined' && Capacitor.isNativePlatform && Capacitor.isNativePlatform()) || 
      (typeof navigator !== 'undefined' && /Android|iPhone|iPad|iPod/i.test(navigator.userAgent))
    );
    if (!isAndroid && (cleanName.toLowerCase() === 'computer' || cleanName.toLowerCase() === 'pc')) return;

    if (isExplicitUserAction) {
      this.unmarkDeviceRemoved(cleanName);
    } else if (this.getRemovedDevices().includes(cleanName.toLowerCase())) {
      return;
    }

    const cleanCode = (pairingCode || this.getActivePairingCode() || this.getPairingCode() || '').trim().toUpperCase();
    if (!cleanCode) return;

    const nowStr = timeStr || (new Date().toLocaleDateString('de-DE') + ' um ' + new Date().toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' }));
    const finalType = deviceType || (this.getDeviceType ? this.getDeviceType(cleanName) : (this.isPhoneDevice(cleanName) ? 'phone' : 'laptop'));

    const current = this.getPairedDevices();
    const filtered = current.filter(d => d.name.toLowerCase() !== cleanName.toLowerCase());
    const updatedEntry = { name: cleanName, code: cleanCode, time: nowStr, type: finalType };
    const newList = [updatedEntry, ...filtered];

    try {
      this.setPersistentItem('haushaltsbuch_sync_paired_devices', JSON.stringify(newList));
      this.setPersistentItem('haushaltsbuch_sync_connected', 'true');
      this.setPersistentItem('haushaltsbuch_sync_connected_device', cleanName);
      this.setPersistentItem('haushaltsbuch_sync_connected_code', cleanCode);
      this.setPersistentItem('haushaltsbuch_sync_connected_time', nowStr);
      // SICHERHEIT: Der eigene Kopplungscode (haushaltsbuch_sync_code) bleibt IMMER der private,
      // einzigartige Schlüssel dieses Geräts und darf NIEMALS durch den Code eines Partnergeräts überschrieben werden!
    } catch (e) {}

    this._persistPairingToDisk(newList);
  },

  removePairedDevice(deviceName) {
    if (!deviceName) return;
    const lower = String(deviceName).trim().toLowerCase();
    this.markDeviceRemoved(deviceName);

    const remaining = this.getPairedDevices().filter(d => d.name.toLowerCase() !== lower);
    try {
      if (remaining.length > 0) {
        this.setPersistentItem('haushaltsbuch_sync_paired_devices', JSON.stringify(remaining));
        this.setPersistentItem('haushaltsbuch_sync_connected', 'true');
        this.setPersistentItem('haushaltsbuch_sync_connected_device', remaining[0].name);
        this.setPersistentItem('haushaltsbuch_sync_connected_code', remaining[0].code);
        this.setPersistentItem('haushaltsbuch_sync_connected_time', remaining[0].time || 'Heute');
        this._persistPairingToDisk(remaining);
      } else {
        this.setPersistentItem('haushaltsbuch_sync_paired_devices', '[]');
        this.removePersistentItem('haushaltsbuch_sync_connected');
        this.removePersistentItem('haushaltsbuch_sync_connected_device');
        this.removePersistentItem('haushaltsbuch_sync_connected_code');
        this.removePersistentItem('haushaltsbuch_sync_connected_time');
        this._persistPairingToDisk([]);
      }
    } catch (e) {}
  },

  _persistPairingToDisk(pairedList) {
    try {
      const primary = (pairedList && pairedList.length > 0) ? pairedList[0] : null;
      const syncAccount = this.getSyncAccount();
      const deviceId = this.getDeviceId();
      const accountDevices = this.getKnownAccountDevices();
      const payloadObj = {};

      if (primary) {
        payloadObj.device = primary.name;
        payloadObj.code = primary.code;
        payloadObj.time = primary.time;
        payloadObj.devices = pairedList;
      }
      if (deviceId) payloadObj.deviceId = deviceId;
      if (syncAccount) payloadObj.syncAccount = syncAccount;
      if (accountDevices && accountDevices.length > 0) payloadObj.accountDevices = accountDevices;

      if (typeof window !== 'undefined') {
        window.__PAIRED_DEVICE__ = (primary || syncAccount) ? payloadObj : null;
      }

      if (typeof fetch === 'function' && typeof window !== 'undefined') {
        const port = window.__LOCAL_PORT__ || 48123;
        const headers = (typeof getVaultApiHeaders === 'function') ? getVaultApiHeaders({ 'Content-Type': 'application/json' }) : { 'Content-Type': 'application/json' };
        fetch(`http://127.0.0.1:${port}/api/save_pairing`, {
          method: 'POST',
          headers: headers,
          body: JSON.stringify(payloadObj)
        }).catch(() => {});
      }
    } catch (e) {}
  },

  getExportablePeers(activeCode = null) {
      const myName = this.getDeviceName();
      const myCode = (activeCode || this.getActivePairingCode() || this.getPairingCode() || "").trim().toUpperCase();
      const nowStr = new Date().toLocaleDateString("de-DE") + " um " + new Date().toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" });
      const removed = this.getRemovedDevices().map(r => r.toLowerCase());
      const list = this.getPairedDevices()
        .filter(d => d.name && !removed.includes(d.name.trim().toLowerCase()))
        .map(d => ({
          name: d.name,
          code: d.code || myCode,
          time: d.time || nowStr,
          type: d.type || (this.getDeviceType ? this.getDeviceType(d.name) : (this.isPhoneDevice(d.name) ? 'phone' : 'laptop'))
        }));
      if (myName && myCode && !removed.includes(myName.trim().toLowerCase())) {
        list.unshift({
          name: myName,
          code: myCode,
          time: nowStr,
          type: this.getDeviceType ? this.getDeviceType(myName) : 'pc'
        });
      }
      return list;
    },

  registerIncomingPeerAndGroup(senderName, usedCode, packetPeers = [], timeStr = null) {
      const myName = (this.getDeviceName() || "").trim().toLowerCase();
      const removed = this.getRemovedDevices().map(r => r.toLowerCase());
  
      // 1. Direkten Absender registrieren
      if (senderName) {
        const cleanSender = String(senderName).trim();
        const cleanCode = (usedCode || "").trim().toUpperCase();
        if (cleanSender && cleanSender.toLowerCase() !== myName && !removed.includes(cleanSender.toLowerCase()) && cleanCode) {
          const senderType = (packetPeers && packetPeers.find(p => p.name && p.name.toLowerCase() === cleanSender.toLowerCase()))?.type;
          this.savePairedDevice(cleanSender, cleanCode, timeStr, false, senderType);
        }
      }
  
      // 2. Transitive Gruppen-Partner übernehmen (z. B. Laptop koppelt mit Handy -> Handy kennt bereits PC -> Laptop koppelt automatisch auch mit PC!)
      if (Array.isArray(packetPeers) && packetPeers.length > 0) {
        for (const p of packetPeers) {
          if (!p || !p.name) continue;
          const pName = String(p.name).trim();
          const pCode = (p.code || usedCode || "").trim().toUpperCase();
          if (pName && pName.toLowerCase() !== myName && !removed.includes(pName.toLowerCase()) && pCode) {
            this.savePairedDevice(pName, pCode, p.time || timeStr, false, p.type);
          }
        }
      }
    },

  // Sicherstellen, dass dieses Gerät einen eigenen, einzigartigen Code besitzt (nicht geclont vom Partner)
  ensureUniqueDeviceCode() {
    try {
      let myCode = (this.getPersistentItem('haushaltsbuch_sync_code') || '').trim();
      if (!myCode) {
        this.generateNewPairingCode();
      }
    } catch(e) {}
  },

  // Echten Gerätenamen der Hardware / des Betriebssystems ermitteln
    detectRealDeviceName() {
      try {
        if (typeof window !== "undefined") {
          // 0. Gespeicherte Vault-Einstellung falls vorhanden
          if (typeof appState !== "undefined" && appState && appState.userSettings && appState.userSettings.deviceName) {
            const ud = appState.userSettings.deviceName.trim();
            if (ud && !/^(PC|Computer|Handy)$/i.test(ud)) return ud;
          }

          // 1. Hostname vom Windows C# Server
          if (window.__MACHINE_NAME__ && typeof window.__MACHINE_NAME__ === "string") {
            let m = window.__MACHINE_NAME__.trim();
            if (/^LAURIN[-_]?PC$/i.test(m) || /^PC[-_]?LAURIN$/i.test(m) || m.toLowerCase() === 'laurin') {
              return "PC von Laurin";
            }
            if (m && m !== "PC" && m !== "Computer") return m;
          }

          // 2. Android Java Bridge (Gerätename aus Systemeinstellungen oder Modell)
          if (window.AndroidBiometrics && typeof window.AndroidBiometrics.getDeviceName === "function") {
            try {
              const aName = window.AndroidBiometrics.getDeviceName();
              if (aName && typeof aName === "string" && aName.trim()) {
                return aName.trim();
              }
            } catch (e) {}
          }

          // 3. Wenn auf Desktop/PC: Aus gekoppelten Geräten ableiten (z. B. "a55 von laurin" -> "PC von Laurin")
          const isAndroid = typeof window !== "undefined" && (
            !!window.__IS_ANDROID__ || 
            (typeof Capacitor !== "undefined" && Capacitor.isNativePlatform && Capacitor.isNativePlatform()) || 
            (typeof navigator !== "undefined" && /Android|iPhone|iPad|iPod/i.test(navigator.userAgent))
          );
          if (!isAndroid) {
            try {
              const rawPeers = localStorage.getItem("haushaltsbuch_sync_paired_devices");
              if (rawPeers) {
                const peers = JSON.parse(rawPeers);
                if (Array.isArray(peers)) {
                  for (const p of peers) {
                    if (p && p.name) {
                      const match = p.name.match(/(?:von|\bde\b|\bof\b)\s+([A-Za-zäöüÄÖÜß]+)/i);
                      if (match && match[1]) {
                        const owner = match[1].charAt(0).toUpperCase() + match[1].slice(1);
                        return `PC von ${owner}`;
                      }
                    }
                  }
                }
              }
            } catch (e) {}
          }

          // 4. UserAgent Modell-Parsing Fallback
          if (typeof navigator !== "undefined" && navigator.userAgent) {
            const ua = navigator.userAgent;
            const androidMatch = ua.match(/;\s*([A-Za-z0-9_\-\s]+)\s+Build/i);
            if (androidMatch && androidMatch[1]) {
              const model = androidMatch[1].trim();
              if (model && !/^(wv|K)$/i.test(model)) {
                return model;
              }
            }
          }
        }
      } catch(e) {}
      return null;
    },
  
    // Gerätename ermitteln (bevorzugt den echten Namen des Geräts)
    getDeviceName() {
      let name = this.getPersistentItem("haushaltsbuch_sync_devicename");
      const realName = this.detectRealDeviceName();

      const isRandomOrGeneric = !name ||
        /^PC-[A-Z0-9]{4}$/i.test(name) ||
        /^Handy-[A-Z0-9]{4}$/i.test(name) ||
        /^(PC|Computer|Handy|Smartphone|Laptop)$/i.test((name || "").trim());

      if (realName && (isRandomOrGeneric || (realName.startsWith("PC von ") && /^PC-[A-Z0-9]{4}$/i.test(name)))) {
        name = realName;
        localStorage.setItem("haushaltsbuch_sync_devicename", name);
        return name;
      }

      if (name && !isRandomOrGeneric) {
        return name;
      }

      if (realName) {
        name = realName;
        localStorage.setItem("haushaltsbuch_sync_devicename", name);
        return name;
      }

      if (!name) {
        const isAndroid = typeof window !== "undefined" && (
          !!window.__IS_ANDROID__ ||
          (typeof Capacitor !== "undefined" && Capacitor.isNativePlatform && Capacitor.isNativePlatform()) ||
          (typeof navigator !== "undefined" && /Android|iPhone|iPad|iPod/i.test(navigator.userAgent))
        );
        const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
        let suffix = "";
        for (let i = 0; i < 4; i++) {
          suffix += chars.charAt(Math.floor(Math.random() * chars.length));
        }
        name = (isAndroid ? "Handy-" : "PC-") + suffix;
        localStorage.setItem("haushaltsbuch_sync_devicename", name);
      }
      return name;
    },

  setDeviceName(newName) {
    if (newName && newName.trim()) {
      this.setPersistentItem('haushaltsbuch_sync_devicename', newName.trim());
    }
  },

  // 2. KOPPLUNGSCODE GENERIEREN (z. B. 682-419)
  getPairingCode() {
    let code = this.getPersistentItem('haushaltsbuch_sync_code');
    if (!code) {
      code = this.generateNewPairingCode();
    }
    return code;
  },

  generateNewPairingCode() {
    const chars = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
    const buf = new Uint8Array(12);
    crypto.getRandomValues(buf);
    let raw = '';
    for (let i = 0; i < 12; i++) {
      raw += chars[buf[i] % chars.length];
    }
    const code = `${raw.substring(0, 4)}-${raw.substring(4, 8)}-${raw.substring(8, 12)}`;
    this.setPersistentItem('haushaltsbuch_sync_code', code);
    return code;
  },

  // 3. KRYPTOGRAPHISCHE PRIMITIVE (WEB CRYPTO API + GZIP + ZERO-KNOWLEDGE SYNC-KONTO)
  async sha256Hex(str) {
    const enc = new TextEncoder();
    const hash = await crypto.subtle.digest('SHA-256', enc.encode(str));
    return Array.from(new Uint8Array(hash)).map(b => b.toString(16).padStart(2, '0')).join('');
  },

  _bytesToHex(buf) {
    return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
  },

  _hexToBytes(hex) {
    if (!hex || typeof hex !== 'string') return new Uint8Array(0);
    const pairs = hex.match(/.{1,2}/g) || [];
    return new Uint8Array(pairs.map(byte => parseInt(byte, 16)));
  },

  async _compressBytes(bytes) {
    try {
      if (typeof CompressionStream === 'function' && typeof Response === 'function') {
        const cs = new CompressionStream('gzip');
        const writer = cs.writable.getWriter();
        writer.write(bytes);
        writer.close();
        const compressedBuf = await new Response(cs.readable).arrayBuffer();
        const compressed = new Uint8Array(compressedBuf);
        if (compressed.byteLength > 0 && compressed.byteLength < bytes.byteLength) {
          return { bytes: compressed, cmp: 'gzip' };
        }
      }
    } catch (e) {}
    return { bytes: bytes, cmp: 'none' };
  },

  async _decompressBytes(bytes, cmp) {
    if (cmp !== 'gzip') return bytes;
    if (typeof DecompressionStream !== 'function' || typeof Response !== 'function') {
      throw new Error('Gzip-Dekomprimierung wird von diesem Browser nicht unterstützt.');
    }
    const ds = new DecompressionStream('gzip');
    const writer = ds.writable.getWriter();
    writer.write(bytes);
    writer.close();
    const decompressedBuf = await new Response(ds.readable).arrayBuffer();
    return new Uint8Array(decompressedBuf);
  },

  async deriveAccountCredentials(username, password) {
    const displayUsername = String(username || '').trim();
    const normUser = displayUsername.toLowerCase();
    const rawPass = String(password || '');

    if (normUser.length < 3) {
      throw new Error('Bitte gib einen Benutzernamen mit mindestens 3 Zeichen ein.');
    }
    if (rawPass.length < 6) {
      throw new Error('Bitte gib ein Passwort mit mindestens 6 Zeichen ein.');
    }

    const enc = new TextEncoder();
    const combinedInput = enc.encode(normUser + '\u0000' + rawPass);
    const baseKey = await crypto.subtle.importKey(
      'raw',
      combinedInput,
      'PBKDF2',
      false,
      ['deriveBits']
    );

    const channelBits = await crypto.subtle.deriveBits(
      {
        name: 'PBKDF2',
        salt: enc.encode('finanzapp-sync-v3-channel::' + normUser),
        iterations: 150000,
        hash: 'SHA-256'
      },
      baseKey,
      256
    );
    const encBits = await crypto.subtle.deriveBits(
      {
        name: 'PBKDF2',
        salt: enc.encode('finanzapp-sync-v3-enc::' + normUser),
        iterations: 150000,
        hash: 'SHA-256'
      },
      baseKey,
      256
    );

    const channelId = (await this.sha256Hex(this._bytesToHex(channelBits))).substring(0, 32);
    const syncSecret = this._bytesToHex(encBits);
    const fingerprint = (channelId.substring(0, 4) + '-' + channelId.substring(4, 8)).toUpperCase();

    return {
      version: 3,
      username: normUser,
      displayUsername: displayUsername,
      channelId: channelId,
      syncSecret: syncSecret,
      fingerprint: fingerprint
    };
  },

  async deriveKey(pairingCode, saltBytes) {
    const cleanCode = (pairingCode || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
    const enc = new TextEncoder();
    const baseKey = await crypto.subtle.importKey(
      'raw',
      enc.encode(cleanCode),
      'PBKDF2',
      false,
      ['deriveKey']
    );
    return crypto.subtle.deriveKey(
      {
        name: 'PBKDF2',
        salt: saltBytes,
        iterations: 100000,
        hash: 'SHA-256'
      },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  },

  async encrypt(dataObj, pairingCode, options = {}) {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await this.deriveKey(pairingCode, salt);

    const enc = new TextEncoder();
    const rawBytes = enc.encode(JSON.stringify(dataObj));

    const useCompact = options.compact !== false;
    let payloadBytes = rawBytes;
    let cmp = 'none';
    if (useCompact) {
      const compRes = await this._compressBytes(rawBytes);
      payloadBytes = compRes.bytes;
      cmp = compRes.cmp;
    }

    const ciphertext = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: iv },
      key,
      payloadBytes
    );

    if (useCompact) {
      return {
        v: 3,
        enc: 'b64',
        cmp: cmp,
        salt: this.uint8ArrayToBase64(salt),
        iv: this.uint8ArrayToBase64(iv),
        ct: this.uint8ArrayToBase64(new Uint8Array(ciphertext))
      };
    }

    return {
      salt: this._bytesToHex(salt),
      iv: this._bytesToHex(iv),
      ct: this._bytesToHex(ciphertext)
    };
  },

  async decrypt(payload, pairingCode) {
    if (!payload || !payload.salt || !payload.iv || !payload.ct) {
      throw new Error('Ungültiges verschlüsseltes Paket');
    }
    const isB64 = payload.enc === 'b64';
    const salt = isB64 ? this.base64ToUint8Array(payload.salt) : this._hexToBytes(payload.salt);
    const iv = isB64 ? this.base64ToUint8Array(payload.iv) : this._hexToBytes(payload.iv);
    const ciphertext = isB64 ? this.base64ToUint8Array(payload.ct) : this._hexToBytes(payload.ct);

    const key = await this.deriveKey(pairingCode, salt);
    const decryptedBuf = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: iv },
      key,
      ciphertext
    );

    const plainBytes = await this._decompressBytes(new Uint8Array(decryptedBuf), payload.cmp || 'none');
    const dec = new TextDecoder();
    return this._stripDangerousKeys(JSON.parse(dec.decode(plainBytes)));
  },

  async decryptWithAnyKnownCode(payload, preferredCode = null) {
    const candidates = new Set();
    if (preferredCode) candidates.add(preferredCode.trim().toUpperCase());
    const acc = this.getSyncAccount();
    if (acc && acc.syncSecret) candidates.add(acc.syncSecret.trim().toUpperCase());
    const myCode = this.getPairingCode();
    if (myCode) candidates.add(myCode.trim().toUpperCase());
    this.getAllActivePairingCodes().forEach(c => candidates.add(c));

    for (const code of candidates) {
      try {
        const data = await this.decrypt(payload, code);
        if (data) return { decrypted: data, usedCode: code };
      } catch (e) {}
    }
    return null;
  },

  // 4. TOPIC FÜR GERÄT BERECHNEN (Zero-Knowledge: SHA-256 Hash)
  async getTopicForDevice(deviceName) {
    const clean = (deviceName || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
    const hash = await this.sha256Hex('finanz_sync_' + clean);
    return 'finanzapp/v2/' + hash.substring(0, 16);
  },

  // 4b. ASYNCHRONES E2E-POSTFACH TOPIC (Zero-Knowledge: SHA-256 aus Pairing-Code)
  async getMailboxTopic(pairingCode, deviceName = null) {
    const code = (pairingCode || this.getActivePairingCode() || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
    if (!code) return null;
    const hash = await this.sha256Hex('finanz_mailbox_' + code);
    const base = 'finanzapp/v2/mailbox/' + hash.substring(0, 24);
    if (deviceName) {
      const cleanDev = String(deviceName).replace(/[^a-zA-Z0-9_-]/g, '_');
      return `${base}/${cleanDev}`;
    }
    return base;
  },

  // 4c. SYNC-KONTO v3 TOPICS & MULTI-BROKER QUORUM ENGINE (OHNE DASS EIN ANDERES GERÄT AN SEIN MUSS!)
  getAccountBaseTopic(channelId) {
    if (!channelId) return null;
    return `finanzapp/v3/acc/${channelId}`;
  },

  _getNextRevision() {
    const cur = Number(this.getPersistentItem('haushaltsbuch_sync_revision') || 0);
    const next = cur + 1;
    this.setPersistentItem('haushaltsbuch_sync_revision', String(next));
    return next;
  },

  _getSeenSnapshotsMap() {
    try {
      const raw = this.getPersistentItem('haushaltsbuch_sync_v3_seen');
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') return parsed;
      }
    } catch (e) {}
    return {};
  },

  _markSnapshotSeen(senderId, timestamp, stateHash) {
    if (!senderId) return;
    const map = this._getSeenSnapshotsMap();
    map[senderId] = { ts: Number(timestamp || Date.now()), hash: String(stateHash || '') };
    this.setPersistentItem('haushaltsbuch_sync_v3_seen', JSON.stringify(map));
  },

  _isVaultCurrentlyUnlocked() {
    return typeof cryptoKey !== 'undefined' && cryptoKey !== null && typeof appState !== 'undefined' && appState !== null;
  },

  _hasLocalVaultData() {
    try {
      const storedEnc = (typeof localStorage !== 'undefined' && (localStorage.getItem('barrierefreie_finanzen_enc_v1') || localStorage.getItem('haushaltsbuch_vault_data'))) ||
                        (typeof window !== 'undefined' && window.__DISK_VAULT__ && window.__DISK_VAULT__.vault);
      const storedSalt = (typeof localStorage !== 'undefined' && (localStorage.getItem('barrierefreie_finanzen_salt_v1') || localStorage.getItem('haushaltsbuch_vault_salt'))) ||
                         (typeof window !== 'undefined' && window.__DISK_VAULT__ && window.__DISK_VAULT__.salt);
      return !!(storedEnc && storedSalt);
    } catch (e) {
      return false;
    }
  },

  // Kanonischer Hash der echten Finanzdaten (ohne gerätelokalen Namen / Unlock-Audit -> verhindert Ping-Pong zwischen PC & Handy!)
  async _computeCanonicalStateHash(vaultOrAppState) {
    if (!vaultOrAppState) return '';
    const src = vaultOrAppState.appState || vaultOrAppState;
    try {
      const copy = JSON.parse(JSON.stringify(src));
      if (copy && typeof copy === 'object') {
        delete copy.securityAudit;
        if (copy.userSettings && typeof copy.userSettings === 'object') {
          delete copy.userSettings.deviceName;
        }
      }
      return await this.sha256Hex(JSON.stringify(copy));
    } catch (e) {
      return await this.sha256Hex(JSON.stringify(src));
    }
  },

  _getActiveBrokersForCall() {
    const now = Date.now();
    const healthy = this.BROKERS.filter(u => !this._brokerCooldownUntil[u] || this._brokerCooldownUntil[u] <= now);
    return healthy.length > 0 ? healthy : this.BROKERS.slice();
  },

  _markBrokerHealth(url, ok) {
    if (!url) return;
    if (ok) {
      delete this._brokerCooldownUntil[url];
    } else {
      // Toten/blockierten Broker kurz abkühlen (45s), damit jeder Push/Pull nicht 4,5s blockiert
      this._brokerCooldownUntil[url] = Date.now() + 45000;
    }
  },

  // Führt parallele Broker-Tasks aus: sobald mind. 1 Broker erfolgreich war, warten wir höchstens graceMs auf langsame/tote Broker
  _runBrokerTasksWithFastQuorum(taskPromises, graceMs = 1600) {
    if (!taskPromises || taskPromises.length === 0) return Promise.resolve([]);
    return new Promise((resolve) => {
      const results = new Array(taskPromises.length).fill(null);
      let completedCount = 0;
      let anySuccess = false;
      let settled = false;
      let graceTimer = null;

      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(graceTimer);
        resolve(results.map((r, i) => r || { url: this.BROKERS[i] || 'server', ok: false, error: 'timeout' }));
      };

      taskPromises.forEach((p, idx) => {
        Promise.resolve(p).then((res) => {
          results[idx] = res;
          completedCount++;
          if (res && res.ok) {
            if (!anySuccess) {
              anySuccess = true;
              if (completedCount < taskPromises.length) {
                graceTimer = setTimeout(finish, graceMs);
              }
            }
          }
          if (completedCount === taskPromises.length) {
            finish();
          }
        }).catch((err) => {
          results[idx] = { url: this.BROKERS[idx] || 'server', ok: false, error: err && err.message ? err.message : 'error' };
          completedCount++;
          if (completedCount === taskPromises.length) {
            finish();
          }
        });
      });
    });
  },

  async _publishPayloadWithChunking(client, baseTopic, slotTopic, payloadStr) {
    if (payloadStr.length <= this.CHUNK_THRESHOLD) {
      await client.publishQoS1(slotTopic, payloadStr, true, 7500);
      return;
    }
    const fullHash = await this.sha256Hex(payloadStr);
    const chunkId = fullHash.substring(0, 16);
    const totalChunks = Math.ceil(payloadStr.length / this.CHUNK_SIZE);
    for (let i = 0; i < totalChunks; i++) {
      const slice = payloadStr.substring(i * this.CHUNK_SIZE, (i + 1) * this.CHUNK_SIZE);
      await client.publishQoS1(`${baseTopic}/chunks/${chunkId}/${i}`, slice, true, 7500);
    }
    const manifest = JSON.stringify({
      chunked: true,
      version: 3,
      chunkId: chunkId,
      totalChunks: totalChunks,
      sha256: fullHash,
      ts: Date.now()
    });
    await client.publishQoS1(slotTopic, manifest, true, 7500);
  },

  async _pushToSingleBroker(url, baseTopic, deviceId, snapshotStr, metaStr, notifyStr) {
    const client = new MiniMqttClient([url]);
    try {
      await client.connectDirect(url, 'acc_pub_' + deviceId.slice(-6) + '_' + Math.random().toString(36).substring(2, 6), 4500);
      await this._publishPayloadWithChunking(client, baseTopic, `${baseTopic}/dev/${deviceId}`, snapshotStr);
      await this._publishPayloadWithChunking(client, baseTopic, `${baseTopic}/latest`, snapshotStr);
      await client.publishQoS1(`${baseTopic}/meta/${deviceId}`, metaStr, true, 5000);
      if (notifyStr) {
        try { client.publish(`${baseTopic}/notify`, notifyStr, false); } catch (e) {}
      }
      return { url, ok: true };
    } finally {
      setTimeout(() => { try { client.close(); } catch (e) {} }, 250);
    }
  },

  async _pullFromSingleBroker(url, baseTopic, deviceId) {
    const client = new MiniMqttClient([url]);
    const rawByTopic = new Map();
    let lastMsgTime = Date.now();
    try {
      await client.connectDirect(url, 'acc_sub_' + deviceId.slice(-6) + '_' + Math.random().toString(36).substring(2, 6), 4500);
      await client.subscribeAsync(`${baseTopic}/#`, (topic, payload) => {
        if (payload && typeof payload === 'string' && payload.length > 0) {
          rawByTopic.set(topic, payload);
          lastMsgTime = Date.now();
        }
      }, 4000);

      // Warte auf alle Retained-Nachrichten (adaptiv: mind. 650ms, verlängert solange Pakete/Chunks eintreffen, max. 2600ms)
      const startWait = Date.now();
      await new Promise((resolve) => {
        const check = () => {
          const elapsed = Date.now() - startWait;
          const idle = Date.now() - lastMsgTime;
          if ((elapsed >= 650 && idle >= 380) || elapsed >= 2600) {
            resolve();
          } else {
            setTimeout(check, 120);
          }
        };
        setTimeout(check, 220);
      });

      return { url, ok: true, rawByTopic };
    } finally {
      try { client.close(); } catch (e) {}
    }
  },

  async _reassemblePayloadMap(brokerResults, baseTopic) {
    const chunkStore = new Map(); // chunkId -> Map(idx -> string)
    const slotEntries = []; // { brokerUrl, topic, raw }

    for (const res of brokerResults) {
      if (!res || !res.ok || !res.rawByTopic) continue;
      for (const [topic, raw] of res.rawByTopic.entries()) {
        const chunkPrefix = `${baseTopic}/chunks/`;
        if (topic.startsWith(chunkPrefix)) {
          const rest = topic.slice(chunkPrefix.length);
          const parts = rest.split('/');
          if (parts.length === 2) {
            const cid = parts[0];
            const idx = parseInt(parts[1], 10);
            if (!isNaN(idx) && idx >= 0) {
              if (!chunkStore.has(cid)) chunkStore.set(cid, new Map());
              chunkStore.get(cid).set(idx, raw);
            }
          }
        } else if (!topic.endsWith('/notify')) {
          slotEntries.push({ brokerUrl: res.url, topic, raw });
        }
      }
    }

    const resolved = [];
    for (const entry of slotEntries) {
      try {
        const parsed = JSON.parse(entry.raw);
        if (parsed && parsed.chunked && parsed.chunkId && parsed.totalChunks > 0) {
          const chunksMap = chunkStore.get(parsed.chunkId);
          if (!chunksMap || chunksMap.size < parsed.totalChunks) continue;
          let fullStr = '';
          let complete = true;
          for (let i = 0; i < parsed.totalChunks; i++) {
            if (!chunksMap.has(i)) { complete = false; break; }
            fullStr += chunksMap.get(i);
          }
          if (!complete) continue;
          if (parsed.sha256) {
            const verifyHash = await this.sha256Hex(fullStr);
            if (verifyHash !== parsed.sha256) continue;
          }
          const innerObj = JSON.parse(fullStr);
          resolved.push({ brokerUrl: entry.brokerUrl, topic: entry.topic, payload: innerObj });
        } else if (parsed && parsed.ct && parsed.iv && parsed.salt) {
          resolved.push({ brokerUrl: entry.brokerUrl, topic: entry.topic, payload: parsed });
        }
      } catch (e) {}
    }
    return resolved;
  },

  async _pushToCustomServer(account, snapshotStr) {
    const customUrl = (account && account.customServerUrl) ? account.customServerUrl : 'https://lauju.185-133-50-189.sslip.io/finanz-sync';
    if (!account || !customUrl || typeof fetch !== 'function') return null;
    try {
      const base = customUrl.replace(/\/+$/, '');
      const url = `${base}/${account.channelId}.json`;
      const resp = await fetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: snapshotStr
      });
      return { url, ok: resp.ok };
    } catch (e) {
      return { url: customUrl, ok: false };
    }
  },

  async _pullFromCustomServer(account, baseTopic) {
    const customUrl = (account && account.customServerUrl) ? account.customServerUrl : 'https://lauju.185-133-50-189.sslip.io/finanz-sync';
    if (!account || !customUrl || typeof fetch !== 'function') return null;
    try {
      const base = customUrl.replace(/\/+$/, '');
      const url = `${base}/${account.channelId}.json`;
      const resp = await fetch(url, { method: 'GET', cache: 'no-store' });
      if (!resp.ok) return { url, ok: false, rawByTopic: new Map() };
      const text = await resp.text();
      const map = new Map();
      if (text && text.trim()) map.set(`${baseTopic}/latest`, text.trim());
      return { url, ok: true, rawByTopic: map };
    } catch (e) {
      return { url: customUrl, ok: false, rawByTopic: new Map() };
    }
  },

  async pushAccountState(onStatusUpdate = null, options = {}) {
    const account = this.getSyncAccount();
    if (!account) {
      if (onStatusUpdate) onStatusUpdate('error', '⚠️ Noch kein Sync-Konto angemeldet.');
      return { ok: false, confirmedBrokers: 0 };
    }
    if (!this._isVaultCurrentlyUnlocked()) {
      this.setPersistentItem('haushaltsbuch_sync_dirty', 'true');
      return { ok: false, reason: 'locked', confirmedBrokers: 0 };
    }

    const forceOverwrite = Boolean(options.forceOverwrite);
    const silent = Boolean(options.silent);
    const myDeviceId = this.getDeviceId();
    const myDeviceName = this.getDeviceName();
    const myDeviceType = this.getDeviceType(myDeviceName);
    const baseTopic = this.getAccountBaseTopic(account.channelId);

    if (this.isPostingMailbox && !options.bypassLock) {
      this._pendingPushAfterBusy = true;
      this._pendingPushForceOverwrite = this._pendingPushForceOverwrite || forceOverwrite;
      this.setPersistentItem('haushaltsbuch_sync_dirty', 'true');
      return { ok: false, reason: 'busy', queued: true, confirmedBrokers: 0 };
    }
    this.isPostingMailbox = true;
    let pushedSuccessfully = false;

    try {
      if (!silent && onStatusUpdate) {
        onStatusUpdate('syncing', forceOverwrite
          ? '📤 Verschlüssele & hinterlege Master-Stand auf allen Sync-Servern...'
          : '☁️ Verschlüssele & lade neuesten Stand auf Sync-Server hoch...');
      }

      const vaultData = await this.exportCurrentVaultData();
      const stateHash = await this._computeCanonicalStateHash(vaultData);
      const revision = this._getNextRevision();
      const nowTs = Date.now();

      const snapshotEnvelope = {
        type: 'ACCOUNT_SNAPSHOT',
        version: 3,
        mode: forceOverwrite ? 'FORCE_OVERWRITE' : 'MERGE',
        forceOverwrite: forceOverwrite,
        revision: revision,
        timestamp: nowTs,
        senderId: myDeviceId,
        sender: myDeviceName,
        deviceType: myDeviceType,
        stateHash: stateHash,
        vault: vaultData
      };

      const metaEnvelope = {
        type: 'ACCOUNT_DEVICE_META',
        version: 3,
        deviceId: myDeviceId,
        name: myDeviceName,
        deviceType: myDeviceType,
        lastSeen: nowTs
      };

      const notifyEnvelope = {
        type: 'ACCOUNT_NOTIFY',
        version: 3,
        senderId: myDeviceId,
        sender: myDeviceName,
        timestamp: nowTs,
        stateHash: stateHash
      };

      const encSnapshot = await this.encrypt(snapshotEnvelope, account.syncSecret, { compact: true });
      const encMeta = await this.encrypt(metaEnvelope, account.syncSecret, { compact: true });
      const encNotify = await this.encrypt(notifyEnvelope, account.syncSecret, { compact: true });

      const snapshotStr = JSON.stringify(encSnapshot);
      const metaStr = JSON.stringify(encMeta);
      const notifyStr = JSON.stringify(encNotify);

      // PRIMÄR: Privater Contabo-VPS E2EE-HTTPS-Server (kein altes MQTT-Geister-Rauschen mehr!)
      const customRes = await this._pushToCustomServer(account, snapshotStr);
      let results;
      if (customRes && customRes.ok) {
        results = [customRes];
      } else {
        const targetBrokers = this._getActiveBrokersForCall();
        const tasks = targetBrokers.map(url =>
          this._pushToSingleBroker(url, baseTopic, myDeviceId, snapshotStr, metaStr, notifyStr)
            .then(res => { this._markBrokerHealth(url, true); return res; })
            .catch(err => { this._markBrokerHealth(url, false); return { url, ok: false, error: err.message }; })
        );
        results = await this._runBrokerTasksWithFastQuorum(tasks, 1600);
      }
      const confirmed = results.filter(r => r && r.ok).length;
      const totalTargets = results.length;

      if (confirmed === 0) {
        this.setPersistentItem('haushaltsbuch_sync_dirty', 'true');
        this.lastServerStatus = `0/${totalTargets} Sync-Server erreichbar (Offline-Warteschlange aktiv)`;
        if (onStatusUpdate) {
          onStatusUpdate('error', '⚠️ Keine Internetverbindung zu den Sync-Servern. Deine Änderungen werden automatisch hochgeladen, sobald du wieder online bist.');
        }
        return { ok: false, confirmedBrokers: 0, totalTargets };
      }

      pushedSuccessfully = true;
      if (!this._pendingPushAfterBusy) {
        this.removePersistentItem('haushaltsbuch_sync_dirty');
      }
      this._markSnapshotSeen(myDeviceId, nowTs, stateHash);
      this.setPersistentItem('haushaltsbuch_sync_last_hash', stateHash);

      const timeStr = new Date(nowTs).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
      const fullTimeStr = new Date(nowTs).toLocaleDateString('de-DE') + ' um ' + timeStr;
      this.setPersistentItem('haushaltsbuch_sync_account_last_sync', fullTimeStr);
      this.setPersistentItem('haushaltsbuch_mailbox_last_sync', timeStr);
      this.setPersistentItem('haushaltsbuch_sync_connected_time', fullTimeStr);
      this.lastSyncTime = new Date(nowTs);
      this.lastServerStatus = `${confirmed}/${totalTargets} Sync-Server bestätigt (${timeStr})`;

      if (typeof updateSyncConnectedUI === 'function') updateSyncConnectedUI();

      const msg = forceOverwrite
        ? `✅ Master-Stand verschlüsselt hinterlegt (${confirmed}/${totalTargets} Server, ${timeStr}). Andere Geräte übernehmen 1:1 beim nächsten Start!`
        : `✅ Neueste Daten sicher im Sync-Konto gespeichert (${confirmed}/${totalTargets} Server, ${timeStr}).`;
      if (!silent && onStatusUpdate) onStatusUpdate('success', msg);
      if (!silent && typeof announceNVDA === 'function') announceNVDA(msg, true);

      return { ok: true, confirmedBrokers: confirmed, totalTargets, stateHash, timestamp: nowTs };
    } catch (err) {
      this.setPersistentItem('haushaltsbuch_sync_dirty', 'true');
      console.warn('[SyncEngine] pushAccountState error:', err);
      if (!silent && onStatusUpdate) onStatusUpdate('error', '⚠️ Sync-Upload fehlgeschlagen: ' + err.message);
      return { ok: false, error: err.message, confirmedBrokers: 0 };
    } finally {
      this.isPostingMailbox = false;
      // Falls während des laufenden Uploads neue Änderungen gespeichert wurden -> sofort nachschieben, damit NICHTS verloren geht!
      if (this._pendingPushAfterBusy) {
        const nextForce = this._pendingPushForceOverwrite;
        this._pendingPushAfterBusy = false;
        this._pendingPushForceOverwrite = false;
        if (pushedSuccessfully && this._isVaultCurrentlyUnlocked()) {
          setTimeout(() => {
            this.pushAccountState(null, { silent: true, forceOverwrite: nextForce }).catch(() => {});
          }, 250);
        }
      }
    }
  },

  async pullAccountLatest(onStatusUpdate = null, options = {}) {
    const account = this.getSyncAccount();
    if (!account) {
      if (onStatusUpdate) onStatusUpdate('error', '⚠️ Noch kein Sync-Konto angemeldet.');
      return { ok: false, applied: 0, found: 0 };
    }
    if (this.isAccountSyncing && !options.bypassLock) {
      this._pendingPullAfterBusy = true;
      this._pendingPullForce = this._pendingPullForce || Boolean(options.forcePull);
      return { ok: false, reason: 'busy', queued: true, applied: 0, found: 0 };
    }
    this.isAccountSyncing = true;

    const silent = Boolean(options.silent);
    const forcePull = Boolean(options.forcePull);
    const isInitialLogin = Boolean(options.isInitialLogin);
    const myDeviceId = this.getDeviceId();
    const baseTopic = this.getAccountBaseTopic(account.channelId);

    try {
      if (!silent && onStatusUpdate) {
        onStatusUpdate('connecting', `☁️ Suche neuesten Stand für Konto „${account.displayUsername}“ auf allen Sync-Servern...`);
      }

      // PRIMÄR: Privater Contabo-VPS E2EE-HTTPS-Server (verhindert alte Geister-Snapshots von fremden MQTT-Brokern!)
      const customPull = await this._pullFromCustomServer(account, baseTopic);
      let brokerResults;
      if (customPull && customPull.ok && customPull.rawByTopic && customPull.rawByTopic.size > 0) {
        brokerResults = [customPull];
      } else {
        const targetBrokers = (isInitialLogin || forcePull) ? this.BROKERS.slice() : this._getActiveBrokersForCall();
        const tasks = targetBrokers.map(url =>
          this._pullFromSingleBroker(url, baseTopic, myDeviceId)
            .then(res => { this._markBrokerHealth(url, true); return res; })
            .catch(err => { this._markBrokerHealth(url, false); return { url, ok: false, error: err.message, rawByTopic: new Map() }; })
        );
        brokerResults = await this._runBrokerTasksWithFastQuorum(tasks, 1800);
      }
      const reachable = brokerResults.filter(r => r && r.ok);

      if (reachable.length === 0) {
        this.lastServerStatus = `0/${brokerResults.length} Sync-Server erreichbar (Offline)`;
        if (!silent && onStatusUpdate) {
          onStatusUpdate('error', '⚠️ Keine Sync-Server erreichbar. Bitte Internetverbindung prüfen.');
        }
        return { ok: false, applied: 0, found: 0, reachableBrokers: 0 };
      }

      const resolvedPayloads = await this._reassemblePayloadMap(reachable, baseTopic);
      const seenMap = this._getSeenSnapshotsMap();
      const snapshotsByKey = new Map();
      const brokerLatestHash = new Map();
      const brokersWithRetainedData = new Set();

      for (const item of resolvedPayloads) {
        try {
          const decrypted = await this.decrypt(item.payload, account.syncSecret);
          if (!decrypted || !decrypted.type) continue;

          if (decrypted.type === 'ACCOUNT_DEVICE_META') {
            brokersWithRetainedData.add(item.brokerUrl);
            this.recordAccountDevice({
              deviceId: decrypted.deviceId,
              name: decrypted.name,
              deviceType: decrypted.deviceType,
              lastSeen: decrypted.lastSeen
            });
          } else if (decrypted.type === 'ACCOUNT_SNAPSHOT' && decrypted.vault) {
            brokersWithRetainedData.add(item.brokerUrl);
            if (decrypted.senderId && decrypted.senderId !== myDeviceId) {
              this.recordAccountDevice({
                deviceId: decrypted.senderId,
                name: decrypted.sender,
                deviceType: decrypted.deviceType,
                lastSeen: decrypted.timestamp
              });
            }
            const snapCanonicalHash = await this._computeCanonicalStateHash(decrypted.vault);
            decrypted._canonicalHash = snapCanonicalHash;
            if (item.topic.endsWith('/latest') && snapCanonicalHash) {
              brokerLatestHash.set(item.brokerUrl, snapCanonicalHash);
            }
            const dedupKey = `${decrypted.senderId || decrypted.sender || 'unknown'}::${snapCanonicalHash || decrypted.stateHash || decrypted.timestamp}`;
            const prev = snapshotsByKey.get(dedupKey);
            if (!prev || (decrypted.timestamp || 0) > (prev.timestamp || 0)) {
              snapshotsByKey.set(dedupKey, decrypted);
            }
          }
        } catch (e) {
          // Anderes Passwort oder unlesbares Paket -> sicher ignorieren
        }
      }

      const allSnapshots = Array.from(snapshotsByKey.values())
        .sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0) || (a.revision || 0) - (b.revision || 0));

      const hasLocalVault = this._hasLocalVaultData();
      const localUnlocked = this._isVaultCurrentlyUnlocked();
      const localHashBefore = localUnlocked
        ? await this._computeCanonicalStateHash(await this.exportCurrentVaultData())
        : null;

      // Welche Snapshots müssen angewendet werden?
      const toApply = allSnapshots.filter(snap => {
        const sid = snap.senderId || snap.sender || 'unknown';
        // Eigene Snapshots nur übernehmen, wenn dieses Gerät komplett neu/leer ist!
        if (sid === myDeviceId && hasLocalVault) {
          return false;
        }
        const effectiveHash = snap._canonicalHash || snap.stateHash || '';
        // Bereits identischer Datenstand auf entsperrtem Gerät -> kein redundanter Import / Ping-Pong!
        if (localUnlocked && localHashBefore && effectiveHash && effectiveHash === localHashBefore && !(snap.forceOverwrite || snap.mode === 'FORCE_OVERWRITE')) {
          this._markSnapshotSeen(sid, snap.timestamp, effectiveHash);
          return false;
        }
        if (isInitialLogin || forcePull || !hasLocalVault) {
          return true;
        }
        const seen = seenMap[sid];
        if (!seen) return true;
        if (effectiveHash && seen.hash && effectiveHash === seen.hash) return false;
        if (snap.timestamp && seen.ts && snap.timestamp <= seen.ts) return false;
        return true;
      });

      let appliedCount = 0;
      let pendingCount = 0;
      let lastSenderName = '';
      let appliedForceOverwrite = false;

      if (toApply.length > 0) {
        // Prüfen ob ein Force-Overwrite-Snapshot dabei ist
        let latestForceIdx = -1;
        for (let i = 0; i < toApply.length; i++) {
          if (toApply[i].forceOverwrite || toApply[i].mode === 'FORCE_OVERWRITE') {
            latestForceIdx = i;
          }
        }

        const orderedToApply = latestForceIdx >= 0 ? toApply.slice(latestForceIdx) : toApply;

        for (let i = 0; i < orderedToApply.length; i++) {
          const snap = orderedToApply[i];
          let isForce = Boolean(i === 0 && (snap.forceOverwrite || snap.mode === 'FORCE_OVERWRITE'));
          // SCHUTZ GEGEN ALTE FORCE-OVERWRITE-SNAPSHOTS (z.B. Handy überschreibt neueren PC!):
          if (isForce && this._isVaultCurrentlyUnlocked() && typeof appState !== 'undefined' && appState) {
            const localMaxTs = this._getStateMaxTimestamp(appState);
            const snapIncoming = (snap.vault && snap.vault.appState) ? snap.vault.appState : snap.vault;
            const incomingMaxTs = Math.max(Number(snap.timestamp || 0), this._getStateMaxTimestamp(snapIncoming));
            if (localMaxTs > 0 && incomingMaxTs > 0 && localMaxTs > incomingMaxTs) {
              console.warn(`[SyncEngine] Blockiere älteren FORCE_OVERWRITE (incoming=${incomingMaxTs} < local=${localMaxTs}) -> schalte auf sicheren MERGE um!`);
              isForce = false;
              snap.forceOverwrite = false;
              if (snap.mode === 'FORCE_OVERWRITE') snap.mode = 'MERGE';
            }
          }
          const importRes = await this.importSyncedVaultData(snap.vault, silent ? null : onStatusUpdate, isForce);
          lastSenderName = snap.sender || 'Partnergerät';
          if (importRes && importRes.pending) {
            // WICHTIG: Niemals als „gesehen“ markieren, solange der Tresor gesperrt ist und der Stand nur in der Warteschlange liegt!
            pendingCount++;
          } else {
            this._markSnapshotSeen(snap.senderId || snap.sender || 'unknown', snap.timestamp, snap._canonicalHash || snap.stateHash);
            appliedCount++;
            if (isForce) appliedForceOverwrite = true;
          }
        }
      }

      const nowTs = Date.now();
      const timeStr = new Date(nowTs).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
      const fullTimeStr = new Date(nowTs).toLocaleDateString('de-DE') + ' um ' + timeStr;
      this.setPersistentItem('haushaltsbuch_sync_account_last_sync', fullTimeStr);
      this.setPersistentItem('haushaltsbuch_mailbox_last_sync', timeStr);
      this.lastSyncTime = new Date(nowTs);
      this.lastAutoPullAt = nowTs;
      this.lastServerStatus = `${reachable.length}/${brokerResults.length} Sync-Server online (${timeStr})`;

      // Self-Healing & Auto-Upload (OHNE Ping-Pong-Schleife!):
      // Nur hochladen, wenn:
      // 1. Echte ungesendete lokale Änderungen existieren (isDirty)
      // 2. Erst-Login auf Gerät mit lokalen Daten bei noch leerer Cloud
      // 3. Merge mit fremdem Snapshot hat einen NEUEN kombinierten Stand erzeugt, der vom Cloud-Latest abweicht
      // 4. Ein erreichbarer, retain-fähiger Broker hat unseren Stand verloren (Neustart!) und wir haben echte lokale Daten
      const isDirty = this.getPersistentItem('haushaltsbuch_sync_dirty') === 'true';
      let needHealPush = false;
      if (this._isVaultCurrentlyUnlocked() && pendingCount === 0) {
        const currentVault = await this.exportCurrentVaultData();
        const currentHash = await this._computeCanonicalStateHash(currentVault);
        const latestCloudHashes = Array.from(brokerLatestHash.values());
        const cloudAlreadyHasExactHash = latestCloudHashes.length > 0 && latestCloudHashes.every(h => h === currentHash);
        const retainedBrokersMissingCurrent = reachable.filter(r =>
          brokersWithRetainedData.has(r.url) && brokerLatestHash.get(r.url) !== currentHash
        ).length;
        const allReachableMissingCurrent = reachable.filter(r => brokerLatestHash.get(r.url) !== currentHash).length;

        if (isDirty) {
          needHealPush = true;
        } else if (allSnapshots.length === 0 && isInitialLogin) {
          needHealPush = true;
        } else if (appliedCount > 0 && !appliedForceOverwrite && !cloudAlreadyHasExactHash) {
          needHealPush = true;
        } else if (brokersWithRetainedData.size > 0 && retainedBrokersMissingCurrent > 0 && (isInitialLogin || appliedCount > 0)) {
          needHealPush = true;
        } else if (brokersWithRetainedData.size > 0 && brokersWithRetainedData.size < reachable.length && isInitialLogin && allReachableMissingCurrent > 0 && !cloudAlreadyHasExactHash) {
          needHealPush = true;
        }
      }

      if (needHealPush && !options.skipHealPush) {
        await this.pushAccountState(null, { silent: true, bypassLock: true });
      }

      if (typeof updateSyncConnectedUI === 'function') updateSyncConnectedUI();

      if (appliedCount > 0) {
        const msg = appliedForceOverwrite
          ? `✅ Neuesten Master-Stand von ${lastSenderName} geladen (Stand: ${timeStr})!`
          : `✅ Neueste Daten (${appliedCount} Aktualisierung${appliedCount > 1 ? 'en' : ''} von ${lastSenderName}) automatisch übernommen (${timeStr})!`;
        if (onStatusUpdate) onStatusUpdate('success', msg);
        if (typeof announceNVDA === 'function') announceNVDA(msg, true);
        if (typeof window !== 'undefined' && window.navigator && window.navigator.vibrate) {
          try { window.navigator.vibrate([40, 30, 50]); } catch (e) {}
        }
      } else if (pendingCount > 0) {
        const msg = `🔑 Neue Daten von ${lastSenderName} empfangen! Bitte entsperre deinen Tresor mit Fingerabdruck oder PIN, um sie sofort zu übernehmen.`;
        if (onStatusUpdate) onStatusUpdate('waiting_pin', msg);
        if (typeof announceNVDA === 'function') announceNVDA(msg, true);
      } else if (!silent) {
        const msg = allSnapshots.length === 0
          ? (localUnlocked
              ? `✅ Sync-Konto „${account.displayUsername}“ verbunden! Deine Daten wurden verschlüsselt hinterlegt (${reachable.length}/${brokerResults.length} Server).`
              : `✅ Sync-Konto „${account.displayUsername}“ verbunden. Noch keine Cloud-Daten vorhanden – entsperre deinen Tresor zum Hochladen.`)
          : `✅ Alles auf dem neuesten Stand! (${reachable.length}/${brokerResults.length} Server geprüft um ${timeStr})`;
        if (onStatusUpdate) onStatusUpdate('success', msg);
        if (typeof announceNVDA === 'function') announceNVDA(msg, true);
      }

      return { ok: true, applied: appliedCount, pending: pendingCount, found: allSnapshots.length, reachableBrokers: reachable.length };
    } catch (err) {
      console.warn('[SyncEngine] pullAccountLatest error:', err);
      if (!silent && onStatusUpdate) onStatusUpdate('error', '⚠️ Fehler beim Abrufen: ' + err.message);
      return { ok: false, applied: 0, pending: 0, found: 0, error: err.message };
    } finally {
      this.isAccountSyncing = false;
      // Falls während des Pulls eine neue Live-Benachrichtigung eintraf -> sofort nachziehen!
      if (this._pendingPullAfterBusy) {
        const nextForce = this._pendingPullForce;
        this._pendingPullAfterBusy = false;
        this._pendingPullForce = false;
        setTimeout(() => {
          this.pullAccountLatest(null, { silent: true, forcePull: nextForce }).catch(() => {});
        }, 250);
      }
    }
  },

  async loginSyncAccount(username, password, onStatusUpdate = null, options = {}) {
    if (onStatusUpdate) onStatusUpdate('connecting', '🔐 Berechne sicheren Zero-Knowledge-Schlüssel aus Benutzername & Passwort...');
    const creds = await this.deriveAccountCredentials(username, password);
    creds.customServerUrl = (options.customServerUrl || '').trim();
    const saved = this.saveSyncAccount(creds);

    // Bestehenden Konto-Listener neu starten
    this.stopAccountListener();

    // Sofort neuesten Stand aus der Cloud abrufen (funktioniert auch wenn alle anderen Geräte AUS sind!)
    const pullRes = await this.pullAccountLatest(onStatusUpdate, {
      isInitialLogin: true,
      forcePull: true,
      silent: false
    });

    // Live-Benachrichtigungen für Echtzeit-Sync bei gleichzeitig geöffneten Geräten starten
    this.startAccountListener();

    if (typeof updateSyncConnectedUI === 'function') updateSyncConnectedUI();
    return { account: saved, pullResult: pullRes };
  },

  logoutSyncAccount() {
    this.stopAccountListener();
    this.removePersistentItem('haushaltsbuch_sync_account');
    this.removePersistentItem('haushaltsbuch_sync_account_devices');
    this.removePersistentItem('haushaltsbuch_sync_v3_seen');
    this.removePersistentItem('haushaltsbuch_sync_dirty');
    this.removePersistentItem('haushaltsbuch_sync_last_hash');
    this.removePersistentItem('haushaltsbuch_sync_account_last_sync');
    this.lastServerStatus = '';
    if (typeof window !== 'undefined' && window.__PAIRED_DEVICE__) {
      delete window.__PAIRED_DEVICE__.syncAccount;
      delete window.__PAIRED_DEVICE__.accountDevices;
    }
    this._persistPairingToDisk(this.getPairedDevices());
    if (typeof updateSyncConnectedUI === 'function') updateSyncConnectedUI();
  },

  async syncAccountNow(onStatusUpdate = null, options = {}) {
    if (!this.hasSyncAccount()) return { ok: false, reason: 'no_account' };
    const silent = Boolean(options.silent);
    const pullRes = await this.pullAccountLatest(onStatusUpdate, {
      silent: silent,
      forcePull: Boolean(options.forcePull),
      skipHealPush: true
    });
    if (this._isVaultCurrentlyUnlocked()) {
      const pushRes = await this.pushAccountState(silent ? null : onStatusUpdate, {
        silent: silent,
        forceOverwrite: Boolean(options.forceOverwrite)
      });
      return { ok: Boolean(pullRes.ok || pushRes.ok), pullRes, pushRes };
    }
    return { ok: Boolean(pullRes.ok), pullRes };
  },

  _triggerDebouncedLivePull() {
    clearTimeout(this._livePullDebounceTimer);
    this._livePullDebounceTimer = setTimeout(() => {
      this.pullAccountLatest(null, { silent: true }).catch(() => {});
    }, 300);
  },

  ensureAccountListenerAlive() {
    if (!this.hasSyncAccount()) return;
    const aliveCount = (this.accountNotifyClients || []).filter(c => c && typeof c.isAlive === 'function' && c.isAlive()).length;
    if (aliveCount === 0) {
      this.stopAccountListener();
      this.startAccountListener();
    }
  },

  startAccountListener() {
    const account = this.getSyncAccount();
    if (!account) return;
    const aliveCount = (this.accountNotifyClients || []).filter(c => c && typeof c.isAlive === 'function' && c.isAlive()).length;
    if (aliveCount > 0) return;

    const baseTopic = this.getAccountBaseTopic(account.channelId);
    const myDeviceId = this.getDeviceId();
    this.stopAccountListener();

    // Verbinde Live-Listener zu bis zu 2 Brokern (HiveMQ primär + EMQX Backup) und abonniere /notify UND /latest!
    const liveUrls = this.BROKERS.slice(0, 2);
    this.accountNotifyClients = [];

    liveUrls.forEach((url, idx) => {
      try {
        const client = new MiniMqttClient([url]);
        this.accountNotifyClients.push(client);
        if (idx === 0) this.accountNotifyClient = client;

        client.connect('acc_live_' + myDeviceId.slice(-6) + '_' + idx + '_' + Math.random().toString(36).substring(2, 5), 4500)
          .then(() => {
            client.subscribe(`${baseTopic}/notify`, async (topic, msgStr) => {
              try {
                const payload = JSON.parse(msgStr);
                if (!payload || !payload.ct) return;
                const dec = await this.decrypt(payload, account.syncSecret);
                if (dec && dec.type === 'ACCOUNT_NOTIFY' && dec.senderId && dec.senderId !== myDeviceId) {
                  this._triggerDebouncedLivePull();
                }
              } catch (e) {}
            });
            // Direkter Fallback: Auch wenn /notify auf einem Broker verpasst wurde, meldet /latest (non-retained Live-Update) sofort neue Snapshots
            client.subscribe(`${baseTopic}/latest`, async (topic, msgStr, meta) => {
              if (meta && meta.retain) return; // Initial-Retain wird durch pullAccountLatest geholt
              try {
                const payload = JSON.parse(msgStr);
                if (!payload) return;
                if (payload.chunked) {
                  this._triggerDebouncedLivePull();
                  return;
                }
                if (!payload.ct) return;
                const dec = await this.decrypt(payload, account.syncSecret);
                if (dec && dec.type === 'ACCOUNT_SNAPSHOT' && dec.senderId && dec.senderId !== myDeviceId) {
                  this._triggerDebouncedLivePull();
                }
              } catch (e) {}
            });
          })
          .catch(() => {});
      } catch (e) {}
    });
  },

  stopAccountListener() {
    clearTimeout(this._livePullDebounceTimer);
    if (Array.isArray(this.accountNotifyClients)) {
      for (const c of this.accountNotifyClients) {
        try { if (c) c.close(); } catch (e) {}
      }
    }
    this.accountNotifyClients = [];
    if (this.accountNotifyClient) {
      try { this.accountNotifyClient.close(); } catch (e) {}
      this.accountNotifyClient = null;
    }
  },

  // 5. GERÄT / RECEIVER: AUF SYNCHRONISATION LAUSCHEN (HANDY, LAPTOP & PC)
  async startListening(onStatusUpdate) {
    this.ensureUniqueDeviceCode();
    this.isListening = true;
    this.processedMessageIds.clear();

    const myDevice = this.getDeviceName();
    const myCode = this.getPairingCode();
    const topicReq = await this.getTopicForDevice(myDevice);
    const topicResp = topicReq + '_resp';

    if (onStatusUpdate) onStatusUpdate('waiting', `🟢 Warte auf Signal (Gerät: ${myDevice})...`);

    try {
      if (this.mqttClient) {
        this.mqttClient.close();
      }

      this.mqttClient = new MiniMqttClient(this.BROKERS);
      await this.mqttClient.connect('dev_' + myDevice.replace(/[^a-zA-Z0-9]/g, '') + '_' + Math.random().toString(36).substring(2, 6));

      // 1. Live-Sync Kanal (akzeptiert eigenen Code sowie alle gekoppelten Gruppen-Codes)
      const onIncomingLiveSync = async (topic, msgStr) => {
        try {
          const payload = JSON.parse(msgStr);
          if (payload && payload.ct && payload.iv && payload.salt) {
            const res = await this.decryptWithAnyKnownCode(payload, myCode);
            if (res && res.decrypted && res.decrypted.type === 'SYNC_REQUEST') {
              const decrypted = res.decrypted;
              if (decrypted.sender && this.getRemovedDevices().includes(decrypted.sender.trim().toLowerCase())) {
                console.warn('[SyncEngine] Signal von entferntem Gerät ignoriert:', decrypted.sender);
                return;
              }
              const usedCode = res.usedCode || myCode;
              const msgId = decrypted.timestamp + '_' + decrypted.sender;
              if (this.processedMessageIds.has(msgId)) return;
              this.processedMessageIds.add(msgId);

              if (onStatusUpdate) onStatusUpdate('syncing', `⚡ Signal von ${decrypted.sender || 'Partnergerät'} empfangen! Sende Antwort...`);
              if (typeof announceNVDA === 'function') announceNVDA(`Signal von ${decrypted.sender || 'Partnergerät'} empfangen! Synchronisiere...`, true);

              await this.handleIncomingSyncRequest(decrypted, topicResp, usedCode, onStatusUpdate);
            }
          }
        } catch (e) {
          // Falscher Code oder nicht für dieses Gerät bestimmtes Paket
        }
      };

      this.mqttClient.subscribe(topicReq, onIncomingLiveSync);
      const allActiveSyncCodes = this.getAllActivePairingCodes();
      for (const scode of allActiveSyncCodes) {
        const scodeBox = await this.getMailboxTopic(scode);
        if (scodeBox) {
          this.mqttClient.subscribe(scodeBox + '/live_req', onIncomingLiveSync);
        }
      }
      // 2. Asynchrones E2E-Postfach für ALLE aktiven Codes abonnieren (empfängt auch Retained Messages von PC, Laptop & Handy!)
      await this._subscribeAllActiveMailboxes(this.mqttClient, onStatusUpdate);

      if (onStatusUpdate) onStatusUpdate('waiting', `🟢 Bereit für Synchronisation & Multi-Geräte-Postfach aktiv (Gerät: ${myDevice})`);
    } catch (err) {
      console.warn('[SyncEngine] startListening Verbindungsfehler:', err.message);
      if (onStatusUpdate) onStatusUpdate('error', '⚠️ Verbindung wird aufgebaut... (Offline-Modus aktiv)');
    }
  },

  async _subscribeAllActiveMailboxes(client, onStatusUpdate, onFoundCallback = null) {
    if (!client) return;
    const allCodes = this.getAllActivePairingCodes();
    for (const code of allCodes) {
      const boxTopic = await this.getMailboxTopic(code);
      if (!boxTopic) continue;
      const handleMailbox = async (topic, msgStr) => {
        try {
          const payload = JSON.parse(msgStr);
          if (payload && payload.ct && payload.iv && payload.salt) {
            const res = await this.decryptWithAnyKnownCode(payload, code);
            if (res && res.decrypted && res.decrypted.type === 'MAILBOX_UPDATE') {
              if (onFoundCallback) onFoundCallback(res.decrypted);
              await this.handleIncomingMailboxUpdate(res.decrypted, onStatusUpdate, res.usedCode || code);
            }
          }
        } catch (e) {}
      };
      client.subscribe(boxTopic, handleMailbox);
      client.subscribe(boxTopic + '/#', handleMailbox);
    }
  },

  stopListening() {
    this.isListening = false;
    if (this.mqttClient) {
      this.mqttClient.close();
      this.mqttClient = null;
    }
  },

  async handleIncomingSyncRequest(request, topicResp, myCode, onStatusUpdate) {
    try {
      const isForceOverwrite = Boolean(request.forceOverwrite || request.mode === 'FORCE_OVERWRITE');
      const nowStr = new Date().toLocaleDateString('de-DE') + ' um ' + new Date().toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });

      // Sender und dessen gekoppelte Geräte (z.B. PC + Laptop + Handy) sofort in den Sync-Verbund aufnehmen!
      this.registerIncomingPeerAndGroup(request.sender || 'Computer', myCode, request.peers || [], nowStr);

      if (isForceOverwrite) {
        // 1. Gerät wird KOMPLETT mit dem empfangenen Master-Stand überschrieben!
        if (request.vault) {
          await this.importSyncedVaultData(request.vault, onStatusUpdate, true);
        }

        // 2. Bestätigung ohne altes lokales Vault zurücksenden, aber mit vollständiger Peer-Liste!
        const responsePayload = {
          type: 'SYNC_RESPONSE',
          mode: 'FORCE_OVERWRITE',
          overwritten: true,
          timestamp: Date.now(),
          sender: this.getDeviceName(),
          peers: this.getExportablePeers(myCode)
        };
        const encrypted = await this.encrypt(responsePayload, myCode);
        if (this.mqttClient && this.mqttClient.connected) {
          const respStr = JSON.stringify(encrypted);
          this.mqttClient.publish(topicResp, respStr);
          const myBox = await this.getMailboxTopic(myCode);
          if (myBox) {
            this.mqttClient.publish(myBox + '/live_resp', respStr);
          }
        }

        this.lastSyncTime = new Date();
        if (typeof updateSyncConnectedUI === 'function') updateSyncConnectedUI();
        if (onStatusUpdate) {
          const timeStr = this.lastSyncTime.toLocaleTimeString('de-DE');
          onStatusUpdate('success', `🎉 Gerät wurde komplett mit Stand von ${request.sender || 'Computer'} überschrieben um ${timeStr}!`);
        }
        if (typeof announceNVDA === 'function') {
          announceNVDA('Gerät wurde komplett mit dem Stand des Partnergeräts überschrieben!', true);
        }
        if (window.navigator && window.navigator.vibrate) {
          try { window.navigator.vibrate([100, 50, 100]); } catch(e) {}
        }
        return;
      }

      // Normaler 2-Wege-Sync:
      // 1. Falls Partnergerät neuere Daten mitgeschickt hat, diese zuerst zusammenführen,
      //    damit die Antwort bereits den kombinierten Stand aller Geräte enthält!
      if (request.vault) {
        await this.importSyncedVaultData(request.vault, onStatusUpdate);
      }

      // 2. Kombinierten lokalen Tresorstand + alle gekoppelten Geräte (Peers) exportieren
      const vaultData = await this.exportCurrentVaultData();
      const responsePayload = {
        type: 'SYNC_RESPONSE',
        timestamp: Date.now(),
        sender: this.getDeviceName(),
        peers: this.getExportablePeers(myCode),
        vault: vaultData
      };
      const encrypted = await this.encrypt(responsePayload, myCode);

      // 3. Antwort an Response-Topic senden (in Echtzeit via WebSocket über beide Kanäle)
      if (this.mqttClient && this.mqttClient.connected) {
        const respStr = JSON.stringify(encrypted);
        this.mqttClient.publish(topicResp, respStr);
        const myBox = await this.getMailboxTopic(myCode);
        if (myBox) {
          this.mqttClient.publish(myBox + '/live_resp', respStr);
        }
      }

      this.lastSyncTime = new Date();
      // Gemeinsames Postfach aktualisieren, damit auch ein drittes Gerät (z.B. ausgeschalteter PC oder Laptop)
      // sofort die neue Gruppen-Kopplung und den zusammengeführten Datenstand erhält!
      this.scheduleMailboxPush(false);

      if (typeof updateSyncConnectedUI === 'function') updateSyncConnectedUI();
      if (onStatusUpdate) {
        const timeStr = this.lastSyncTime.toLocaleTimeString('de-DE');
        onStatusUpdate('success', `✅ Erfolgreich mit ${request.sender || 'Partnergerät'} synchronisiert um ${timeStr}!`);
      }
      if (typeof announceNVDA === 'function') {
        announceNVDA(`Synchronisation mit ${request.sender || 'Partnergerät'} erfolgreich abgeschlossen!`, true);
      }

      // Vibration (Haptisches Feedback auf dem Smartphone)
      if (window.navigator && window.navigator.vibrate) {
        try { window.navigator.vibrate([50, 40, 60]); } catch(e) {}
      }
    } catch (e) {
      console.error('[SyncEngine] handleIncomingSyncRequest error:', e);
      if (onStatusUpdate) onStatusUpdate('error', '❌ Fehler beim Abgleich: ' + e.message);
    }
  },

  // 6. SYNCHRONISATION MIT ZIELGERÄT STARTEN (INITIATOR: PC, LAPTOP ODER HANDY)
  async syncWithSmartphone(targetDeviceName, pairingCode, onStatusUpdate, forceOverwrite = false) {
    if (!targetDeviceName || !pairingCode) {
      throw new Error('Bitte Gerätename und Kopplungscode angeben!');
    }

    const cleanTargetName = targetDeviceName.trim();
    const cleanPairCode = pairingCode.trim().toUpperCase();
    const topicReq = await this.getTopicForDevice(cleanTargetName);
    const topicResp = topicReq + '_resp';

    // Zielgerät sofort als gekoppelt speichern, damit Postfach-Fallback & Multi-Geräte-Gruppe den Code kennen
    this.savePairedDevice(cleanTargetName, cleanPairCode, null, true);
    if (typeof updateSyncConnectedUI === 'function') updateSyncConnectedUI();

    const connectMsg = forceOverwrite 
      ? `🔗 Verbinde mit ${cleanTargetName} zum vollständigen Überschreiben...`
      : `🔗 Verbinde mit ${cleanTargetName}...`;
    if (onStatusUpdate) onStatusUpdate('connecting', connectMsg);
    if (typeof announceNVDA === 'function') announceNVDA(connectMsg, true);

    // 1. Temporären Initiator-Client verbinden
    const client = new MiniMqttClient(this.BROKERS);
    await client.connect('pc_init_' + Math.random().toString(36).substring(2, 7));

    // Direkten Code-Kanal zusätzlich vorbereiten
    const targetBoxTopic = await this.getMailboxTopic(cleanPairCode);
    const liveCodeReq = targetBoxTopic ? (targetBoxTopic + '/live_req') : null;
    const liveCodeResp = targetBoxTopic ? (targetBoxTopic + '/live_resp') : null;

    // 2. Auf Antwort vorbereiten
    let responseReceived = false;

    const responsePromise = new Promise((resolve, reject) => {
      // 10 Sekunden Timeout für Live-Handshake
      const timer = setTimeout(async () => {
        if (!responseReceived) {
          client.close();
          // Automatischer Fallback in das asynchrone E2E-Postfach!
          try {
            if (onStatusUpdate) {
              onStatusUpdate('syncing', forceOverwrite 
                ? `📬 ${cleanTargetName} antwortet gerade nicht. Hinterlege Master-Stand versiegelt im Postfach...` 
                : `📬 ${cleanTargetName} antwortet gerade nicht. Synchronisiere über das verschlüsselte E2E-Postfach...`);
            }
            // Falls kein Force-Overwrite: Zuerst vorhandene Postfach-Daten (z.B. von Handy & PC) abholen und zusammenführen!
            if (!forceOverwrite) {
              await this.checkMailbox(onStatusUpdate, false);
              await new Promise(r => setTimeout(r, 1200));
            }
            await this.postToMailbox(onStatusUpdate, forceOverwrite);
            const pairedNames = this.getPairedDevices().map(d => d.name).join(', ') || cleanTargetName;
            const msg = forceOverwrite
              ? `📬 ${cleanTargetName} ist gerade im Standby/Offline. Dein Stand wurde als Master im Postfach hinterlegt und überschreibt die gekoppelten Geräte (${pairedNames}) automatisch beim nächsten Start!`
              : `📬 ${cleanTargetName} ist gerade im Standby/Offline. Daten & Gruppen-Kopplung (${pairedNames}) wurden über das verschlüsselte Postfach abgeglichen!`;
            if (onStatusUpdate) onStatusUpdate('success', msg);
            if (typeof announceNVDA === 'function') announceNVDA(msg, true);
            resolve({ type: 'MAILBOX_SAVED', vault: null, overwritten: forceOverwrite });
          } catch(boxErr) {
            reject(new Error('Das Zielgerät ist offline und das Postfach konnte nicht erreicht werden: ' + boxErr.message));
          }
        }
      }, 10000);

      const onRespMsg = async (topic, msgStr) => {
        try {
          const payload = JSON.parse(msgStr);
          if (payload && payload.ct && payload.iv && payload.salt) {
            const res = await this.decryptWithAnyKnownCode(payload, cleanPairCode);
            if (res && res.decrypted && res.decrypted.type === 'SYNC_RESPONSE') {
              responseReceived = true;
              clearTimeout(timer);
              resolve(res.decrypted);
            }
          }
        } catch (e) {
          // Falsches Paket oder Entschlüsselungsfehler
        }
      };

      client.subscribe(topicResp, onRespMsg);
      if (liveCodeResp) {
        client.subscribe(liveCodeResp, onRespMsg);
      }
    });

    // Kurz warten, bis Subscription beim Broker registriert ist (~200ms)
    await new Promise(r => setTimeout(r, 250));

    const sendMsg = forceOverwrite 
      ? `📡 Sende Master-Stand an ${cleanTargetName} zum vollständigen Überschreiben...` 
      : `📡 Sende verschlüsselte Daten an ${cleanTargetName}...`;
    if (onStatusUpdate) onStatusUpdate('waiting_reply', sendMsg);
    if (typeof announceNVDA === 'function') announceNVDA(sendMsg, true);

    // 3. Eigene Tresordaten + bekannte Gruppen-Geräte exportieren und Anfrage senden
    const localVault = await this.exportCurrentVaultData();
    const requestPayload = {
      type: 'SYNC_REQUEST',
      mode: forceOverwrite ? 'FORCE_OVERWRITE' : 'MERGE',
      forceOverwrite: Boolean(forceOverwrite),
      timestamp: Date.now(),
      sender: this.getDeviceName(),
      peers: this.getExportablePeers(cleanPairCode),
      vault: localVault
    };

    const encryptedReq = await this.encrypt(requestPayload, cleanPairCode);
    const reqStr = JSON.stringify(encryptedReq);
    client.publish(topicReq, reqStr);
    if (liveCodeReq) {
      client.publish(liveCodeReq, reqStr);
    }

    if (onStatusUpdate) onStatusUpdate('waiting_reply', `⚡ Signal übertragen. Warte auf Bestätigung von ${cleanTargetName}...`);

    // 4. Antwort abwarten
    const response = await responsePromise;
    client.close(); // Temporären Client schließen

    const nowStr = new Date().toLocaleDateString('de-DE') + ' um ' + new Date().toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
    // Empfangene Peer-Liste (z.B. PC, der bereits mit dem Handy gekoppelt war!) automatisch übernehmen!
    if (response && response.type === 'SYNC_RESPONSE') {
      this.registerIncomingPeerAndGroup(response.sender || cleanTargetName, cleanPairCode, response.peers || [], nowStr);
    }
    this.savePairedDevice(cleanTargetName, cleanPairCode, nowStr, true);

    // Falls Master-Overwrite: Keine alten Daten zurück importieren!
    if (forceOverwrite) {
      const succMsg = `🎉 ${cleanTargetName} wurde erfolgreich zu 100% mit deinen Daten überschrieben!`;
      if (onStatusUpdate) onStatusUpdate('success', succMsg);
      if (typeof announceNVDA === 'function') announceNVDA(succMsg, true);
    } else if (response && response.type === 'SYNC_RESPONSE' && response.vault) {
      if (onStatusUpdate) onStatusUpdate('syncing', '📦 Antwort empfangen. Aktualisiere lokale Daten...');
      await this.importSyncedVaultData(response.vault, onStatusUpdate);
    }

    this.lastSyncTime = new Date();
    
    // Auch Postfach aktualisieren (für alle gekoppelten Geräte im Verbund, z.B. PC + Laptop + Handy)
    this.scheduleMailboxPush(forceOverwrite);

    // Hintergrund-Listener aktualisieren, damit neu gelernte Gruppen-Codes sofort abonniert sind
    if (this.mqttClient && this.mqttClient.connected) {
      this._subscribeAllActiveMailboxes(this.mqttClient, null).catch(() => {});
    }

    if (typeof updateSyncConnectedUI === 'function') updateSyncConnectedUI();
    const timeStr = this.lastSyncTime.toLocaleTimeString('de-DE');
    if (response && response.type === 'SYNC_RESPONSE') {
      const allPeers = this.getPairedDevices().map(d => d.name).join(', ');
      if (onStatusUpdate) onStatusUpdate('success', `✅ Synchronisation erfolgreich abgeschlossen um ${timeStr}! Gekoppelte Geräte: ${allPeers}`);
      if (typeof announceNVDA === 'function') announceNVDA(`Synchronisation erfolgreich abgeschlossen! Gekoppelte Geräte: ${allPeers}`, true);
    }

    // Vibration / Feedback
    if (window.navigator && window.navigator.vibrate) {
      try { window.navigator.vibrate([40, 30, 60]); } catch(e) {}
    }
  },

  async syncAllPairedDevices(onStatusUpdate, forceOverwrite = false) {
    const devices = this.getPairedDevices();
    if (!devices || devices.length === 0) {
      throw new Error('Noch keine gekoppelten Geräte vorhanden.');
    }
    if (devices.length === 1) {
      return await this.syncWithSmartphone(devices[0].name, devices[0].code, onStatusUpdate, forceOverwrite);
    }

    // Zuerst das gemeinsame Postfach prüfen und dann alle Geräte abgleichen
    if (!forceOverwrite) {
      await this.checkMailbox(onStatusUpdate, false);
    }
    for (let i = 0; i < devices.length; i++) {
      const dev = devices[i];
      if (onStatusUpdate) {
        onStatusUpdate('connecting', `🔄 Synchronisiere Gerät ${i + 1} von ${devices.length}: ${dev.name}...`);
      }
      try {
        await this.syncWithSmartphone(dev.name, dev.code, onStatusUpdate, forceOverwrite);
      } catch (e) {
        console.warn(`[SyncEngine] Sync mit ${dev.name} über Postfach fortgesetzt:`, e.message);
      }
    }
    await this.postToMailbox(onStatusUpdate, forceOverwrite);
    const names = this.getPairedDevices().map(d => d.name).join(', ');
    const msg = `✅ Alle gekoppelten Geräte (${names}) sind synchronisiert!`;
    if (onStatusUpdate) onStatusUpdate('success', msg);
    if (typeof announceNVDA === 'function') announceNVDA(msg, true);
  },

  // 6b. ASYNCHRONES E2E-POSTFACH: DATEN IM BRIEFKASTEN HINTERLEGEN (RETAINED FÜR ALLE GRUPPEN-GERÄTE + SYNC-KONTO v3)
  async postToMailbox(onStatusUpdate, forceOverwrite = false) {
    let accountOk = false;
    if (this.hasSyncAccount()) {
      const accRes = await this.pushAccountState(onStatusUpdate, {
        forceOverwrite: Boolean(forceOverwrite),
        silent: !onStatusUpdate
      });
      accountOk = Boolean(accRes && accRes.ok);
    }

    const legacyPaired = this.getPairedDevices();
    if (!legacyPaired || legacyPaired.length === 0) {
      if (this.hasSyncAccount()) return accountOk;
      if (onStatusUpdate) onStatusUpdate('error', '⚠️ Noch kein Sync-Konto oder Kopplungscode vorhanden.');
      return false;
    }

    const allCodes = this.getAllActivePairingCodes();
    if (!allCodes || allCodes.length === 0) {
      return accountOk;
    }

    if (this.isPostingMailbox) return accountOk;
    this.isPostingMailbox = true;

    try {
      const myDevice = this.getDeviceName();
      const timestamp = Date.now();
      const vaultData = await this.exportCurrentVaultData();
      const primaryCode = allCodes[0];

      const envelope = {
        type: 'MAILBOX_UPDATE',
        version: 2,
        mode: forceOverwrite ? 'FORCE_OVERWRITE' : 'MERGE',
        forceOverwrite: Boolean(forceOverwrite),
        timestamp: timestamp,
        senderId: this.getDeviceId(),
        sender: myDevice,
        peers: this.getExportablePeers(primaryCode),
        vault: vaultData
      };

      localStorage.setItem('haushaltsbuch_last_sent_mailbox_ts', String(timestamp));

      // Verwende bestehenden Client oder erstelle einen kurzlebigen Sender
      let client = this.mqttClient;
      let needClose = false;
      if (!client || !client.connected) {
        client = new MiniMqttClient(this.BROKERS);
        await client.connect('box_pub_' + Math.random().toString(36).substring(2, 7));
        needClose = true;
      }

      // In alle aktiven Postfächer der gekoppelten Geräte (PC, Laptop, Handy) publizieren
      for (const code of allCodes) {
        const baseTopic = await this.getMailboxTopic(code);
        const devTopic = await this.getMailboxTopic(code, myDevice);
        if (!baseTopic || !devTopic) continue;
        const encrypted = await this.encrypt(envelope, code);
        const payloadStr = JSON.stringify(encrypted);
        try {
          await client.publishQoS1(devTopic, payloadStr, true, 5000);
          await client.publishQoS1(baseTopic, payloadStr, true, 5000);
        } catch (pubErr) {
          client.publish(devTopic, payloadStr, true);
          client.publish(baseTopic, payloadStr, true);
        }
      }

      if (needClose) {
        setTimeout(() => {
          try { client.close(); } catch (e) {}
        }, 500);
      }

      const timeStr = new Date().toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
      localStorage.setItem('haushaltsbuch_sync_connected_time', new Date().toLocaleDateString('de-DE') + ' um ' + timeStr);
      localStorage.setItem('haushaltsbuch_mailbox_last_sync', timeStr);

      if (typeof updateSyncConnectedUI === 'function') updateSyncConnectedUI();
      if (!this.hasSyncAccount()) {
        const statusMsg = forceOverwrite
          ? `📬 Master-Stand versiegelt im Postfach hinterlegt (Stand: ${timeStr})! Alle gekoppelten Geräte übernehmen 1:1.`
          : `📬 Daten versiegelt für alle gekoppelten Geräte im Postfach hinterlegt (Stand: ${timeStr})!`;
        if (onStatusUpdate) onStatusUpdate('success', statusMsg);
        if (typeof announceNVDA === 'function') {
          announceNVDA(forceOverwrite
            ? 'Master-Finanzdaten erfolgreich im Postfach hinterlegt. Alle gekoppelten Geräte übernehmen diesen Stand zu 100%!'
            : 'Finanzdaten erfolgreich im verschlüsselten Multi-Geräte-Postfach hinterlegt!', true);
        }
      }
      return true;
    } catch (err) {
      console.warn('[SyncEngine] postToMailbox error:', err);
      if (!this.hasSyncAccount() && onStatusUpdate) onStatusUpdate('error', '⚠️ Postfach-Aktualisierung: ' + err.message);
      return accountOk;
    } finally {
      this.isPostingMailbox = false;
    }
  },

  scheduleMailboxPush(forceOverwrite = false) {
    if (this.isImporting) return; // Nicht während eines laufenden Imports zurückfeuern
    if (!this.isPaired()) return;
    if (this.hasSyncAccount()) {
      this.setPersistentItem('haushaltsbuch_sync_dirty', 'true');
    }
    clearTimeout(this.mailboxPushTimer);
    this.mailboxPushTimer = setTimeout(() => {
      this.postToMailbox(null, forceOverwrite).catch(() => {});
    }, 600);
  },

  // 6c. ASYNCHRONES E2E-POSTFACH: BRIEFKASTEN PRÜFEN & NEUE DATEN VON ALLEN GERÄTEN ABHOLEN
  async checkMailbox(onStatusUpdate, isManual = false) {
    let accountHandled = false;
    if (this.hasSyncAccount()) {
      this.ensureAccountListenerAlive();
      const now = Date.now();
      // Kurzer Cooldown von 2,5s bei automatischen Hintergrund-Checks, damit Handy beim App-Wechsel sofort aktualisiert
      if (isManual || (now - (this.lastAutoPullAt || 0)) >= 2500 || this.getPersistentItem('haushaltsbuch_sync_dirty') === 'true') {
        const pullRes = await this.pullAccountLatest(onStatusUpdate, {
          silent: !isManual,
          forcePull: isManual
        });
        accountHandled = Boolean(pullRes && pullRes.ok);
      } else {
        accountHandled = true;
      }
    }

    const legacyPaired = this.getPairedDevices();
    if (!legacyPaired || legacyPaired.length === 0) {
      if (this.hasSyncAccount()) return accountHandled;
      if (onStatusUpdate) onStatusUpdate('error', '⚠️ Noch kein Sync-Konto oder Kopplungscode vorhanden.');
      return false;
    }

    const allCodes = this.getAllActivePairingCodes();
    if (!allCodes || allCodes.length === 0) {
      return accountHandled;
    }

    if (this.isCheckingMailbox) return accountHandled;
    this.isCheckingMailbox = true;

    try {
      if (!this.hasSyncAccount() && onStatusUpdate) {
        onStatusUpdate('connecting', '📬 Prüfe verschlüsseltes Postfach auf neue Daten von allen Geräten...');
      }

      let client = this.mqttClient;
      if (!client || !client.connected) {
        client = new MiniMqttClient(this.BROKERS);
        this.mqttClient = client;
        await client.connect('box_sub_' + Math.random().toString(36).substring(2, 7));
      }

      let updateFound = false;
      await this._subscribeAllActiveMailboxes(client, this.hasSyncAccount() ? null : onStatusUpdate, () => {
        updateFound = true;
      });

      if (isManual && !this.hasSyncAccount()) {
        if (typeof announceNVDA === 'function') {
          announceNVDA('Postfach wird auf neue Daten geprüft...', true);
        }
        setTimeout(() => {
          if (!updateFound && onStatusUpdate) {
            const lastSync = localStorage.getItem('haushaltsbuch_mailbox_last_sync');
            const info = lastSync ? ` (Zuletzt synchronisiert: ${lastSync})` : '';
            onStatusUpdate('success', `✅ Postfach ist auf dem neuesten Stand! Alle gekoppelten Geräte sind synchron${info}.`);
          }
        }, 1500);
      }
      return true;
    } catch (err) {
      console.warn('[SyncEngine] checkMailbox error:', err);
      if (!this.hasSyncAccount() && onStatusUpdate) onStatusUpdate('error', '⚠️ Postfach nicht erreichbar: ' + err.message);
      return accountHandled;
    } finally {
      this.isCheckingMailbox = false;
    }
  },

  async handleIncomingMailboxUpdate(update, onStatusUpdate, usedCode = null) {
    if (!update) return;
    if (update.sender && this.getRemovedDevices().includes(update.sender.trim().toLowerCase())) {
      console.warn('[SyncEngine] Postfach-Paket von entferntem Gerät ignoriert:', update.sender);
      return;
    }
    const myDevice = this.getDeviceName();
    const myDeviceId = this.getDeviceId();
    const timeStr = new Date(update.timestamp || Date.now()).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
    const dateStr = new Date(update.timestamp || Date.now()).toLocaleDateString('de-DE');
    const fullTimeStr = `${dateStr} um ${timeStr}`;
    const activeCode = usedCode || this.getActivePairingCode() || this.getPairingCode();

    // Auch wenn ein Paket eine bekannte Peer-Liste mitbringt, Gruppen-Geräte (z.B. Laptop <-> Handy <-> PC) immer registrieren!
    if (update.sender && update.sender !== myDevice) {
      this.registerIncomingPeerAndGroup(update.sender, activeCode, update.peers || [], fullTimeStr);
    } else if (Array.isArray(update.peers) && update.peers.length > 0) {
      this.registerIncomingPeerAndGroup(null, activeCode, update.peers, fullTimeStr);
    }

    if (update.senderId ? (update.senderId === myDeviceId) : (update.sender === myDevice)) {
      if (typeof updateSyncConnectedUI === 'function') updateSyncConnectedUI();
      return; // Eigenes Datenpaket nicht erneut importieren
    }

    // Zeitstempel pro Absender-Gerät prüfen, damit Laptop, PC und Handy sich niemals gegenseitig durch Uhrzeit-Abweichungen blockieren!
    const cleanSenderKey = 'haushaltsbuch_last_received_mailbox_ts_' + String(update.senderId || update.sender || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
    const lastSenderTs = Number(localStorage.getItem(cleanSenderKey) || 0);
    if (update.timestamp && update.timestamp <= lastSenderTs) {
      if (typeof updateSyncConnectedUI === 'function') updateSyncConnectedUI();
      return; // Dieses Paket dieses Absenders wurde bereits verarbeitet
    }

    localStorage.setItem(cleanSenderKey, String(update.timestamp));
    const globalLastTs = Number(localStorage.getItem('haushaltsbuch_last_received_mailbox_ts') || 0);
    if (update.timestamp > globalLastTs) {
      localStorage.setItem('haushaltsbuch_last_received_mailbox_ts', String(update.timestamp));
    }
    localStorage.setItem('haushaltsbuch_mailbox_last_sync', timeStr);

    const isForceOverwrite = Boolean(update.forceOverwrite || update.mode === 'FORCE_OVERWRITE');

    if (update.vault) {
      const notice = isForceOverwrite
        ? `📬 Master-Stand von ${update.sender} im Postfach gefunden! Überschreibe lokales Gerät zu 100%...`
        : `📬 Neue Daten von ${update.sender} im Postfach gefunden! Übernehme...`;
      if (onStatusUpdate) onStatusUpdate('syncing', notice);
      await this.importSyncedVaultData(update.vault, onStatusUpdate, isForceOverwrite);
    }

    this.lastSyncTime = new Date();
    if (typeof updateSyncConnectedUI === 'function') updateSyncConnectedUI();
    const succMsg = isForceOverwrite
      ? `✅ Postfach-Abgleich: Gerät wurde 1:1 mit dem Master-Stand von ${update.sender} überschrieben (Stand: ${timeStr})!`
      : `✅ Postfach-Abgleich: Daten von ${update.sender} erfolgreich übernommen (Stand: ${timeStr})!`;
    if (onStatusUpdate) onStatusUpdate('success', succMsg);
    if (typeof announceNVDA === 'function') {
      announceNVDA(succMsg, true);
    }
    if (window.navigator && window.navigator.vibrate) {
      try { window.navigator.vibrate([40, 30, 40]); } catch (e) {}
    }
  },

  startMailboxListener() {
    if (!this.isPaired()) return;
    if (this.hasSyncAccount()) {
      this.startAccountListener();
    }
    if (this.mailboxListenerActive && this.mqttClient && this.mqttClient.connected) return;
    this.mailboxListenerActive = true;
    this.checkMailbox(null, false).catch(() => {});
  },

  // 7. TRESORDATEN EXPORTIEREN (Kompakt ohne 2x-Duplizierung, alle 16 appState-Felder)
  async exportCurrentVaultData() {
    if (typeof appState !== 'undefined' && appState !== null) {
      return {
        exportedAt: Date.now(),
        schemaVersion: 3,
        appState: JSON.parse(JSON.stringify(appState))
      };
    }

    return {
      exportedAt: Date.now(),
      transactions: (typeof transactions !== 'undefined') ? transactions : [],
      recurringRules: (typeof recurringRules !== 'undefined') ? recurringRules : [],
      spartoepfe: (typeof spartoepfe !== 'undefined') ? spartoepfe : [],
      accounts: (typeof accounts !== 'undefined') ? accounts : [],
      savingPots: (typeof savingPots !== 'undefined') ? savingPots : [],
      shoppingList: (typeof appState !== 'undefined' && appState && appState.shoppingList) ? appState.shoppingList : [],
      wishlist: (typeof wishlistItems !== 'undefined') ? wishlistItems : []
    };
  },

  _refreshAllViewsAfterSync() {
    try { if (typeof mergeCustomCategoriesIntoDB === 'function') mergeCustomCategoriesIntoDB(); } catch (e) {}
    try { if (typeof populateCategoriesDropdowns === 'function') populateCategoriesDropdowns(); } catch (e) {}
    try { if (typeof populateAllAccountDropdowns === 'function') populateAllAccountDropdowns(); } catch (e) {}
    try { if (typeof populateBudgetCategoryDropdown === 'function') populateBudgetCategoryDropdown(); } catch (e) {}
    try { if (typeof populateShoppingDropdowns === 'function') populateShoppingDropdowns(); } catch (e) {}
    try { if (typeof populateWishlistAccountDropdown === 'function') populateWishlistAccountDropdown(); } catch (e) {}
    // WICHTIG: updateOverview(true) mit force=true aufrufen, damit Übersicht auch aktualisiert wird, wenn Nutzer gerade im Sync-Reiter (Reiter 9) ist!
    try { if (typeof updateOverview === 'function') updateOverview(true); } catch (e) {}
    try { if (typeof renderAccountsViewList === 'function') renderAccountsViewList(); } catch (e) {}
    try { if (typeof renderSettingsAccountsList === 'function') renderSettingsAccountsList(); } catch (e) {}
    try { if (typeof renderOverviewCreditAccordion === 'function') renderOverviewCreditAccordion(); } catch (e) {}
    try { if (typeof renderShoppingList === 'function') renderShoppingList(); } catch (e) {}
    try { if (typeof renderShoppingCart === 'function') renderShoppingCart(); } catch (e) {}
    try { if (typeof renderWishlist === 'function') renderWishlist(); } catch (e) {}
    try { if (typeof renderSavingPotsList === 'function') renderSavingPotsList(); } catch (e) {}
    try { if (typeof renderOverviewPeerLoans === 'function') renderOverviewPeerLoans(); } catch (e) {}
    try { if (typeof renderPeerLoans === 'function') renderPeerLoans(); } catch (e) {}
    try { if (typeof renderSettingsRecurringList === 'function') renderSettingsRecurringList(); } catch (e) {}
    try { if (typeof renderSettingsInstallmentsList === 'function') renderSettingsInstallmentsList(); } catch (e) {}
    try { if (typeof renderBudgetsList === 'function') renderBudgetsList(); } catch (e) {}
    try { if (typeof renderCategoryRulesList === 'function') renderCategoryRulesList(); } catch (e) {}
    try { if (typeof renderFinanceCalendar === 'function') renderFinanceCalendar(); } catch (e) {}
    try { if (typeof renderContractRadar === 'function') renderContractRadar(); } catch (e) {}
    try { if (typeof renderMonthlyForecast === 'function') renderMonthlyForecast(); } catch (e) {}
    try { if (typeof renderTaxReport === 'function') renderTaxReport(); } catch (e) {}
    try { if (typeof updateSyncConnectedUI === 'function') updateSyncConnectedUI(); } catch (e) {}
  },

  getPendingSyncQueue() {
    const queue = [];
    try {
      if (typeof window !== 'undefined' && Array.isArray(window.__PENDING_SYNC_QUEUE__) && window.__PENDING_SYNC_QUEUE__.length > 0) {
        return window.__PENDING_SYNC_QUEUE__.slice();
      }
      const rawQueue = (typeof localStorage !== 'undefined') ? localStorage.getItem('haushaltsbuch_pending_sync_queue') : null;
      if (rawQueue) {
        const parsed = JSON.parse(rawQueue);
        if (Array.isArray(parsed)) queue.push(...parsed);
      }
    } catch (e) {}
    if (queue.length === 0) {
      try {
        const legacy = (typeof window !== 'undefined' && window.__PENDING_SYNC_DATA__)
          ? window.__PENDING_SYNC_DATA__
          : ((typeof localStorage !== 'undefined' && localStorage.getItem('haushaltsbuch_pending_sync_data'))
              ? JSON.parse(localStorage.getItem('haushaltsbuch_pending_sync_data'))
              : null);
        if (legacy) queue.push(legacy);
      } catch (e) {}
    }
    return queue;
  },

  clearPendingSyncQueue() {
    if (typeof window !== 'undefined') {
      window.__PENDING_SYNC_QUEUE__ = [];
      window.__PENDING_SYNC_DATA__ = null;
    }
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.removeItem('haushaltsbuch_pending_sync_queue');
        localStorage.removeItem('haushaltsbuch_pending_sync_data');
      }
    } catch (e) {}
  },

  async flushPendingSyncQueue() {
    const queue = this.getPendingSyncQueue();
    if (!queue || queue.length === 0) return 0;
    if (!this._isVaultCurrentlyUnlocked()) return 0;
    this.clearPendingSyncQueue();
    let count = 0;
    for (const item of queue) {
      if (!item) continue;
      const res = await this.importSyncedVaultData(item, null, Boolean(item.forceOverwrite));
      if (res && res.applied) count++;
    }
    return count;
  },

  // Ermittelt den echten neuesten Änderungs-Zeitstempel eines Tresor-Zustands (PC vs. Handy Schutz)
  _getStateMaxTimestamp(state) {
    if (!state || typeof state !== 'object') return 0;
    let maxTs = Math.max(Number(state.lastModified || 0), Number(state.updatedAt || 0));
    const listKeys = ['transactions', 'accounts', 'recurring', 'wishlist', 'shoppingList', 'savingPots', 'peerLoans'];
    for (const k of listKeys) {
      const arr = state[k];
      if (!Array.isArray(arr)) continue;
      for (const item of arr) {
        if (!item || typeof item !== 'object') continue;
        const ts = Math.max(Number(item.updatedAt || 0), Number(item.createdAt || 0));
        if (ts > maxTs) maxTs = ts;
      }
    }
    if (state.deletedEntities && typeof state.deletedEntities === 'object') {
      for (const tMap of Object.values(state.deletedEntities)) {
        if (!tMap || typeof tMap !== 'object') continue;
        for (const dTs of Object.values(tMap)) {
          const n = Number(dTs || 0);
          if (n > maxTs) maxTs = n;
        }
      }
    }
    return maxTs;
  },

  // 8. TRESORDATEN IMPORTIEREN — Funktioniert immer (auch ohne PIN / bei Erststart!)
  async importSyncedVaultData(incomingData, onStatusUpdate, forceOverwrite = false) {
    if (!incomingData) return { applied: false, pending: false };
    this.isImporting = true;

    try {
      const incoming = incomingData.appState || incomingData;
      let shouldOverwrite = Boolean(forceOverwrite || incomingData.forceOverwrite || incomingData.mode === 'FORCE_OVERWRITE');

      // ZWEITER SICHERHEITS-GUARD: Niemals neuere lokale Daten durch älteren Master-Stand überschreiben!
      if (shouldOverwrite && typeof appState !== 'undefined' && appState !== null) {
        const localMaxTs = this._getStateMaxTimestamp(appState);
        const incomingMaxTs = Math.max(Number(incomingData.timestamp || 0), this._getStateMaxTimestamp(incoming));
        if (localMaxTs > 0 && incomingMaxTs > 0 && localMaxTs > incomingMaxTs) {
          console.warn(`[SyncEngine/import] Lokale Daten sind neuer (${localMaxTs} > ${incomingMaxTs}) -> schalte auf sicheren MERGE statt Überschreiben!`);
          shouldOverwrite = false;
        }
      }

      const isUnlocked = typeof cryptoKey !== 'undefined' && cryptoKey !== null;
      const storedEnc = localStorage.getItem('barrierefreie_finanzen_enc_v1') || 
                        localStorage.getItem('haushaltsbuch_vault_data') || 
                        (window.__DISK_VAULT__ && window.__DISK_VAULT__.vault);
      const storedSalt = localStorage.getItem('barrierefreie_finanzen_salt_v1') || 
                         localStorage.getItem('haushaltsbuch_vault_salt') || 
                         (window.__DISK_VAULT__ && window.__DISK_VAULT__.salt);
      const hasVaultOnDisk = !!(storedEnc && storedSalt);

      // Bestimme eventuell vorhandene PIN (z.B. durch Biometrie oder aktive Sitzung)
      let knownPin = null;
      if (typeof window !== 'undefined' && window.__ACTIVE_PIN__) {
        knownPin = window.__ACTIVE_PIN__;
      } else {
        const bioToken = localStorage.getItem('haushaltsbuch_bio_token');
        if (bioToken) {
          try {
            knownPin = decodeURIComponent(atob(bioToken)).trim();
          } catch(e) {}
        }
      }

      // FALL 1: GERÄT IST AKTUELL BEREITS ENTSPERRT -> DIREKT MERGEN/ÜBERSCHREIBEN & SPEICHERN
      if (isUnlocked && typeof appState !== 'undefined' && appState !== null) {
        if (shouldOverwrite) {
          this.overwriteAppStateFromIncoming(incoming);
        } else {
          this.mergeIncomingIntoAppState(incoming);
        }
        if (typeof saveStateToEncryptedStorage === 'function') {
          await saveStateToEncryptedStorage();
        }
        this._refreshAllViewsAfterSync();

        const txCount = appState.transactions ? appState.transactions.length : 0;
        const msg = shouldOverwrite 
          ? `Gerät erfolgreich zu 100% überschrieben! ${txCount} Buchungen aktiv.`
          : `Synchronisation erfolgreich! ${txCount} Buchungen synchronisiert.`;
        if (typeof announceNVDA === 'function') announceNVDA(msg, true);
        if (onStatusUpdate) onStatusUpdate('success', '🎉 ' + msg);
        return { applied: true, pending: false };
      }

      // FALL 2: GERÄT IST GESPERRT, ABER WIR KÖNNEN MIT BEKANNTER PIN (Z.B. BIOMETRIE) AUTOMATISCH ENTSPERREN & MERGEN/ÜBERSCHREIBEN
      if (!isUnlocked && hasVaultOnDisk && knownPin && typeof deriveKey === 'function' && typeof decryptData === 'function') {
        try {
          const saltBuffer = base64ToArrayBuffer(storedSalt);
          const key = await deriveKey(knownPin, new Uint8Array(saltBuffer));
          const decrypted = await decryptData(storedEnc, key);
          if (decrypted) {
            cryptoKey = key;
            appState = decrypted;
            window.__ACTIVE_PIN__ = knownPin;
            if (shouldOverwrite) {
              this.overwriteAppStateFromIncoming(incoming);
            } else {
              this.mergeIncomingIntoAppState(incoming);
            }
            if (typeof saveStateToEncryptedStorage === 'function') {
              await saveStateToEncryptedStorage();
            }
            if (typeof unlockApp === 'function') {
              unlockApp();
            }
            this._refreshAllViewsAfterSync();
            const txCount = appState.transactions ? appState.transactions.length : 0;
            const msg = shouldOverwrite
              ? `Gerät erfolgreich zu 100% überschrieben! ${txCount} Buchungen aktiv und Tresor entsperrt.`
              : `Synchronisation erfolgreich! ${txCount} Buchungen geladen und Tresor entsperrt.`;
            if (typeof announceNVDA === 'function') announceNVDA(msg, true);
            if (onStatusUpdate) onStatusUpdate('success', '🎉 ' + msg);
            return { applied: true, pending: false };
          }
        } catch(e) {
          console.warn('[SyncEngine] Konnte Tresor nicht mit bekannter PIN entschlüsseln, warte auf Entsperrung:', e);
        }
      }

      // FALL 3: GERÄT IST GESPERRT UND HAT BEREITS EINEN TRESOR -> DATEN IN WARTESCHLANGE ZWISCHENSPEICHERN BIS PIN EINGEGEBEN WIRD
      if (!isUnlocked && hasVaultOnDisk) {
        const queuedItem = JSON.parse(JSON.stringify(incomingData));
        if (shouldOverwrite) {
          queuedItem.forceOverwrite = true;
        }
        const existingQueue = shouldOverwrite ? [] : this.getPendingSyncQueue();
        existingQueue.push(queuedItem);
        const trimmedQueue = existingQueue.slice(-10);
        if (typeof window !== 'undefined') {
          window.__PENDING_SYNC_QUEUE__ = trimmedQueue;
          window.__PENDING_SYNC_DATA__ = queuedItem;
        }
        try {
          localStorage.setItem('haushaltsbuch_pending_sync_queue', JSON.stringify(trimmedQueue));
          localStorage.setItem('haushaltsbuch_pending_sync_data', JSON.stringify(queuedItem));
        } catch(e) {}
        const msg = shouldOverwrite
          ? 'Master-Daten empfangen! Bitte berühre den Fingerabdrucksensor oder gib deine PIN ein, um das Gerät 1:1 zu überschreiben.'
          : 'Daten empfangen! Bitte berühre den Fingerabdrucksensor oder gib deine PIN ein.';
        if (typeof announceNVDA === 'function') announceNVDA(msg, true);
        if (onStatusUpdate) onStatusUpdate('waiting_pin', '🔑 ' + msg);
        const lockStatusEl = document.getElementById('lock-sync-status');
        if (lockStatusEl) lockStatusEl.textContent = '✅ ' + msg;
        return { applied: false, pending: true };
      }

      // FALL 4: ERSTSTART (Kein Tresor auf Gerät, noch keine PIN eingerichtet)
      if (!isUnlocked && !hasVaultOnDisk) {
        if (onStatusUpdate) onStatusUpdate('syncing', '📦 Erstelle neuen Tresor aus den Computer-Daten...');

        const pinInputEl = document.getElementById('pin-input');
        const chosenPin = (knownPin) ? knownPin : ((pinInputEl && pinInputEl.value.trim()) ? pinInputEl.value.trim() : '1234');

        const incomingUserSettings = (incoming.userSettings && typeof incoming.userSettings === 'object')
          ? JSON.parse(JSON.stringify(incoming.userSettings))
          : {};
        delete incomingUserSettings.deviceName; // Jedes Gerät behält seinen eigenen Namen

        const newAppState = {
          accounts: (incoming.accounts && incoming.accounts.length) ? JSON.parse(JSON.stringify(incoming.accounts)) : [
            { id: 'bank', name: 'Girokonto (Bank)', type: 'giro', initialBalance: 0, isDefault: true, updatedAt: 1 },
            { id: 'cash', name: 'Bargeld (Geldbeutel)', type: 'cash', initialBalance: 0, isDefault: false, updatedAt: 1 },
            { id: 'savings', name: 'Tagesgeld / Sparkonto', type: 'savings', initialBalance: 0, isDefault: false, updatedAt: 1 },
            { id: 'paypal', name: 'PayPal Guthaben', type: 'paypal', initialBalance: 0, isDefault: false, updatedAt: 1 }
          ],
          initialBalances: incoming.initialBalances ? JSON.parse(JSON.stringify(incoming.initialBalances)) : { bank: 0, paypal: 0, savings: 0, cash: 0 },
          transactions: JSON.parse(JSON.stringify(incoming.transactions || incomingData.transactions || [])),
          recurring: JSON.parse(JSON.stringify(incoming.recurring || incomingData.recurring || [])),
          savingPots: JSON.parse(JSON.stringify(incoming.savingPots || incomingData.savingPots || [])),
          shoppingList: JSON.parse(JSON.stringify(incoming.shoppingList || incomingData.shoppingList || [])),
          peerLoans: JSON.parse(JSON.stringify(incoming.peerLoans || incomingData.peerLoans || [])),
          budgets: incoming.budgets ? JSON.parse(JSON.stringify(incoming.budgets)) : {},
          customCategories: incoming.customCategories ? JSON.parse(JSON.stringify(incoming.customCategories)) : { exp: {}, inc: {}, trf: {} },
          categoryRules: Array.isArray(incoming.categoryRules) ? JSON.parse(JSON.stringify(incoming.categoryRules)) : [],
          onlineBanking: (incoming.onlineBanking && typeof incoming.onlineBanking === 'object') ? JSON.parse(JSON.stringify(incoming.onlineBanking)) : {},
          userSettings: incomingUserSettings,
          securitySettings: (incoming.securitySettings && typeof incoming.securitySettings === 'object') ? JSON.parse(JSON.stringify(incoming.securitySettings)) : undefined,
          securityAudit: (incoming.securityAudit && typeof incoming.securityAudit === 'object') ? JSON.parse(JSON.stringify(incoming.securityAudit)) : undefined,
          wishlist: JSON.parse(JSON.stringify(incoming.wishlist || incomingData.wishlist || [])),
          deletedEntities: incoming.deletedEntities ? JSON.parse(JSON.stringify(incoming.deletedEntities)) : {}
        };

        if (typeof deriveKey === 'function' && typeof arrayBufferToBase64 === 'function') {
          const salt = crypto.getRandomValues(new Uint8Array(16));
          const saltBase64 = arrayBufferToBase64(salt.buffer);
          currentSaltBase64 = saltBase64;
          localStorage.setItem('barrierefreie_finanzen_salt_v1', saltBase64);
          localStorage.setItem('haushaltsbuch_vault_salt', saltBase64);

          cryptoKey = await deriveKey(chosenPin, salt);
          appState = newAppState;
          window.__ACTIVE_PIN__ = chosenPin;

          if (typeof saveStateToEncryptedStorage === 'function') {
            await saveStateToEncryptedStorage();
          }

          if (localStorage.getItem('haushaltsbuch_bio_enabled') === 'true') {
            try {
              localStorage.setItem('haushaltsbuch_bio_token', btoa(encodeURIComponent(chosenPin)));
            } catch (e) {}
          }

          if (typeof unlockApp === 'function') {
            unlockApp();
          }

          const txCount = appState.transactions ? appState.transactions.length : 0;
          const msg = `Synchronisation erfolgreich! ${txCount} Buchungen geladen.`;
          if (typeof announceNVDA === 'function') announceNVDA(msg, true);
          if (onStatusUpdate) onStatusUpdate('success', '🎉 ' + msg);

          if (!pinInputEl || !pinInputEl.value.trim()) {
            const successNotice = `🎉 Synchronisation erfolgreich! ${txCount} Buchungen geladen. Deine Start-PIN lautet ${chosenPin}.`;
            if (typeof announceNVDA === 'function') announceNVDA(successNotice, true);
            const banner = document.getElementById('lock-sync-status');
            if (banner) {
              banner.textContent = '✅ ' + successNotice;
              banner.style.color = '#15803d';
              banner.style.background = 'rgba(76, 175, 80, 0.15)';
            }
          }
          return { applied: true, pending: false };
        }
      }
      return { applied: false, pending: false };
    } catch (err) {
      console.error('[SyncEngine] importSyncedVaultData error:', err);
      throw new Error('Abgleich fehlgeschlagen: ' + err.message);
    } finally {
      this.isImporting = false;
    }
  },

  // 8b. MASTER-OVERWRITE: APP-STATE ERSETZEN — ABER NIEMALS UNSYNCHRONISIERTE LOKALE BUCHUNGEN LÖSCHEN!
  overwriteAppStateFromIncoming(incoming) {
    if (!incoming) return;
    if (typeof appState === 'undefined' || appState === null) {
      appState = {};
    }

    const prevLocalDevName = (appState.userSettings && appState.userSettings.deviceName) ? appState.userSettings.deviceName : null;
    // Unsynchronisierte lokale Einträge retten, die im eingehenden Stand fehlen UND dort nicht explizit gelöscht wurden:
    const prevLocalLists = {};
    const listKeys = ['transactions', 'recurring', 'wishlist', 'shoppingList', 'savingPots', 'peerLoans'];
    for (const k of listKeys) {
      prevLocalLists[k] = Array.isArray(appState[k]) ? JSON.parse(JSON.stringify(appState[k])) : [];
    }

    // 1:1 Kopie aller Datenbereiche
    appState.accounts = Array.isArray(incoming.accounts) ? JSON.parse(JSON.stringify(incoming.accounts)) : (appState.accounts || []);
    appState.initialBalances = incoming.initialBalances ? JSON.parse(JSON.stringify(incoming.initialBalances)) : {};
    appState.transactions = Array.isArray(incoming.transactions) ? JSON.parse(JSON.stringify(incoming.transactions)) : [];
    appState.recurring = Array.isArray(incoming.recurring) ? JSON.parse(JSON.stringify(incoming.recurring)) : [];
    appState.wishlist = Array.isArray(incoming.wishlist) ? JSON.parse(JSON.stringify(incoming.wishlist)) : [];
    appState.shoppingList = Array.isArray(incoming.shoppingList) ? JSON.parse(JSON.stringify(incoming.shoppingList)) : [];
    appState.savingPots = Array.isArray(incoming.savingPots) ? JSON.parse(JSON.stringify(incoming.savingPots)) : [];
    appState.peerLoans = Array.isArray(incoming.peerLoans) ? JSON.parse(JSON.stringify(incoming.peerLoans)) : [];
    appState.budgets = incoming.budgets ? JSON.parse(JSON.stringify(incoming.budgets)) : {};
    appState.customCategories = incoming.customCategories ? JSON.parse(JSON.stringify(incoming.customCategories)) : { exp: {}, inc: {}, trf: {} };
    appState.deletedEntities = incoming.deletedEntities ? JSON.parse(JSON.stringify(incoming.deletedEntities)) : {};

    // Lokale neue Buchungen/Einträge bewahren, falls das Partnergerät sie noch gar nicht kannte (nicht in deletedEntities):
    for (const k of listKeys) {
      const incIds = new Set((appState[k] || []).filter(x => x && x.id).map(x => String(x.id)));
      const delMap = (appState.deletedEntities && appState.deletedEntities[k]) ? appState.deletedEntities[k] : {};
      for (const localItem of prevLocalLists[k]) {
        if (!localItem || !localItem.id) continue;
        const idStr = String(localItem.id);
        const delTs = Number(delMap[idStr] || 0);
        const itemTs = Number(localItem.updatedAt || localItem.createdAt || 0);
        if (!incIds.has(idStr) && (!delTs || itemTs > delTs)) {
          appState[k].push(localItem);
          incIds.add(idStr);
        }
      }
    }

    if (Array.isArray(incoming.categoryRules)) {
      appState.categoryRules = JSON.parse(JSON.stringify(incoming.categoryRules));
    }
    if (incoming.onlineBanking && typeof incoming.onlineBanking === 'object') {
      appState.onlineBanking = JSON.parse(JSON.stringify(incoming.onlineBanking));
    }
    if (incoming.userSettings && typeof incoming.userSettings === 'object') {
      appState.userSettings = JSON.parse(JSON.stringify(incoming.userSettings));
      if (prevLocalDevName) {
        appState.userSettings.deviceName = prevLocalDevName;
      } else {
        delete appState.userSettings.deviceName;
      }
    }
    if (incoming.securitySettings) {
      appState.securitySettings = JSON.parse(JSON.stringify(incoming.securitySettings));
    }
    if (incoming.securityAudit) {
      appState.securityAudit = JSON.parse(JSON.stringify(incoming.securityAudit));
    }

    // Sortierung der Buchungen sicherstellen
    if (Array.isArray(appState.transactions)) {
      appState.transactions.sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0));
    }
  },

  mergeIncomingIntoAppState(incoming) {
    if (!appState || !incoming) return;

    // 0. Gelöschte Einträge (Tombstones) synchronisieren
    if (!appState.deletedEntities || typeof appState.deletedEntities !== 'object') {
      appState.deletedEntities = {};
    }
    const incomingDeleted = incoming.deletedEntities || {};
    const entityTypes = ['transactions', 'recurring', 'wishlist', 'shoppingList', 'savingPots', 'peerLoans', 'accounts', 'budgets'];

    // Beide Tombstone-Listen zusammenführen
    entityTypes.forEach(type => {
      if (!appState.deletedEntities[type]) appState.deletedEntities[type] = {};
      const incDelType = incomingDeleted[type] || {};
      Object.keys(incDelType).forEach(id => {
        const incTs = Number(incDelType[id] || 0);
        const curTs = Number(appState.deletedEntities[type][id] || 0);
        appState.deletedEntities[type][id] = Math.max(incTs, curTs);
      });
    });

    const isEntityDeleted = (type, itemOrId) => {
      const map = appState.deletedEntities && appState.deletedEntities[type];
      if (!map) return false;
      const id = (itemOrId && typeof itemOrId === 'object') ? String(itemOrId.id) : String(itemOrId);
      const delTs = Number(map[id] || 0);
      if (!delTs) return false;
      if (itemOrId && typeof itemOrId === 'object') {
        const itemTs = Number(itemOrId.updatedAt || 0);
        // Neuere Bearbeitung auf einem Gerät gewinnt gegen ältere Löschmarkierung!
        if (itemTs > delTs) return false;
      }
      return true;
    };
    const isTxDeleted = (itemOrId) => isEntityDeleted('transactions', itemOrId);
    const isRecDeleted = (itemOrId) => isEntityDeleted('recurring', itemOrId);
    const isWishDeleted = (itemOrId) => isEntityDeleted('wishlist', itemOrId);
    const isShopDeleted = (itemOrId) => isEntityDeleted('shoppingList', itemOrId);
    const isPotDeleted = (itemOrId) => isEntityDeleted('savingPots', itemOrId);
    const isLoanDeleted = (itemOrId) => isEntityDeleted('peerLoans', itemOrId);
    const isAccDeleted = (itemOrId) => isEntityDeleted('accounts', itemOrId);
    const isBudgetDeleted = (cat) => Boolean(appState.deletedEntities.budgets && appState.deletedEntities.budgets[String(cat)]);

    // 1. Lokale Listen von gelöschten Elementen bereinigen (falls auf anderem Gerät neuer gelöscht)
    if (Array.isArray(appState.transactions)) {
      appState.transactions = appState.transactions.filter(t => t && t.id && !isTxDeleted(t));
    } else {
      appState.transactions = [];
    }

    if (Array.isArray(appState.recurring)) {
      appState.recurring = appState.recurring.filter(r => r && r.id && !isRecDeleted(r));
    } else {
      appState.recurring = [];
    }

    if (Array.isArray(appState.wishlist)) {
      appState.wishlist = appState.wishlist.filter(w => w && w.id && !isWishDeleted(w));
    } else {
      appState.wishlist = [];
    }

    if (Array.isArray(appState.shoppingList)) {
      appState.shoppingList = appState.shoppingList.filter(s => s && s.id && !isShopDeleted(s));
    } else {
      appState.shoppingList = [];
    }

    if (Array.isArray(appState.savingPots)) {
      appState.savingPots = appState.savingPots.filter(p => p && p.id && !isPotDeleted(p));
    } else {
      appState.savingPots = [];
    }

    if (Array.isArray(appState.peerLoans)) {
      appState.peerLoans = appState.peerLoans.filter(l => l && l.id && !isLoanDeleted(l));
    } else {
      appState.peerLoans = [];
    }

    if (Array.isArray(appState.accounts)) {
      // Mindestens 1 Konto immer behalten
      if (appState.accounts.length > 1) {
        appState.accounts = appState.accounts.filter(a => a && a.id && !isAccDeleted(a));
      }
    } else {
      appState.accounts = [];
    }

    if (appState.budgets && typeof appState.budgets === 'object') {
      Object.keys(appState.budgets).forEach(cat => {
        if (isBudgetDeleted(cat)) {
          delete appState.budgets[cat];
        }
      });
    }

    // 2. Buchungen (transactions) einpflegen & aktualisieren
    const existingTxMap = new Map(appState.transactions.map(t => [String(t.id), t]));
    let txChanged = 0;
    const incomingTx = incoming.transactions || [];
    for (const t of incomingTx) {
      if (t && t.id && !isTxDeleted(t.id)) {
        const existing = existingTxMap.get(String(t.id));
        if (!existing) {
          appState.transactions.push(t);
          existingTxMap.set(String(t.id), t);
          txChanged++;
        } else if ((t.updatedAt || 0) > (existing.updatedAt || 0)) {
          Object.assign(existing, t);
          txChanged++;
        }
      }
    }
    if (txChanged > 0) {
      appState.transactions.sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0));
    }

    // 3. Konten & Startguthaben abgleichen
    if (!appState.initialBalances) appState.initialBalances = {};
    const existingAccMap = new Map(appState.accounts.map(a => [String(a.id), a]));
    const incomingAcc = incoming.accounts || [];

    for (const a of incomingAcc) {
      if (a && a.id && !isAccDeleted(a.id)) {
        const existing = existingAccMap.get(String(a.id));
        if (!existing) {
          appState.accounts.push(a);
          existingAccMap.set(String(a.id), a);
        } else if ((a.updatedAt || 0) > (existing.updatedAt || 0)) {
          Object.assign(existing, a);
        } else {
          if (a.name && !existing.name) existing.name = a.name;
          if (a.icon && !existing.icon) existing.icon = a.icon;
          if (a.type && !existing.type) existing.type = a.type;
          if (a.hint !== undefined && !existing.hint) existing.hint = a.hint;
          if (a.initialBalance !== undefined && (existing.initialBalance === undefined || existing.initialBalance === 0)) {
            existing.initialBalance = Number(a.initialBalance || 0);
          }
        }
      }
    }

    // Anfangsbestände abgleichen
    if (incoming.initialBalances && typeof incoming.initialBalances === 'object') {
      Object.keys(incoming.initialBalances).forEach(accId => {
        if (!isAccDeleted(accId)) {
          const incBal = Number(incoming.initialBalances[accId] || 0);
          const curBal = Number(appState.initialBalances[accId] || 0);
          const accObj = existingAccMap.get(String(accId));
          if (accObj && accObj.initialBalance !== undefined) {
            appState.initialBalances[accId] = accObj.initialBalance;
          } else if (curBal === 0 && incBal !== 0) {
            appState.initialBalances[accId] = incBal;
          }
        }
      });
    }

    appState.accounts.forEach(a => {
      if (a.initialBalance !== undefined) {
        appState.initialBalances[a.id] = Number(a.initialBalance || 0);
      }
    });

    // 4. Wunschliste einpflegen & aktualisieren
    const existingWishMap = new Map(appState.wishlist.map(w => [String(w.id), w]));
    const incomingWish = incoming.wishlist || [];
    for (const w of incomingWish) {
      if (w && w.id && !isWishDeleted(w.id)) {
        const existing = existingWishMap.get(String(w.id));
        if (!existing) {
          appState.wishlist.push(w);
          existingWishMap.set(String(w.id), w);
        } else if ((w.updatedAt || 0) > (existing.updatedAt || 0)) {
          Object.assign(existing, w);
        } else if (w.fulfilled !== undefined && existing.fulfilled !== w.fulfilled && !existing.updatedAt) {
          existing.fulfilled = w.fulfilled;
        }
      }
    }

    // 5. Daueraufträge einpflegen & aktualisieren
    const existingRecMap = new Map(appState.recurring.map(r => [String(r.id), r]));
    const incomingRec = incoming.recurring || [];
    for (const r of incomingRec) {
      if (r && r.id && !isRecDeleted(r.id)) {
        const existing = existingRecMap.get(String(r.id));
        if (!existing) {
          appState.recurring.push(r);
          existingRecMap.set(String(r.id), r);
        } else if ((r.updatedAt || 0) > (existing.updatedAt || 0)) {
          Object.assign(existing, r);
        }
      }
    }

    // 6. Spartöpfe einpflegen & Salden aktualisieren
    const existingPotMap = new Map(appState.savingPots.map(p => [String(p.id), p]));
    const incomingPots = incoming.savingPots || [];
    for (const p of incomingPots) {
      if (p && p.id && !isPotDeleted(p.id)) {
        const existing = existingPotMap.get(String(p.id));
        if (!existing) {
          appState.savingPots.push(p);
          existingPotMap.set(String(p.id), p);
        } else if ((p.updatedAt || 0) > (existing.updatedAt || 0)) {
          Object.assign(existing, p);
        } else if (p.currentAmount !== undefined && !existing.updatedAt) {
          existing.currentAmount = p.currentAmount;
        }
      }
    }

    // 7. Einkaufsliste & Checkliste einpflegen & Häkchen abgleichen
    const existingShopMap = new Map(appState.shoppingList.map(s => [String(s.id), s]));
    const incomingShop = incoming.shoppingList || [];
    for (const s of incomingShop) {
      if (s && s.id && !isShopDeleted(s.id)) {
        const existing = existingShopMap.get(String(s.id));
        if (!existing) {
          appState.shoppingList.push(s);
          existingShopMap.set(String(s.id), s);
        } else if ((s.updatedAt || 0) > (existing.updatedAt || 0)) {
          Object.assign(existing, s);
        } else if (s.checked !== undefined && existing.checked !== s.checked && !existing.updatedAt) {
          existing.checked = s.checked;
        }
      }
    }

    // 8. Geliehenes & Verliehenes Geld (Peer Loans)
    const existingLoanMap = new Map(appState.peerLoans.map(l => [String(l.id), l]));
    const incomingLoans = incoming.peerLoans || [];
    for (const l of incomingLoans) {
      if (l && l.id && !isLoanDeleted(l.id)) {
        const existing = existingLoanMap.get(String(l.id));
        if (!existing) {
          appState.peerLoans.push(l);
          existingLoanMap.set(String(l.id), l);
        } else if ((l.updatedAt || 0) > (existing.updatedAt || 0)) {
          Object.assign(existing, l);
        }
      }
    }

    // 9. Budgets
    if (incoming.budgets && typeof incoming.budgets === 'object') {
      if (!appState.budgets) appState.budgets = {};
      Object.entries(incoming.budgets).forEach(([cat, val]) => {
        if (!isBudgetDeleted(cat)) {
          appState.budgets[cat] = val;
        }
      });
    }

    // 10. Benutzerdefinierte Kategorien
    if (incoming.customCategories && typeof incoming.customCategories === 'object') {
      if (!appState.customCategories) appState.customCategories = { exp: {}, inc: {}, trf: {} };
      ['exp', 'inc', 'trf'].forEach(type => {
        if (incoming.customCategories[type]) {
          if (!appState.customCategories[type]) appState.customCategories[type] = {};
          Object.assign(appState.customCategories[type], incoming.customCategories[type]);
        }
      });
    }

    // 11. Sicherheitseinstellungen
    if (incoming.securitySettings && typeof incoming.securitySettings === 'object') {
      if (!appState.securitySettings) appState.securitySettings = {};
      Object.assign(appState.securitySettings, incoming.securitySettings);
    }

    // 12. Sicherheits-Audit
    if (incoming.securityAudit && typeof incoming.securityAudit === 'object') {
      if (!appState.securityAudit) appState.securityAudit = {};
      appState.securityAudit.unlockCount = Math.max(appState.securityAudit.unlockCount || 0, incoming.securityAudit.unlockCount || 0);
      if (incoming.securityAudit.lastUnlockTime) {
        if (!appState.securityAudit.lastUnlockTime || new Date(incoming.securityAudit.lastUnlockTime) > new Date(appState.securityAudit.lastUnlockTime)) {
          appState.securityAudit.lastUnlockTime = incoming.securityAudit.lastUnlockTime;
        }
      }
    }

    // 13. Auto-Kategorisierungs-Regeln (categoryRules)
    if (Array.isArray(incoming.categoryRules) && incoming.categoryRules.length > 0) {
      if (!Array.isArray(appState.categoryRules)) appState.categoryRules = [];
      const existingRuleKeys = new Set(appState.categoryRules.map(r => r && r.id ? String(r.id) : `${(r && r.keyword || '').toLowerCase()}::${r && r.type || ''}`));
      for (const rule of incoming.categoryRules) {
        if (!rule) continue;
        const rk = rule.id ? String(rule.id) : `${(rule.keyword || '').toLowerCase()}::${rule.type || ''}`;
        if (!existingRuleKeys.has(rk)) {
          appState.categoryRules.push(JSON.parse(JSON.stringify(rule)));
          existingRuleKeys.add(rk);
        }
      }
    }

    // 14. Online-Banking-Konfiguration (ohne lokale Daten zu löschen)
    if (incoming.onlineBanking && typeof incoming.onlineBanking === 'object') {
      if (!appState.onlineBanking || typeof appState.onlineBanking !== 'object') appState.onlineBanking = {};
      Object.keys(incoming.onlineBanking).forEach(k => {
        if (incoming.onlineBanking[k] && typeof incoming.onlineBanking[k] === 'object') {
          appState.onlineBanking[k] = Object.assign({}, appState.onlineBanking[k] || {}, JSON.parse(JSON.stringify(incoming.onlineBanking[k])));
        }
      });
    }

    // 15. Benutzereinstellungen (Sprache, Währung, Theme — lokalen Gerätenamen immer behalten!)
    if (incoming.userSettings && typeof incoming.userSettings === 'object') {
      if (!appState.userSettings || typeof appState.userSettings !== 'object') appState.userSettings = {};
      const localDevName = appState.userSettings.deviceName;
      Object.keys(incoming.userSettings).forEach(k => {
        if (k === 'deviceName') return;
        if (incoming.userSettings[k] !== undefined) {
          appState.userSettings[k] = incoming.userSettings[k];
        }
      });
      if (localDevName) appState.userSettings.deviceName = localDevName;
    }
  },

  // 9. HILFSFUNKTIONEN (ARRAYBUFFER & BASE64)
  uint8ArrayToBase64(bytes) {
    let binary = '';
    const len = bytes.byteLength;
    const chunkSize = 8192;
    for (let i = 0; i < len; i += chunkSize) {
      const chunk = bytes.subarray(i, Math.min(i + chunkSize, len));
      binary += String.fromCharCode.apply(null, chunk);
    }
    return btoa(binary);
  },

  base64ToUint8Array(base64) {
    const binary = atob(base64);
    const len = binary.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }
};

// Global bereitstellen
if (typeof window !== 'undefined') {
  window.SyncEngine = SyncEngine;
}
if (typeof module !== 'undefined' && module.exports) {
  module.exports = SyncEngine;
}


// Automatische Persistenz-Wiederherstellung für WebViews & Android
if (typeof window !== 'undefined') {
  const initSyncPersistence = () => {
    try {
      if (typeof SyncEngine !== 'undefined' && typeof SyncEngine.restorePersistentState === 'function') {
        SyncEngine.restorePersistentState();
      }
    } catch (e) {}
  };
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', initSyncPersistence);
    } else {
      initSyncPersistence();
    }
  } else {
    initSyncPersistence();
  }
  if (typeof window.addEventListener === 'function') {
    window.addEventListener('load', initSyncPersistence);
  }
  setTimeout(initSyncPersistence, 150);
  setTimeout(initSyncPersistence, 600);
  setTimeout(initSyncPersistence, 1500);
}
