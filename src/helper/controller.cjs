'use strict';
// Connects chat activity, the selected device, lighting, key presses, settings and the
// setup page's layer offer.
const crypto = require('node:crypto');
const { Client, PERMISSION_REVOKED_MESSAGE } = require('../input/client.cjs');
const { Devices } = require('../domain/devices.cjs');
const { Sessions, normalizeHook } = require('../domain/sessions.cjs');
const { Lighting } = require('../domain/lighting.cjs');
const { Gestures } = require('../domain/gestures.cjs');
const { cursorLayer } = require('../resources/layers/platform.cjs');
const { describeControls } = require('./controls.cjs');

const DEFAULTS = { brightness: 0.8, dimAfterSeconds: 0, offAfterSeconds: 180, agentKeyMode: 'recent', pinnedChats: [] };
// Exact messages from @worklouder/input-kit (input-client.js, notifications.js); update if Input Kit rewords them.
const DEVICE_INFO_ERRORS = new Set(['Input returned invalid device information', 'Input sent an invalid deviceInfoChanged event']);
const SETTING_NAMES = Object.keys(DEFAULTS);
const AGENT_KEY_MODES = ['recent', 'priority', 'pinned'];
const MAX_TIMER_SECONDS = 3600;
const DIMMED = 0.2;
const AGENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AGENT_KEY = /^cursor\.agent\.([1-6])$/;
const DIAL_STEPS = { 'cursor.dial.cw': 1, 'cursor.dial.ccw': -1 };

function agentUrl(id) {
  if (typeof id !== 'string' || !AGENT_ID.test(id)) throw new Error('This chat does not have a supported Cursor agent link.');
  return `cursor://anysphere.cursor-deeplink/agent?id=${encodeURIComponent(id)}`;
}

function validSettings(settings) {
  const timerValid = (value) => Number.isFinite(value) && value >= 0 && value <= MAX_TIMER_SECONDS;
  const pinnedValid = Array.isArray(settings.pinnedChats) && settings.pinnedChats.length <= 6
    && settings.pinnedChats.every((id) => typeof id === 'string' && id.length <= 256);
  return Number.isFinite(settings.brightness) && settings.brightness >= 0 && settings.brightness <= 1
    && timerValid(settings.dimAfterSeconds) && timerValid(settings.offAfterSeconds)
    && AGENT_KEY_MODES.includes(settings.agentKeyMode) && pinnedValid;
}

class Controller {
  constructor(store, options = {}) {
    this.store = store;
    this.client = options.client ?? new Client(store.credentials());
    this.platform = options.platform ?? process.platform;
    this.defaultLayer = options.defaultLayer ?? cursorLayer(this.platform);
    this.autoAuthorize = options.autoAuthorize ?? true;
    // Ask Input for permission by itself only on the very first run.
    this.firstSetupAuthorization = this.autoAuthorize && Object.keys(store.data).length === 0;
    this.openUrl = options.openUrl ?? (async () => { throw new Error('Opening Cursor is unavailable'); });
    this.openSetup = options.openSetup ?? (async () => {});
    this.sessions = new Sessions();
    this.activity = Date.now();
    this.lastAction = null;

    const revoked = store.data.inputPermissionRevoked === true;
    if (revoked) this.client.permissionRevoked = true;
    this.lastError = revoked ? PERMISSION_REVOKED_MESSAGE : null;

    const fault = (error) => this.fault(error);
    this.devices = new Devices(this.client, (error) => {
      if (error) this.fault(error);
      else if (DEVICE_INFO_ERRORS.has(this.lastError)) this.lastError = null;
      this.lighting?.reset();
    });
    this.lighting = new Lighting(this.client, () => this.lightingTarget(), fault);
    this.gestures = new Gestures((id, gesture) => { void this.dispatch(id, gesture).catch(fault); });
    this.listen(fault);
  }

  listen(fault) {
    // A different selected device must not finish a gesture started on the previous one.
    const clearGesturesIfDeviceChanged = (previous) => { if (this.deviceId() !== previous) this.gestures.clear(); };
    this.client.on('fault', fault);
    this.client.on('status', () => {
      if (this.client.authenticated) return;
      this.devices.clear();
      this.gestures.clear();
      this.lighting.reset();
    });
    this.client.on('connected', () => {
      this.lighting.reset();
      void this.devices.refresh().catch(fault);
    });
    this.client.on('devicesUpdated', ({ devices }) => {
      const previous = this.deviceId();
      const replacing = this.devices.replace(devices);
      clearGesturesIfDeviceChanged(previous);
      void replacing.then(() => clearGesturesIfDeviceChanged(previous)).catch(fault);
    });
    this.client.on('deviceInfoChanged', (event) => {
      const previous = this.deviceId();
      this.devices.update(event);
      clearGesturesIfDeviceChanged(previous);
    });
    this.client.on('keyTriggered', (event) => {
      if (this.deviceId() && event?.deviceId === this.deviceId()) this.gestures.receive(event.identifier, event.action);
    });
  }

