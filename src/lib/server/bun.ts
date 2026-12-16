/**
 * WebSockets on `Bun.serve`, for apps built with `@sveltejs/adapter-bun`.
 *
 * The Vite plugin appends `import {Bun} from '<this file>'` to the adapter's server entry. That import shadows
 * the global `Bun` in that one module, so the `Bun.serve` call starting the app gets a native `websocket` handler
 * while any other server the app starts is left alone.
 */
import type {IncomingMessage} from 'node:http';
import {EventEmitter} from 'node:events';
import {
    websockets,
    type BufferLike,
    type ReferencedWebSocket,
    type UpgradeTransport,
    type WebSocketSendOptions
} from './index.js';

// The parts of Bun's API used here, so the package doesn't depend on `bun-types`.
type NativeSocket = {
    data?: SocketData;
    readonly remoteAddress: string;
    sendText(data: string): number;
    sendBinary(data: Uint8Array): number;
    close(code?: number, reason?: string): void;
    terminate(): void;
    ping(data?: string | Uint8Array): number;
    pong(data?: string | Uint8Array): number;
    subscribe(topic: string): void;
    getBufferedAmount(): number;
};
type BunServer = {
    readonly url: URL;
    stop(closeActiveConnections?: boolean): Promise<void>;
    reload(options: ServeOptions): unknown;
    upgrade(request: Request, options: { headers?: Record<string, string>, data: SocketData }): boolean;
    publish(topic: string, data: string | Uint8Array): number;
    requestIP(request: Request): { address: string, port: number, family: string } | null;
    timeout(request: Request, seconds: number): void;
};
type Handler = (this: unknown, request: Request, server: BunServer) => unknown;
type ServeOptions = {
    fetch: Handler;
    routes?: Record<string, unknown>;
    websocket?: object;
    [option: string]: unknown;
};
type SocketData = { socket: BunSocket, onOpen: () => void };
type SendCallback = (error?: Error) => void;

const CONNECTING = 0, OPEN = 1, CLOSING = 2, CLOSED = 3;
const STATES = ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED'];
/** The largest size Bun accepts for its limits, used where `ws` has none. */
const UNLIMITED = 0xffffffff;
const TOO_BIG = 'Received too big message';

const LISTENER = Symbol('listener');
const ATTRIBUTE = Symbol('attribute');

/** The frame payload `ws` would send for `data`: a string for a text frame, bytes for a binary one. */
const payload = (data: unknown, binary?: boolean): string | Uint8Array => {
    if (typeof data === 'number') data = data.toString();
    const asBinary = binary ?? typeof data !== 'string';
    if (typeof data === 'string') return asBinary ? Buffer.from(data) : data;
    const bytes = data === undefined || data === null ? Buffer.alloc(0)
        : ArrayBuffer.isView(data) ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
            : Buffer.from(data as ArrayBuffer);
    return asBinary ? bytes : bytes.toString();
};

const payloadTooBig = () => Object.assign(new RangeError('Max payload size exceeded'), {
    code: 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH'
});

const isValidCloseCode = (code: unknown) => typeof code === 'number'
    && ((code >= 1000 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006)
        || (code >= 3000 && code <= 4999));

/** A native Bun server socket with the API of a `ws` socket, which is what endpoints and apps work with. */
class BunSocket extends EventEmitter {
    readonly CONNECTING = CONNECTING;
    readonly OPEN = OPEN;
    readonly CLOSING = CLOSING;
    readonly CLOSED = CLOSED;
    readonly extensions = '';
    readonly url = '';
    readonly isPaused = false;
    binaryType: 'nodebuffer' | 'arraybuffer' | 'fragments' = 'nodebuffer';
    readyState = CONNECTING;

    private native!: NativeSocket;
    /** Set while a Blob is being read; later frames wait for it so they can't overtake it. */
    private queue?: Promise<void>;
    private static queued = 0;
    /** Parts of a message sent with `fin: false`. Bun can't send fragments, so they go out as one frame. */
    private parts?: { binary: boolean, chunks: Buffer[] };
    private failed = false;
    /** Callbacks of sends that are waiting for the client to read. */
    private draining: SendCallback[] = [];

