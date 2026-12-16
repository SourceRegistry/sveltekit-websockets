import {spawn, spawnSync, type ChildProcess} from 'node:child_process';
import {createServer, type Server} from 'node:http';
import type {AddressInfo} from 'node:net';
import {join} from 'node:path';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import {WebSocket as Client, type ClientOptions} from 'ws';
import {KEY_PROTOCOL, KEY_PROTOCOL_PREFIX, WebSockets} from './index.js';
import {serveNode} from './parity.spec.fixture.js';

// Runs the same clients against the same endpoints on node:http and on Bun.serve, and expects both the clients
// and the endpoints to see exactly the same. CI must have Bun; locally the comparison is skipped without it.
const hasBun = spawnSync('bun', ['--version']).status === 0;

type Backend = { port: number, log: string[] };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let nodeServer: Server;
let bunProcess: ChildProcess;
const node: Backend = {port: 0, log: []};
const bun: Backend = {port: 0, log: []};
let bunStopped: Promise<void>;

beforeAll(async () => {
    nodeServer = createServer();
    await serveNode(nodeServer, (entry) => node.log.push(entry));
    node.port = (nodeServer.address() as AddressInfo).port;
    if (!hasBun) return;

    bunProcess = spawn('bun', [join(import.meta.dirname, 'parity.spec.fixture.ts')], {stdio: ['ignore', 'pipe', 'inherit']});
    let stopped: () => void;
    bunStopped = new Promise((resolve) => stopped = resolve);
    await new Promise<void>((resolve, reject) => {
        let rest = '';
        bunProcess.on('exit', () => reject(new Error('the Bun server exited')));
        bunProcess.stdout!.on('data', (chunk) => {
            const lines = (rest + chunk).split('\n');
            rest = lines.pop()!;
            for (const line of lines) {
                if (line.startsWith('LOG ')) bun.log.push(line.slice(4));
                if (line === 'STOPPED') stopped();
                if (line.startsWith('PORT ')) {
                    bun.port = Number(line.slice(5));
                    resolve();
                }
            }
        });
    });
});

afterAll(async () => {
    bunProcess?.kill('SIGKILL');
    await WebSockets.shutdown(100);
    nodeServer.closeAllConnections();
    await new Promise((resolve) => nodeServer.close(resolve));
});

type Options = ClientOptions & { protocols?: string[] };

/** Connects and records everything the client sees. */
const connect = (backend: Backend, path: string, {protocols = [], ...options}: Options = {}) => {
    const seen: string[] = [];
    const ws = new Client(`ws://127.0.0.1:${backend.port}${path}`, protocols, options);
    ws.on('error', () => {});
    ws.on('message', (data, isBinary) => seen.push(isBinary ? `binary ${(data as Buffer).toString('hex')}` : `text ${data}`));
    const opened = new Promise<void>((resolve) => ws.once('open', resolve));
    /** Settles once the connection is closed or refused. */
    const closed = new Promise<void>((resolve) => {
        ws.once('close', (code, reason) => {
            seen.push(`close ${code} "${reason}"`);
            resolve();
        });
        ws.once('unexpected-response', (req, res) => {
            let body = '';
            res.on('data', (chunk) => body += chunk);
            res.on('end', () => {
                const {'retry-after': retryAfter, 'content-type': type, connection} = res.headers;
                seen.push(`rejected ${res.statusCode} "${body}" ${type} ${connection} ${retryAfter}`);
                req.destroy();
                resolve();
            });
        });
    });
    return {ws, seen, opened, closed};
};

type Scenario = (backend: Backend) => Promise<unknown>;
const rejected = (path: string, options?: Options): Scenario => async (backend) => {
    const client = connect(backend, path, options);
    await client.closed;
    return client.seen;
};

