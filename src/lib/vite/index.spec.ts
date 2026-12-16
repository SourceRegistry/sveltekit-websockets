import {existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {describe, expect, it, vi} from 'vitest';
import {websockets} from './index.js';

type WebSocketsPlugin = ReturnType<typeof websockets>;

describe('websockets vite plugin', () => {
    it('replaces stale adapter entrypoint backups on repeated builds', () => {
        const cwd = process.cwd();
        const root = mkdtempSync(join(tmpdir(), 'sveltekit-websockets-'));
        const buildDir = join(root, 'build');
        mkdirSync(buildDir);

        try {
            process.chdir(root);

            const firstAdapterIndex = 'export const version = "first";\n';
            writeFileSync(join(buildDir, 'index.js'), firstAdapterIndex);

            const plugin = websockets({packageOutputDir: 'build'}) as WebSocketsPlugin;
            plugin.closeBundle.handler();

            expect(readFileSync(join(buildDir, '_index.js'), 'utf-8')).toBe(firstAdapterIndex);

            const secondAdapterIndex = 'export const version = "second";\n';
            writeFileSync(join(buildDir, 'index.js'), secondAdapterIndex);

            plugin.closeBundle.handler();

            expect(readFileSync(join(buildDir, '_index.js'), 'utf-8')).toBe(secondAdapterIndex);
            expect(readFileSync(join(buildDir, 'index.js'), 'utf-8')).toContain('SvelteKit WebSockets adapter');
        } finally {
            process.chdir(cwd);
            rmSync(root, {recursive: true, force: true});
        }
    });

    const inTempDir = async (run: (buildDir: string) => unknown) => {
        const cwd = process.cwd();
        const root = mkdtempSync(join(tmpdir(), 'sveltekit-websockets-'));
        try {
            process.chdir(root);
            await run(join(root, 'build'));
        } finally {
            process.chdir(cwd);
            rmSync(root, {recursive: true, force: true});
        }
    };

    it('leaves the output alone when a dev server or Vitest closes', () => inTempDir((buildDir) => {
        const adapterIndex = 'export const server = {};\n';
        mkdirSync(buildDir);
        writeFileSync(join(buildDir, 'index.js'), adapterIndex);

        const plugin = websockets();
        plugin.configResolved({command: 'serve'});
        plugin.closeBundle.handler();

        expect(readFileSync(join(buildDir, 'index.js'), 'utf-8')).toBe(adapterIndex);
        expect(existsSync(join(buildDir, '_index.js'))).toBe(false);
    }));

    it('writes no entry when the bundle closes without an adapter build', () => inTempDir((buildDir) => {
        const plugin = websockets();
        plugin.configResolved({command: 'build'});
        plugin.closeBundle.handler();

        expect(existsSync(buildDir)).toBe(false);
    }));

    // SvelteKit 3 reruns the adapter after every plugin hook on `vite build --watch` rebuilds.
    const sveltekitConfig = (buildDir: string, watch: object | null) => {
        const adapter = {
            runs: 0,
            async adapt(_builder: unknown) {
                adapter.runs++;
                rmSync(buildDir, {recursive: true, force: true});
                mkdirSync(buildDir);
                writeFileSync(join(buildDir, 'index.js'), `export const run = ${adapter.runs};\n`);
            }
        };
        const plugins = [{name: 'other'}, {name: 'vite-plugin-sveltekit-setup', api: {options: {adapter}}}];
        return {adapter, config: {command: 'build' as const, build: {watch}, plugins}};
    };

    it('wraps the entry after every adapter run in watch mode', () => inTempDir(async (buildDir) => {
        const {adapter, config} = sveltekitConfig(buildDir, {});
        websockets().configResolved(config);

        for (const run of [1, 2]) {
            await adapter.adapt({});
            expect(readFileSync(join(buildDir, '_index.js'), 'utf-8')).toBe(`export const run = ${run};\n`);
            expect(readFileSync(join(buildDir, 'index.js'), 'utf-8')).toContain('SvelteKit WebSockets adapter');
        }
    }));

    const bunConfig = {
        command: 'build' as const,
        plugins: [{name: 'vite-plugin-sveltekit-setup', api: {options: {adapter: {name: '@sveltejs/adapter-bun'}}}}]
    };
    const bunEntry = '/app/node_modules/@sveltejs/adapter-bun/src/index.js';

    it("hooks into adapter-bun's server entry and leaves its output alone", () => inTempDir(async (buildDir) => {
        const output = "import './server/adapter-index.js';\n";
        mkdirSync(buildDir);
        writeFileSync(join(buildDir, 'index.js'), output);

        const plugin = websockets();
        plugin.configResolved(bunConfig);
        const result = plugin.transform.handler('const server = Bun.serve(options);', bunEntry);
        plugin.closeBundle.handler();
        await plugin.buildApp.handler();

        const [, module] = result!.code.match(/^const server = Bun\.serve\(options\);\nimport {Bun} from "(.+)";\n$/)!;
        expect(existsSync(module)).toBe(true);
        expect(readFileSync(join(buildDir, 'index.js'), 'utf-8')).toBe(output);
    }));

    it('leaves other modules alone', () => {
        const {transform} = websockets();

        expect(transform.handler('', '/app/src/index.js')).toBeUndefined();
        expect(transform.handler('', bunEntry.replace('index.js', 'handler.js'))).toBeUndefined();
    });

    it('fails the build when it could not hook into adapter-bun', async () => {
        const plugin = websockets();
        plugin.configResolved(bunConfig);

        await expect(plugin.buildApp.handler()).rejects.toThrow(/could not add WebSocket support to @sveltejs\/adapter-bun/);
    });

    it('leaves the adapter alone outside watch mode', () => inTempDir((buildDir) => {
        const {adapter, config} = sveltekitConfig(buildDir, null);
        const {adapt} = adapter;
        websockets().configResolved(config);

        expect(adapter.adapt).toBe(adapt);
    }));

    it('warns when there is no adapter entry once the build is done', () => inTempDir(async (buildDir) => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            const plugin = websockets();
            plugin.configResolved({command: 'build'});
            await plugin.buildApp.handler();

            expect(warn).toHaveBeenCalledWith(expect.stringContaining('no build/index.js'));
            expect(existsSync(buildDir)).toBe(false);
        } finally {
            warn.mockRestore();
        }
    }));

    // Runs the generated build/index.js against a stub adapter entry and a stub
    // `<package>/server`, then checks the upgrade listener landed on the http server.
    const runGeneratedEntry = async (adapterEntry: string) => {
        const cwd = process.cwd();
        const root = mkdtempSync(join(tmpdir(), 'sveltekit-websockets-'));
        const buildDir = join(root, 'build');
        const name = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf-8')).name as string;
        const stubPackage = join(root, 'node_modules', ...name.split('/'));
        mkdirSync(buildDir);
        mkdirSync(stubPackage, {recursive: true});
        writeFileSync(join(stubPackage, 'package.json'), JSON.stringify({
            name, type: 'module', exports: {'./server': './server.js'}
        }));
        writeFileSync(join(stubPackage, 'server.js'), 'export const WebSockets = { upgrade() {}, shutdowns: 0, async shutdown() { this.shutdowns++; } };\n');
        writeFileSync(join(buildDir, 'index.js'), adapterEntry);

        try {
            process.chdir(root);
            (websockets({packageOutputDir: 'build'}) as WebSocketsPlugin).closeBundle.handler();
            process.chdir(cwd);
            const entry = await import(pathToFileURL(join(buildDir, 'index.js')).href);
            const {WebSockets} = await import(pathToFileURL(join(stubPackage, 'server.js')).href);
            return Object.assign({}, entry, {WebSockets});
        } finally {
            process.chdir(cwd);
            rmSync(root, {recursive: true, force: true});
        }
    };

    const stubServer = `import { EventEmitter } from 'node:events';
const httpServer = new EventEmitter();`;

    it('attaches to the http server exported by adapter-node >= 6', async () => {
        const entry = await runGeneratedEntry(`${stubServer}
export { httpServer as server };
export const port = 3000;
`);
        expect(entry.server.listenerCount('upgrade')).toBe(1);
        expect(entry.port).toBe(3000);
    });

    it('attaches to the polka app exported by adapter-node < 6', async () => {
        const entry = await runGeneratedEntry(`${stubServer}
export const server = { server: httpServer };
`);
        expect(entry.server.server.listenerCount('upgrade')).toBe(1);
    });

    it('shuts the WebSockets down as soon as the http server starts closing', async () => {
        const entry = await runGeneratedEntry(`${stubServer}
httpServer.closeCalls = 0;
httpServer.close = function (cb) { this.closeCalls++; cb?.(); return this; };
export { httpServer as server };
`);
        let closed = false;
        entry.server.close(() => closed = true);

        expect(entry.WebSockets.shutdowns).toBe(1);
        expect(entry.server.closeCalls).toBe(1);
        expect(closed).toBe(true);
    });

    it('fails loudly when the adapter entry exports no server', async () => {
        await expect(runGeneratedEntry('export const port = 3000;\n')).rejects.toThrow(/no HTTP server/);
    });
});
