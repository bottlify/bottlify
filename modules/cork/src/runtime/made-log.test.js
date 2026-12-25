/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMadeLog } from './made-log.js';
import { machine, piece } from '../testing/seeded-pieces.js';

const CODE = 0x4000;

test('each region published is of one reason, in the minute it came', ()=>{
    let now = 5000;
    const log = createMadeLog(()=>now);
    const one = { entry: 0x1000, entryTop: 8, hash: 'a', form: '', again: false, returned: false,
        guest: 10, stored: false };
    log.published(one);
    now += 61_000;
    log.published({ ...one, entryTop: 3 });
    log.published({ ...one, form: 'flat' });
    log.published({ ...one, form: 'flat', stored: true });
    log.published({ ...one, form: 'flat', hash: 'b' });
    log.published({ ...one, returned: true });
    log.published({ ...one, again: true, copying: true });
    log.published({ ...one, again: true, calls: true });
    log.published({ ...one, again: true, calls: true });
    log.published({ ...one, again: true });
    log.relinked(0x1000, 10);
    const { minutes, again } = log.report();
    assert.deepEqual(minutes[0], { new: { regions: 1, guest: 10, stored: 0 } });
    assert.deepEqual(Object.fromEntries(Object.entries(minutes[1]).map(([why, { regions }])=>
        [why, regions])), { top: 1, form: 1, same: 1, code: 1, returned: 1, copies: 1, calls: 2,
        quieted: 1, relinked: 1 });
    assert.equal(minutes[1].same.stored, 1);
    assert.deepEqual(again.calls, [['1000', 2]]);
    assert.deepEqual(again.new, []);
});

test('a runtime asked for it says what it published and why', async()=>{
    const m = machine({ madeLog: true, relinkAfter: 0 });
    const { code } = piece(1, 40, 7);
    for (const wrote of [code, piece(1, 40, 9).code])
    {
        m.write(CODE, wrote);
        m.runtime.codeWritten(CODE, wrote.length);
        m.runtime.noteHot(CODE, 0, 64);
        await m.runtime.translatePending();
        assert.ok(m.runtime.entryOf(CODE) >= 0);
    }
    const { madeLog } = /** @type {any} */ (m.runtime.diagnostics());
    assert.equal(madeLog.minutes[0].new.regions, 1);
    assert.equal(madeLog.minutes[0].code.regions, 1);
    await m.runtime.flush();
});

test('a held region is told by what brought it: one a caller took along that never ran', async()=>{
    const m = machine({ madeLog: true, relinkAfter: 0, leafCalls: false });
    const callee = CODE + 0x1000;
    // xor eax, eax; jz past the call; call callee; hlt
    m.write(CODE, [0x31, 0xc0, 0x74, 0x05, 0xe8, 0xf7, 0x0f, 0, 0, 0xf4]);
    m.write(callee, [0x40, 0xc3]);
    m.runtime.noteHot(CODE, 0, 64);
    await m.runtime.translatePending();
    assert.ok(m.runtime.entryOf(callee) >= 0, 'the batch took the callee along');
    m.runtime.run(m.runtime.entryOf(CODE), 100);
    const { byCause } = /** @type {any} */ (m.runtime.diagnostics()).entered;
    const told = Object.fromEntries(Object.entries(byCause).map(([cause, one])=>
        [cause, [one.regions, one.never, one.bytes > 0, one.neverBytes > 0]]));
    assert.deepEqual(told, { 'new, asked for': [1, 0, true, false],
        'new, taken along': [1, 1, true, true] });
    await m.runtime.flush();
});

test('the wasm made is told by minute and what died by why; one in no module weighs none', ()=>{
    let now = 0;
    const log = createMadeLog(()=>now, entry=>entry === 0x1000);
    const held = { bytes: 300, functions: 3 };
    log.placed({ held, entry: 0x1000 });
    log.placed({ held, entry: 0x2000 });
    log.died({ entry: 0x3000 }, 'moved');
    now = 61_000;
    log.asked(0x2000);
    log.died({ held, entry: 0x1000, linked: true }, 'moved');
    log.died({ held, entry: 0x2000 }, 'written');
    assert.deepEqual(log.report().wasm, { made: 200, dead: 200,
        minutes: { 0: { made: 200, dead: 0 }, 1: { made: 0, dead: 200 } },
        deaths: { moved: { regions: 1, bytes: 100, never: 0, neverBytes: 0, alongBytes: 100,
            againBytes: 100 },
        written: { regions: 1, bytes: 100, never: 1, neverBytes: 100, alongBytes: 0,
            againBytes: 0 } } });
});

test('a runtime tells what its regions died of, and made less dead is what it holds', async()=>{
    const m = machine({ madeLog: true, relinkAfter: 0 });
    for (const seed of [7, 9])
    {
        const { code } = piece(1, 40, seed);
        m.write(CODE, code);
        m.runtime.codeWritten(CODE, code.length);
        m.runtime.noteHot(CODE, 0, 64);
        await m.runtime.translatePending();
    }
    const told = /** @type {any} */ (m.runtime.diagnostics());
    const { made, dead, deaths } = told.madeLog.wasm;
    assert.deepEqual(Object.keys(deaths), ['written']);
    assert.equal(deaths.written.regions, 1);
    assert.ok(dead > 0 && made > dead);
    assert.equal(Math.round(made - dead), told.heldBytes);
    await m.runtime.flush();
});
