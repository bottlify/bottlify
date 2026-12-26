/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A call that asks the run's cache for room in a bottle its program fills: the room can only be
 * made of the program's own pages, and a view of one is good as long as the call stands in its
 * section. So it is made where the call says it holds none (`outsideFrames`), and refused, saying
 * so, everywhere else. The other executor's host is here on the test's own thread, no worker.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as engine from '../../cork/src/index.js';
import { createMemory } from '@bottlify/cellar';
import { createCorkHost } from './layers/cpu/internal/cork-host.js';
import { fakeOpfs } from './layers/filesystem/internal/opfs.fixture.js';
import { openRunCache } from './process/run-cache.js';
import { testAccount } from './layers/cpu/testing.fixture.js';

const MIB = 1 << 20;
const FRAME = 0x10000;
const HOT = 128 * MIB;
const CODE = 0x20000;
const FROM = 0x10000000;

/**
 * A program's call, its pages past the bottle's, on its own executor or another.
 *
 * @param {import('node:test').TestContext} t @param {number} [executor]
 */
async function called(t, executor = 0){
    const run = await createMemory({ memory: { hot: HOT, limit: 3 * HOT,
        cacheFloor: 2 * MIB } });
    t.after(()=>run.close());
    const home = await openRunCache({ memory: run.arena, pages: run.pages, sweepMs: Infinity,
        store: fakeOpfs({ quota: 4 * 2 ** 30 }).root });
    await run.givesRoom(home.pageFile);
    /** The frame a call has a view of. */
    const wanted = { at: -1 };
    /** @type {any} */
    const settings = { memoryBudget: testAccount(), engine, run, executors: 2,
        pageFile: home.pageFile, memorySize: HOT, space: 2 ** 31, trapPort: 0x1234,
        entryVector: 0x7000, initialStack: 0x300000,
        // Whichever may go goes, the one held too, and another writes over its page.
        whileOutside: (/** @type {any} */ { frames, pages, memory })=>{
            if (wanted.at < 0)
            {
                return;
            }
            const page = host.placed(wanted.at) / FRAME;
            frames.evictNow(wanted.at, FRAME);
            frames.settle();
            if (!pages.framed(page))
            {
                new Uint8Array(memory.buffer, page * FRAME, 16).fill(0xdb);
            }
        },
        cork: { hashSlots: 1 << 12, sliceMs: Infinity } };
    const owner = createCorkHost(settings);
    /** @type {any} */
    const host = executor === 0 ? owner
        : createCorkHost({ ...settings, executor, ...owner.makeRoomFor(executor) });
    host.back(CODE, CODE + FRAME);
    // mov dx, 0x1234; out dx, eax; hlt
    host.writePhysical(CODE, Uint8Array.of(0x66, 0xba, 0x34, 0x12, 0xef, 0xf4));
    for (let at = FROM; at < FROM + HOT + 12 * MIB; at += FRAME)
    {
        assert.equal(host.back(at, at + FRAME), true);
        host.writePhysical(at, Uint8Array.of(at >>> 16));
    }
    return { host, reader: home.reader, wanted,
        /** @param {() => void} work */
        inCall: work=>{
            /** @type {unknown} */
            let failed = null;
            let ran = false;
            host.onTrap(()=>{
                try
                {
                    work();
                }
                catch (e){
                    failed = e;
                }
                ran = true;
            });
            host.writeReg32('eip', CODE);
            host.runSlice(100);
            assert.ok(ran);
            if (failed !== null)
            {
                throw failed;
            }
        } };
}

/** The room asked for, eight runs of it: the first there may be, then of the program's pages. */
const askEight = (/** @type {any} */ reader, name = 'held')=>{
    for (let n = 0; n < 8; n++)
    {
        reader.hold(`${name}/${n}`, 1455616, { urgent: true }).fill(0xcc);
    }
};
/** The ways a call has the program's bytes where they lie, `use` while it does.
 * @type {Record<string, (host: any, at: number, use: (bytes: Uint8Array) => void) => void>} */
const HELD = {
    'a view of them': (host, at, use)=>use(host.readPhysical(at, 16)),
    'one to write into': (host, at, use)=>{
        host.readPhysical(at, 1);
        const loan = host.writablePhysical(at, 16);
        use(loan.bytes);
        loan.close();
    },
    'what a fold hands it': (host, at, use)=>host.foldPhysical(at, 16, (/** @type {any} */ _,
        /** @type {number} */ _at, /** @type {Uint8Array} */ bytes)=>use(bytes), null),
};
for (const [how, hold, executor] of Object.entries(HELD)
    .flatMap(([name, use])=>[0, 1].map(on=>/** @type {const} */ ([name, use, on]))))
{
    test(`the program's bytes lie where a call on ${executor === 0 ? 'its own' : 'another'}`
        + ` executor has ${how} through its asks of the cache for room`,
    async t=>{
        const { host, reader, inCall, wanted } = await called(t, executor);
        inCall(()=>{
            for (let k = 0; k < 40; k++)
            {
                const at = FROM + k * FRAME;
                wanted.at = at;
                hold(host, at, bytes=>{
                    try
                    {
                        askEight(reader, `${k}`);
                    }
                    catch (e){
                        assert.match(/** @type {Error} */ (e).message, /inside its section/);
                    }
                    assert.equal(bytes[0], at >>> 16 & 0xff, 'another\'s now');
                    bytes[1] = 77;
                });
                wanted.at = -1;
                assert.deepEqual([...host.readPhysical(at, 2)], [at >>> 16 & 0xff, 77]);
                for (let n = 0; n < 8; n++)
                {
                    reader.abandon(`${k}/${n}`);
                }
            }
        });
    });
}

test('a call that says it holds none of them has the room made of their pages', async t=>{
    const { host, reader, inCall } = await called(t);
    inCall(()=>host.outsideFrames(()=>askEight(reader)));
    for (let at = FROM; at < FROM + HOT + 12 * MIB; at += FRAME)
    {
        assert.equal(host.readPhysical(at, 1)[0], at >>> 16 & 0xff);
    }
});
