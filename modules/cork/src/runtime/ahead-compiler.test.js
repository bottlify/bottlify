/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeCompiler } from '../testing/fake-translator.fixture.js';
import { MODULES, OPENS_NEXT, createAheadCompiler } from './ahead-compiler.js';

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
