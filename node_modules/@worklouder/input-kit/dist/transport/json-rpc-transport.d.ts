import { TypedEventEmitter } from '../event-emitter.js';
import { InputProtocolError } from '../errors.js';
import type { InputNotification, LoopbackHost } from '../contracts.js';
interface TransportEvents {
    notification: InputNotification;
    disconnected: {
        code: number;
        reason: string;
    };
    transportError: Error;
    protocolError: InputProtocolError;
}
export interface JsonRpcTransportOptions {
    host: LoopbackHost;
    port: number;
    requestTimeoutMs: number;
}
/** Owns the WebSocket connection and JSON-RPC framing/request lifecycle. */
export declare class JsonRpcTransport extends TypedEventEmitter<TransportEvents> {
    readonly url: string;
    private socket?;
    private connectPromise?;
    private abortHandshake?;
    private nextRequestId;
    private readonly queue;
    private pending?;
    private sendTimer?;
    private nextSendAt;
    private readonly lastDeviceSendAt;
    private readonly usbDeviceIds;
    private readonly requestTimeoutMs;
    constructor(options: JsonRpcTransportOptions);
    get connected(): boolean;
    connect(): Promise<void>;
    close(): Promise<void>;
    request<T>(method: string, params?: object, timeoutMs?: number): Promise<T>;
    /** Records the connection type Input reported, which sets the spacing for device writes. */
    setDeviceConnection(deviceId: number, isUsbConnection: boolean): void;
    private nextDeviceSendAt;
    private sendNext;
    private handleMessage;
    private handleResponse;
    private handleClose;
    private rejectRequest;
    private rejectOutstanding;
}
export {};