const scenarios: Record<string, Scenario> = {
    'text, binary and empty messages': async (backend) => {
        const {ws, seen, opened, closed} = connect(backend, '/echo');
        await opened;
        ws.send('héllo');
        ws.send(Buffer.from([1, 2, 255]));
        ws.send('');
        await sleep(50);
        ws.close(4001, 'bye');
        await closed;
        return seen;
    },
    'event listeners and on* handlers': async (backend) => {
        const {ws, seen, opened, closed} = connect(backend, '/events');
        await opened;
        ws.send('one');
        ws.send('two');
        await sleep(50);
        ws.close(1000, 'ok');
        await closed;
        return seen;
    },
    'a client closing without a code': async (backend) => {
        const {ws, seen, opened, closed} = connect(backend, '/echo');
        await opened;
        ws.close();
        await closed;
        return seen;
    },
    'a client that vanishes': async (backend) => {
        const {ws, opened} = connect(backend, '/echo');
        await opened;
        ws.terminate();
    },
    'the server closing without a code': rejected('/close?how=plain'),
    'the server closing with a code': rejected('/close?how=code'),
    'the server closing with a reason': rejected('/close?how=reason'),
    'the server terminating': rejected('/close?how=terminate'),
    'invalid close arguments': rejected('/close?how=invalid'),
    'every type of data send() takes': async (backend) => {
        const {ws, seen, opened} = connect(backend, '/send');
        await opened;
        await sleep(80);
        ws.close();
        return seen;
    },
    'socket properties': async (backend) => {
        const {ws, seen, opened} = connect(backend, '/info?a=1&b=two', {protocols: ['chat', 'other']});
        await opened;
        await sleep(30);
        const protocol = ws.protocol;
        ws.close();
        return [protocol, ...seen];
    },
    'typed messages': async (backend) => {
        const {ws, seen, opened} = connect(backend, '/typed');
        await opened;
        ws.send('[{"n":1},41]');
        ws.send('nonsense');
        ws.send(Buffer.from('binary'));
        await sleep(50);
        ws.close();
        return seen;
    },
    'a message over maxPayload': async (backend) => {
        const {ws, seen, opened, closed} = connect(backend, '/small');
        await opened;
        ws.send('a'.repeat(100));
        ws.send('a'.repeat(101));
        await closed;
        return seen;
    },
    'a maxPayload above the default': async (backend) => {
        const {ws, seen, opened} = connect(backend, '/large');
        await opened;
        ws.send('a'.repeat(3_000_000));
        await sleep(200);
        ws.close();
        return seen;
    },
    'an unknown path': rejected('/nowhere'),
    'a missing key': rejected('/keyed'),
    'a disallowed origin': rejected('/auth?room=1', {origin: 'https://evil.example'}),
    'a cross-origin request by default': rejected('/echo', {origin: 'https://evil.example'}),
    'a missing parameter': rejected('/auth', {origin: 'https://app.example'}),
    'failed authentication': rejected('/auth?room=1'),
    'successful authentication': async (backend) => {
        const {ws, seen, opened} = connect(backend, '/auth?room=1', {
            origin: 'https://app.example', headers: {Cookie: 'a=1; b=2', 'X-Custom': 'yes'}
        });
        await opened;
        ws.close();
        return seen;
    },
    'a throwing authHandler': rejected('/throws'),
    'the connection limit': async (backend) => {
        const first = connect(backend, '/limit');
        await first.opened;
        const second = connect(backend, '/limit');
        await second.closed;
        first.ws.close();
        await first.closed;
        return second.seen;
    },
    'the rate limit': async (backend) => {
        const first = connect(backend, '/rate');
        await first.opened;
        first.ws.close();
        const second = connect(backend, '/rate');
        await second.closed;
        return second.seen;
    },
    'beforeUpgrade declining': rejected('/declined'),
    'beforeUpgrade accepting late': async (backend) => {
        const {ws, opened} = connect(backend, '/accepted?x=1');
        await opened;
        ws.close();
    },
    'use() with its key in the protocol header, once': async (backend) => {
        const url = await (await fetch(`http://127.0.0.1:${backend.port}/mint?kind=you`)).text();
        const [path, key] = url.split('?key=');
        const protocols = [KEY_PROTOCOL, `${KEY_PROTOCOL_PREFIX}${key}`];
        const first = connect(backend, path, {protocols});
        await first.opened;
        await sleep(30);
        const selected = first.ws.protocol;
        const second = connect(backend, path, {protocols});
        await second.closed;
        first.ws.close(1000);
        await first.closed;
        return [selected, first.seen, second.seen];
    },
    'a throwing use() handler': async (backend) => {
        const path = await (await fetch(`http://127.0.0.1:${backend.port}/mint?kind=throws`)).text();
        const client = connect(backend, path);
        await client.closed;
        return client.seen;
    },
    'broadcasts, in order with direct messages': async (backend) => {
        const first = connect(backend, '/room');
        await first.opened;
        const second = connect(backend, '/room');
        await second.opened;
        await sleep(50);
        first.ws.close();
        second.ws.close();
        await Promise.all([first.closed, second.closed]);
        return [first.seen, second.seen];
    },
    'the idle timeout': rejected('/idle'),
    'pings, pongs and the heartbeat': async (backend) => {
        const {ws, opened} = connect(backend, '/beat');
        const pings: string[] = [];
        ws.on('ping', (data) => pings.push(data.toString()));
        await opened;
        await sleep(20); // let the server's first ping be answered, so the order is fixed
        ws.ping('yo');
        await sleep(180);
        const alive = ws.readyState === Client.OPEN;
        ws.close();
        return [pings[0], pings.length > 2, alive];
    },
    'a client that stops answering pings': rejected('/beat', {autoPong: false}),
    'plain requests': async (backend) => {
        const get = async (path: string) => (await fetch(`http://127.0.0.1:${backend.port}${path}`)).text();
        return [await get('/echo'), await get('/other')];
    }
};

const run = async (backend: Backend, scenario: Scenario) => {
    backend.log.length = 0;
    const client = await scenario(backend);
    await sleep(60);
    return {client, server: [...backend.log]};
};

describe.skipIf(!hasBun && !process.env.CI)('Bun.serve behaves like node:http', () => {
    it.each(Object.entries(scenarios))('%s', async (_name, scenario) => {
        const expected = await run(node, scenario);
        expect(await run(bun, scenario)).toEqual(expected);
    });

    it('closes the WebSockets when the server stops', async () => {
        const client = connect(bun, '/echo');
        await client.opened;
        bunProcess.kill('SIGTERM');
        await Promise.all([client.closed, bunStopped]);
        expect(client.seen).toEqual(['close 1001 "Server shutting down"']);
    });
});
