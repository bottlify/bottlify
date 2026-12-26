/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLinkMemory, createMemory, linkBytes, openLink } from '@bottlify/cellar';
import { PART_BYTES, answersInParts, callInParts } from './answer-parts.js';

/** A report of a megabyte and more, with what JSON would lose. */
const REPORT = Object.freeze({ rows: Array.from({ length: 20_000 }, (_, at)=>
    ({ at, text: `region ${at} of a game's translator`, none: undefined, share: NaN })),
bytes: new Uint8Array(100_000).map((_, at)=>at * 7) });

/** The answering side's arena has no room for a range of 512 KiB, or of any length given.
 * @param {any} t @param {number} [most] */
async function sides(t, most = (512 << 10) - 1){
    const run = await createMemory({ memory: { hot: 32 << 20 } });
    const shape = { capacity: 256 << 10 };
    const at = run.place(linkBytes(shape));
    const ends = createLinkMemory({ ...shape, memory: run.memory, at });
    const { arena } = run;
    const longest = { bytes: 0 };
    const full = Object.assign(Object.create(arena), {
        /** @param {number} bytes @param {any[]} rest */
        take(bytes, ...rest){
            longest.bytes = Math.max(longest.bytes, bytes);
            if (bytes > most)
            {
                throw new Error(`the arena has no room for ${bytes} bytes`);
            }
            return /** @type {any} */ (arena).take(bytes, ...rest);
        } });
    const parts = answersInParts();
    const state = { rows: new Array(200_000).fill(0) };
    const answering = openLink(ends.a, { parts: parts.handlers, report: {
        whole: ()=>REPORT, told: ()=>parts.answer(REPORT), few: ()=>parts.answer({ few: [1] }),
        same: (/** @type {number} */ n)=>parts.answer({ n }),
        // What it tells goes on changing as it is taken.
        changes: (/** @type {number} */ n)=>{
            const first = parts.answer({ n, rows: state.rows });
            state.rows.fill(-n);
            return first;
        } } },
    { arena: full });
    const asking = openLink(ends.b, {});
    const serving = Promise.all([answering.serve().catch(()=>{}), asking.serve().catch(()=>{})]);
    t.after(async()=>{
        answering.close();
        asking.close();
        await serving;
        await run.close();
    });
    return { answering, asking, longest, parts, state };
}

test('a report longer than the arena has room for comes whole in parts, as one record not at all',
    async t=>{
        const { asking, longest } = await sides(t);
        await assert.rejects(asking.call('report', 'whole', []), /LinkRecordRefused|no room for/);
        longest.bytes = 0;
        assert.deepEqual(await callInParts(asking, 'report', 'told', []), REPORT);
        assert.equal(longest.bytes, 0, 'no range is asked for, however long it is');
        assert.deepEqual(await callInParts(asking, 'report', 'few', []), { few: [1] });
    });

test('an answer broken off is an error that says where, never a part of it', async t=>{
    const { asking, answering } = await sides(t);
    let calls = 0;
    const cut = { call: async(/** @type {any[]} */ ...args)=>{
        if (++calls === 4)
        {
            answering.close();
        }
        return /** @type {any} */ (asking).call(...args);
    } };
    await assert.rejects(callInParts(cut, 'report', 'told', []), e=>{
        const [, at] = /an answer of \d+ bytes broke off at (\d+): ./.exec(String(e)) ?? [];
        assert.equal(Number(at), 3 * PART_BYTES);
        return true;
    });
});

test('an answer is let go with the talk: taken whole, broken off, its link over, its asker gone',
    async t=>{
        const { asking, parts } = await sides(t);
        await callInParts(asking, 'report', 'told', []);
        assert.equal(parts.heldBytes(), 0, 'taken whole');
        let calls = 0;
        const failing = { closed: ()=>false,
            tell: (/** @type {any[]} */ ...args)=>/** @type {any} */ (asking).tell(...args),
            call: async(/** @type {any[]} */ ...args)=>{
                if (++calls === 4)
                {
                    throw new Error('its room is gone');
                }
                return /** @type {any} */ (asking).call(...args);
            } };
        await assert.rejects(callInParts(/** @type {any} */ (failing), 'report', 'told', []),
            /broke off at .*: its room is gone/);
        await asking.call('report', 'few', []);
        assert.equal(parts.heldBytes(), 0, 'broken off, and said so');
        await asking.call('report', 'told', []);
        assert.ok(parts.heldBytes() > 1 << 20);
        parts.end();
        assert.equal(parts.heldBytes(), 0, 'its link over');
        const soon = answersInParts(20);
        const { held } = soon.answer(REPORT);
        soon.handlers.next(held, PART_BYTES);
        await new Promise(resolve=>setTimeout(resolve, 100));
        assert.equal(soon.heldBytes(), 0, 'gone without a word');
        assert.throws(()=>soon.handlers.next(held, PART_BYTES), /it is held no more/);
    });

test('two that ask at once each get their own, as it was when asked, whatever changed since',
    async t=>{
        const { asking, parts, state } = await sides(t);
        const both = await Promise.all([1, 2, 3].map(async n=>{
            state.rows.fill(n);
            return callInParts(asking, 'report', 'changes', [n]);
        }));
        for (const { n, rows } of both)
        {
            assert.ok(rows.length === 200_000 && rows.every((/** @type {number} */ one)=>
                one === rows[0]), `asked ${n}: of one moment`);
        }
        const few = await Promise.all([1, 2, 3].map(n=>
            callInParts(asking, 'report', 'same', [n])));
        assert.deepEqual(few, [{ n: 1 }, { n: 2 }, { n: 3 }]);
        assert.equal(parts.heldBytes(), 0);
    });