    constructor(private readonly server: BunServer, readonly protocol: string, private readonly maxPayload: number) {
        super();
    }

    /** @internal */
    opened(native: NativeSocket) {
        this.native = native;
        this.readyState = OPEN;
    }

    /** @internal */
    received(message: string | Buffer) {
        if (this.readyState !== OPEN) return;
        const isBinary = typeof message !== 'string';
        const data = isBinary ? message : Buffer.from(message);
        if (this.maxPayload && data.length > this.maxPayload) {
            this.failed = true;
            this.emit('error', payloadTooBig());
            this.close(1009);
            return;
        }
        if (isBinary && this.binaryType === 'arraybuffer') {
            this.emit('message', data.buffer.slice(data.byteOffset, data.byteOffset + data.length), true);
        } else if (isBinary && this.binaryType === 'fragments') {
            this.emit('message', [data], true);
        } else {
            this.emit('message', data, isBinary);
        }
    }

    /** @internal */
    drained() {
        for (const cb of this.draining.splice(0)) cb();
    }

    /** @internal */
    closed(code: number, reason: string) {
        this.readyState = CLOSED;
        // Bun calls this from within `close()`; with `ws` it takes a round trip to the client.
        setImmediate(() => {
            if (code === 1006 && reason === TOO_BIG) this.emit('error', payloadTooBig());
            // `ws` stops reading after an oversized message, so it never sees the client's close frame.
            if (this.failed) code = 1006;
            const error = new Error('The socket was closed before the message was sent');
            for (const cb of this.draining.splice(0)) cb(error);
            this.emit('close', code || 1005, Buffer.from(code === 1006 ? '' : reason));
        });
    }

    get bufferedAmount() {
        return this.native.getBufferedAmount();
    }

    private enqueue(task: () => void | Promise<void>) {
        if (!this.queue) {
            const result = task();
            if (!result) return;
            this.track(result);
        } else {
            this.track(this.queue.then(task));
        }
    }

    private track(result: Promise<void>) {
        BunSocket.queued++;
        const queue: Promise<void> = result.finally(() => {
            BunSocket.queued--;
            if (this.queue === queue) this.queue = undefined;
        });
        this.queue = queue;
    }

    private notOpen(cb?: SendCallback): boolean {
        if (this.readyState === OPEN) return false;
        if (this.readyState === CONNECTING) {
            throw new Error('WebSocket is not open: readyState 0 (CONNECTING)');
        }
        if (cb) {
            const error = new Error(`WebSocket is not open: readyState ${this.readyState} (${STATES[this.readyState]})`);
            process.nextTick(cb, error);
        }
        return true;
    }

    send(data: BufferLike, optionsOrCallback?: WebSocketSendOptions | SendCallback, cb?: SendCallback): void {
        const options = typeof optionsOrCallback === 'object' && optionsOrCallback ? optionsOrCallback : {};
        if (typeof optionsOrCallback === 'function') cb = optionsOrCallback;
        if (this.notOpen(cb)) return;

        if (data instanceof Blob) {
            this.enqueue(async () => {
                try {
                    this.write(payload(await data.arrayBuffer(), options.binary), options.fin, cb);
                } catch (error) {
                    if (cb) cb(error as Error);
                    else this.emit('error', error);
                }
            });
            return;
        }
        const frame = payload(data, options.binary);
        // Once queued, the caller may reuse its buffer before the frame goes out.
        if (this.queue) this.enqueue(() => this.write(frame, options.fin, cb));
        else this.write(frame, options.fin, cb);
    }

