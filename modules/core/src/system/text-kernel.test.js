/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bindTextMemory, countedUnits, scanUnits } from './text-kernel.js';
import { decoderOf } from './decode-units.js';
import { readGuestText, upcaseUnit } from './text.js';
import { x65599Step } from './hash.js';

/** Exercise the same physical placements as foldRuns, without creating any subarray. */
function fixture(){
    const memory = new WebAssembly.Memory({ initial: 2, maximum: 3, shared: true });
    const ram = new Uint8Array(memory.buffer, 33);
    bindTextMemory(memory, ram, false);
    /** @type {import('./port.js').FoldRuns} */
    const fold = (address, length, take, seed)=>take(seed, 0, ram, address, length);
    return { memory, ram, fold };
}

test('wide units in Wasm preserve odd placement, BOM, NUL, lone surrogates and mutations', ()=>{
    const { memory, ram, fold } = fixture();
    const decode = decoderOf(ram);
    const at = 10;
    const text = '\ufeffA\0\ud800a\udfff\u0100' + 'x'.repeat(8201);
    for (let i = 0; i < text.length; i++)
    {
        ram[at + i * 2] = text.charCodeAt(i);
        ram[at + i * 2 + 1] = text.charCodeAt(i) >>> 8;
    }
    assert.equal(readGuestText(fold, at, text.length * 2, true), text);
    assert.equal(scanUnits(ram, at, 20, 2), 4);
    assert.equal(scanUnits(ram, at, 20, 1), 3);
    assert.equal(scanUnits(ram, at, 4, 2), 4);
    // Aa and BB hash to the same slot. A hit must compare the complete contents.
    for (const word of ['Aa', 'BB', 'BB', 'Aa', 'C#', 'BB', 'Aa'])
    {
        ram.set([word.charCodeAt(0), 0, word.charCodeAt(1), 0], at);
        assert.equal(readGuestText(fold, at, 4, true), word);
    }
    memory.grow(1);
    const grown = new Uint8Array(memory.buffer, 33);
    bindTextMemory(memory, grown, false);
    assert.equal(decoderOf(grown), decode);
    grown.set([0, 216, 1, 0], 135000);
    // Engines without js-string builtins still exercise the portable reader.
    const result = decode ? decode(grown.byteOffset + 135000, 2)
        : readGuestText((i, n, take, seed)=>take(seed, 0, grown, i, n), 135000, 4, true);
    assert.equal(result, '\ud800\x01');
});

test('split low byte stays in its own frame, even when the next piece is just one byte', ()=>{
    const { ram } = fixture();
    ram.set([65, 0, 0], 100);
    ram[200] = 216;
    ram.set([66, 0], 300);
    /** @type {import('./port.js').FoldRuns} */
    const fold = (_, n, take, seed)=>{
        seed = take(seed, 0, ram, 100, 3);
        seed = take(seed, 3, ram, 200, 1);
        return take(seed, 4, ram, 300, n - 4);
    };
    assert.equal(readGuestText(fold, 0, 6, true), 'A\ud800B');
});

test('counted comparison and hash use no scalar guest reads on a whole frame', ()=>{
    const { ram, fold } = fixture();
    const bad = ()=>assert.fail('unexpected fallback');
    const api = countedUnits(/** @type {any} */ ({ foldRuns: fold, u16: bad, u8: bad,
        assertRange: (/** @type {number} */ at)=>assert.ok(at < 1000) }));
    ram.set([97, 0, 0, 0, 0xe9, 0, 0, 0xd8], 5);
    ram.set([65, 0, 0, 0, 0xc9, 0, 0, 0xd8], 45);
    assert.equal(api.compare(5, 4, 45, 4, 2, true), 0);
    assert.equal(api.compare(5, 4, 45, 4, 2, false), 32);
    assert.equal(api.compare(5, 3, 45, 4, 2, true, true), 0);
    assert.equal(api.compare(5, 4, 45, 3, 2, true, true), 1);
    assert.equal(api.compare(5, 8, 45, 8, 1, true), 32);
    assert.throws(()=>api.compare(5, 1, 2000, 2, 2, false));
    for (const ignore of [true, false])
    {
        const expected = [97, 0, 0xe9, 0xd800].reduce((h, u)=>
            x65599Step(h, ignore ? upcaseUnit(u) : u), 0);
        assert.equal(api.hash(5, 4, ignore), expected);
    }
});
