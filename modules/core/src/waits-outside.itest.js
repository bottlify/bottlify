/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Whoever waits for the graphics worker lets the program's frames go meanwhile. The worker may
 * itself want room, which only a frame put out gives, and a frame goes once every thread is out of
 * its section: in it, the program's thread and the worker each stood for the other. Every wait of
 * the program's thread is made here from a call of its code, the worker short of room first; what
 * the worker reads meanwhile, or the program writes after, is held to the bytes there were, though
 * the worker asked for that very range to go too.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../cork/src/index.js';
import { createCorkHost, loadHostEngine } from './layers/cpu/internal/cork-host.js';
import { testAccount } from './layers/cpu/testing.fixture.js';
import { portOver } from './layers/memory/pointers.fixture.js';
import { GuestSpan } from './layers/graphics/internal/guest-span.js';
import { deviceLock } from './layers/graphics/seam/shadow.js';
import { createSender } from './layers/graphics/remote/channel.js';
import { placeLending } from './layers/graphics/remote/lending.js';
import { placeRings } from './layers/graphics/remote/ring.js';
import { WAIT } from './layers/graphics/remote/wire.js';
import { CODE, DATA, DATA_BYTES, DISK_BYTES, FRAME, OTHER, RAM, STEP, WORD, configOf, sharedDisk }
    from './waits-outside.fixture.js';

const CONTENT = Uint8Array.from({ length: DATA_BYTES }, (_, at)=>at * 7 + (at >> 9) & 0xff);

/**
 * @typedef {{ sender: ReturnType<typeof createSender>, host: any, words: Int32Array,
 *     guest: import('./system/port.js').Port }} Program
 */

/**
 * Each wait: what the worker does for it, the bytes it should have, and the program's call. The
 * range is lent before the call for `lent`, its read under way.
 *
 * @type {Record<string, { what: string, call: (p: Program) => void, reads: boolean }>}
 */
const WAITS = {
    'a fence, for what could not be lent': { what: 'fence', reads: true, call: ({ sender })=>{
        sender.writing();
        sender.writer.u8(1);
        sender.unlent(DATA, DATA_BYTES);
        sender.called(WAIT.NONE, 'CreateTexture2D');
        sender.fence();
    } },
    'a block let go of and still read': { what: 'lent', reads: true, call: ({ sender })=>{
        let given = false;
        sender.lender?.whenRead(DATA, DATA_BYTES, ()=>{
            given = true;
        });
        assert.equal(sender.takeBack(), true);
        assert.equal(given, true);
    } },
    'a claim of what is being read': { what: 'lent', reads: true, call: ({ sender, host })=>{
        assert.equal(sender.lender?.claim(DATA, DATA_BYTES), true);
        host.writePhysical(DATA, new Uint8Array(DATA_BYTES));
    } },
    'the lending\'s end': { what: 'lent', reads: true, call: ({ sender })=>sender.close() },
    'a ring with no room, a call after a call': { what: 'room', reads: false, call: ({ sender })=>{
        for (let call = 0; call < 2000; call++)
        {
            sender.writing();
            sender.writer.u32(call);
            sender.called(WAIT.NONE, 'Draw');
            sender.flush();
        }
        assert.ok(sender.sent().waited > 0, 'the ring had no room');
        sender.close();
    } },
    'a ring with no room, for the program\'s bytes': { what: 'room', reads: true,
        call: ({ sender, guest })=>{
            for (let call = 0; call < 2; call++)
            {
                sender.writing();
                sender.writer.value(new GuestSpan(guest, DATA, DATA_BYTES), ()=>undefined);
                sender.called(WAIT.NONE, 'Upload');
                sender.flush();
            }
            assert.ok(sender.sent().waited > 0, 'the ring had no room');
            sender.close();
        } },
    'a device a routine holds': { what: 'lock', reads: false, call: ({ words, host })=>{
        /** @type {string[]} */
        const refused = [];
        const lock = deviceLock(/** @type {any} */ ({
            compareExchange32: (/** @type {number} */ _, /** @type {number} */ was,
                /** @type {number} */ now)=>Atomics.compareExchange(words, WORD.HELD, was, now),
            load32: ()=>Atomics.load(words, WORD.HELD) }), ()=>1, detail=>refused.push(detail),
        ()=>0, host.outsideFrames);
        lock.hold();
        assert.equal(lock.waits.broken, 0, 'not taken from it');
        assert.deepEqual(refused, []);
    } },
};