    private write(frame: string | Uint8Array, fin = true, cb?: SendCallback) {
        if (!fin || this.parts) {
            this.parts ??= {binary: typeof frame !== 'string', chunks: []};
            this.parts.chunks.push(Buffer.from(frame as string));
            if (!fin) {
                if (cb) process.nextTick(cb);
                return;
            }
            const {binary, chunks} = this.parts;
            this.parts = undefined;
            frame = binary ? Buffer.concat(chunks) : Buffer.concat(chunks).toString();
        }
        const sent = this.readyState === CLOSED ? 0
            : typeof frame === 'string' ? this.native.sendText(frame) : this.native.sendBinary(frame);
        if (!cb) return;
        if (sent === -1) this.draining.push(cb);
        else if (sent === 0 && frame.length > 0) process.nextTick(cb, new Error('The message could not be sent'));
        else process.nextTick(cb);
    }

    close(code?: number, reason?: string | Buffer): void {
        if (this.readyState === CLOSING || this.readyState === CLOSED) return;
        if (code !== undefined && !isValidCloseCode(code)) {
            throw new TypeError('First argument must be a valid error code number');
        }
        if (reason !== undefined && Buffer.byteLength(reason) > 123) {
            throw new RangeError('The message must not be greater than 123 bytes');
        }
        this.readyState = CLOSING;
        // 1005 makes Bun send a close frame without a code, like `ws` does; its own default is 1000.
        this.enqueue(() => this.native.close(code ?? 1005, code === undefined ? undefined : reason?.toString()));
    }

    terminate(): void {
        if (this.readyState === CLOSED) return;
        this.readyState = CLOSING;
        this.native.terminate();
    }

    private control(type: 'ping' | 'pong', data?: unknown, mask?: unknown, cb?: unknown) {
        const callback = [data, mask, cb].find((value) => typeof value === 'function') as SendCallback | undefined;
        if (this.notOpen(callback)) return;
        this.native[type](typeof data === 'function' || data === undefined ? undefined : payload(data));
        if (callback) process.nextTick(callback);
    }

    ping(data?: unknown, mask?: unknown, cb?: unknown): void {
        this.control('ping', data, mask, cb);
    }

    pong(data?: unknown, mask?: unknown, cb?: unknown): void {
        this.control('pong', data, mask, cb);
    }

    pause(): void {
        throw new Error('Bun.serve cannot pause a WebSocket');
    }

    resume(): void {
    }

    addEventListener(type: string, handler: any, options: { once?: boolean } = {}): void {
        if (this.listeners(type).some((listener: any) => listener[LISTENER] === handler && !listener[ATTRIBUTE])) return;
        this.listen(type, handler, options.once);
    }

    private listen(type: string, handler: any, once = false, attribute = false) {
        const details = (args: any[]): object | undefined => {
            if (type === 'message') return {data: args[1] ? args[0] : args[0].toString()};
            if (type === 'close') return {code: args[0], reason: args[1].toString(), wasClean: args[0] !== 1006};
            if (type === 'error') return {error: args[0], message: args[0].message};
            return type === 'open' ? {} : undefined;
        };
        if (!['message', 'close', 'error', 'open'].includes(type)) return;
        const listener = (...args: any[]) => {
            const event = {type, target: this, ...details(args)};
            if (typeof handler === 'object' && handler.handleEvent) handler.handleEvent.call(handler, event);
            else handler.call(this, event);
        };
        Object.assign(listener, {[LISTENER]: handler, [ATTRIBUTE]: attribute});
        if (once) this.once(type, listener);
        else this.on(type, listener);
    }

    removeEventListener(type: string, handler: any): void {
        for (const listener of this.listeners(type) as any[]) {
            if (listener[LISTENER] === handler && !listener[ATTRIBUTE]) {
                this.removeListener(type, listener);
                break;
            }
        }
    }

    private attribute(type: string) {
        return (this.listeners(type) as any[]).find((listener) => listener[ATTRIBUTE]);
    }

    private setAttribute(type: string, handler: unknown) {
        const current = this.attribute(type);
        if (current) this.removeListener(type, current);
        if (typeof handler === 'function') this.listen(type, handler, false, true);
    }

