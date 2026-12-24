/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a program's own translated modules cost a tab, by who holds it: the modules of a seed
 * (`game.mjs --export-translations FILE`) held in a page with nothing else, the browser's memory
 * dumped before and after, every isolate collected. Once as V8 holds a module nobody entered, and
 * once with every function compiled by the baseline compiler, what a run holds lying between.
 * `module-memory.mjs` asks the same of node, by resident memory.
 *
 *     node tools/translator/module-owners.mjs SEED [--every N]
 *
 * `--every N` takes one module in N, and compiles their functions by the optimising compiler too,
 * which for a whole seed takes many minutes.
 */

import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unpackSeed } from '../../modules/core/src/layers/cpu/internal/translation-store.js';
import { unframe } from '../../modules/cork/src/runtime/record-frame.js';
import { unpackRegion } from '../../modules/cork/src/runtime/cache.js';
import { launchWithGpu, shutdown } from '../lib/browser.mjs';
import { CdpEndpoint, openPage } from '../lib/cdp.mjs';
import { dumpMemory, followWorkers } from '../lib/memory-dump.mjs';
import { isMain } from '../lib/common.mjs';

const MB = 1 << 20;
const STATES = { 'held, nothing compiled': '',
    'every function by the baseline compiler': '--no-wasm-lazy-compilation --no-wasm-tier-up',
    'every function by the optimising compiler': '--no-wasm-lazy-compilation --no-liftoff' };
/** The owners a module can add to, by the dump's names. @type {[string, RegExp][]} */
const OWNERS = [['malloc', /^malloc, live/], ['malloc\'s free room', /^malloc, allocator/],
    ['machine code', /^wasm code/], ['V8 heaps', /^V8 heaps|^JS code/]];

/** A page that takes the modules in and holds them when asked. */
const PAGE = `<!doctype html><title>modules</title><script>
// The dump says whose a process's pages are from 64 MB on: this page holds that much.
const ballast = new Uint8Array(80 << 20).fill(1);
const parts = [];
window.load = async()=>{
    const [bytes, lengths] = await Promise.all([fetch('/bytes').then(all=>all.arrayBuffer()),
        fetch('/lengths').then(all=>all.json())]);
    let at = 0;
    for (const length of lengths) { parts.push(bytes.slice(at, at += length)); }
};
window.hold = ()=>{ window.held = parts.map(part=>new WebAssembly.Module(part)); };
</script>`;

/**
 * The modules of a seed, each once.
 *
 * @param {Uint8Array} seed @returns {Buffer[] | null}  null for no seed of this store's version
 */
export function modulesOf(seed){
    const records = unpackSeed(seed);
    if (records === null)
    {
        return null;
    }
    /** @type {Map<string, Buffer>} */
    const modules = new Map();
    for (const [, framed] of records)
    {
        const record = unframe(framed);
        const wasm = record && unpackRegion(record)?.module;
        if (wasm?.length)
        {
            const bytes = Buffer.from(wasm);
            modules.set(bytes.toString('latin1'), bytes);
        }
    }
    return [...modules.values()];
}

/**
 * @param {Buffer[]} modules @param {string} flags  V8's
 * @returns {Promise<{ footprint: number, owners: Record<string, number> }>}  bytes they added
 */
export async function cost(modules, flags){
    const all = Buffer.concat(modules);
    const server = createServer((request, response)=>{
        const body = request.url === '/' ? PAGE : request.url === '/bytes' ? all
            : request.url === '/lengths' ? JSON.stringify(modules.map(one=>one.length)) : null;
        response.writeHead(body === null ? 404 : 200, { 'content-type': request.url === '/'
            ? 'text/html' : 'application/octet-stream' }).end(body);
    });
    await new Promise(done=>server.listen(0, '127.0.0.1', ()=>done(undefined)));
    const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
    const folder = mkdtempSync(join(tmpdir(), 'module-owners-'));
    const browser = await launchWithGpu({ extraFlags: flags ? [`--js-flags=${flags}`] : [] });
    try
    {
        const cdp = new CdpEndpoint(browser.browserWs);
        await cdp.open();
        const { sessionId } = await openPage(cdp, `http://127.0.0.1:${port}/`);
        const page = { session: sessionId, workers: followWorkers(cdp) };
        /** @param {string} expression */
        const evaluate = async expression=>{
            const { result, exceptionDetails } = /** @type {any} */ (await cdp.send(
                'Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true },
                sessionId, 600_000));
            if (exceptionDetails)
            {
                throw new Error(exceptionDetails.exception?.description ?? 'the page threw');
            }
            return result.value;
        };
        while (!await evaluate('typeof window.hold === "function"'))
        {
            await new Promise(done=>setTimeout(done, 100));
        }
        const held = async()=>{
            const processes = await dumpMemory(cdp, join(folder, 'memory.json'), page);
            const collected = processes.filter(({ name })=>name.startsWith('Renderer'))
                .map(one=>one.accounted?.collected).filter(one=>one != null)
                .sort((a, b)=>b.footprint - a.footprint)[0];
            if (!collected)
            {
                throw new Error('not measured: this system does not say whose a page is');
            }
            return { footprint: collected.footprint, owners: OWNERS.map(([, name])=>
                collected.owners.filter(({ owner })=>name.test(owner))
                    .reduce((sum, { bytes })=>sum + bytes, 0)) };
        };
        await evaluate('load()');
        const before = await held();
        await evaluate('hold()');
        const after = await held();
        cdp.close();
        return { footprint: after.footprint - before.footprint,
            owners: Object.fromEntries(OWNERS.map(([name], k)=>
                [name, after.owners[k] - before.owners[k]])) };
    }
    finally
    {
        await shutdown(browser);
        server.close();
        rmSync(folder, { recursive: true, force: true });
    }
}

if (isMain(import.meta.url))
{
    const [file, ...argv] = process.argv.slice(2);
    const every = argv[0] === '--every' ? Number(argv[1]) : 1;
    const modules = (file ? modulesOf(new Uint8Array(readFileSync(file))) : null)
        ?.filter((_, k)=>k % every === 0);
    if (!modules?.length)
    {
        console.log(file ? `${file}: no modules of a seed of this store's version`
            : 'usage: module-owners.mjs SEED [--every N] (game.mjs --export-translations SEED)');
        process.exit(1);
    }
    const bytes = modules.reduce((sum, one)=>sum + one.length, 0);
    console.log(`${modules.length} modules, ${(bytes / MB).toFixed(1)} MB of wasm; what they add,`
        + ' in MB and in times their bytes:');
    for (const [state, flags] of Object.entries(STATES).slice(0, every > 1 ? 3 : 2))
    {
        const { footprint, owners } = await cost(modules, flags);
        const said = (/** @type {number} */ added)=>
            `${(added / MB).toFixed(1)} (${(added / bytes).toFixed(2)}x)`;
        console.log(`  ${state}: ${said(footprint)}; ${Object.entries(owners)
            .map(([name, added])=>`${name} ${said(added)}`).join(', ')}`);
    }
}
