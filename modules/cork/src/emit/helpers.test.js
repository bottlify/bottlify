/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The shared helper module: the five functions once, imported by every region
 * module rather than copied into each. Its signatures are what a region
 * module imports, so a mismatch is a link error at the first instantiation,
 * which every other emitter test would hit; this fixes the contract.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildHelpersModule, HELPER_NAMES } from './helpers.js';
import { Tables, ownLayout, pagesFor, tablesSize } from '../runtime/layout.js';
import { createTestMachine } from '../testing/machine.js';
import { PageFlag } from '../runtime/pages.js';
import { Exit } from './region.js';
import { HELD } from './memory.js';
import { FRAME_CHECK, FRAME_CLOSED, FRAME_OUT, FRAME_SEAM, FRAME_TRIMMED } from '@bottlify/cellar';

const layout = ownLayout({ ramSize: 1 << 20, hashSlots: 1 << 16 });

test('the shared helpers module exports the five functions', ()=>{
    const bytes = buildHelpersModule(layout);
    const module = new WebAssembly.Module(/** @type {Uint8Array<ArrayBuffer>} */ (bytes));
    const names = WebAssembly.Module.exports(module).filter(one=>one.kind === 'function')
        .map(one=>one.name);
    assert.deepEqual(names, [...HELPER_NAMES]);
    const memory = new WebAssembly.Memory({ initial: pagesFor(layout, tablesSize(layout)) });
    const exports = /** @type {Record<string, Function>} */ (
        new WebAssembly.Instance(module, { env: { memory } }).exports);
    assert.equal(exports.materialise.length, 6, 'six flag parts in, the word out');
    assert.equal(exports.f80ToF64.length, 1, 'a wasm address in, an f64 out');
    assert.equal(exports.f64ToF80.length, 2, 'a value and an address in');
    assert.equal(exports.round.length, 2, 'a value and the control word in');
    assert.equal(exports.codeHit.length, 1, 'a store address in, the hit out');
});

test('a region module imports the helpers instead of defining them', ()=>{
    // A straight-line region's module defines one function of its own (the
    // region); the five helper bodies its neighbours used to carry are
    // imports now, so the module stays a few hundred bytes however small the
    // region is -- it was 3 745 B with the copies in it.
    const machine = createTestMachine();
    machine.write(0x1000, [0x40, 0xf4]); // inc eax; hlt
    const { bytes } = machine.translate(0x1000);
    assert.ok(bytes.length < 1000,
        `a two-instruction region's module is ${bytes.length} B`);
});

test('spanHit finds code in any granule a span reaches, windowHit an inaccessible page too', ()=>{
    const bytes = buildHelpersModule(layout);
    const memory = new WebAssembly.Memory({ initial: pagesFor(layout, tablesSize(layout)) });
    const { spanHit, windowHit } = /** @type {Record<string, Function>} */ (new WebAssembly.Instance(
        new WebAssembly.Module(/** @type {Uint8Array<ArrayBuffer>} */ (bytes)),
        { env: { memory } }).exports);
    const view = new Uint8Array(memory.buffer);
    // Page 5 holds code in its granules 2 and 3 (bytes 0x40 to 0x7f); page 7 is unmapped.
    view[layout.tables + Tables.PAGE_FLAGS + 5] = PageFlag.HAS_CODE;
    view[layout.tables + Tables.CODE_RANGES + 5 * 2] = 2;
    view[layout.tables + Tables.CODE_RANGES + 5 * 2 + 1] = 4;
    view[layout.tables + Tables.PAGE_FLAGS + 7] = PageFlag.INACCESSIBLE;
    const page = 0x5000;
    assert.equal(spanHit(page, page + 0x3f), 0, 'below the code');
    assert.equal(spanHit(page + 0x80, page + 0x200), 0, 'above it');
    assert.equal(spanHit(page + 0x3c, page + 0x3f), 0, 'touching it');
    assert.equal(spanHit(page + 0x3c, page + 0x40), 1, 'its first byte');
    assert.equal(spanHit(page + 0x7f, page + 0x82), 1, 'its last');
    assert.equal(spanHit(page + 0x10, page + 0xa0), 1, 'across it, only its ends outside');
    assert.equal(spanHit(0xffffffe0, 0xffffffff), 0, 'a span at the top of the space ends');
    // A window: its first byte, its byte `last` past it, its stores from `from` to `to`.
    assert.equal(windowHit(page, 0x3f, 0, 0x3f), 0);
    assert.equal(windowHit(page, 0x7f, 0, 0x3f), 0, 'code read, not written');
    assert.equal(windowHit(page, 0x7f, 0x30, 0x50), 1, 'a store reaches it');
    assert.equal(windowHit(page, 0x7f, 1, 0), 0, 'no stores');
    assert.equal(windowHit(0x6ff0, 0x1f, 1, 0), 1, 'running into the unmapped page');
    assert.equal(windowHit(0x7000, 0, 1, 0), 1, 'starting in it');
});

test('frameHit answers the exit of an access whose frame entry has CHECK or SEAM, else 0', ()=>{
    const memory = new WebAssembly.Memory({ initial: pagesFor(layout, tablesSize(layout)) });
    const { frameHit } = /** @type {Record<string, Function>} */ (new WebAssembly.Instance(
        new WebAssembly.Module(/** @type {Uint8Array<ArrayBuffer>} */ (buildHelpersModule(layout))),
        { env: { memory } }).exports);
    new Uint8Array(memory.buffer)[layout.tables + Tables.PAGE_FLAGS + 0x31] = PageFlag.INACCESSIBLE;
    const fault = Exit.FAULT | 13 << 8;
    const held = Exit.UNTRANSLATED | HELD << 8;
    const closed = FRAME_CHECK | FRAME_CLOSED;
    // A read tests its pages under CHECK: its first byte's and its last's.
    assert.equal(frameHit(0x30ffc, closed, 4, 1), 0, 'open pages');
    assert.equal(frameHit(0x30ffd, closed, 4, 1), fault, 'its last byte on a closed page');
    assert.equal(frameHit(0x31000, closed, 1, 1), fault, 'its first');
    assert.equal(frameHit(0x31000, closed, 1, 0), 0, 'a store\'s page test is its own');
    for (const away of [FRAME_OUT, FRAME_TRIMMED])
    {
        assert.equal(frameHit(0x30000, FRAME_CHECK | away, 4, 1), fault, 'a frame away, read');
        assert.equal(frameHit(0x30000, FRAME_CHECK | away, 4, 0), fault, 'and written');
    }
    // SEAM: the bytes past the frame's end go to the host.
    assert.equal(frameHit(0x3fffc, FRAME_SEAM, 4, 0), 0, 'its last bytes inside');
    assert.equal(frameHit(0x3fffd, FRAME_SEAM, 4, 0), held, 'past its end');
    assert.equal(frameHit(0x3ffff, FRAME_SEAM | closed, 2, 1), held, 'past it, its pages open');
    assert.equal(frameHit(0x3ffff, FRAME_SEAM, 1, 0), 0, 'a byte never runs past');
});
