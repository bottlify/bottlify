/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { byteAtomics } from './check-byte-atomics.mjs';

/** The lines refused of a module. @param {string[]} lines */
function refused(lines){
    const dir = mkdtempSync(join(tmpdir(), 'byte-atomics-'));
    try
    {
        const file = join(dir, 'module.js');
        writeFileSync(file, lines.join('\n'));
        return byteAtomics([file]).map(({ line })=>line);
    }
    finally
    {
        rmSync(dir, { recursive: true });
    }
}

test('an atomic change of a byte is refused whatever its array is called, its answer read or not',
    ()=>{
        assert.deepEqual(refused(['const words = new Uint8Array(8);', 'Atomics.or(words, 0, 1);',
            'const was = Atomics.and(words, 0, 1);', 'export const f = (/** @type {Int8Array} */ a)=>',
            '    Atomics.xor(a, 0, was);', 'Atomics.sub(words, 0, 1);']), [2, 3, 5, 6]);
    });

test('one of an array whose type is not told is refused', ()=>{
    assert.deepEqual(refused(['export const f = (/** @type {any} */ a)=>Atomics.or(a, 0, 1);']), [1]);
});

test('words, and what the engine keeps of a byte, are left', ()=>{
    assert.deepEqual(refused(['const bytes = new Uint8Array(8);', 'Atomics.store(bytes, 0, 1);',
        'Atomics.compareExchange(bytes, 0, 1, 2);', 'Atomics.or(new Int32Array(2), 0, 1);',
        'export const f = (/** @type {Int32Array | Uint32Array} */ a)=>Atomics.and(a, 0, 1);']), []);
});
