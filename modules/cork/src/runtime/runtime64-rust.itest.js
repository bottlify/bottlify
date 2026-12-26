/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Long mode's programs, each of the runtime's own tests of them, run by regions the Rust emits: it
 * is asked first for every one on this thread, and what the program is left with is still the
 * interpreter's. Why it left the others is told, and none may fault in it.
 */

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { emitFirstBy } from '../emit/region.js';
import { loadRustEmitter } from '../emit-rust-file.js';
import { rustEmitter } from '../emit-rust-told.js';
import { RUST_MOST } from './emitters.js';

const PLACE = 1024;
const pages = Math.ceil((PLACE + RUST_MOST) / 65536);
const { emitter, told } = rustEmitter(new WebAssembly.Memory({ initial: pages, maximum: pages,
    shared: true }), PLACE, await loadRustEmitter(), { room: RUST_MOST });

before(()=>emitFirstBy(emitter));
after(()=>emitFirstBy(null));

for (const file of ['runtime64', 'runtime64-programs', 'runtime64-run', 'runtime64-space'])
{
    await import(`./${file}.itest.js`);
}

test('the Rust emitted them, and fell on none', t=>{
    const why = Object.fromEntries(told.why);
    t.diagnostic(`${told.taken.regions} taken, left ${JSON.stringify(why)}`);
    assert.ok(told.taken.regions >= 90_000, 'few were taken');
    // Left by design: a memory64, and a flat window that is no run of a memory, as no process has.
    assert.deepEqual(Object.keys(why).filter(one=>!['layout', 'long mode: a memory64']
        .includes(one)), []);
});
