"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.InputClient = void 0;
const event_emitter_js_1 = require("./event-emitter.js");
const notifications_js_1 = require("./notifications.js");
const json_rpc_transport_js_1 = require("./transport/json-rpc-transport.js");
const errors_js_1 = require("./errors.js");
const validation_js_1 = require("./validation.js");
const DEFAULT_PORT = 19147;
// Input starts its 30-second unauthenticated timer when the connection opens.
const AUTHORIZATION_TIMEOUT_MS = 29_000;
const DEFAULT_ADD_LAYER_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_APPLICATION_NAME_LENGTH = 80;
const DISALLOWED_APPLICATION_NAME_CHARACTERS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
/** Public client for Input's local WebSocket API. */
class InputClient extends event_emitter_js_1.TypedEventEmitter {
    applicationName;
    addLayerTimeoutMs;
    transport;
    constructor(options) {
        super();
        const host = options.host ?? '127.0.0.1';
        const port = options.port ?? DEFAULT_PORT;
        const requestTimeoutMs = options.requestTimeoutMs ?? 10_000;
        const addLayerTimeoutMs = options.addLayerTimeoutMs ?? DEFAULT_ADD_LAYER_TIMEOUT_MS;
        const normalizedApplicationName = options.applicationName.normalize('NFKC');
        const applicationName = normalizedApplicationName.trim();
        if (!['127.0.0.1', '::1', 'localhost'].includes(host)) {
            throw new TypeError('InputClient only supports loopback hosts');
        }
        if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
            throw new RangeError('port must be an integer between 1 and 65535');
        }
        assertTimeoutMs('requestTimeoutMs', requestTimeoutMs);
        assertTimeoutMs('addLayerTimeoutMs', addLayerTimeoutMs);
        if (applicationName.length === 0 ||
            applicationName.length > MAX_APPLICATION_NAME_LENGTH ||
            DISALLOWED_APPLICATION_NAME_CHARACTERS.test(normalizedApplicationName)) {
            throw new TypeError('applicationName must be 1 to 80 printable characters');
        }
        this.applicationName = applicationName;
        this.addLayerTimeoutMs = addLayerTimeoutMs;
        this.transport = new json_rpc_transport_js_1.JsonRpcTransport({ host, port, requestTimeoutMs });
        this.transport.on('notification', (notification) => this.forwardNotification(notification));
        this.transport.on('disconnected', (event) => this.emit('disconnected', event));
        this.transport.on('transportError', (error) => this.emit('transportError', error));
        this.transport.on('protocolError', (error) => this.emit('protocolError', error));
    }
    get url() {
        return this.transport.url;
    }
    get connected() {
        return this.transport.connected;
    }
    connect() {
        return this.transport.connect();
    }
    close() {
        return this.transport.close();
    }
    async requestAuthorization() {
        const result = await this.transport.request('requestAuthorization', { applicationName: this.applicationName }, AUTHORIZATION_TIMEOUT_MS);
        if (!(0, validation_js_1.isRecord)(result) ||
            typeof result.applicationId !== 'string' ||
            typeof result.token !== 'string') {
            throw new errors_js_1.InputProtocolError('Input returned invalid authorization credentials');
        }
        return { applicationId: result.applicationId, token: result.token };
    }
    async authenticate(credentials) {
        const { applicationId, token } = credentials;
        const result = await this.transport.request('authenticate', { applicationId, token });
        if (!(0, validation_js_1.isRecord)(result) || result.authenticated !== true) {
            throw new errors_js_1.InputProtocolError('Input returned an invalid authentication response');
        }
    }
    async getDevices() {
        const result = await this.transport.request('getDevices');
        const devices = (0, validation_js_1.parseDeviceSummaries)(result);
        if (!devices)
            throw new errors_js_1.InputProtocolError('Input returned an invalid device list');
        return devices;
    }
    async getDeviceInfo(deviceId) {
        (0, validation_js_1.assertDeviceId)(deviceId);
        const result = await this.transport.request('getDeviceInfo', { deviceId });
        const deviceInfo = (0, validation_js_1.parseDeviceInfo)(result);
        if (!deviceInfo)
            throw new errors_js_1.InputProtocolError('Input returned invalid device information');
        this.transport.setDeviceConnection(deviceId, deviceInfo.isUsbConnection);
        return deviceInfo;
    }
    async setActiveProfileLayer(options) {
        const { deviceId, profileIndex, layerIndex } = options;
        (0, validation_js_1.assertDeviceId)(deviceId);
        (0, validation_js_1.assertProfileIndex)(profileIndex);
        (0, validation_js_1.assertLayerIndex)(layerIndex);
        const result = await this.transport.request('setActiveProfileLayer', { deviceId, profileIndex, layerIndex });
        if (!(0, validation_js_1.isRecord)(result) || result.changed !== true) {
            throw new errors_js_1.InputProtocolError('Input returned an invalid setActiveProfileLayer response');
        }
        return { changed: true };
    }
    async setKeyLighting(options) {
        const { deviceId, identifier, isRegex, color, brightness, effect, speed } = options;
        // JSON serialization omits undefined optional fields.
        const params = { deviceId, identifier, isRegex, color, brightness, effect, speed };
        (0, validation_js_1.assertKeyLightingOptions)(params);
        const result = await this.transport.request('setKeyLighting', params);
        if (!(0, validation_js_1.isRecord)(result) || result.applied !== true) {
            throw new errors_js_1.InputProtocolError('Input returned an invalid lighting response');
        }
        return { applied: true };
    }
    async addLayer(options) {
        const { deviceId, profileIndex, definition } = options;
        (0, validation_js_1.assertDeviceId)(deviceId);
        (0, validation_js_1.assertProfileIndex)(profileIndex);
        (0, validation_js_1.assertLayerDefinition)(definition);
        const result = await this.transport.request('addLayer', { deviceId, profileIndex, definition }, this.addLayerTimeoutMs);
        if (!(0, validation_js_1.isRecord)(result) || result.added !== true) {
            throw new errors_js_1.InputProtocolError('Input returned an invalid addLayer response');
        }
        return { added: true };
    }
    forwardNotification(notification) {
        let decoded;
        try {
            decoded = (0, notifications_js_1.decodeInputNotification)(notification.method, notification.params);
        }
        catch (error) {
            this.emit('protocolError', error instanceof errors_js_1.InputProtocolError
                ? error
                : new errors_js_1.InputProtocolError('Input sent an invalid notification'));
            return;
        }
        switch (decoded.type) {
            case 'devicesUpdated':
                this.emit('devicesUpdated', decoded.event);
                break;
            case 'deviceInfoChanged':
                this.transport.setDeviceConnection(decoded.event.deviceId, decoded.event.deviceInfo.isUsbConnection);
                this.emit('deviceInfoChanged', decoded.event);
                break;
            case 'keyTriggered':
                this.emit('keyTriggered', decoded.event);
                break;
        }
        this.emit('notification', notification);
    }
}
exports.InputClient = InputClient;
function assertTimeoutMs(name, value) {
    if (!Number.isInteger(value) || value < 1 || value > MAX_TIMEOUT_MS) {
        throw new RangeError(name + ' must be an integer between 1 and ' + MAX_TIMEOUT_MS);
    }
}
