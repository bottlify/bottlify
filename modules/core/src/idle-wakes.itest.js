/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the loop waits for ends its sleep itself: a program whose files come late runs to its end
 * where no sleep has a timer, so that one answer missed between the last look and the sleep
 * would leave it asleep for good. And it sleeps at once, with no trips round the event loop
 * first: there were four a read, 47 000 in a load of Call of Duty 4.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { countedBundle, patterned, programOf } from '../../../tools/fixtures/file-programs.mjs';
import { createApp, pagePacing } from './app.js';

const READS = 60;
const PIECE = 1 << 18;
/** More than any test takes: a sleep that would last it was not ended by what it waited for. */
const FOR_GOOD_MS = 10_000;
/** A yield as long as this has the answer of a file that comes at once land inside it. */
const LONG_YIELD_MS = 4;

for (const [delay, yields] of [[0, 0], [1, 0], [5, 0], [30, 0], [0, LONG_YIELD_MS],
    [1, LONG_YIELD_MS]])
{
    test(`a file that comes in ${delay} ms ends the sleep it is waited for in${
        yields ? ', or comes just before it' : ''}`,
    { timeout: 60_000 }, async t=>{
        const { bundle, cleanup } = await countedBundle(
            { 'level.bin': patterned(READS * PIECE) }, { local: false, store: false });
        t.after(cleanup);
        const macrotask = ()=>new Promise(resolve=>void setImmediate(resolve));
        const paced = pagePacing({ hidden: ()=>false, macrotask });
        const seen = { trips: 0, sleeps: 0, missed: 0 };
        const pacing = { ...paced, ...yields ? { yield: ()=>
            new Promise(resolve=>void setTimeout(resolve, yields)) } : {}, wait: async(/** @type {any} */ until)=>{
            const { timer, deadlineMs, wakes } = until;
            if (!timer || deadlineMs !== null)
            {
                seen.trips += timer ? 0 : 1;
                return paced.wait(until);
            }
            seen.sleeps++;
            if (wakes.length === 0)
            {
                seen.missed++;
                return paced.wait(until);
            }
            /** @type {ReturnType<typeof setTimeout> | undefined} */
            let long;
            const ended = await Promise.race([...wakes.map((/** @type {any} */ wake)=>
                wake.then(()=>'woke')), new Promise(resolve=>{
                long = setTimeout(()=>resolve('missed'), FOR_GOOD_MS);
            })]);
            clearTimeout(long);
            seen.missed += ended === 'missed' ? 1 : 0;
            return ended;
        } };
        let fetches = 0;
        const app = await createApp({ pacing, cpu: { cores: 1 }, imagePath: 'C:\\step.exe',
            exitNotice: false, executable: programOf(32, [
                { call: 'CreateFileA', into: 'file',
                    with: [{ text: 'C:\\level.bin' }, 0x80000000, 1, 0, 3, 0, 0] },
                ...Array.from({ length: READS }, (_, i)=>[
                    { call: 'SetFilePointer', with: [{ of: 'file' }, i * PIECE, 0, 0] },
                    { call: 'ReadFile', with: [{ of: 'file' }, { to: 'v:read' }, 16,
                        { to: 'v:count' }, 0] }]).flat(),
            ]), bundle: { ...bundle, prefetch: false, fetch: async(/** @type {any[]} */ ...range)=>{
                fetches++;
                await new Promise(resolve=>void (delay ? setTimeout(resolve, delay)
                    : setImmediate(resolve)));
                return /** @type {any} */ (bundle.fetch)(...range);
            } } });
        t.after(()=>app.dispose());
        assert.equal(await app.run(), 0);
        assert.equal(seen.missed, 0, 'a sleep nothing ended');
        assert.ok(yields || seen.sleeps > 0, 'it slept');
        assert.ok(seen.trips < fetches * 2, `${seen.trips} trips for ${fetches} fetches`);
    });
}