/** @param {32 | 64} bits @param {{ what: string, call: (p: Program) => void, reads: boolean }} wait */
async function play(bits, { what, call, reads }){
    const run = await createMemory({ memory: { hot: RAM, limit: 2 * RAM }, threads: 8 });
    const config = configOf(bits);
    await loadHostEngine({ ...config, engine, run });
    const disk = new SharedArrayBuffer(DISK_BYTES);
    const pageFile = sharedDisk(disk);
    const host = createCorkHost({ ...config, cork: { ...config.cork, sliceMs: Infinity }, engine,
        memoryBudget: testAccount(), run, pageFile });
    const shared = new SharedArrayBuffer(16);
    const words = new Int32Array(shared);
    words[WORD.HELD] = 1;
    const worker = new Worker(new URL('./waits-outside.worker.fixture.js', import.meta.url));
    /** @returns {Promise<any>} */
    const heard = ()=>new Promise((resolve, reject)=>{
        worker.once('message', resolve);
        worker.once('error', reject);
    });
    try
    {
        for (const [from, bytes] of [[CODE, FRAME], [DATA, DATA_BYTES], [OTHER, FRAME],
            [0x2f0000, FRAME]])
        {
            assert.equal(host.back(from, from + bytes), true);
        }
        host.writePhysical(OTHER, Uint8Array.of(1));
        host.writePhysical(DATA, CONTENT);
        // mov dx, TRAP_PORT; out dx, eax; hlt
        host.writePhysical(CODE, Uint8Array.of(0x66, 0xba, 0x34, 0x12, 0xef, 0xf4));
        const guest = portOver(new Uint8Array(0), {
            readInto(address, length, into, at = 0){
                into.set(host.readPhysical(address, length), at);
                return length;
            } });
        const table = { frames: host.framesAt(), frameCount: host.frameCount(),
            base: host.ramStart(), entryBytes: 4 };
        const lending = placeLending(run);
        const { places, ...rings } = placeRings(run, { calls: 4096, replies: 4096 });
        /** @type {string[]} */
        const lost = [];
        const sender = createSender({ rings, run, serve: false,
            on: { divergence: (_, detail)=>lost.push(detail) },
            outside: host.outsideFrames,
            keepFrames: (address, length)=>host.keepFrames(address, address + length),
            lending: { lending, identity: run.identity, ...table } });
        let lend = -1;
        if (what === 'lent')
        {
            // As a call's lend is made: its pages held, their frames pinned by that.
            assert.equal(host.holdPages(DATA, DATA_BYTES, true), true);
            lend = sender.lender?.lend(DATA, DATA_BYTES, 'texels') ?? -1;
            assert.ok(lend >= 0);
            sender.lender?.sent();
        }
        const ready = heard();
        await run.attach(worker, { extra: { shared, disk, places, lending, table, what, lend,
            engine: new URL('../../cork/src/index.js', import.meta.url).href,
            out: pageFile.out(), config: { ...config, executor: 1, ...host.makeRoomFor(1) } } });
        assert.equal(await ready, 'ready');
        const end = heard();
        /** @type {unknown} */
        let failure = null;
        host.onTrap(()=>{
            Atomics.store(words, WORD.STEP, STEP.ABOUT);
            Atomics.notify(words, WORD.STEP);
            try
            {
                call({ sender, host, words, guest });
            }
            catch (e){
                failure = e;
            }
        });
        host.writeReg32('eip', CODE);
        while (!host.halted() && host.fault() === null)
        {
            host.runSlice(100);
        }
        if (failure)
        {
            throw failure;
        }
        const { went, bytes } = await end;
        assert.equal(went, true, 'the other frame went out while the program waited');
        assert.deepEqual(lost, []);
        if (reads)
        {
            assert.ok(Buffer.from(bytes).includes(Buffer.from(CONTENT)), 'the bytes there were');
        }
    }
    finally
    {
        await worker.terminate();
        run.close();
    }
}

for (const bits of /** @type {(32 | 64)[]} */ ([32, 64]))
{
    for (const [name, wait] of Object.entries(WAITS))
    {
        test(`a wait for the graphics worker lets a frame go for it: ${name}, ${bits} bits`,
            { timeout: 60_000 }, ()=>play(bits, wait));
    }
}
