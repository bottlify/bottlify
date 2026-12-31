/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { createMemory } from '@bottlify/cellar';

import { openRunCache } from './run-cache.js';
import { givenPages } from './given-pages.js';
import { bytesAllocatedBy } from '../layers/graphics/opengl/allocation.fixture.js';

const MIB = 1 << 20;
const PAGE = 65536;

test('what was given out is told with who held it as it grew, and stays told once they let go',
    async()=>{
        const memory = await createMemory({ memory: { hot: 32 * MIB, limit: 64 * MIB },
            threads: 4 });
        const run = await openRunCache({ memory: memory.arena, pages: memory.pages,
            sweepMs: Infinity });
        /** What the figures say of it. */
        const told = ()=>{
            const { given } = run.figures();
            assert.ok(given);
            return given;
        };
        try
        {
            const names = Array.from({ length: 12 }, (_, n)=>`reads/${n}`);
            for (const name of names)
            {
                assert.ok(run.reader.put(name, new Uint8Array(MIB)));
            }
            const given = told();
            assert.ok(given.bytes >= 12 * MIB && given.bytes <= 32 * MIB, `${given.bytes}`);
            assert.ok(given.most.cache >= 12 * MIB, `${given.most.cache}`);
            const { atBytes, frames, cache, placed, taken, free } = given.most;
            assert.equal(atBytes, given.bytes);
            assert.deepEqual([given.heldBackBytes, given.letOut], [0, []], 'no `resident` asked');
            assert.equal(frames + cache + placed + taken + free, atBytes, 'every page has one');
            names.forEach(name=>run.reader.drop(name));
            const after = told();
            assert.equal(after.bytes, given.bytes, 'none is given back');
            assert.deepEqual(after.most, given.most);
        }
        finally
        {
            run.close();
            memory.close();
        }
    });

test('on the timer the pages are walked only as 8 MiB more were given', ()=>{
    let touched = 0;
    let walks = 0;
    const seen = givenPages({ first: 4, count: 1,
        figures: ()=>/** @type {any} */ ({ touched, touchedFree: 0 }),
        holders: ()=>{
            walks++;
            return { free: 0, frames: touched, placed: touched, marks: new Map(),
                taken: new Map() };
        },
        holderOf: ()=>({ by: 'frames', id: 1 }) });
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

test('a walk of the pages makes nothing for a page, and says of each what the page itself does',
    async()=>{
        const memory = await createMemory({ memory: { hot: 32 * MIB, limit: 256 * MIB },
            threads: 4 });
        const { pages } = memory;
        const run = await openRunCache({ memory: memory.arena, pages, sweepMs: Infinity });
        try
        {
            for (let n = 0; n < 12; n++)
            {
                assert.ok(run.reader.put(`reads/${n}`, new Uint8Array(MIB)));
            }
            const seen = givenPages(pages);
            const { most } = seen.look();
            const by = { free: 0, taken: 0, frames: 0, cache: 0, placed: 0 };
            for (let page = pages.first; page < pages.first + pages.count; page++)
            {
                by[pages.holderOf(page).by] += PAGE;
            }
            const { frames, cache, placed, taken } = most;
            assert.deepEqual({ frames, cache, placed, taken }, { frames: by.frames,
                cache: by.cache, placed: by.placed, taken: by.taken });
            let touched = pages.figures().touched;
            const grown = givenPages({ first: pages.first, count: pages.count,
                holders: pages.holders, holderOf: pages.holderOf,
                figures: ()=>({ ...pages.figures(), touched: touched += 128 }) });
            const WALKS = 32;
            const made = await bytesAllocatedBy(()=>{
                for (let walk = 0; walk < WALKS; walk++)
                {
                    grown.sweep();
                }
            }, { interval: 1024 });
            // A record made for each page was 22 KB a walk of these.
            assert.ok(made / WALKS < 8 * 1024, `${made / WALKS} bytes a walk`);
        }
        finally
        {
            run.close();
            memory.close();
        }
    });