    get onopen() { return this.attribute('open')?.[LISTENER] ?? null; }
    set onopen(handler) { this.setAttribute('open', handler); }
    get onmessage() { return this.attribute('message')?.[LISTENER] ?? null; }
    set onmessage(handler) { this.setAttribute('message', handler); }
    get onclose() { return this.attribute('close')?.[LISTENER] ?? null; }
    set onclose(handler) { this.setAttribute('close', handler); }
    get onerror() { return this.attribute('error')?.[LISTENER] ?? null; }
    set onerror(handler) { this.setAttribute('error', handler); }

    /** `controller.broadcast()` through Bun's pub/sub: one native call however many clients there are. */
    readonly nativeBroadcast = {
        subscribe: (topic: string) => this.native.subscribe(topic),
        publish: (topic: string, data: BufferLike, options: WebSocketSendOptions): boolean => {
            // These need per-socket handling to keep the order of messages.
            if (data instanceof Blob || options.fin === false || BunSocket.queued > 0) return false;
            this.server.publish(topic, payload(data, options.binary));
            return true;
        }
    };
}

/** The parts of a Node request that the endpoint checks (and `authHandler`, `beforeUpgrade`, ...) work with. */
const nodeRequest = (request: Request, server: BunServer): IncomingMessage => {
    // `request.url` is relative when the Host header is empty.
    const url = URL.parse(request.url) ?? new URL(request.url, 'http://localhost');
    const peer = server.requestIP(request);
    const headers: Record<string, string | string[]> = Object.fromEntries(request.headers as any);
    const socket = Object.assign(new EventEmitter(), {
        remoteAddress: peer?.address,
        remotePort: peer?.port,
        remoteFamily: peer?.family,
        encrypted: url.protocol === 'https:'
    });
    return Object.assign(new EventEmitter(), {
        method: request.method,
        url: url.pathname + url.search,
        headers,
        rawHeaders: Object.entries(headers).flat(),
        httpVersion: '1.1',
        httpVersionMajor: 1,
        httpVersionMinor: 1,
        socket,
        connection: socket
    }) as unknown as IncomingMessage;
};

const isUpgrade = (request: Request) => request.headers.get('upgrade')?.toLowerCase() === 'websocket';

/** Answers an upgrade request. Resolves `undefined` once Bun has taken the connection over. */
const upgrade = (request: Request, server: BunServer) => new Promise<Response | undefined>((resolve) => {
    const {handleUpgrade, adoptSocket, selectProtocol, rejectionResponse, payloadLimit} = websockets.internals;
    const req = nodeRequest(request, server);
    const closeListeners: (() => void)[] = [];
    let settled = false;
    const settle = (response?: Response) => {
        settled = true;
        resolve(response);
    };
    const abandon = () => {
        for (const listener of closeListeners.splice(0)) listener();
    };
    // Node has no timeout on an upgrade request either; a check may take longer than Bun's 10 seconds.
    server.timeout(request, 0);
    request.signal.addEventListener('abort', () => {
        if (settled) return;
        abandon();
        settle(new Response(null, {status: 499}));
    });

    const transport: UpgradeTransport = {
        gone: () => settled || request.signal.aborted,
        onClose: (listener) => closeListeners.push(listener),
        accept: (maxPayload, onSocket) => {
            const offered = req.headers['sec-websocket-protocol']?.split(',').map((protocol) => protocol.trim()) ?? [];
            const protocol = selectProtocol(offered);
            const socket = new BunSocket(server, protocol ?? '', payloadLimit(maxPayload));
            const accepted = server.upgrade(request, {
                headers: protocol ? {'Sec-WebSocket-Protocol': protocol} : undefined,
                data: {socket, onOpen: () => onSocket(adoptSocket(socket) as ReferencedWebSocket)}
            });
            if (accepted) {
                settle();
                return;
            }
            abandon();
            settle(new Response('Bad Request', {status: 400}));
        },
        reject: (code, reason, headers) => {
            if (settled) return;
            const {status, body} = rejectionResponse(code, reason);
            settle(new Response(body, {
                status,
                headers: {connection: 'close', 'content-type': 'text/plain; charset=utf-8', ...headers}
            }));
        },
        destroy: (error) => {
            if (settled) return;
            if (error) console.error('[sveltekit-websockets] upgrade failed:', error);
            abandon();
            settle(new Response('Internal Server Error', {status: 500, headers: {connection: 'close'}}));
        },
        raw: () => {
            console.error(
                `[sveltekit-websockets] ${req.url}: raw() endpoints need the TCP socket, which Bun.serve doesn't expose. ` +
                'Use continuous() or use(), or build with @sveltejs/adapter-node.'
            );
            transport.reject(501, 'raw() endpoints are not supported on Bun.serve');
        }
    };
    void handleUpgrade(req, Buffer.alloc(0), transport);
});