  fault(error) {
    const message = String(error?.message ?? 'Device operation failed');
    // A later bad device snapshot must not cover a connection that already has device info.
    // Devices.replace guards getDeviceInfo; this also covers invalid deviceInfoChanged events.
    if (this.devices?.info.size > 0 && DEVICE_INFO_ERRORS.has(message)) return;
    this.lastError = message;
  }

  settings() { return { ...DEFAULTS, ...this.store.data.settings }; }

  slots() {
    const settings = this.settings();
    return this.sessions.slots(settings.agentKeyMode, settings.pinnedChats);
  }

  // The chosen device when it's connected, otherwise the first connected device.
  deviceId() {
    const serial = this.store.data.selectedSerial;
    const selected = serial ? this.devices.list.find((device) => this.devices.info.get(device.id)?.serialNumber === serial) : undefined;
    return (selected ?? this.devices.list[0])?.id;
  }

  // What the Agent Keys should show now, after dimming and the off timer.
  lightingTarget() {
    const deviceId = this.deviceId();
    if (!deviceId) return null;
    const settings = this.settings();
    const idleSeconds = (Date.now() - this.activity) / 1000;
    let factor = 1;
    if (settings.offAfterSeconds > 0 && idleSeconds >= settings.offAfterSeconds) factor = 0;
    else if (settings.dimAfterSeconds > 0 && idleSeconds >= settings.dimAfterSeconds) factor = DIMMED;
    return { deviceId, slots: this.slots(), selectedId: this.sessions.selectedId, brightness: settings.brightness * factor };
  }

  flushLighting() { void this.lighting.flush().catch((error) => this.fault(error)); }

  async start() {
    await this.client.connect().catch((error) => this.fault(error));
    if (this.firstSetupAuthorization && !this.client.authenticated && this.client.state === 'unpaired') {
      this.firstSetupAuthorization = false;
      await this.pair().catch((error) => this.fault(error));
    }
    this.timer = setInterval(() => this.flushLighting(), 1000);
    this.timer.unref?.();
  }

  async pair() {
    if (this.pairing) return this.pairing;
    if (this.store.data.inputAuthorizationAttempted !== true) {
      await this.store.update((data) => { data.inputAuthorizationAttempted = true; });
    }
    this.client.stop();
    this.pairing = this.client.connect(true).finally(() => { this.pairing = null; });
    await this.pairing;
    this.lastError = null;
    return { paired: true };
  }

  receive(event) {
    const normalized = normalizeHook(event);
    if (!normalized) throw new Error('Invalid chat activity');
    // Cursor emits this for empty drafts that have no openable agent yet.
    if (normalized.hook_event_name === 'sessionStart') return;
    if (this.sessions.receive(normalized)) {
      this.activity = Date.now();
      this.flushLighting();
    }
  }

  status(forUi = false) {
    const id = this.deviceId();
    const profileIndex = this.devices.info.get(id)?.deviceStatus?.selectedProfileIndex;
    const canAddLayer = this.client.authenticated && !!id && Number.isSafeInteger(profileIndex) && profileIndex >= 0 && !this.layerWriting;
    let permission = 'unpaired';
    if (this.client.permissionRevoked) permission = 'revoked';
    else if (this.client.authenticated) permission = 'authorized';
    return {
      input: this.client.state,
      deviceId: id ?? null,
      deviceReady: this.client.authenticated && !!id,
      permission,
      devices: this.devices.list.map((device) => ({ ...device, label: this.devices.label(device.id), deviceStatus: this.devices.info.get(device.id)?.deviceStatus })),
      slots: this.slots().map((slot) => slot ? { id: slot.id, title: slot.title, state: slot.state } : null),
      settings: this.settings(),
      defaultLayerDecision: this.store.data.defaultLayerDecision ?? null,
      canAddLayer,
      // The automatic offer is made once, on the setup page, and never while one is open.
      canOfferDefaultLayer: forUi && canAddLayer && !this.offer && this.store.data.defaultLayerDecision === undefined,
      lastError: this.lastError,
      lastAction: this.lastAction,
      controls: describeControls(this.platform),
    };
  }

  async chooseDevice(id) {
    if (!Number.isSafeInteger(id) || !this.devices.list.some((device) => device.id === id)) throw new Error('Choose a ready device');
    const serial = this.devices.info.get(id)?.serialNumber;
    if (!serial) throw new Error('Input has not supplied a stable device identity yet');
    await this.store.update((data) => { data.selectedSerial = serial; });
    this.gestures.clear();
    this.lighting.reset();
    return {};
  }

