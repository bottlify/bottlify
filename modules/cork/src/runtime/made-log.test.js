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
    log.published({ ...one, entry: 0x2000 });
    const { minutes, often, rows, times } = log.report();
    assert.deepEqual(times, { published: { 1: 1, more: 1 }, moved: { 0: 1, 1: 1 } });
    assert.deepEqual(minutes[0], { new: { regions: 1, guest: 10, stored: 0 } });
    assert.deepEqual(Object.fromEntries(Object.entries(minutes[1]).map(([why, { regions }])=>
        [why, regions])), { new: 1, top: 1, form: 1, same: 1, code: 1, returned: 1, copies: 1,
        calls: 2, quieted: 1, relinked: 1 });
    assert.equal(minutes[1].same.stored, 1);
    assert.deepEqual(often, [['1000', { new: 1, top: 1, form: 1, same: 1, code: 1, returned: 1,
        copies: 1, calls: 2, quieted: 1, relinked: 1 }]]);
    assert.equal(rows, undefined, 'the rows are for who asks for them');
});

test('a hundred thousand regions over hours are told in 64 KB, none left out of the sums', ()=>{
    let now = 0;
    const log = createMadeLog(()=>now, ()=>false);
    const REGIONS = 100_000, HOURS = 5;
    const whys = [{ returned: true }, { again: true }, { again: true, calls: true },
        { again: true, copying: true }, {}];
    for (let k = 0; k < REGIONS; k++)
    {
        now = Math.floor(k * HOURS * 3_600_000 / REGIONS);
        // Thirty addresses come back again and again, each less often than the one before.
        const often = k % 4 === 0;
        const entry = often ? 0x7ff000000000 + Math.floor((k % 997 / 997) ** 2 * 30) : 0x400000 + k;
        const held = { bytes: 100, functions: 1 };
        log.published({ entry, entryTop: 8, hash: `${k}`, form: '', again: false, returned: false,
            guest: 10, stored: k % 2 === 0, spans: [[entry, entry + 10]], ...whys[k % 5] });
        log.placed({ held, entry });
        log.died({ held, entry }, k % 3 ? 'moved' : 'written');
    }
    const told = log.report();
    const size = JSON.stringify(told).length;
    assert.ok(size < 1 << 16, `${size} bytes`);
    const all = Object.values(told.minutes).flatMap(row=>Object.values(row));
    assert.equal(all.reduce((sum, { regions })=>sum + regions, 0), REGIONS);
    assert.equal(all.reduce((sum, { guest })=>sum + guest, 0), 10 * REGIONS);
    assert.equal(all.reduce((sum, { stored })=>sum + stored, 0), REGIONS / 2);
    assert.equal(Object.values(told.wasm.minutes).reduce((sum, { dead })=>sum + dead, 0),
        100 * REGIONS);
    assert.ok(told.minutes.earlier && told.minutes[HOURS * 60 - 1], 'the last minutes apart');
    const times = told.often.map(([, by])=>Object.values(by).reduce((sum, n)=>sum + n, 0));
    assert.equal(times.length, 20);
    assert.deepEqual(times, [...times].sort((a, b)=>b - a));
    assert.ok(told.often.every(([at])=>at.startsWith('7ff0000000')));
});

test('its rows are kept where they are asked for, one a region made here', ()=>{
    const log = createMadeLog(()=>0, ()=>true, true);
    const one = { entry: 0x1000, entryTop: 8, hash: 'a', form: '', again: false, returned: false,
        guest: 10, stored: false, spans: /** @type {[number, number][]} */ ([[0x1000, 0x100a]]) };
    log.published(one);
    log.published({ ...one, entry: 0x2000, stored: true });
    assert.deepEqual(log.report().rows?.map(({ entry, why, spans })=>({ entry, why, spans })),
        [{ entry: 0x1000, why: 'new', spans: [[0x1000, 0x100a]] }]);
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

test('a module is gone with the last of its regions, by what that one died of', ()=>{
    let now = 0;
    const log = createMadeLog(()=>now);
    const pair = { bytes: 300, functions: 2 }, alone = { bytes: 100, functions: 1 };
    log.placed({ held: pair, entry: 0x1000 });
    log.placed({ held: pair, entry: 0x2000 });
    log.placed({ held: alone, entry: 0x3000 });
    now = 61_000;
    log.died({ held: pair, entry: 0x1000 }, 'written');
    assert.deepEqual([log.report().modules.gone, log.report().modules.why], [0, {}]);
    log.died({ held: pair, entry: 0x2000 }, 'moved');
    assert.deepEqual(log.report().modules, { made: 2, gone: 1, why: { moved: { modules: 1,
        bytes: 300, regions: 2, single: 0, mixed: 1, seconds: 61 } },
    minutes: { 0: { made: 2, gone: 0 }, 1: { made: 0, gone: 1 } } });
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
    const { modules } = told.madeLog;
    assert.deepEqual([modules.made - modules.gone, modules.why.written.modules],
        [told.heldModules, 1]);
    await m.runtime.flush();
});