/** Bun's per-server WebSocket options and callbacks. */
const websocketOptions = () => {
    const {limit} = websockets.internals.largestPayload;
    return {
        // Bun drops a client exceeding this without a close frame. Leave room above the largest endpoint limit,
        // so that BunSocket normally sees the message and closes with 1009 like `ws`.
        maxPayloadLength: limit === 0 ? UNLIMITED : Math.min(limit + Math.max(limit, 1024 * 1024), UNLIMITED),
        // Endpoints have their own `heartbeat` and `timeout`.
        idleTimeout: 0,
        sendPings: false,
        // `ws` never drops a message because a client reads slowly.
        backpressureLimit: UNLIMITED,
        open(native: NativeSocket) {
            if (!native.data?.socket) return;
            native.data.socket.opened(native);
            native.data.onOpen();
        },
        message: (native: NativeSocket, message: string | Buffer) => native.data?.socket?.received(message),
        drain: (native: NativeSocket) => native.data?.socket?.drained(),
        close: (native: NativeSocket, code: number, reason: string) => native.data?.socket?.closed(code, reason),
        ping: (native: NativeSocket, data: Buffer) => void native.data?.socket?.emit('ping', data),
        pong: (native: NativeSocket, data: Buffer) => void native.data?.socket?.emit('pong', data)
    };
};

/** A handler that takes WebSocket upgrades and passes every other request on. */
const withUpgrade = (handler: Handler): Handler => function (request, server) {
    return isUpgrade(request) ? upgrade(request, server) : handler.call(this, request, server);
};

// Routes are matched before `fetch`, so a prerendered page would hide a WebSocket endpoint at the same path.
const routeWithUpgrade = (route: unknown): unknown => {
    if (typeof route === 'function') return withUpgrade(route as Handler);
    if (typeof route !== 'object' || route === null || typeof (route as { GET?: unknown }).GET !== 'function') return route;
    return {...route, GET: withUpgrade((route as { GET: Handler }).GET)};
};

/** `Bun.serve` with WebSocket support. */
export const serve = (options: ServeOptions): BunServer => {
    const bun = (globalThis as any).Bun;
    const config: ServeOptions = {...options, fetch: withUpgrade(options.fetch), websocket: websocketOptions()};
    if (options.routes) {
        config.routes = Object.fromEntries(
            Object.entries(options.routes).map(([path, route]) => [path, routeWithUpgrade(route)])
        );
    }
    const server: BunServer = bun.serve(config);

    // An endpoint registered later may allow larger messages.
    websockets.internals.largestPayload.onRaise = () => {
        config.websocket = websocketOptions();
        server.reload(config);
    };

    // stop() waits for every connection, open WebSockets included, so close those as soon as shutdown starts.
    const stop = server.stop;
    server.stop = (closeActiveConnections) => {
        websockets.shutdown().catch((error) => console.error('[sveltekit-websockets] shutdown failed', error));
        return stop.call(server, closeActiveConnections);
    };

    console.log('> SvelteKit WebSockets adapter (Bun)');
    return server;
};

/** The global `Bun`, with {@link serve} in place of `Bun.serve`. */
export const Bun = new Proxy((globalThis as any).Bun ?? {}, {
    get: (target, key) => key === 'serve' ? serve : Reflect.get(target, key)
});