  // Opens a layer question for the setup page: the automatic first-run offer, or a manual
  // "add layer" request. The page answers it with decideLayer and the returned nonce.
  async claimLayerOffer(manual = false) {
    if (typeof manual !== 'boolean') throw new Error('Invalid layer request');
    if (this.claimingOffer) return null;
    this.claimingOffer = (async () => {
      const status = this.status(true);
      if (manual && !status.canAddLayer) throw new Error(this.layerWriting ? 'A layer installation is already in progress' : 'Connect a device and wait for Input to report its current profile');
      if (!manual && !status.canOfferDefaultLayer) return null;
      const deviceId = this.deviceId();
      const info = this.devices.info.get(deviceId);
      const profileIndex = info.deviceStatus.selectedProfileIndex;
      const offer = { nonce: crypto.randomUUID(), deviceId, profileIndex, serial: info.serialNumber, epoch: this.client.epoch, manual };
      if (!manual) await this.store.update((data) => { data.defaultLayerDecision = 'offered'; });
      this.offer = offer;
      return { nonce: offer.nonce, deviceId, deviceLabel: this.devices.label(deviceId), profileNumber: profileIndex + 1, manual };
    })().finally(() => { this.claimingOffer = null; });
    return this.claimingOffer;
  }

  // True when the connection and device are still the ones the offer was made for.
  offerStillValid(offer) {
    if (!this.client.authenticated || offer.epoch !== this.client.epoch || offer.deviceId !== this.deviceId()) return false;
    if (offer.serial && offer.serial !== this.devices.info.get(offer.deviceId)?.serialNumber) return false;
    return this.devices.list.some((device) => device.id === offer.deviceId);
  }

  async decideLayer({ accept, nonce } = {}) {
    const offer = this.offer;
    if (typeof accept !== 'boolean' || !offer || nonce !== offer.nonce) throw new Error('This setup question is no longer active');
    if (accept && this.layerWriting) throw new Error('A layer installation is already in progress');
    this.offer = null;
    if (accept) this.layerWriting = true;
    try {
      if (!offer.manual) await this.store.update((data) => { data.defaultLayerDecision = accept ? 'accepted' : 'declined'; });
      if (!accept) return { added: false };
      if (!this.offerStillValid(offer)) throw new Error('The device connection changed. No layer was sent.');
      const result = await this.client.addLayer({ deviceId: offer.deviceId, profileIndex: offer.profileIndex, definition: structuredClone(this.defaultLayer) });
      if (result?.added !== true) throw new Error('Input did not confirm the layer write. Check Input before trying again.');
      return { added: true };
    } finally {
      if (accept) this.layerWriting = false;
    }
  }

  async configure(input = {}) {
    if (Object.keys(input).some((key) => !SETTING_NAMES.includes(key))) throw new Error('Unknown device setting');
    const next = { ...this.settings(), ...input };
    if (!validSettings(next)) throw new Error('Invalid device settings');
    await this.store.update((data) => { data.settings = next; });
    this.lighting.reset();
    this.activity = Date.now();
    return {};
  }

  // The chat the dial moves to. With nothing selected, clockwise starts at the first chat
  // and counter-clockwise at the last.
  dialTarget(step) {
    const slots = this.slots().filter(Boolean);
    if (!slots.length) return undefined;
    const current = slots.findIndex((item) => item.id === this.sessions.selectedId);
    const start = current >= 0 ? current : step > 0 ? -1 : 0;
    return slots[(start + step + slots.length) % slots.length];
  }

  // Handles a gesture from the Agent Keys or the dial.
  async dispatch(identifier, gesture) {
    if (!this.client.authenticated || !this.deviceId()) return;
    this.activity = Date.now();
    if (identifier === 'cursor.dial.press') {
      if (gesture === 'tap' || gesture === 'hold') await this.openSetup();
      return;
    }
    let slot;
    const agentKey = AGENT_KEY.exec(identifier);
    if (agentKey) {
      if (gesture === 'hold') return;
      slot = this.slots()[Number(agentKey[1]) - 1];
    } else if (Object.hasOwn(DIAL_STEPS, identifier)) {
      slot = this.dialTarget(DIAL_STEPS[identifier]);
      if (!slot) return;
    } else {
      this.lastAction = 'This control is not connected in the Agents Window build. Use its control in Cursor or assign a normal keyboard shortcut in Input.';
      return;
    }
    if (!slot?.id) {
      this.lastAction = 'No observed chat is assigned to this key yet.';
      return;
    }
    await this.openUrl(agentUrl(slot.id));
    this.sessions.select(slot.id);
    this.lastAction = `Opened ${slot.title}`;
  }

  stop() {
    clearInterval(this.timer);
    this.gestures.clear();
    this.client.stop();
  }
}

module.exports = { Controller, DEFAULTS, agentUrl };
