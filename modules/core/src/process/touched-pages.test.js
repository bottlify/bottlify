/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { createMemory } from '@bottlify/cellar';

import { openRunCache } from './run-cache.js';
import { touchedPages } from './touched-pages.js';

const MIB = 1 << 20;
const PAGE = 65536;

test('what was touched is told with who held it as it grew, and stays told once they let go',
    async()=>{
        const memory = await createMemory({ memory: { hot: 32 * MIB, limit: 64 * MIB },
            threads: 4 });
        const run = await openRunCache({ memory: memory.arena, pages: memory.pages,
            sweepMs: Infinity });
        /** What the figures say of it. */
        const told = ()=>{
            const { touched } = run.figures();
            assert.ok(touched);
            return touched;
        };
        try
        {
            const names = Array.from({ length: 12 }, (_, n)=>`reads/${n}`);
            for (const name of names)
            {
                assert.ok(run.reader.put(name, new Uint8Array(MIB)));
            }
            const touched = told();
            assert.ok(touched.bytes >= 12 * MIB && touched.bytes <= 32 * MIB, `${touched.bytes}`);
            assert.ok(touched.most.cache >= 12 * MIB, `${touched.most.cache}`);
            const { atBytes, frames, cache, placed, taken, free } = touched.most;
            assert.equal(atBytes, touched.bytes);
            assert.equal(frames + cache + placed + taken + free, atBytes, 'every page has one');
            names.forEach(name=>run.reader.drop(name));
            const after = told();
            assert.equal(after.bytes, touched.bytes, 'none is given back');
            assert.deepEqual(after.most, touched.most);
        }
        finally
        {
            run.close();
            memory.close();
        }
    });

test('on the timer the pages are walked only as 8 MiB more were touched', ()=>{
    let touched = 0;
    let walks = 0;
    const seen = touchedPages({ first: 4, count: 1,
        figures: ()=>/** @type {any} */ ({ touched, touchedFree: 0 }),
        holderOf: ()=>{
            walks++;
            return { by: 'frames', id: 1 };
        } });
    for (const [now, walked] of [[127, 0], [128, 1], [255, 1], [256, 2]])
    {
        touched = now;
        seen.sweep();
        assert.equal(walks, walked, `${now} pages`);
    }
    touched++;
    assert.equal(seen.look().most.atBytes, 257 * PAGE);
    assert.equal(walks, 3);
});
