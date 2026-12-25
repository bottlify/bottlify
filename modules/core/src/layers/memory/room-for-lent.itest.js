/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An access of the program waits for a page while every page is lent to another thread, which has
 * not heard of the lends: the waiting thread tells it, and lets go of what it has read, as both are
 * that thread's to do and it is asleep. In the middle of a call's record nothing can be told: what
 * was lent and not sent is copied, and its pages go.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { createMemory, openMemory } from '@bottlify/cellar';
import * as engine from '../../../../cork/src/index.js';
import { createCorkHost, loadHostEngine } from '../cpu/internal/cork-host.js';
import { testAccount, testPageFile } from '../cpu/testing.fixture.js';
import { createInPlace } from '../graphics/remote/in-place.js';
import { createBorrower, createLender, placeLending } from '../graphics/remote/lending.js';
import { captureTrace, formatTrace } from '../../trace.js';
import { createPageHolds } from './internal/page-holds.js';

const RAM = 64 << 20;
const F = 0x10000;
const AWAY = 0x1000000;
const LENT = 0x2000000;

/** The program's thread, the page at `AWAY` on the disk, 7 its first byte. */
const program = async()=>{
    const run = await createMemory({ memory: { hot: RAM, limit: 2 * RAM }, threads: 4 });
    /** @type {any} */
    const config = { memorySize: RAM, trapPort: 0x1234, entryVector: 0x7000, space: 2 ** 31,
        initialStack: 0x300000, cork: { sliceMs: Infinity } };
    await loadHostEngine({ ...config, engine, run });
    const host = createCorkHost({ ...config, engine, memoryBudget: testAccount(), run,
        pageFile: testPageFile() });
    const holds = createPageHolds({ close: (at, length)=>host.holdPages(at, length, true),
        open: (at, length)=>void host.holdPages(at, length, false),
        lost: detail=>assert.fail(detail) });
    host.onRoomWait(()=>holds.readsOut());
    host.back(AWAY, AWAY + F);
    host.writePhysical(AWAY, Uint8Array.of(7));
    host.frames().evictNow(AWAY, F);
    host.frames().settle();
    return { run, host, holds };
};

/**
 * Every other page there is lent, each holding its number: how many.
 *
 * @param {Awaited<ReturnType<typeof program>>} program
 * @param {import('./internal/page-holds.js').PageReader} reader
 * @param {(at: number, lends: number) => number} lend
 */
const lendAll = ({ host, holds }, reader, lend)=>{
    let lends = 0;
    for (let at = LENT; host.back(at, at + F); at += F)
    {
        host.writePhysical(at, Uint8Array.of(lends & 255, lends >>> 8));
        const hold = /** @type {any} */ (holds.hold(at, F, reader));
        if (hold === null)
        {
            break;
        }
        hold.lend = lend(at, lends++);
    }
    assert.ok(lends > 500, `${lends} frames lent`);
    return lends;
};

test('a read of a frame on the disk ends though every page is lent to a thread not told of it',
    { timeout: 30_000 }, async()=>{
        const one = await program();
        const { run, host } = one;
        const shared = new SharedArrayBuffer(12);
        const words = new Int32Array(shared);
        const worker = new Worker(new URL('./room-for-lent.fixture.js', import.meta.url),
            { workerData: shared });
        await new Promise((resolve, reject)=>worker.once('message', resolve)
            .once('error', reject));
        let lent = 0;
        /** @param {number} lend */
        const unread = lend=>Atomics.load(words, 1) <= lend;
        try
        {
            lendAll(one, {
                reads(address){
                    const lend = (address - LENT) / F;
                    return lend >= 0 && lend < lent && unread(lend) ? lend : -1;
                },
                kindOf: ()=>'other',
                claim: ()=>assert.fail('nothing is written'),
                readsInPlace: unread,
                closed: ()=>false,
                send(){
                    Atomics.store(words, 0, lent);
                    Atomics.notify(words, 0);
                },
            }, (at, lend)=>{
                lent++;
                return lend;
            });
            assert.equal(Atomics.load(words, 0), 0, 'the reader has heard of none');
            assert.equal(host.readPhysical(AWAY, 1)[0], 7);
            assert.equal(Atomics.load(words, 0), lent, 'told of all of them');
            assert.ok(Atomics.load(words, 1) < lent, 'and not waited for to read them all');
        }
        finally
        {
            await worker.terminate();
            run.close();
        }
    });

