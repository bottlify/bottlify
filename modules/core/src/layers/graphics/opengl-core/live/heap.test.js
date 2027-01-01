/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const module = new WebAssembly.Module(readFileSync(new URL('./renderer.wasm', import.meta.url)));
/** Where the run's memory is given out from: past the renderer's own. */
const FREE = 2 << 20;
/** What the heap takes at a time (`../shader-language/heap.rs` BLOCK). */
const BLOCK = 64 << 10;

/** The renderer over a memory that says what of it is out. */
function renderer(){
    const memory = new WebAssembly.Memory({ initial: 1024, maximum: 32768, shared: true });
    const bytes = new Uint8Array(memory.buffer);
    /** @type {Map<number, number>} */
    const out = new Map();
    const counts = { takes: 0, out: 0, most: 0 };
    const wasm = /** @type {any} */ (new WebAssembly.Instance(module, { env: { memory,
        __indirect_function_table: new WebAssembly.Table({ initial: 128, element: 'anyfunc' }),
        __memory_base: 131072, __table_base: 0,
        __stack_pointer: new WebAssembly.Global({ value: 'i32', mutable: true }, 131072),
        emit(/** @type {number} */ op, /** @type {number} */ _, /** @type {number} */ size){
            if (op === 38)
            {
                // The lowest place free: one given back is soon another's.
                let at = FREE;
                for (const [start, length] of [...out].sort(([a], [b])=>a - b))
                {
                    if (start - at >= size)
                    {
                        break;
                    }
                    at = start + length;
                }
                out.set(at, size);
                counts.takes++;
                counts.out += size;
                counts.most = Math.max(counts.most, counts.out);
                // Nobody's bytes: what is not written first is not to be read.
                bytes.fill(0xa5, at, at + size);
                return at;
            }
            assert.equal(op, 39);
            counts.out -= out.get(size) ?? assert.fail('given back once');
            bytes.fill(0x5a, size, size + /** @type {number} */ (out.get(size)));
            out.delete(size);
            return 0;
        } } }).exports);
    wasm.__wasm_apply_data_relocs();
    return { wasm, out, counts };
}

test('lists and texts of a compilation are as they were left, and all its memory goes back', ()=>{
    const { wasm, out, counts } = renderer();
    for (let seed = 1; seed <= 60; seed++)
    {
        assert.equal(wasm.heap_check(seed * 7919, 300), 0, `seed ${seed}`);
        assert.equal(out.size, 0, `seed ${seed}: nothing is out after it`);
    }
    assert.ok(counts.most > 2 * BLOCK, `more than a block was wanted: ${counts.most}`);
});

test('a short compilation takes one block, whatever it makes', ()=>{
    const { wasm, counts } = renderer();
    for (let seed = 1; seed <= 20; seed++)
    {
        wasm.heap_check(seed, 6);
    }
    assert.ok(counts.takes <= 40, `${counts.takes} takes of 20`);
});
