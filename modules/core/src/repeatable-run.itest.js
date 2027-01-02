/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A run on the virtual clock (`EngineConfig.clock`) is the same to the unit however
 * the machine's clock goes and however long a fetch takes: two threads racing for
 * an archive's shared state (`test/fixtures/src/archive.c`) lose the same lookups.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from './app.js';
import { fileFetcher, writeBundle } from './bundle-node.js';

const ENTRIES = 512;
const DATA = 16384;
const RECORD = 64;
const FULL = 6 * 1024 * 1024;

const archive = new Uint8Array(ENTRIES * (DATA + RECORD));
for (let entry = 0; entry < ENTRIES; entry++)
{
    new DataView(archive.buffer).setUint32(ENTRIES * DATA + entry * RECORD, entry, true);
}

/** What the program did and said. @param {Record<string, any>} options */
async function runOf(options){
    const app = await createApp({
        executable: new Uint8Array(await readFile(new URL('../test/fixtures/archive.exe',
            import.meta.url))),
        // A lock that takes no thread's turn, so that where turns end decides.
        commandLine: 'archive.exe |opens 500 20000 1',
        cork: { config: { clock: 'virtual' } }, cpu: { cores: 1 }, ...options });
    let text = '';
    app.on('output', (/** @type {any} */ said)=>{
        text += said.text;
    });
    try
    {
        assert.equal(await app.run({ maxTurns: Number.MAX_SAFE_INTEGER }), 0);
        const layers = /** @type {any[]} */ (app.diagnostics());
        const { instructions } = layers.find(({ name })=>name === 'cpu').metrics;
        assert.ok(instructions > 0);
        return { text, instructions };
    }
    finally
    {
        await app.dispose();
    }
}

/**
 * `run` while the machine's clocks jump, as a loaded machine's do, and its timers come early.
 *
 * @template T @param {() => Promise<T>} run @returns {Promise<T>}
 */
async function underNoise(run){
    const { now } = performance;
    const date = Date.now;
    const { setInterval: interval, setTimeout: timeout } = globalThis;
    let ahead = 0;
    let reads = 0;
    performance.now = ()=>{
        ahead += ++reads % 7 === 0 ? 300 : 3;
        return now.call(performance) + ahead;
    };
    Date.now = ()=>date() + ahead;
    globalThis.setInterval = /** @type {any} */ (
        (/** @type {any} */ call, /** @type {number} */ ms)=>interval(call, ms / 300));
    globalThis.setTimeout = /** @type {any} */ (
        (/** @type {any} */ call, /** @type {number} */ ms)=>timeout(call, ms / 300));
    try
    {
        return await run();
    }
    finally
    {
        performance.now = now;
        Date.now = date;
        globalThis.setInterval = interval;
        globalThis.setTimeout = timeout;
    }
}

const files = ()=>({ files: [{ path: 'C:\\Game\\archive.iwd', bytes: archive.slice() }] });

test('a run on the virtual clock is the same to the unit whatever the machine\'s clock does',
    { timeout: 120_000 }, async()=>{
        const quiet = await runOf(files());
        assert.deepEqual(await underNoise(()=>runOf(files())), quiet);

        // Another length of turn is another run, and that one repeats too.
        const other = await runOf({ ...files(), quantum: 130_003 });
        assert.notDeepEqual(other, quiet);
        assert.deepEqual(await underNoise(()=>runOf({ ...files(), quantum: 130_003 })), other);
    });

test('and however long its bundle\'s blocks take to come', { timeout: 120_000 }, async t=>{
    const directory = await mkdtemp(join(tmpdir(), 'repeatable-'));
    const root = join(directory, 'root');
    await mkdir(root);
    await writeFile(join(root, 'archive.iwd'), archive);
    await writeBundle({ root, output: join(directory, 'bundle.btl'), blockSize: 64 * 1024 });
    const handle = await open(join(directory, 'bundle.btl'), 'r');
    t.after(async()=>{
        await handle.close();
        await rm(directory, { recursive: true, force: true });
    });
    const read = fileFetcher(handle);
    /** @param {(request: number) => number} delay @param {number} [budget] */
    const taking = (delay, budget)=>{
        let requests = 0;
        return runOf({ ...budget ? { cache: { budget } } : {},
            bundle: { prefix: 'Game', store: null,
                fetch: async(/** @type {number} */ offset, /** @type {any} */ places)=>{
                    await new Promise(resolve=>setTimeout(resolve, delay(requests++)));
                    await read(offset, places);
                } } });
    };
    const near = await taking(()=>0);
    const late = (/** @type {number} */ request)=>request * 7 % 13;
    assert.deepEqual(await taking(late), near);

    // A cache the archive does not fit in: what else is put in it says what goes.
    const full = await taking(()=>0, FULL);
    assert.notDeepEqual(full, near);
    assert.deepEqual(await underNoise(()=>taking(late, FULL)), full);
});