test('and in the middle of a record, where nothing can be sent, what was lent is copied',
    { timeout: 30_000 }, async()=>{
        const one = await program();
        const { run, host } = one;
        let sent = 0;
        const lending = placeLending(run);
        const lender = createLender({ lending, identity: run.identity, base: 0,
            ramAt: host.ramStart(), frames: host.framesAt(), frameCount: host.frameCount(),
            lost: detail=>assert.fail(detail), beforeWait: ()=>{ sent++; },
            recordOpen: ()=>true });
        try
        {
            /** @type {number[]} */
            const lends = [];
            lendAll(one, lender.reader, at=>{
                const lend = lender.lend(at, F);
                assert.ok(lend >= 0);
                lends.push(lend);
                return lend;
            });
            assert.equal(host.readPhysical(AWAY, 1)[0], 7);
            assert.equal(sent, 0, 'half a call is never played');
            const { roomCopies, roomCopiedLends, roomCopiedBytes } = lender.diagnostics();
            assert.equal(roomCopies, 1);
            assert.ok(roomCopiedLends > 0 && roomCopiedLends < lends.length);
            assert.equal(roomCopiedBytes, roomCopiedLends * F);
            lender.reader.send?.();
            assert.equal(lender.diagnostics().roomCopiedLends, roomCopiedLends,
                'another look copies nothing again');
            // The record ends, and the played side reads each lend, from where it lies by now.
            const memory = createInPlace({ borrower: createBorrower(lending,
                address=>host.placed(address), openMemory(run.memory)), forward: ()=>{} });
            memory.playing(true);
            lends.forEach((lend, k)=>{
                memory.take(lend, LENT + k * F, F);
                assert.deepEqual([...memory.readBytes(LENT + k * F, 2)], [k & 255, k >>> 8]);
            });
            memory.playing(false);
            memory.unlend();
        }
        finally
        {
            run.close();
        }
    });

test('with no room for the copies either the wait ends, and says what was in the way',
    { timeout: 30_000 }, async()=>{
        const one = await program();
        const { run, host } = one;
        const lending = placeLending(run, 4096);
        const lender = createLender({ lending, identity: run.identity, base: 0,
            ramAt: host.ramStart(), frames: host.framesAt(), frameCount: host.frameCount(),
            lost: detail=>assert.fail(detail), recordOpen: ()=>true });
        try
        {
            lendAll(one, lender.reader, at=>lender.lend(at, F));
            assert.throws(()=>host.readPhysical(AWAY, 1),
                /frame 0x100 of the space was given no page: .*pinned/);
            const { count, refused } = host.framesFigures().roomWaits;
            assert.deepEqual([count, refused], [1, 1], 'one wait, and its end');
        }
        finally
        {
            run.close();
        }
    });

test('a report of the program waits for no page: what is not in memory is said not read', async()=>{
    const one = await program();
    const { run, host } = one;
    try
    {
        // Every page is out to a reader that never ends, and the program stops here.
        lendAll(one, { reads: ()=>0, kindOf: ()=>'other', claim: ()=>false,
            readsInPlace: ()=>true, closed: ()=>false }, (at, lend)=>lend);
        host.writeReg32('eax', AWAY);
        host.writeReg32('ebx', LENT);
        host.writeReg32('esp', AWAY + 0x100);
        const trace = captureTrace(/** @type {any} */ ({ cpu: { ...host,
            instructionCount: ()=>0 },
        memory: { find: (/** @type {number} */ at)=>({ base: at, name: 'heap', kind: 'arena' }),
            window: (/** @type {number} */ at, /** @type {number} */ length)=>
                host.readPhysical(at, length),
            readU32: (/** @type {number} */ at)=>new DataView(host.readPhysical(at, 4).slice()
                .buffer).getUint32(0, true) },
        kernel: { currentThread: ()=>null, diagnosticsSnapshot: ()=>[] },
        bridge: { chain: ()=>[], recent: ()=>[], symbolize: ()=>null } }));
        assert.equal(host.framesFigures().roomWaits.count, 0, 'no page was waited for');
        const text = formatTrace(trace);
        assert.match(text, /eax -> .*\n +not read: its page is not in memory/);
        assert.match(text, /ebx -> .*\n +00 00 /, 'what is there is told');
        assert.match(text, /stack[^]*0x0*1000100: not read/i);
    }
    finally
    {
        run.close();
    }
});
