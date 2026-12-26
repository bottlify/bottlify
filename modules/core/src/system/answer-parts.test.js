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
    const answering = openLink(ends.a, { parts: parts.handlers, report: {
        whole: ()=>REPORT, told: ()=>parts.answer(REPORT), few: ()=>parts.answer({ few: [1] }) } },
    { arena: full });
    const asking = openLink(ends.b, {});
    const serving = Promise.all([answering.serve().catch(()=>{}), asking.serve().catch(()=>{})]);
    t.after(async()=>{
        answering.close();
        asking.close();
        await serving;
        await run.close();
    });
    return { answering, asking, longest };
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

test('one nobody came back for is dropped by those after it, and says so when asked', ()=>{
    const parts = answersInParts();
    const first = parts.answer(REPORT);
    for (let more = 0; more < 8; more++)
    {
        parts.answer(REPORT);
    }
    assert.throws(()=>parts.handlers.next(first.held, PART_BYTES), /it is held no more/);
});
