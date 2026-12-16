/**
 * The endpoints of `parity.spec.ts`, served by `node:http` (imported by the spec) or `Bun.serve` (run with `bun`).
 * `log` receives what the endpoints see, so the spec can compare both sides of a connection.
 */
import type {Server} from 'node:http';
import {ReferencedWebSocket, websockets} from './index.ts';

const open = {useConnectionKeys: false} as const;

export const register = (log: (entry: string) => void) => {
    const closes = (name: string, controller: ReturnType<typeof websockets.continuous>) => {
        controller.on('disconnect', (_ws, code, reason) => log(`${name} disconnect ${code} "${reason}"`));
        controller.on('error', (error) => log(`${name} error ${error.message} ${(error as any).code ?? ''}`.trim()));
        return controller;
    };

    closes('echo', websockets.continuous('/echo', open)).on('connect', (ws) => {
        ws.on('message', (data: Buffer, isBinary: boolean) => {
            log(`echo message ${Buffer.isBuffer(data)} ${isBinary} ${data.length}`);
            ws.send(data, {binary: isBinary});
        });
    });

    closes('events', websockets.continuous('/events', open)).on('connect', (ws) => {
        const removed = () => log('events removed listener called');
        ws.addEventListener('message', removed);
        ws.removeEventListener('message', removed);
        ws.addEventListener('message', (event) => {
            log(`events ${event.type} ${typeof event.data} ${event.data} ${event.target === ws}`);
        });
        ws.addEventListener('message', () => log('events once'), {once: true});
        ws.onmessage = (event) => log(`events onmessage ${event.data}`);
        ws.onclose = (event) => log(`events onclose ${event.code} ${event.reason} ${event.wasClean}`);
    });

    closes('close', websockets.continuous('/close', open)).on('connect', (ws) => {
        const how = ws.params?.how;
        if (how === 'plain') ws.close();
        if (how === 'code') ws.close(1001);
        if (how === 'reason') ws.close(4000, 'because');
        if (how === 'terminate') ws.terminate();
        if (how === 'invalid') {
            for (const args of [[1005], [99], [1000, 'x'.repeat(124)]] as [number, string?][]) {
                try {
                    ws.close(...args);
                } catch (error) {
                    log(`close invalid ${(error as Error).name} ${(error as Error).message}`);
                }
            }
            ws.close(1000);
        }
        // Listeners added after close() must still hear about it.
        log(`close state ${ws.readyState === ws.CLOSING || ws.readyState === ws.CLOSED}`);
        ws.on('close', () => log(`close event ${ws.readyState}`));
        ws.send('too late', (error) => log(`close send ${error?.message.replace(/\d \(.*/, '')}`));
    });

    closes('send', websockets.continuous('/send', open)).on('connect', (ws) => {
        const bytes = new Uint8Array([0, 1, 2, 3]);
        ws.send('text');
        ws.send('');
        ws.send(42);
        ws.send(Buffer.from('buffer'));
        ws.send(bytes.buffer);
        ws.send(bytes.subarray(1, 3));
        ws.send(new DataView(bytes.buffer, 2));
        ws.send([7, 8]);
        ws.send(Buffer.from('as text'), {binary: false});
        ws.send('as binary', {binary: true});
        ws.send(new Blob(['blob']));
        ws.send('after blob');
        ws.send('frag', {fin: false});
        ws.send('ment', {fin: true});
        ws.sendMessage({typed: true});
        ws.send('done', (error) => log(`send callback ${error ?? 'ok'}`));
    });

    closes('info', websockets.continuous('/info', open)).on('connect', (ws) => {
        ws.metadata.user = 'me';
        ws.send(JSON.stringify({
            referenced: ws instanceof ReferencedWebSocket,
            ref: /^[0-9a-f-]{36}$/.test(ws.ref),
            connectedAt: Math.abs(Date.now() - ws.connectedAt) < 1000,
            uptime: ws.uptime >= 0,
            params: ws.params,
            protocol: ws.protocol,
            readyState: ws.readyState,
            buffered: ws.bufferedAmount,
            metadata: ws.metadata
        }));
    });

    closes('typed', websockets.continuous<{ n: number }, { n: number }>('/typed', {...open, codec: 'devalue'}))
        .on('connect', (ws) => {
            ws.onMessage((message: any) => ws.sendMessage({n: message.n + 1}), (error) => log(`typed invalid ${error instanceof Error}`));
        });

    closes('small', websockets.continuous('/small', {...open, maxPayload: 100}));
    closes('large', websockets.continuous('/large', {...open, maxPayload: 3_000_000})).on('connect', (ws) => {
        ws.on('message', (data: Buffer) => ws.send(`got ${data.length}`));
    });

    websockets.continuous('/auth', {
        ...open,
        allowedOrigins: ['https://app.example'],
        requiredParams: ['room'],
        authHandler: async (req) => {
            await new Promise((resolve) => setTimeout(resolve, 10));
            log(`auth ${req.method} ${req.url} ${req.headers.cookie} ${req.headers['x-custom']} ${req.socket.remoteAddress}`);
            return req.headers.cookie === 'a=1; b=2';
        }
    });
    websockets.continuous('/keyed');
    websockets.continuous('/limit', {...open, limit: 1});
    websockets.continuous('/rate', {...open, rateLimit: {max: 1, window: 60_000}});
    websockets.continuous('/throws', {...open, authHandler: () => {
        throw new Error('auth broke');
    }}).on('error', (error) => log(`throws ${error.message}`));
    websockets.continuous('/declined', open).beforeUpgrade = ({decline}) => decline('not\r\ntoday', 418);
    websockets.continuous('/accepted', open).beforeUpgrade = async ({accept, req}) => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        log(`accepted ${req.url}`);
        await accept();
    };

    const room = closes('room', websockets.continuous('/room', open));
    room.on('connect', (ws) => {
        ws.send('direct 1');
        if (room.getConnectionsInfo().total < 2) return;
        room.broadcast('to all');
        ws.send('direct 2');
        room.broadcastMessage({to: 'all'});
        room.broadcast(new Uint8Array([1, 2]));
        room.broadcast('filtered', {filter: (other) => other === ws});
        room.broadcast('called back', {}, (errors) => log(`room errors ${errors.length}`));
    });

    closes('idle', websockets.continuous('/idle', {...open, timeout: 100}));
    closes('beat', websockets.continuous('/beat', {...open, heartbeat: 50})).on('connect', (ws) => {
        ws.once('pong', (data: Buffer) => log(`beat pong ${Buffer.isBuffer(data)}`));
        ws.once('ping', (data: Buffer) => log(`beat ping ${data}`));
        ws.ping('hi');
    });

    /** What an app does in a form action. */
    return (kind: string) => kind === 'throws'
        ? websockets.use('/use', () => {
            throw new Error('handler broke');
        })
        : websockets.use('/use', (ws) => {
            ws.send(`hello ${kind}`);
            ws.on('close', (code: number) => log(`use closed ${code}`));
        });
};

if ('Bun' in globalThis) {
    const {Bun} = await import('./bun.ts');
    const use = register((entry) => console.log(`LOG ${entry}`));
    const server = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        routes: {'/echo': {GET: () => new Response('static page')}},
        fetch: (request: Request) => {
            const url = new URL(request.url);
            if (url.pathname === '/mint') return new Response(use(url.searchParams.get('kind') ?? ''));
            return new Response('page');
        }
    });
    process.on('SIGTERM', async () => {
        await server.stop();
        console.log('STOPPED');
        process.exit();
    });
    console.log(`PORT ${server.port}`);
}

/** The same server on `node:http`, as with adapter-node. */
export const serveNode = async (server: Server, log: (entry: string) => void) => {
    const use = register(log);
    server.on('request', (req, res) => {
        const url = new URL(req.url!, 'http://localhost');
        res.end(url.pathname === '/mint' ? use(url.searchParams.get('kind') ?? '') : url.pathname === '/echo' ? 'static page' : 'page');
    });
    server.on('upgrade', (req, socket, head) => websockets.upgrade(req, socket, head));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
};
