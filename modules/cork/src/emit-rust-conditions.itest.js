/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Every way a 32-bit program leaves its flags, read by every condition from the block after it,
 * from two blocks that leave them differently, and at a loop's head from its end: where a read
 * takes a guess of what was left (`blockHint`). Each module is one the engine takes, by the
 * JavaScript and by the Rust, and the same to the byte: a condition made for an operand of
 * another width is a type the engine refuses the function for.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HOST, OPTIONS, RUN_OPTIONS } from '../../../tools/lib/emit-corpus.mjs';
import { emitFirstBy } from './emit/region.js';
import { PLACE_BYTES } from './emit-rust.js';
import { loadRustEmitter } from './emit-rust-file.js';
import { rustEmitter } from './emit-rust-told.js';
import { regionModule } from './region-module.js';

const AT = 0x1000;
/** The flags' writers, each with what it leaves them by. @type {[string, number[]][]} */
const WRITERS = [
    ['add', [0x01, 0xd8]], ['add word', [0x66, 0x01, 0xd8]], ['add byte', [0x00, 0xd8]],
    ['adc', [0x11, 0xd8]], ['adc byte', [0x10, 0xd8]], ['sub', [0x29, 0xd8]],
    ['sub word', [0x66, 0x29, 0xd8]], ['sbb', [0x19, 0xd8]], ['sbb word', [0x66, 0x19, 0xd8]],
    ['cmp', [0x39, 0xd8]], ['cmp word', [0x66, 0x39, 0xd8]], ['cmp byte', [0x38, 0xd8]],
    ['cmp memory', [0x3b, 0x06]], ['and', [0x21, 0xd8]], ['test byte', [0x84, 0xc0]],
    ['inc', [0x40]], ['dec word', [0x66, 0x48]], ['neg', [0xf7, 0xd8]],
    ['neg byte', [0xf6, 0xd8]], ['shl', [0xc1, 0xe0, 3]], ['shr by cl', [0xd3, 0xe8]],
    ['shld', [0x0f, 0xa4, 0xd8, 3]], ['rol', [0xc1, 0xc0, 3]], ['mul', [0xf7, 0xe3]],
    ['imul', [0x0f, 0xaf, 0xc3]], ['bt', [0x0f, 0xa3, 0xd8]], ['bsf', [0x0f, 0xbc, 0xc3]],
    ['popcnt', [0xf3, 0x0f, 0xb8, 0xc3]], ['xadd', [0x0f, 0xc1, 0xd8]],
    ['cmpxchg', [0x0f, 0xb1, 0xd9]], ['lock cmpxchg', [0xf0, 0x0f, 0xb1, 0x1e]],
    ['cmpxchg8b', [0x0f, 0xc7, 0x0e]], ['lock add', [0xf0, 0x01, 0x1e]], ['cmps', [0xa7]],
    ['repe cmps', [0xf3, 0xa7]], ['repne scas', [0xf2, 0xaf]], ['comiss', [0x0f, 0x2f, 0xc1]],
    ['comisd', [0x66, 0x0f, 0x2f, 0xc1]], ['fcomi', [0xdb, 0xf1]],
    ['ptest', [0x66, 0x0f, 0x38, 0x17, 0xc1]], ['sahf', [0x9e]], ['popf', [0x9d]],
    ['cld', [0xfc]],
];

/** @param {number} from  past the jump @param {number} to */
const near = (from, to)=>[...new Uint8Array(Int32Array.of(to - from).buffer)];

/** Two ways into one block that reads. @param {number[]} one @param {number[]} other
 * @param {number} cc */
function joined(one, other, cc){
    // test ecx, ecx; jz other; one; jmp read; other: other; read: jcc out; inc edx; out: hlt
    const head = [0x85, 0xc9, 0x74, one.length + 2, ...one, 0xeb, other.length, ...other];
    return [...head, 0x70 | cc, 1, 0x42, 0xf4];
}

/** A loop whose head reads what its end left, entered by another. @param {number[]} before
 * @param {number[]} last @param {number} cc */
function looped(before, last, cc){
    // before; head: jcc out; mov edi, [edi]; last; jmp head; out: setcc dl; hlt
    const body = [0x8b, 0x3f, ...last];
    const code = [...before, 0x70 | cc, body.length + 5, ...body, 0xe9];
    return [...code, ...near(code.length + 4, before.length), 0x0f, 0x90 | cc, 0xc2, 0xf4];
}

test('a 32-bit condition is of its operands\' width, whatever left them, by both emitters',
    async()=>{
        const pages = Math.ceil(PLACE_BYTES / 65536) + 1;
        const { emitter, told } = rustEmitter(new WebAssembly.Memory({ initial: pages,
            maximum: pages, shared: true }), 1024, await loadRustEmitter());
        const forms = [OPTIONS[0], OPTIONS[1], RUN_OPTIONS[0]];
        let made = 0;
        for (let i = 0; i < WRITERS.length; i++)
        {
            for (let k = 0; k < WRITERS.length; k++)
            {
                const [[one, first], [other, second]] = [WRITERS[i], WRITERS[k]];
                for (const [shape, form] of /** @type {const} */ ([['joined', joined],
                    ['looped', looped]]))
                {
                    // Every condition over every pair, each pair under one of the options.
                    const cc = (i + 3 * k + (shape === 'looped' ? 7 : 0)) % 16;
                    for (const which of [cc, cc ^ 1, 0xc, 0xd, 0xe, 0xf])
                    {
                        const code = Uint8Array.from(form(first, second, which));
                        const asked = { code, at: AT, entry: AT, ...forms[(i + k) % 3] };
                        const what = `${shape}: ${one}, ${other}, condition ${which}`;
                        const { wasm } = regionModule(asked);
                        assert.ok(WebAssembly.validate(wasm), what);
                        emitFirstBy(emitter);
                        try
                        {
                            assert.equal(Buffer.compare(regionModule(asked).wasm, wasm), 0, what);
                        }
                        finally
                        {
                            emitFirstBy(null);
                        }
                        made++;
                    }
                }
            }
        }
        assert.equal(told.taken.regions, made, 'the Rust left none');
        assert.ok(HOST.simd);
    });
