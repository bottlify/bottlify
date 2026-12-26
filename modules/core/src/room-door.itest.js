/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Whoever asks the run's cache for room from inside a call of a program whose pages fill the
 * bottle has it made of those pages, wherever it asks (`pagesOutside`) - but not while the
 * program's bytes are lent out where they lie, whose own frame would go.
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

/** A program's call, its pages past the bottle's. @param {import('node:test').TestContext} t */
async function called(t){
    const run = await createMemory({ memory: { hot: HOT, limit: 3 * HOT,
        cacheFloor: 2 * MIB } });
    t.after(()=>run.close());
    const home = await openRunCache({ memory: run.arena, pages: run.pages, sweepMs: Infinity,
        store: fakeOpfs({ quota: 4 * 2 ** 30 }).root });
    await run.givesRoom(home.pageFile);
    const host = createCorkHost({ memoryBudget: testAccount(), engine, run,
        pageFile: home.pageFile, memorySize: HOT, space: 2 ** 31, trapPort: 0x1234,
        entryVector: 0x7000, initialStack: 0x300000,
        cork: { hashSlots: 1 << 12, sliceMs: Infinity } });
    host.back(CODE, CODE + FRAME);
    // mov dx, 0x1234; out dx, eax; hlt
    host.writePhysical(CODE, Uint8Array.of(0x66, 0xba, 0x34, 0x12, 0xef, 0xf4));
    for (let at = FROM; at < FROM + HOT + 12 * MIB; at += FRAME)
    {
        assert.equal(host.back(at, at + FRAME), true);
        host.writePhysical(at, Uint8Array.of(at >>> 16));
    }
    return { host, reader: home.reader,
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

test('a call asks for eight runs of 1.4 MB in a bottle its program fills, and has them; what the'
    + ' program wrote is there', async t=>{
    const { host, reader, inCall } = await called(t);
    inCall(()=>{
        for (let n = 0; n < 8; n++)
        {
            assert.ok(reader.hold(`held/${n}`, 1455616, { urgent: true }));
        }
    });
    for (let at = FROM; at < FROM + HOT + 12 * MIB; at += FRAME)
    {
        assert.equal(host.readPhysical(at, 1)[0], at >>> 16 & 0xff);
    }
});

/** The ways a host lends the program's bytes out where they lie, each to `use`.
 * @type {Record<string, (host: any, at: number, use: (bytes: Uint8Array) => any) => any>} */
const LENDING = {
    'as views': (host, at, use)=>host.foldPhysical(at, 16, (/** @type {any} */ _,
        /** @type {number} */ _offset, /** @type {Uint8Array} */ bytes)=>use(bytes), null),
    'as places': (host, at, use)=>host.foldRuns(at, 16, (/** @type {any} */ _,
        /** @type {number} */ _offset, /** @type {Uint8Array} */ ram,
        /** @type {number} */ from, /** @type {number} */ length)=>
        use(ram.subarray(from, from + length)), null),
};
for (const [how, lend] of Object.entries(LENDING))
{
    test(`while a call lends out the program's bytes ${how} the same is refused, saying who holds`
        + ' the room, and they lie where they did', async t=>{
        const { host, reader, inCall } = await called(t);
        inCall(()=>{
            const at = FROM + 5 * FRAME;
            const lent = lend(host, at, bytes=>{
                assert.throws(()=>{
                    for (let n = 0; n < 8; n++)
                    {
                        reader.hold(`held/${n}`, 1455616, { urgent: true });
                    }
                }, /inside its section\. Of 2046 pages \d+ free, \d+ the frames'/);
                return [...bytes.subarray(0, 2)];
            });
            assert.deepEqual(lent, [at >>> 16 & 0xff, 0]);
            // A use that throws has given them back too.
            assert.throws(()=>lend(host, at, ()=>{
                throw new Error('its own');
            }), /its own/);
            assert.ok(reader.hold('after', 1455616, { urgent: true }));
        });
    });
}
