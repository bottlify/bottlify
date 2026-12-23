/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WRITER_COLUMNS, WRITER_COUNTS, WRITER_ROWS, createWriterAccount } from './writers.js';
import { createTableMemory, openTable } from '@bottlify/cellar';

/** The account over a real table, with a dictionary that numbers words in order. */
function account(rows = WRITER_ROWS){
    /** @type {string[]} */
    const words = [];
    const table = openTable(createTableMemory({ rows, columns: WRITER_COLUMNS,
        counting: WRITER_COUNTS }));
    const made = createWriterAccount({
        table,
        intern: text=>{
            const at = words.indexOf(text);
            return at >= 0 ? at : words.push(text) - 1;
        },
    });
    const reader = openTable(table.memory);
    const counters = openTable(createTableMemory({ rows: 1, columns: ['writer', 'bytes'] }));
    return {
        ...made,
        counters,
        words,
        /** @returns {Record<string, { bytes: number, writes: number }>} */
        rows(){
            /** @type {Record<string, { bytes: number, writes: number }>} */
            const out = {};
            for (const row of reader.all())
            {
                out[words[row.name]] = { bytes: row.bytes, writes: row.writes };
            }
            return out;
        },
    };
}

test('a write is charged to the call in flight, and nesting puts the caller back', ()=>{
    const it = account();
    const outer = it.writer('CreateTexture');
    const inner = it.writer('LockRect');

    it.charge(10);

    const wasOuter = it.charging(outer);
    it.charge(100);
    const wasInner = it.charging(inner);
    it.charge(1000);
    it.charging(wasInner);
    // Back in the outer call, not in whoever ran last.
    it.charge(2);
    it.charging(wasOuter);
    it.charge(20);

    assert.deepEqual(it.rows(), {
        '<no host call>': { bytes: 30, writes: 2 },
        '<beyond the table>': { bytes: 0, writes: 0 },
        CreateTexture: { bytes: 102, writes: 2 },
        LockRect: { bytes: 1000, writes: 1 },
    });
});

test('a row goes to a name that writes, not to a name that was registered', ()=>{
    // Two rows are reserved and two are left, so the registration order below
    // would spend both on names that never write a byte.
    const it = account(4);
    const quiet = it.writer('GetTickCount');
    const alsoQuiet = it.writer('Sleep');
    const loud = it.writer('ReadFile');

    it.charging(loud);
    it.charge(9);

    assert.deepEqual(it.rows(), {
        '<no host call>': { bytes: 0, writes: 0 },
        '<beyond the table>': { bytes: 0, writes: 0 },
        ReadFile: { bytes: 9, writes: 1 },
    }, 'the writer is named and the two that only registered are not in the table at all');
    assert.notEqual(quiet, alsoQuiet, 'each name is still numbered for itself');
});

test('a name keeps its row, and writers past the table share one', ()=>{
    const it = account(4);
    assert.equal(it.writer('a'), it.writer('a'), 'a name is numbered once');

    for (const who of ['a', 'b', 'c', 'd'])
    {
        it.charging(it.writer(who));
        it.charge(1);
    }
    assert.deepEqual(it.rows(), {
        '<no host call>': { bytes: 0, writes: 0 },
        '<beyond the table>': { bytes: 2, writes: 2 },
        a: { bytes: 1, writes: 1 },
        b: { bytes: 1, writes: 1 },
    }, 'what the table has no room for is counted rather than lost');
});

test('the frame reports its busiest writer and then starts again', ()=>{
    const it = account();
    const small = it.writer('WriteFile');
    const large = it.writer('LockRect');

    it.charging(small);
    it.charge(100);
    it.charging(large);
    it.charge(60);
    it.charge(60);
    it.publish(it.counters);
    assert.deepEqual(it.counters.row(0), { writer: it.words.indexOf('LockRect'), bytes: 120 });

    // The frame's tally starts from nothing; the run's does not.
    it.charging(small);
    it.charge(5);
    it.publish(it.counters);
    assert.deepEqual(it.counters.row(0), { writer: it.words.indexOf('WriteFile'), bytes: 5 });
    it.publish(it.counters);
    assert.deepEqual(it.counters.row(0), { writer: -1, bytes: 0 },
        'a frame with no write of its own names no writer');
    assert.equal(it.rows().LockRect.bytes, 120, 'the run keeps what the frames gave up');
});

test('a tie keeps the first writer past a DWORD, across repeated charges', ()=>{
    const it = account();
    const first = it.writer('WriteFile');
    const second = it.writer('LockRect');
    it.charging(first);
    it.charge(0x80000000);
    it.charge(0x80000000);
    it.charging(second);
    it.charge(0x80000000);
    it.charge(0x80000000);
    it.publish(it.counters);
    assert.deepEqual(it.counters.row(0),
        { writer: it.words.indexOf('WriteFile'), bytes: 0x100000000 });
});

test('charging an unknown slot leaves the charge where it was', ()=>{
    const it = account();
    const known = it.writer('SetLight');
    it.charging(known);
    assert.equal(it.charging(-1), known, 'the answer is still who was being charged');
    it.charge(8);
    assert.equal(it.rows().SetLight.bytes, 8);
});

test('the write path allocates nothing', ()=>{
    const it = account();
    it.charging(it.writer('DrawIndexedPrimitive'));
    // A million charges through a fixed table: what this proves is that the
    // path is arrays and numbers, so a leak would show as growth here.
    const million = ()=>{
        for (let i = 0; i < 1_000_000; i++)
        {
            it.charge(64);
            if ((i & 0xffff) === 0)
            {
                it.publish(it.counters);
            }
        }
    };
    // The first round pays for the engine's own compiles of the path, and a
    // busy process's heap moves by more than the bound on its own: the least
    // any of three later rounds grew is the path's, and an allocation a charge
    // would still be sixteen megabytes in every one.
    million();
    let grew = Infinity;
    for (let round = 0; round < 3; round++)
    {
        const before = process.memoryUsage().heapUsed;
        million();
        grew = Math.min(grew, process.memoryUsage().heapUsed - before);
    }
    assert.ok(grew < 1 << 20, `the write path grew the heap by ${grew} bytes`);
    assert.equal(it.rows().DrawIndexedPrimitive.writes, 4_000_000);
});

test('the slot is what charging swaps, and a write goes to whoever it holds', ()=>{
    // The bridge swaps the slot itself around every host call: two stores
    // where `charging` was two calls into this layer.
    const it = account();
    const call = it.writer('ReadFile');
    assert.equal(it.slot[0], 0, 'no host call in flight');
    const was = it.slot[0];
    it.slot[0] = call;
    it.charge(64);
    assert.equal(it.charging(was), call, 'charging answers what the slot held');
    assert.equal(it.slot[0], was);
    it.charge(1);
    assert.deepEqual(it.rows().ReadFile, { bytes: 64, writes: 1 });
    assert.deepEqual(it.rows()['<no host call>'], { bytes: 1, writes: 1 });
});
