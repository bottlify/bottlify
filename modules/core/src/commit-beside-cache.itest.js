/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program that commits while the run's cache holds more memory than its bodies need: bodies that
 * can go nowhere (no disk), half of them dropped since - in a row, which leaves whole segments
 * empty, or every other one, which leaves each half empty. What they leave is the program's to
 * have, whether or not the cache was asked for room before and had none then.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory, reserveFlags } from '@bottlify/cellar';
import * as engine from '../../cork/src/index.js';
import { loadHostEngine } from './layers/cpu/internal/cork-host.js';
import { openRunCache } from './process/run-cache.js';
import { RAM, blocksOf, host } from './image-frames.fixture.js';

const MIB = 1 << 20;
const BODY = 16000;
/** More than half the run's memory, all of it needed. */
const FILL = 40 * MIB;
const STAYS = reserveFlags({ onlyCopy: true, disk: 'never' });

/** Which bodies are dropped of `count`, by their number. */
const DROPS = {
    'whole segments': (/** @type {number} */ n, /** @type {number} */ count)=>n >= count >> 1,
    'every other body': (/** @type {number} */ n)=>n % 2 === 1,
};

const CASES = /** @type {(32 | 64)[]} */ ([32, 64]).flatMap(bits=>[false, true].flatMap(
    askedBefore=>Object.entries(DROPS).map(([what, drops])=>({ bits, askedBefore, what, drops }))));

for (const { bits, askedBefore, what, drops } of CASES)
{
    test(`a program commits what the cache leaves, ${what} dropped, ${bits}-bit, the cache`
        + ` ${askedBefore ? 'asked before in vain' : 'not asked before'}`,
    { timeout: 60_000 }, async t=>{
        const space = bits === 64 ? 2 ** 34 : 2 ** 31;
        const run = await createMemory({ memory: { hot: RAM } });
        t.after(()=>run.close());
        const cache = await openRunCache({ memory: run.arena, pages: run.pages,
            sweepMs: Infinity });
        t.after(()=>cache.close());
        await loadHostEngine({ memorySize: RAM, space, bits, engine, run });
        const program = host(engine, { bits, space, run,
            cacheSpace: blocksOf(new Uint8Array(0)).cacheSpace });
        const free = run.pages.free() * 0x10000;
        let bodies = 0;
        const body = (/** @type {number} */ n)=>new Uint8Array(BODY).fill(n);
        while (bodies * BODY < FILL && cache.reader.put(`fill/${bodies}`, body(bodies), STAYS))
        {
            bodies++;
        }
        if (askedBefore)
        {
            /** @type {number[]} */
            const places = [];
            assert.throws(()=>{
                for (;;)
                {
                    places.push(run.place(MIB));
                }
            }, { name: 'RoomRefused' });
            places.forEach(at=>run.give(at));
        }
        const kept = [];
        for (let n = 0; n < bodies; n++)
        {
            if (drops(n, bodies))
            {
                cache.reader.drop(`fill/${n}`);
            }
            else
            {
                kept.push(n);
            }
        }
        let given = 0;
        while (program.back(0x1000000 + given, 0x1000000 + given + MIB) !== false)
        {
            given += MIB;
        }
        const { pages } = run;
        const said = `${given / MIB} MiB given; ${pages.free()} pages free, spare ${pages.spare()},`
            + ` demand ${pages.demand()}, committed ${pages.committedNow()} of ${pages.limit},`
            + ` overCommit ${program.frames().figures().overCommit}`;
        t.diagnostic(said);
        for (const n of kept)
        {
            assert.equal(cache.reader.with(`fill/${n}`, at=>at[BODY - 1]), n & 0xff);
        }
        // An eighth for what lies between the bodies and at the segments' ends.
        const left = free - kept.length * BODY;
        assert.ok(given >= left * 7 / 8, `${said}; ${Math.floor(left / MIB)} MiB can be had`);
    });
}
