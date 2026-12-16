# @sourceregistry/sveltekit-websockets

[![npm version](https://img.shields.io/npm/v/@sourceregistry/sveltekit-websockets?logo=npm)](https://www.npmjs.com/package/@sourceregistry/sveltekit-websockets)
[![License](https://img.shields.io/npm/l/@sourceregistry/sveltekit-websockets)](https://github.com/SourceRegistry/sveltekit-websockets/blob/main/LICENSE)
[![CI](https://github.com/SourceRegistry/sveltekit-websockets/actions/workflows/ci.yml/badge.svg)](https://github.com/SourceRegistry/sveltekit-websockets/actions)

Typed WebSocket infrastructure for **SvelteKit** — per-request or continuous connections, full back-end lifecycle,
and a reactive Svelte component for the client.

> ⚠️ **Node and Bun only.** This package requires `@sveltejs/adapter-node` or `@sveltejs/adapter-bun`.
> WebSockets are not supported on serverless or edge adapters.

---

## Features

- 🔌 Per-request WebSockets tied to SvelteKit form actions
- 🔁 Persistent WebSocket routes via controller-based routing
- 🧠 Lifecycle hooks: `connect`, `disconnect`, `error`, `destroy`
- 🧩 Reactive Svelte component with auto-connect and snippets for streamed messages
- ⚙️ Vite plugin that wires up `.upgrade()` handling in dev and preview
- 🔐 Ephemeral, single-use connection keys with TTL, sent in a header (not the URL) so they stay out of logs
- 🏷️ Typed messages: one codec (JSON or devalue) and shared types on both ends
- 🛡️ Same-origin check, heartbeat for dead connections, and a 1 MiB message size limit by default

---

## Installation

```sh
npm install @sourceregistry/sveltekit-websockets
```

---

## Quick start

### 1. Register the Vite plugin (required)

WebSocket upgrades need a hook into the dev/preview HTTP server. Add the plugin in `vite.config.ts`:

```ts
import {defineConfig} from 'vite';
import {sveltekit} from '@sveltejs/kit/vite';
import {websockets} from '@sourceregistry/sveltekit-websockets/vite';

export default defineConfig({
    plugins: [
        sveltekit(),
        websockets(), // ADD THIS — after sveltekit()
    ],
});
```

The plugin detects your adapter and adds WebSocket support to the production build: `adapter-node` 5 and 6
(SvelteKit 2 and 3) or `adapter-bun` 1 (SvelteKit 3), where connections are handled natively by `Bun.serve`.
Your code is the same on both; see [Bun](./API.md#bun) for the few differences. Keep `websockets()` after
`sveltekit()`: on SvelteKit 3 the build entry is written after the adapter has run, in plugin order.

In dev and preview the plugin only takes upgrade requests for registered routes and leaves the rest to
Vite, so HMR keeps working on the dev server's port. (Earlier versions required `server.ws.port` to be set
to a separate port; that is no longer needed, and leaving it set is harmless.)

In production the server closes all WebSockets (code `1001`) as soon as the server
starts shutting down (SIGINT/SIGTERM), so shutdown doesn't hang on open connections.

### 2. Per-request WebSockets (`use()`)

Bind a single-use WebSocket to a SvelteKit form action. The client gets back a one-time URL that expires
automatically. Every call gets its own handler, so any number of users can connect through the same action
at once.

```ts
// src/routes/chat/+page.server.ts
import {websockets} from '@sourceregistry/sveltekit-websockets/server';

export const actions = {
    ws: (event) => ({
        url: websockets.use(event, (socket) => {
            socket.send('Connected!');
            socket.addEventListener('message', (msg) => {
                console.log('Client says:', msg.data);
            });
        }),
    }),
};
```

### 3. Persistent WebSockets (`continuous()`)

Register a long-lived endpoint independent of any single request, typically from `src/hooks.server.ts`:

```ts
import {websockets} from '@sourceregistry/sveltekit-websockets/server';

const chat = websockets.continuous('/chat', {useConnectionKeys: false});

chat.on('connect', (socket) => {
    socket.send('Welcome to /chat');
    socket.addEventListener('message', (msg) => socket.send(`Echo: ${msg.data}`));
});
```

Now reachable at `ws://localhost:5173/chat`.

Browsers can only connect from the same origin by default, which blocks other sites from opening sockets
with your visitors' cookies. To allow other origins, set `allowedOrigins` (e.g.
`{allowedOrigins: ['https://app.example.com']}`); see [Origin check](./API.md#origin-check).

### 4. Svelte client component

```svelte
<script lang="ts">
    import WebSocket from '@sourceregistry/sveltekit-websockets';
</script>

<WebSocket action="?/ws">
    {#snippet message(data)}
        <p>{new Date().toLocaleTimeString()}: {data}</p>
    {/snippet}
</WebSocket>
```

| Prop         | Type      | Description                                    |
|--------------|-----------|-------------------------------------------------|
| `action`     | `string`  | Form action that returns `{ url }`              |
| `url`        | `string`  | Direct WebSocket URL, as an alternative to `action` |
| `data`       | `T[]`     | Bindable, reactive array of received messages   |
| `max_messages` | `number` | Most messages kept in `data`, oldest dropped first (default: `1000`; `Infinity` keeps all, `0` none) |
| `auto_open`  | `boolean` | Auto-connect on mount (default: `true`)         |
| `codec`      | `'json' \| 'devalue' \| Codec` | Decode received messages and encode `ctrl.send` (default: none, raw data); see [Typed messages](./API.md#typed-messages) |
| `reconnect`  | `boolean \| ReconnectOptions` | Reconnect with exponential backoff after a drop (default: `false`) |
| `controller` | snippet   | Render callback for manual `open()` / `close()` |
| `message`    | snippet   | Render callback per received message            |

---

## Full API reference

For every configuration option, server event, low-level socket API (`broadcast`, `send`, `raw()`,
graceful shutdown, rate limiting, timeouts, etc.), and the client-side `Action`/`ActionSocket` helpers, see
**[API.md](./API.md)**.

## Contributing

See **[CONTRIBUTING.md](./CONTRIBUTING.md)**.

## License

Apache-2.0
