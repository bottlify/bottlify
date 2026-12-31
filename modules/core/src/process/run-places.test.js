/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createMemory } from '@bottlify/cellar';
import { runPlaces } from './run-places.js';

const MIB = 1 << 20;

test('each range beside the frames and the cache, asked and touched, a long one\'s by MiB; every'
    + ' page of the run in one count', async()=>{
    const run = await createMemory({ memory: { hot: 32 * MIB }, threads: 4 });
    const before = runPlaces(run);
    const long = run.place(8 * MIB);
    const short = run.place(300_000);
    const bytes = new Uint8Array(run.memory.buffer);
    bytes[long] = 1;
    bytes[long + 3 * MIB + 5000] = 1;
    bytes[long + 3 * MIB + 5001] = 1;
    bytes[short + 299_999] = 1;
    const now = runPlaces(run);
    assert.deepEqual(now.ranges.find(one=>one.at === long), { at: long, bytes: 8 * MIB,
        by: 'placed', id: now.ranges[0].id, touched: 8192,
        byMib: [4096, 0, 0, 4096, 0, 0, 0, 0] });
    const other = now.ranges.find(one=>one.at === short);
    assert.deepEqual([other?.bytes, other?.touched], [5 * 65536, 4096]);
    assert.equal(now.placed - before.placed, 8 * MIB + 5 * 65536);
    assert.equal(now.touched - before.touched, 3 * 4096);
    run.place(300_000);
    run.place(300_000);
    assert.equal(runPlaces(run).runs - now.runs, 2, 'neighbours, each its own');
    run.place(8 * 65536, { name: 'rings' });
    run.place(5 * 65536, { name: 'rings' });
    const { byName, placed, taken } = runPlaces(run);
    assert.deepEqual([byName.rings.bytes, byName.rings.touched], [13 * 65536, 0]);
    assert.equal(Object.values(byName).reduce((sum, one)=>sum + one.bytes, 0), placed + taken);
    const { above, length } = runPlaces(run);
    assert.deepEqual([above, length], [0, run.memory.buffer.byteLength], 'no window');
    const windowed = await createMemory({ memory: { hot: 64 * MIB, window: 40 * MIB },
        threads: 4 });
    // Sixteen MiB lie below the homes.
    const before64 = runPlaces(windowed).above;
    windowed.place(12 * MIB);
    windowed.place(12 * MIB);
    assert.equal(runPlaces(windowed).above - before64, 12 * MIB);
    windowed.close();
    assert.equal(now.free + now.frames + now.cache + now.taken + now.placed,
        run.pages.count * 65536);
    run.close();
});

/** The arguments of the call whose bracket opens at `from`. @param {string} source @param {number} from */
const argumentsAt = (source, from)=>{
    let depth = 0;
    for (let at = from; at < source.length; at++)
    {
        depth += source[at] === '(' ? 1 : source[at] === ')' ? -1 : 0;
        if (depth === 0)
        {
            return source.slice(from, at);
        }
    }
    return '';
};

test('each range the engine places in the run is under a name, by which a report says whose it is',
    ()=>{
        /** @type {string[]} */
        const nameless = [];
        let placed = 0;
        for (const root of ['../', '../../../cork/src/'])
        {
            const at = new URL(root, import.meta.url);
            for (const file of readdirSync(at, { recursive: true, encoding: 'utf8' }))
            {
                if (!file.endsWith('.js')
                    || /\.(i?test|fixture|preload)\.js$|\btesting\b/.test(file))
                {
                    continue;
                }
                const source = readFileSync(new URL(file.replaceAll('\\', '/'), at), 'utf8');
                for (const call of source.matchAll(
                    /\b(?:run\w*|given)\??\.(?:place|spans)(?=\()/g))
                {
                    placed++;
                    // A name given here, or handed on as the caller gave it.
                    /\bname\b|, (?:options|as|NAMED|NO_WAIT)$/.test(argumentsAt(source,
                        call.index + call[0].length))
                        || nameless.push(`${root}${file}: ${call[0]}`);
                }
            }
        }
        assert.ok(placed > 40, `${placed} places found`);
        assert.deepEqual(nameless, []);
    });
