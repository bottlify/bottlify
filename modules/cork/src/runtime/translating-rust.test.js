/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { loadRustEmitter } from '../emit-rust-file.js';
import { formRegion } from '../region.js';
import { placeTestWorkspace } from '../testing/workspace.fixture.js';
import { piecesOf } from './batch-pieces.js';
import { rowMessage, rowOk } from './batch-rows.js';
import { relinkBatchBy, relinkPages } from './emit-jobs.js';
import { RUST_BYTES } from './emitters.js';
import { ownLayout, pagesFor, tablesSize } from './layout.js';
import { emittingByRust } from './translating-rust.js';

before(placeTestWorkspace);

const PAGE = 0x1000, ROOM = 1 << 20;
/** inc eax; ret */
const CODE = [0x40, 0xc3];

test('code that reads otherwise as it is emitted than as it was formed is told changed, by a'
    + ' translator with no JavaScript to keep its bytes', async()=>{
    const layout = ownLayout({ ramSize: 4 << 20 });
    const at = 65536 * pagesFor(layout, tablesSize(layout));
    const size = Math.ceil((at + ROOM + RUST_BYTES) / 65536);
    const memory = new WebAssembly.Memory({ initial: size, maximum: size, shared: true });
    const code = new Uint8Array(memory.buffer, layout.ramBase + PAGE, 4096).fill(0xf4);
    code.set(CODE);
    const form = { maxBlocks: 128 };
    const { hash } = formRegion(address=>code[address & 0xfff], PAGE, form);
    const by = emittingByRust();
    const { rustEmitter } = await by.load();
    const rust = rustEmitter(memory, at + ROOM, await loadRustEmitter(), { room: RUST_BYTES,
        guest: true });
    /** What becomes of a region of the batch's own forming the emitter let go of. */
    const emitted = ()=>{
        by.first(rust, piecesOf([new Uint8Array(memory.buffer, at, ROOM)]));
        const { rows } = relinkBatchBy(by, { jobs: [{ entry: PAGE, entryTop: 0, hash }], form,
            ram: relinkPages(memory.buffer, layout, [1]) }, layout,
        { simd: true, tailCalls: true }, {}, undefined, { held: [0, 0] }, rust);
        return rowOk(rows, 0) ? 'emitted' : rowMessage(rows, 0);
    };
    assert.equal(emitted(), 'emitted');
    // Its page is gone to the page file: it reads as zeros.
    code.fill(0);
    assert.equal(emitted(), 'changed');
});
