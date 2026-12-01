"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.JsonRpcTransport = void 0;
const event_emitter_js_1 = require("../event-emitter.js");
const errors_js_1 = require("../errors.js");
const validation_js_1 = require("../validation.js");
const MAX_REQUEST_BYTES = 512 * 1024;
// The standard WebSocket client has no handshake timeout option.
const HANDSHAKE_TIMEOUT_MS = 5_000;
// Application close code sent when Input sends a binary frame. The standard
// close() only accepts 1000 or 3000-4999, so 1003 cannot be used.
const UNSUPPORTED_DATA_CLOSE_CODE = 4003;
// WebSocket readyState values, from the WebSocket standard.
const CONNECTING = 0;
const OPEN = 1;
const CLOSING = 2;
const CLOSED = 3;
const utf8Encoder = new TextEncoder();
// Input allows 65 requests per connection in a rolling 10-second window.
const REQUEST_SPACING_MS = 160;
// Input allows 60 device writes per USB device and 40 per BLE device in a rolling
// 10-second window, shared by all clients. The USB spacing allows at most 59
// writes per window, which leaves room for timing jitter. Devices use the BLE
// spacing until Input reports a USB connection.
const USB_DEVICE_REQUEST_SPACING_MS = 170;
const BLE_DEVICE_REQUEST_SPACING_MS = 250;
const DEVICE_RATE_LIMITED_METHODS = new Set(['setActiveProfileLayer', 'setKeyLighting', 'addLayer']);
const DEVICE_RATE_LIMIT_ERROR_CODE = -32017;
/** Owns the WebSocket connection and JSON-RPC framing/request lifecycle. */
class JsonRpcTransport extends event_emitter_js_1.TypedEventEmitter {
    url;
    socket;
    connectPromise;
    abortHandshake;
    nextRequestId = 1;
    queue = [];
    pending;
    sendTimer;
    nextSendAt = 0;
    lastDeviceSendAt = new Map();
    usbDeviceIds = new Set();
    requestTimeoutMs;
    constructor(options) {
        super();
        this.requestTimeoutMs = options.requestTimeoutMs;
        const authority = options.host === '::1' ? '[::1]' : options.host;
        this.url = 'ws://' + authority + ':' + options.port + '/input';
    }
    get connected() {
        return this.socket?.readyState === OPEN;
    }
    async connect() {
        if (this.connected)
            return;
        if (this.connectPromise)
            return this.connectPromise;
        const WebSocketConstructor = globalThis.WebSocket;
        if (typeof WebSocketConstructor !== 'function') {
            throw new errors_js_1.InputConnectionError('This JavaScript runtime has no global WebSocket. InputKit requires Node.js 22.4 or later, ' +
                'or another runtime with a standard WebSocket.');
        }
        if (this.socket) {
            this.rejectOutstanding(new errors_js_1.InputConnectionError('Input connection was replaced'));
        }
        // The standard client always offers permessage-deflate; Input declines it.
        // Node.js sends no Origin header; browsers always send one.
        const socket = new WebSocketConstructor(this.url);
        socket.binaryType = 'arraybuffer';
        this.socket = socket;
        let opened = false;
        const connection = new Promise((resolve, reject) => {
            const abort = (error) => {
                clearTimeout(handshakeTimer);
                if (this.abortHandshake === abort)
                    this.abortHandshake = undefined;
                reject(error);
                // Some runtimes (including Node.js 22's undici) never fire 'close' after
                // close() on a connecting socket, so detach it instead of waiting.
                this.handleClose(socket, 1006, '');
                socket.close();
            };
            const handshakeTimer = setTimeout(() => {
                abort(new errors_js_1.InputConnectionError('Timed out after ' + HANDSHAKE_TIMEOUT_MS / 1000 + ' seconds connecting to Input at ' +
                    this.url + '. Check that Input is open and its WebSocket API is enabled.'));
            }, HANDSHAKE_TIMEOUT_MS);
            this.abortHandshake = abort;
            socket.addEventListener('open', () => {
                clearTimeout(handshakeTimer);
                if (this.abortHandshake === abort)
                    this.abortHandshake = undefined;
                opened = true;
                resolve();
            });
            socket.addEventListener('message', (event) => {
                if (this.socket === socket && socket.readyState === OPEN) {
                    this.handleMessage(socket, event.data);
                }
            });
            socket.addEventListener('error', (event) => {
                const cause = errorCause(event);
                if (!opened) {
                    clearTimeout(handshakeTimer);
                    reject(new errors_js_1.InputConnectionError('Could not connect to Input at ' + this.url +
                        '. Check that Input is open and its WebSocket API is enabled.', cause));
                }
                else if (this.socket === socket) {
                    this.emit('transportError', cause instanceof Error ? cause : new Error('Input WebSocket connection error'));
                }
            });
            socket.addEventListener('close', (event) => {
                clearTimeout(handshakeTimer);
                if (this.abortHandshake === abort)
                    this.abortHandshake = undefined;
                this.handleClose(socket, event.code, event.reason);
                if (!opened) {
                    reject(new errors_js_1.InputConnectionError('Input closed the connection before the WebSocket opened' +
                        (event.reason ? ': ' + event.reason : '')));
                }
            });
        });
        this.connectPromise = connection;
        try {
            await connection;
        }
        finally {
            if (this.connectPromise === connection)
                this.connectPromise = undefined;
        }
    }
    async close() {
        const socket = this.socket;
        if (!socket || socket.readyState === CLOSED)
            return;
        if (socket.readyState === CONNECTING) {
            const error = new errors_js_1.InputConnectionError('Input connection was closed before it opened');
            if (this.abortHandshake) {
                this.abortHandshake(error);
            }
            else {
                this.handleClose(socket, 1006, '');
                socket.close();
            }
            return;
        }
        const closed = new Promise((resolve) => {
            socket.addEventListener('close', () => resolve(), { once: true });
            if (socket.readyState !== CLOSING) {
                socket.close(1000, 'Client closed connection');
            }
        });
        this.rejectOutstanding(new errors_js_1.InputConnectionError('Input connection is closing'));
        await closed;
    }
    async request(method, params, timeoutMs = this.requestTimeoutMs) {
        const socket = this.socket;
        if (!socket || socket.readyState !== OPEN) {
            throw new errors_js_1.InputConnectionError('Connect to Input before making requests');
        }
        const id = this.nextRequestId;
        this.nextRequestId = id >= Number.MAX_SAFE_INTEGER ? 1 : id + 1;
        const frame = JSON.stringify({ jsonrpc: '2.0', id, method, params });
        if (utf8Encoder.encode(frame).byteLength > MAX_REQUEST_BYTES) {
            throw new RangeError('Input request ' + method + ' exceeds the 512 KiB WebSocket message limit');
        }
        if (this.socket !== socket || socket.readyState !== OPEN) {
            throw new errors_js_1.InputConnectionError('Input connection changed while preparing the request');
        }
        // Device writes share a per-device budget with every client.
        const deviceId = DEVICE_RATE_LIMITED_METHODS.has(method) && (0, validation_js_1.isRecord)(params) &&
            typeof params.deviceId === 'number'
            ? params.deviceId
            : undefined;
        return new Promise((resolve, reject) => {
            this.queue.push({
                id,
                method,
                frame,
                timeoutMs,
                deviceId,
                resolve: (result) => resolve(result),
                reject,
            });
            this.sendNext();
        });
    }
    /** Records the connection type Input reported, which sets the spacing for device writes. */
    setDeviceConnection(deviceId, isUsbConnection) {
        if (isUsbConnection) {
            this.usbDeviceIds.add(deviceId);
        }
        else {
            this.usbDeviceIds.delete(deviceId);
        }
    }
    nextDeviceSendAt(deviceId) {
        const lastSendAt = this.lastDeviceSendAt.get(deviceId);
        if (lastSendAt === undefined)
            return 0;
        return lastSendAt + (this.usbDeviceIds.has(deviceId)
            ? USB_DEVICE_REQUEST_SPACING_MS
            : BLE_DEVICE_REQUEST_SPACING_MS);
    }
    sendNext() {
        const socket = this.socket;
        const request = this.queue[0];
        if (!socket || socket.readyState !== OPEN || this.pending || this.sendTimer || !request) {
            return;
        }
        const sendAt = request.deviceId === undefined
            ? this.nextSendAt
            : Math.max(this.nextSendAt, this.nextDeviceSendAt(request.deviceId));
        const delay = Math.ceil(sendAt - performance.now());
        if (delay > 0) {
            this.sendTimer = setTimeout(() => {
                this.sendTimer = undefined;
                this.sendNext();
            }, delay);
            return;
        }
        // Queued requests only start their response timer when they are sent.
        this.queue.shift();
        const timer = setTimeout(() => {
            this.rejectRequest(request, new errors_js_1.InputRequestTimeoutError(request.method, request.timeoutMs));
        }, request.timeoutMs);
        this.pending = { request, timer };
        const now = performance.now();
        this.nextSendAt = now + REQUEST_SPACING_MS;
        if (request.deviceId !== undefined) {
            this.lastDeviceSendAt.set(request.deviceId, now);
        }
        const onSendError = (error) => {
            this.rejectRequest(request, new errors_js_1.InputConnectionError('Could not send ' + request.method + ' request', error));
        };
        try {
            socket.send(request.frame);
        }
        catch (error) {
            onSendError(error instanceof Error ? error : new Error(String(error)));
        }
    }
    handleMessage(socket, data) {
        // Text frames arrive as strings; with binaryType 'arraybuffer' anything else is binary.
        if (typeof data !== 'string') {
            socket.close(UNSUPPORTED_DATA_CLOSE_CODE, 'Text messages only');
            this.emit('protocolError', new errors_js_1.InputProtocolError('Input sent an unexpected binary frame'));
            return;
        }
        let parsed;
        try {
            parsed = JSON.parse(data);
        }
        catch {
            this.emit('protocolError', new errors_js_1.InputProtocolError('Input sent invalid JSON'));
            return;
        }
        if (!(0, validation_js_1.isRecord)(parsed) || parsed.jsonrpc !== '2.0') {
            this.emit('protocolError', new errors_js_1.InputProtocolError('Input sent an invalid JSON-RPC message'));
            return;
        }
        const message = parsed;
        if (Object.prototype.hasOwnProperty.call(message, 'id')) {
            this.handleResponse(message);
            return;
        }
        if (typeof message.method === 'string' && (0, validation_js_1.isRecord)(message.params)) {
            this.emit('notification', { method: message.method, params: message.params });
            return;
        }
        this.emit('protocolError', new errors_js_1.InputProtocolError('Input sent an invalid notification'));
    }
    handleResponse(message) {
        const pending = this.pending;
        if (!pending || message.id !== pending.request.id)
            return;
        const { request } = pending;
        if ((0, validation_js_1.isRecord)(message.error)) {
            if (typeof message.error.code !== 'number' || typeof message.error.message !== 'string') {
                this.rejectRequest(request, new errors_js_1.InputProtocolError('Input sent an invalid RPC error'));
                return;
            }
            const { code, message: errorMessage } = message.error;
            this.rejectRequest(request, code === DEVICE_RATE_LIMIT_ERROR_CODE && request.deviceId !== undefined
                ? new errors_js_1.InputDeviceRateLimitError(request.method, request.deviceId, errorMessage)
                : new errors_js_1.InputApiError(code, errorMessage));
            return;
        }
        if (!Object.prototype.hasOwnProperty.call(message, 'result')) {
            this.rejectRequest(request, new errors_js_1.InputProtocolError('Input sent an invalid JSON-RPC response'));
            return;
        }
        clearTimeout(pending.timer);
        this.pending = undefined;
        request.resolve(message.result);
        this.sendNext();
    }
    handleClose(socket, code, reason) {
        if (this.socket !== socket)
            return;
        this.socket = undefined;
        this.rejectOutstanding(new errors_js_1.InputConnectionError('Input connection closed (' + code + ')' + (reason ? ': ' + reason : '')));
        this.emit('disconnected', { code, reason });
    }
    rejectRequest(request, error) {
        if (this.pending?.request !== request)
            return;
        clearTimeout(this.pending.timer);
        this.pending = undefined;
        request.reject(error);
        this.sendNext();
    }
    rejectOutstanding(error) {
        clearTimeout(this.sendTimer);
        this.sendTimer = undefined;
        this.nextSendAt = 0;
        // Device IDs can change after reconnection.
        this.lastDeviceSendAt.clear();
        this.usbDeviceIds.clear();
        if (this.pending) {
            clearTimeout(this.pending.timer);
            this.pending.request.reject(error);
            this.pending = undefined;
        }
        for (const request of this.queue)
            request.reject(error);
        this.queue.length = 0;
    }
}
exports.JsonRpcTransport = JsonRpcTransport;
function errorCause(event) {
    // Standard WebSocket error events carry no detail; some runtimes attach one.
    const error = event.error;
    return error instanceof Error ? error : undefined;
}
