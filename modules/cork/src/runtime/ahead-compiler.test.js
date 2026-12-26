/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HOST, corpus } from '../../../../tools/lib/emit-corpus.mjs';
import { formRegion } from '../region.js';
import { fakeCompiler } from '../testing/fake-translator.fixture.js';
import { MODULES, OPENS_NEXT, createAheadCompiler } from './ahead-compiler.js';
import { emitBatch } from './emit-built.js';
import { ownLayout, placedLayout } from './layout.js';
import { openTranslationWorker } from './translator.js';

const later = (/** @type {number} */ ms)=>new Promise(resolve=>setTimeout(resolve, ms));
const MEMORY = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
const MODULE = new WebAssembly.Module(Uint8Array.of(0, 0x61, 0x73, 0x6d, 1, 0, 0, 0));
const SETUP = { memory: MEMORY, layout: {}, doorbell: null };

test('a worker is ended once it answered for its modules, and the next is there by then', async()=>{
    const fake = fakeCompiler();
    const compiler = createAheadCompiler(fake.open, SETUP, { silentMs: 60_000 });
    const compiled = Array.from({ length: MODULES + 1 }, ()=>compiler.compile(MODULE, ['r0']));
    await later(1);
    assert.equal(fake.asked.length, MODULES + 1);
    assert.deepEqual(fake.workers, { opened: 2, ended: 0 }, 'the first owes answers yet');
    fake.asked.slice(0, MODULES - 1).forEach(({ say })=>say(1));
    assert.equal(fake.workers.ended, 0);
    fake.asked[MODULES - 1].say(1);
    assert.deepEqual(fake.workers, { opened: 2, ended: 1 });
    fake.asked[MODULES].say(2, 'one of three');
    const answers = await Promise.all(compiled);
    assert.equal(answers.at(-1)?.aheadError, 'one of three');
    assert.ok(answers.every(answer=>answer !== null));
    compiler.close();
    assert.deepEqual(compiler.workers(), { opened: 2, now: 0 });
});

test('the next is opened only near the end, and with nothing asked for a while none is kept',
    async()=>{
        const fake = fakeCompiler();
        const compiler = createAheadCompiler(fake.open, SETUP, { silentMs: 60_000, idleMs: 40 });
        assert.equal(fake.workers.opened, 0, 'none before there is a module');
        const asks = Array.from({ length: OPENS_NEXT - 1 }, ()=>compiler.compile(MODULE, ['r0']));
        await later(1);
        assert.equal(fake.workers.opened, 1);
        asks.push(compiler.compile(MODULE, ['r0']));
        await later(1);
        assert.equal(fake.workers.opened, 2);
        await later(80);
        assert.equal(fake.workers.ended <= 1, true, 'not one that owes answers');
        fake.asked.forEach(({ say })=>say(1));
        await Promise.all(asks);
        while (compiler.workers().now > 0)
        {
            await later(5);
        }
        assert.equal(fake.workers.ended, 2);
        const again = compiler.compile(MODULE, ['r0']);
        await later(1);
        /** @type {any} */ (fake.asked.at(-1)).say(1);
        assert.equal((await again)?.compiledAhead, 1, 'and opened again where one comes');
        compiler.close();
    });

test('a worker lost or silent keeps nobody waiting; one that cannot be opened is not asked for'
    + ' again', async()=>{
    const fake = fakeCompiler();
    const compiler = createAheadCompiler(fake.open, SETUP, { silentMs: 40 });
    const lost = compiler.compile(MODULE, ['r0']);
    await later(1);
    fake.lose();
    assert.equal(await lost, null);
    assert.equal(await compiler.compile(MODULE, ['r0']), null, 'silent');
    compiler.close();
    assert.equal(await compiler.compile(MODULE, ['r0']), null, 'closed');
    for (const open of [async()=>null, async()=>{ throw new Error('no'); }])
    {
        let asked = 0;
        const none = createAheadCompiler(()=>{
            asked++;
            return open();
        }, SETUP, { silentMs: 60_000 });
        assert.equal(await none.compile(MODULE, ['r0']), null);
        assert.equal(await none.compile(MODULE, ['r0']), null);
        assert.equal(asked, 1);
        none.close();
    }
    const never = createAheadCompiler(()=>new Promise(()=>{}), SETUP, { silentMs: 20 });
    assert.equal(await never.compile(MODULE, ['r0']), null, 'one that never comes');
    never.close();
});

test('however many modules pass, two workers hold them, and in the end none does', async()=>{
    const layout = placedLayout(ownLayout({ ramSize: 16 << 20, ramBase: 0, stateAt: 64 << 20 }));
    const memory = new WebAssembly.Memory({ initial: 2048, maximum: 65536, shared: true });
    const jobs = [...corpus(32, 24, 60)].slice(0, 2).map(({ code, at, entry })=>({
        region: formRegion(address=>code[address - at] ?? 0xf4, entry, { maxBlocks: 128 }),
        entryTop: 0, checked: true, copies: true }));
    const { module: made } = emitBatch(jobs, layout, HOST, { hash: true, callReturn: true,
        memory: { shared: true, maxPages: 65536 } });
    const compiler = createAheadCompiler(async()=>openTranslationWorker(
        new URL('./ahead.worker.js', import.meta.url).href),
    { memory, layout, doorbell: null }, { silentMs: 60_000, idleMs: 100 });
    const COUNT = 5 * MODULES;
    let most = 0;
    for (let k = 0; k < COUNT; k++)
    {
        // Each of its own bytes: the engine has one code for the same. A custom section.
        const own = Uint8Array.from([...made, 0, 4, 1, 120, k & 0xff, k >> 8]);
        assert.deepEqual(await compiler.compile(new WebAssembly.Module(own), ['r0', 'r1']),
            { compile: k + 1, compiledAhead: 2, aheadError: '' });
        most = Math.max(most, compiler.workers().now);
    }
    assert.equal(most, 2);
    assert.ok(compiler.workers().opened >= COUNT / MODULES);
    while (compiler.workers().now > 0)
    {
        await later(20);
    }
    compiler.close();
});
