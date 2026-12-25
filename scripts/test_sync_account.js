/**
 * Umfassende Test-Suite für Sync-Konto v3 (Benutzername & Passwort)
 * + Offline-unabhängiger Multi-Broker-Quorum-Sync + MQTT 3.1.1 Streaming/Chunking + 16-Felder-Merge
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { webcrypto } = require('crypto');

const rootDir = path.resolve(__dirname, '..');
const androidWwwDir = path.resolve(rootDir, '..', 'BarrierefreieFinanzApp-Android', 'www');
const syncEngineSrc = fs.readFileSync(path.join(rootDir, 'sync_engine.js'), 'utf8');
const htmlSrc = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8');
const appJsSrc = fs.readFileSync(path.join(rootDir, 'app.js'), 'utf8');

// =============================================================================
// IN-MEMORY MULTI-BROKER MQTT 3.1.1 SERVER (SIMULIERT ECHTE BROKER-NETZWERKE)
// =============================================================================
class MockMqttBrokerNetwork {
  constructor() {
    this.brokers = new Map(); // url -> { online: true, retained: Map(topic -> payload), clients: Set }
  }

  addBroker(url) {
    this.brokers.set(url, { online: true, retained: new Map(), clients: new Set(), coalesceRetained: false });
  }

  wipeBroker(url) {
    const b = this.brokers.get(url);
    if (b) b.retained.clear();
  }

  setBrokerOnline(url, online) {
    const b = this.brokers.get(url);
    if (b) b.online = online;
  }

  setCoalesceMode(url, enabled) {
    const b = this.brokers.get(url);
    if (b) b.coalesceRetained = enabled;
  }

  createWebSocketClass() {
    const network = this;
    const enc = new TextEncoder();
    const dec = new TextDecoder();

    function encodeRemLen(len) {
      const out = [];
      let x = len;
      do {
        let b = x % 128;
        x = Math.floor(x / 128);
        if (x > 0) b |= 0x80;
        out.push(b);
      } while (x > 0);
      return out;
    }

    function buildPublishPacket(topic, payloadStr, retain = true, qos = 0) {
      const tBytes = enc.encode(topic);
      const pBytes = enc.encode(payloadStr);
      const remLen = 2 + tBytes.length + (qos > 0 ? 2 : 0) + pBytes.length;
      const lenBytes = encodeRemLen(remLen);
      const out = new Uint8Array(1 + lenBytes.length + remLen);
      let o = 0;
      out[o++] = 0x30 | ((qos & 3) << 1) | (retain ? 1 : 0);
      for (const b of lenBytes) out[o++] = b;
      out[o++] = (tBytes.length >> 8) & 0xff;
      out[o++] = tBytes.length & 0xff;
      out.set(tBytes, o); o += tBytes.length;
      if (qos > 0) { out[o++] = 0x00; out[o++] = 0x01; }
      out.set(pBytes, o);
      return out;
    }

    function matchTopic(pattern, topic) {
      if (pattern === topic) return true;
      if (pattern.endsWith('/#')) {
        const prefix = pattern.slice(0, -2);
        return topic === prefix || topic.startsWith(prefix + '/');
      }
      return false;
    }

    class MockWebSocket {
      constructor(url) {
        this.url = url;
        this.readyState = 0; // CONNECTING
        this.binaryType = 'arraybuffer';
        this.subs = new Set();
        const broker = network.brokers.get(url);
        setTimeout(() => {
          if (!broker || !broker.online) {
            this.readyState = 3;
            if (this.onerror) this.onerror(new Error('Broker offline'));
            if (this.onclose) this.onclose();
            return;
          }
          this.readyState = 1; // OPEN
          broker.clients.add(this);
          if (this.onopen) this.onopen();
        }, 5);
      }

      _deliver(uint8) {
        if (this.readyState !== 1 || !this.onmessage) return;
        const copy = uint8.buffer.slice(uint8.byteOffset, uint8.byteOffset + uint8.byteLength);
        this.onmessage({ data: copy });
      }

      send(packet) {
        const data = packet instanceof Uint8Array ? packet : new Uint8Array(packet);
        const broker = network.brokers.get(this.url);
        if (!broker || !broker.online) return;

        const firstByte = data[0];
        const type = firstByte >> 4;
        let offset = 1;
        let mult = 1;
        let remLen = 0;
        let b;
        do {
          b = data[offset++];
          remLen += (b & 0x7f) * mult;
          mult *= 128;
        } while ((b & 0x80) !== 0);
        const body = data.subarray(offset, offset + remLen);

        if (type === 1) { // CONNECT
          setTimeout(() => this._deliver(new Uint8Array([0x20, 0x02, 0x00, 0x00])), 2);
        } else if (type === 8) { // SUBSCRIBE
          const pidMsb = body[0];
          const pidLsb = body[1];
          const tLen = (body[2] << 8) | body[3];
          const pattern = dec.decode(body.subarray(4, 4 + tLen));
          this.subs.add(pattern);
          setTimeout(() => {
            // SUBACK
            const suback = new Uint8Array([0x90, 0x03, pidMsb, pidLsb, 0x01]);
            const matchingPackets = [];
            for (const [topic, payload] of broker.retained.entries()) {
              if (matchTopic(pattern, topic)) {
                matchingPackets.push(buildPublishPacket(topic, payload, true, 0));
              }
            }
            if (broker.coalesceRetained && matchingPackets.length > 0) {
              // Teste explizit das Coalescing von SUBACK + mehreren Retained PUBLISH Paketen in EINEM Frame!
              const totalLen = suback.length + matchingPackets.reduce((s, p) => s + p.length, 0);
              const coalesced = new Uint8Array(totalLen);
              let off = 0;
              coalesced.set(suback, off); off += suback.length;
              for (const pkt of matchingPackets) {
                coalesced.set(pkt, off); off += pkt.length;
              }
              this._deliver(coalesced);
            } else {
              this._deliver(suback);
              for (const pkt of matchingPackets) {
                this._deliver(pkt);
              }
            }
          }, 5);
        } else if (type === 3) { // PUBLISH
          const qos = (firstByte >> 1) & 3;
          const retain = (firstByte & 1) === 1;
          let p = 0;
          const tLen = (body[p] << 8) | body[p + 1]; p += 2;
          const topic = dec.decode(body.subarray(p, p + tLen)); p += tLen;
          let pidMsb = 0, pidLsb = 0;
          if (qos > 0) { pidMsb = body[p++]; pidLsb = body[p++]; }
          const payloadStr = dec.decode(body.subarray(p));
          if (retain) {
            if (payloadStr.length === 0) broker.retained.delete(topic);
            else broker.retained.set(topic, payloadStr);
          }
          if (qos === 1) {
            setTimeout(() => this._deliver(new Uint8Array([0x40, 0x02, pidMsb, pidLsb])), 3);
          }
          // Live-Auslieferung an verbundene Abonnenten
          for (const client of broker.clients) {
            for (const pat of client.subs) {
              if (matchTopic(pat, topic)) {
                client._deliver(buildPublishPacket(topic, payloadStr, false, 0));
                break;
              }
            }
          }
        } else if (type === 12) { // PINGREQ
          this._deliver(new Uint8Array([0xd0, 0x00]));
        }
      }

      close() {
        const broker = network.brokers.get(this.url);
        if (broker) broker.clients.delete(this);
        if (this.readyState !== 3) {
          this.readyState = 3;
          if (this.onclose) this.onclose();
        }
      }
    }
    MockWebSocket.OPEN = 1;
    MockWebSocket.CLOSED = 3;
    return MockWebSocket;
  }
}

// Isoliertes Gerät (PC oder Smartphone) simulieren
function createVirtualDevice(name, isAndroid, MockWS, initialState = null) {
  const store = { haushaltsbuch_sync_devicename: name };
  const nativePrefs = {};
  const ls = {
    getItem: (k) => (k in store ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
    removeItem: (k) => { delete store[k]; }
  };

  let stateRef = initialState;
  let unlocked = Boolean(initialState);

  const ctxWindow = {
    __IS_ANDROID__: isAndroid,
    __DISK_VAULT__: initialState ? { salt: 'mockSalt', vault: 'mockEnc' } : null,
    navigator: { userAgent: isAndroid ? 'Android' : 'Windows' },
    AndroidBiometrics: isAndroid ? {
      getPreference: (k) => (k in nativePrefs ? nativePrefs[k] : null),
      setPreference: (k, v) => { nativePrefs[k] = String(v); },
      removePreference: (k) => { delete nativePrefs[k]; }
    } : undefined
  };

  if (initialState) {
    store.barrierefreie_finanzen_enc_v1 = 'mockEnc';
    store.barrierefreie_finanzen_salt_v1 = 'mockSalt';
  }

  let savedCount = 0;
  let unlockedCalled = false;

  const wrapperCode = `
    let cryptoKey = ${unlocked ? '{}' : 'null'};
    let appState = ${initialState ? JSON.stringify(initialState) : 'null'};
    let currentSaltBase64 = 'mockSalt';
    const deriveKey = async () => ({ mockKey: true });
    const arrayBufferToBase64 = () => 'bW9ja1NhbHQ=';
    const saveStateToEncryptedStorage = async () => { __onSave(appState); };
    const unlockApp = () => { __onUnlock(appState); };
    const announceNVDA = () => {};
    const updateSyncConnectedUI = () => {};
    ${syncEngineSrc}
    return {
      SyncEngine,
      MiniMqttClient,
      getAppState: () => appState,
      setAppState: (s) => { appState = s; cryptoKey = s ? {} : null; }
    };
  `;

  const factory = new Function(
    'localStorage', 'window', 'navigator', 'crypto', 'WebSocket', 'document',
    '__onSave', '__onUnlock',
    wrapperCode
  );

  const mockDocument = {
    readyState: 'complete',
    getElementById: () => null,
    addEventListener: () => {}
  };

  const ctx = factory(
    ls, ctxWindow, ctxWindow.navigator, webcrypto, MockWS, mockDocument,
    (st) => {
      stateRef = st;
      savedCount++;
      store.barrierefreie_finanzen_enc_v1 = 'savedEnc';
      store.barrierefreie_finanzen_salt_v1 = 'savedSalt';
    },
    (st) => {
      stateRef = st;
      unlockedCalled = true;
    }
  );

  return {
    name,
    store,
    nativePrefs,
    window: ctxWindow,
    engine: ctx.SyncEngine,
    MiniMqttClient: ctx.MiniMqttClient,
    getAppState: ctx.getAppState,
    setAppState: ctx.setAppState,
    getSavedCount: () => savedCount,
    wasUnlocked: () => unlockedCalled
  };
}

async function runTests() {
  console.log('=== TEST SUITE: SYNC-KONTO v3 & OFFLINE-UNABHÄNGIGER MULTI-BROKER SYNC ===');

  // 1. HTML & JS Vollständigkeitsprüfung (Desktop + Android Parität)
  const requiredHtmlIds = [
    'sync-account-card',
    'sync-account-form',
    'sync-account-username',
    'sync-account-password',
    'sync-account-logged-in',
    'sync-account-logged-out',
    'sync-account-display-user',
    'sync-account-fingerprint',
    'sync-account-devices-list',
    'btn-sync-account-now',
    'btn-sync-account-push-master',
    'btn-sync-account-logout',
    'lock-sync-account-form',
    'lock-sync-username',
    'lock-sync-password',
    'lock-sync-account-connected',
    'btn-lock-sync-account-now'
  ];
  for (const id of requiredHtmlIds) {
    assert(htmlSrc.includes(`id="${id}"`), `Desktop index.html missing id="${id}"`);
  }
  if (fs.existsSync(androidWwwDir)) {
    const androidHtml = fs.readFileSync(path.join(androidWwwDir, 'index.html'), 'utf8');
    const androidSync = fs.readFileSync(path.join(androidWwwDir, 'sync_engine.js'), 'utf8');
    const androidApp = fs.readFileSync(path.join(androidWwwDir, 'app.js'), 'utf8');
    for (const id of requiredHtmlIds) {
      assert(androidHtml.includes(`id="${id}"`), `Android www/index.html missing id="${id}"`);
    }
    assert.strictEqual(androidSync, syncEngineSrc, 'Android www/sync_engine.js must match Desktop sync_engine.js');
    assert(androidApp.includes('handleSyncAccountLogin'), 'Android www/app.js missing handleSyncAccountLogin');
  }
  assert(appJsSrc.includes('handleSyncAccountLogin'), 'Desktop app.js missing handleSyncAccountLogin');
  assert(appJsSrc.includes('handleLockSyncAccountLogin'), 'Desktop app.js missing handleLockSyncAccountLogin');
  console.log('✓ 1. Desktop & Android UI/Code parity verified.');

  // 2. Deterministische Zero-Knowledge PBKDF2 Schlüsselableitung (Benutzername & Passwort)
  const net = new MockMqttBrokerNetwork();
  const brokerUrls = [
    'wss://broker.emqx.io:8084/mqtt',
    'wss://broker.hivemq.com:8884/mqtt',
    'wss://test.mosquitto.org:8081',
    'wss://mqtt.eclipseprojects.io:443/mqtt'
  ];
  brokerUrls.forEach(u => net.addBroker(u));
  // Broker 1 simuliert TCP/WS Packet Coalescing (mehrere Retained-Pakete in EINEM WS-Frame!)
  net.setCoalesceMode(brokerUrls[0], true);
  const MockWS = net.createWebSocketClass();

  const devTest = createVirtualDevice('Test-PC', false, MockWS, null);
  const c1 = await devTest.engine.deriveAccountCredentials('Laurin.Finanzen', 'MeinSicheresPasswort2026!');
  const c2 = await devTest.engine.deriveAccountCredentials('  laurin.finanzen ', 'MeinSicheresPasswort2026!');
  const cWrongPass = await devTest.engine.deriveAccountCredentials('laurin.finanzen', 'AnderesPasswort999!');
  const cOtherUser = await devTest.engine.deriveAccountCredentials('max.muster', 'MeinSicheresPasswort2026!');

  assert.strictEqual(c1.channelId, c2.channelId, 'Normalized username + same password must yield identical channelId');
  assert.strictEqual(c1.syncSecret, c2.syncSecret, 'Normalized username + same password must yield identical syncSecret');
  assert.strictEqual(c1.fingerprint, c2.fingerprint, 'Account fingerprint must match across devices');
  assert.notStrictEqual(c1.channelId, cWrongPass.channelId, 'Different password MUST isolate into completely different channelId');
  assert.notStrictEqual(c1.syncSecret, cWrongPass.syncSecret, 'Different password MUST yield completely different syncSecret');
  assert.notStrictEqual(c1.channelId, cOtherUser.channelId, 'Different username MUST isolate channelId');

  // Validierung für zu kurze Eingaben
  await assert.rejects(() => devTest.engine.deriveAccountCredentials('ab', '123456'), /mindestens 3 Zeichen/);
  await assert.rejects(() => devTest.engine.deriveAccountCredentials('abc', '12345'), /mindestens 6 Zeichen/);
  console.log('✓ 2. Zero-Knowledge PBKDF2 key derivation & isolation verified.');

  // 3. Komprimierte AES-256-GCM Verschlüsselung (Gzip+Base64) & Legacy-Hex Abwärtskompatibilität
  const sampleObj = { hello: 'welt', items: Array.from({ length: 80 }, (_, i) => ({ id: i, text: 'Wocheneinkauf Rewe Markt ' + i })) };
  const encCompact = await devTest.engine.encrypt(sampleObj, c1.syncSecret, { compact: true });
  const encLegacy = await devTest.engine.encrypt(sampleObj, c1.syncSecret, { compact: false });
  assert.strictEqual(encCompact.enc, 'b64', 'Compact encryption must use Base64');
  assert(JSON.stringify(encCompact).length < JSON.stringify(encLegacy).length * 0.4,
    `Compact gzip+b64 (${JSON.stringify(encCompact).length}B) should be >60% smaller than legacy hex (${JSON.stringify(encLegacy).length}B)`);
  const decCompact = await devTest.engine.decrypt(encCompact, c1.syncSecret);
  const decLegacy = await devTest.engine.decrypt(encLegacy, c1.syncSecret);
  assert.deepStrictEqual(decCompact, sampleObj);
  assert.deepStrictEqual(decLegacy, sampleObj);
  await assert.rejects(() => devTest.engine.decrypt(encCompact, cWrongPass.syncSecret), 'Wrong password must fail AES-GCM decryption');
  console.log(`✓ 3. Gzip+Base64 compact E2EE (${JSON.stringify(encCompact).length}B vs legacy ${JSON.stringify(encLegacy).length}B) & legacy compat verified.`);

  // 4. ENDE-ZU-ENDE OFFLINE-UNABHÄNGIGER SYNC (PC SPEICHERT & GEHT AUS -> BROKER 1 NEUSTART -> HANDY STARTET NEU & HOLT NEUESTES!)
  const pcInitialState = {
    accounts: [{ id: 'bank', name: 'Girokonto', type: 'giro', initialBalance: 1500, isDefault: true, updatedAt: 100 }],
    initialBalances: { bank: 1500 },
    transactions: [
      { id: 'tx_1', date: '2026-12-20', amount: 42.5, desc: 'Rewe Einkauf', updatedAt: 1000 },
      { id: 'tx_del', date: '2026-12-19', amount: 10, desc: 'Wird gelöscht', updatedAt: 900 }
    ],
    recurring: [{ id: 'rec_1', name: 'Miete', amount: 650, updatedAt: 1000 }],
    savingPots: [{ id: 'pot_1', name: 'Notgroschen', currentAmount: 500, targetAmount: 2000, updatedAt: 1000 }],
    shoppingList: [{ id: 'shop_1', name: 'Hafermilch', checked: false, updatedAt: 1000 }],
    peerLoans: [],
    wishlist: [],
    budgets: { Lebensmittel: 350 },
    customCategories: { exp: { Sonstiges: ['Kiosk'] }, inc: {}, trf: {} },
    categoryRules: [{ id: 'rule_1', keyword: 'rewe', type: 'exp', main: 'Lebensmittel' }],
    onlineBanking: { paypal: { autoSync: false } },
    userSettings: { language: 'de', currency: 'EUR', deviceName: 'PC von Laurin' },
    deletedEntities: { transactions: { tx_old_deleted: 800 }, recurring: {}, wishlist: {}, shoppingList: {}, savingPots: {}, peerLoans: {}, accounts: {}, budgets: {} }
  };

  // PC meldet sich im Sync-Konto an (lädt Daten auf alle 4 Broker hoch)
  const pcDev = createVirtualDevice('PC von Laurin', false, MockWS, pcInitialState);
  const pcLoginRes = await pcDev.engine.loginSyncAccount('Laurin', 'Geheim1234!');
  assert.strictEqual(pcLoginRes.account.username, 'laurin');
  // PC schaltet sich KOMPLETT AUS (stopAccountListener)!
  pcDev.engine.stopAccountListener();
  pcDev.engine.stopListening();

  // Simuliere: Broker #1 (emqx) startet neu & verliert alle Retained-Nachrichten, Broker #3 ist offline!
  net.wipeBroker(brokerUrls[0]);
  net.setBrokerOnline(brokerUrls[2], false);

  // Neues, komplett leeres Android-Handy startet Stunden später (PC ist AUS!) und meldet sich mit demselben Benutzername + Passwort an!
  const phoneDev = createVirtualDevice('Samsung A55', true, MockWS, null);
  const phoneLoginRes = await phoneDev.engine.loginSyncAccount('laurin', 'Geheim1234!');
  assert(phoneLoginRes.pullResult.ok, 'Phone login pull must succeed even with PC off, Broker 1 wiped, Broker 3 down');
  assert(phoneDev.wasUnlocked(), 'Fresh phone should auto-create vault and unlock from cloud snapshot');

  const phoneState = phoneDev.getAppState();
  assert.strictEqual(phoneState.transactions.length, 2, 'Phone should have received all 2 PC transactions');
  assert.strictEqual(phoneState.savingPots.length, 1, 'Phone should have received savingPots');
  assert.strictEqual(phoneState.categoryRules.length, 1, 'Phone should have received categoryRules');
  assert.strictEqual(phoneState.userSettings.deviceName, undefined, 'PC deviceName must NOT overwrite Phone deviceName');
  assert(phoneDev.nativePrefs.haushaltsbuch_sync_account, 'Android SharedPreferences must persist sync account');

  // Prüfe Self-Healing: Broker #1 (der leer war!) wurde vom Handy automatisch wieder mit dem neuesten Stand geheilt!
  const baseTopic = pcDev.engine.getAccountBaseTopic(pcLoginRes.account.channelId);
  assert(net.brokers.get(brokerUrls[0]).retained.has(`${baseTopic}/latest`), 'Broker 1 must be self-healed by Phone!');
  console.log('✓ 4. Offline-independent initial restore (PC OFF + Broker 1 wiped + Broker 3 down) & Self-Healing verified!');

  // 5. Handy bearbeitet Buchung, fügt neue Ausgabe hinzu & löscht tx_del (Tombstone), geht dann AUS -> PC startet später und holt sich automatisch das Neueste!
  phoneState.transactions[0].amount = 49.99;
  phoneState.transactions[0].updatedAt = 2000;
  phoneState.transactions.push({ id: 'tx_mobile_1', date: '2026-12-24', amount: 8.5, desc: 'Bäcker Unterwegs', updatedAt: 2100 });
  phoneState.transactions = phoneState.transactions.filter(t => t.id !== 'tx_del');
  phoneState.deletedEntities.transactions.tx_del = 2200;

  const phonePush = await phoneDev.engine.pushAccountState();
  assert(phonePush.ok && phonePush.confirmedBrokers >= 3, 'Phone QoS 1 push must be confirmed by reachable brokers');
  phoneDev.engine.stopAccountListener(); // Handy ist jetzt AUS!

  // PC macht gleichzeitig eine eigene Offline-Buchung bevor er wieder online geht!
  const pcState = pcDev.getAppState();
  pcState.transactions.push({ id: 'tx_pc_offline', date: '2026-12-23', amount: 120, desc: 'Offline PC Buchung', updatedAt: 1950 });

  // PC geht wieder an (Handy ist AUS!) und holt sich automatisch das Neueste
  const pcPull = await pcDev.engine.pullAccountLatest();
  assert(pcPull.ok && pcPull.applied >= 1, 'PC must automatically pull Phone changes while Phone is OFF');

  const mergedPcTx = pcDev.getAppState().transactions;
  const tx1 = mergedPcTx.find(t => t.id === 'tx_1');
  const txMob = mergedPcTx.find(t => t.id === 'tx_mobile_1');
  const txOff = mergedPcTx.find(t => t.id === 'tx_pc_offline');
  const txDel = mergedPcTx.find(t => t.id === 'tx_del');

  assert.strictEqual(tx1.amount, 49.99, 'PC must get Phone updated amount (49.99)');
  assert(txMob && txMob.desc === 'Bäcker Unterwegs', 'PC must get Phone new transaction');
  assert(txOff && txOff.desc === 'Offline PC Buchung', 'PC offline transaction must be preserved during merge');
  assert(!txDel, 'Tombstone deletion of tx_del from Phone must delete tx_del on PC');

  // Prüfe, dass PC das Handy automatisch in seiner Konto-Geräteliste entdeckt hat!
  const pcKnownDevs = pcDev.engine.getKnownAccountDevices();
  assert(pcKnownDevs.some(d => d.name === 'Samsung A55'), 'PC must automatically discover Samsung A55 in Sync-Konto');
  console.log('✓ 5. Bidirectional offline merge, tombstone deletion, and auto device discovery verified!');

  // 6. Sehr großer Tresor (> 42 KB nach Kompression) -> Automatisches Chunking & Reassembly + SHA-256 Prüfung
  const hugeState = JSON.parse(JSON.stringify(pcDev.getAppState()));
  hugeState.transactions = [];
  for (let i = 0; i < 650; i++) {
    // Hohe Entropie pro Eintrag, damit auch nach Gzip > 45 KB entsteht
    const randStr = webcrypto.getRandomValues(new Uint8Array(64)).reduce((s, b) => s + b.toString(16).padStart(2, '0'), '');
    hugeState.transactions.push({ id: 'huge_' + i, date: '2026-12-24', amount: i + 0.5, desc: randStr, updatedAt: 5000 + i });
  }
  pcDev.setAppState(hugeState);
  const hugePush = await pcDev.engine.pushAccountState();
  assert(hugePush.ok, 'Huge chunked vault push must succeed');

  // Prüfen ob tatsächlich Chunk-Topics angelegt wurden
  const chunkTopics = Array.from(net.brokers.get(brokerUrls[0]).retained.keys()).filter(k => k.includes('/chunks/'));
  assert(chunkTopics.length >= 2, `Expected chunked storage (>=2 chunks), got ${chunkTopics.length}`);

  // Drittes Gerät (Laptop) meldet sich neu an und lädt den riesigen Chunked-Tresor + Handy-Slot (650 + 2 = 652)!
  const laptopDev = createVirtualDevice('Laptop von Laurin', false, MockWS, null);
  const laptopLogin = await laptopDev.engine.loginSyncAccount('LAURIN', 'Geheim1234!');
  assert(laptopLogin.pullResult.ok, 'Laptop must reassemble chunked snapshot cleanly');
  const laptopHugeCount = laptopDev.getAppState().transactions.filter(t => String(t.id).startsWith('huge_')).length;
  assert.strictEqual(laptopHugeCount, 650, 'Laptop must receive all 650 high-entropy transactions via chunking');
  assert.strictEqual(laptopDev.getAppState().transactions.length, 652, 'Laptop must also preserve the 2 non-deleted phone transactions from phone slot');
  laptopDev.engine.stopAccountListener();
  console.log(`✓ 6. Large vault transparent chunking (${chunkTopics.length} chunks), coalesced WS framing & SHA-256 reassembly verified!`);

  // 7. Zwei Geräte mit IDENTISCHEM Gerätenamen ("PC von Laurin") dürfen sich NICHT mehr ignorieren (deviceId Fix!)
  // + Test Master Force-Overwrite (exakt 650)
  const masterPush = await pcDev.engine.pushAccountState(null, { forceOverwrite: true });
  assert(masterPush.ok, 'Master forceOverwrite push must succeed');
  const secondSameNamePc = createVirtualDevice('PC von Laurin', false, MockWS, {
    accounts: [{ id: 'bank', name: 'Girokonto', type: 'giro', initialBalance: 0, isDefault: true, updatedAt: 1 }],
    initialBalances: { bank: 0 },
    transactions: [{ id: 'old_local_only', date: '2020-01-01', amount: 1, desc: 'Veraltet', updatedAt: 1 }],
    recurring: [], savingPots: [], shoppingList: [], peerLoans: [], wishlist: [],
    budgets: {}, customCategories: { exp: {}, inc: {}, trf: {} }, deletedEntities: {}
  });
  await secondSameNamePc.engine.loginSyncAccount('laurin', 'Geheim1234!');
  assert.strictEqual(secondSameNamePc.getAppState().transactions.length, 650, 'Device with identical display name must receive exact 650 Master transactions via unique deviceId');
  secondSameNamePc.engine.stopAccountListener();
  console.log('✓ 7. Unique deviceId & Master forceOverwrite verified (same-name devices sync cleanly)!');

  // 8. Abmelden löscht Sync-Zugang ohne lokale Daten anzutasten
  laptopDev.engine.logoutSyncAccount();
  assert.strictEqual(laptopDev.engine.hasSyncAccount(), false);
  assert.strictEqual(laptopDev.getAppState().transactions.length, 652, 'Logout must NEVER delete local financial data');
  console.log('✓ 8. Clean logout preserves all local financial data!');

  // 9. Regressions-Test: Schnelle parallele Pushes (busy-Queue) dürfen keine Buchung verlieren + kein Ping-Pong
  const busyState = JSON.parse(JSON.stringify(pcDev.getAppState()));
  busyState.transactions = [
    { id: 'tx_q1', date: '2026-12-25', amount: 12.5, desc: 'Schnell 1', updatedAt: 9001 }
  ];
  pcDev.setAppState(busyState);
  const pA = pcDev.engine.pushAccountState(null, { silent: true });
  busyState.transactions.push({ id: 'tx_q2', date: '2026-12-25', amount: 19.9, desc: 'Schnell 2', updatedAt: 9002 });
  pcDev.setAppState(busyState);
  const pB = pcDev.engine.pushAccountState(null, { silent: true });
  await Promise.all([pA, pB]);
  await new Promise(r => setTimeout(r, 800));
  const checkDev = createVirtualDevice('Handy QuickCheck', true, MockWS, null);
  await checkDev.engine.loginSyncAccount('laurin', 'Geheim1234!');
  assert(checkDev.getAppState().transactions.some(t => t.id === 'tx_q2'), 'Queued busy push tx_q2 must reach second device');
  checkDev.engine.stopAccountListener();
  console.log('✓ 9. Rapid concurrent push queuing (no dropped busy saves) verified!');

  // 10. Regressions-Test: Gesperrtes Handy mit bestehendem Tresor markiert Snapshot NICHT vor Entsperrung als gesehen
  const lockedPhone = createVirtualDevice('Handy Gesperrt', true, MockWS, null);
  lockedPhone.store.barrierefreie_finanzen_enc_v1 = 'mock_enc';
  lockedPhone.store.barrierefreie_finanzen_salt_v1 = 'mock_salt';
  const lockedLogin = await lockedPhone.engine.loginSyncAccount('laurin', 'Geheim1234!');
  assert(lockedLogin.pullResult.pending >= 1, 'Locked device with existing vault must queue incoming updates as pending');
  assert(!lockedPhone.store.haushaltsbuch_sync_v3_seen, 'Locked device must NOT mark snapshots seen before unlock');
  assert(lockedPhone.engine.getPendingSyncQueue().length >= 1, 'Pending sync queue must hold incoming updates until unlock');
  lockedPhone.engine.stopAccountListener();
  console.log('✓ 10. Locked device pending queue (no premature seen-marking) verified!');

  console.log('\n===============================================================');
  console.log('ALL SYNC-KONTO v3 & OFFLINE MULTI-BROKER TESTS PASSED 100%!');
  console.log('===============================================================');
  process.exit(0);
}

runTests().catch(err => {
  console.error('❌ SYNC-KONTO TEST FAILED:', err);
  process.exit(1);
});
