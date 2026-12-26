/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The trial emitter in Rust (`emit-rust/`): the integer part of the 32-bit translator as one
 * wasm module, from a region's bytes to its module's. It runs in the guest's memory and reads the
 * code where it lies. One call a region; what it answers lies there until the next.
 */

import { tellHelpers } from './emit-rust-helpers.js';
import { STATICS, TABLE } from './emit-rust.built.js';
import { bufferReaching } from '@bottlify/cellar';

/** Why a region is not its own, by the answer's first word (`Why` of `emit-rust/lib.rs`). */
export const WHY = Object.freeze(['emitted', 'undecodable', 'forming', 'helper', 'shape', 'room',
    'ways out']);

/** The answer's words, past why and what. */
export const Answer = Object.freeze({
    WHY: 0, DETAIL: 1, WASM: 2, WASM_LENGTH: 3, FUNCTION: 4, COPIES: 5, LABELS: 6,
    LABELS_LENGTH: 7, INSTRUCTIONS: 8, LOOPS: 9, FOLDS: 10, STACK_PROOFS: 11, RELAXED: 12,
    RELAXED_LENGTH: 13, BLOCKS: 14, BLOCKS_LENGTH: 15, BYTES: 16, FULL: 17, HASH: 18,
    PAGES: 20, PAGES_LENGTH: 21, READS: 22, READS_LENGTH: 23, GRANTED: 24, GRANTED_LENGTH: 25,
    SOURCES: 26, SOURCES_LENGTH: 27, SOURCE_BYTES: 28, SOURCE_BYTES_LENGTH: 29,
    FUSED: 38, PRIVATE: 39, PRIVATE_LENGTH: 40, REFUSALS: 41, REFUSALS_LENGTH: 42,
});

/** What it takes of the memory besides its statics: a stack, and room for a region's tables, of
 * which only what the largest region met has used is ever written. */
const STACK = 128 << 10;
const TABLES = 32 << 20;
/** What an instance takes before its tables. */
export const BEFORE = Math.ceil(STATICS / 16) * 16 + STACK;
/** The bytes an instance is placed in, 16 bytes aligned. */
export const PLACE_BYTES = BEFORE + TABLES;

/** The module's file, beside this one; a package's build gives it a name with its digest. */
const FILE = /** @type {{ BOTTLIFY_EMIT_RUST?: string }} */ (import.meta).BOTTLIFY_EMIT_RUST
    ?? './emit-rust.wasm';

/** @param {URL} url @returns {Promise<WebAssembly.Module>} */
export async function compileFrom(url){
    if (url.protocol === 'file:')
    {
        const { readFile } = await import('node:fs/promises');
        return WebAssembly.compile(await readFile(url));
    }
    const answer = await fetch(url);
    if (!answer.ok)
    {
        throw new Error(`${url.href}: ${answer.status}`);
    }
    // Compiled as it comes, its bytes never in the heap; a server that names the file another
    // type is not taken for that.
    return answer.headers.get('content-type') === 'application/wasm'
        ? WebAssembly.compileStreaming(answer) : WebAssembly.compile(await answer.arrayBuffer());
}

/** @type {Promise<WebAssembly.Module> | null} */
let compiling = null;
/** The emitter's module, compiled once a thread; a failure is not kept, so it is tried again. */
export const loadRustEmitter = ()=>compiling ??= compileFrom(new URL(FILE, import.meta.url))
    .catch(e=>{
        compiling = null;
        throw e;
    });

/**
 * An instance in the memory the guest's code lies in: one thread's, `room` bytes from `at` its
 * own. A region whose tables pass that room is left (`WHY`).
 *
 * @param {WebAssembly.Memory} memory  shared @param {number} at
 * @param {WebAssembly.Module} module  `loadRustEmitter`'s @param {number} [room]
 */
export function createRustEmitter(memory, at, module, room = PLACE_BYTES){
    const buffer = bufferReaching(memory, at + room);
    const stack = at + BEFORE - STACK;
    // Its statics that begin as zeros are not in the module: the room may be another's old one.
    new Uint8Array(buffer, at, stack - at).fill(0);
    const top = new WebAssembly.Global({ value: 'i32', mutable: true }, stack + STACK);
    const pointer = (/** @type {number} */ value)=>new WebAssembly.Global({ value: 'i32' }, value);
    const exports = /** @type {any} */ (new WebAssembly.Instance(module, { env: {
        memory, __memory_base: pointer(at), __stack_pointer: top,
        __indirect_function_table: new WebAssembly.Table({ element: 'anyfunc', initial: TABLE }),
        __table_base: pointer(0),
    } }).exports);
    exports.__wasm_apply_data_relocs();
    exports.place(stack + STACK, room - BEFORE, STACK);
    const bytes = new Uint8Array(buffer);
    tellHelpers(exports, new Uint32Array(buffer), true);
    const words = new Uint32Array(buffer, exports.answer_at(), 43);
    const formed = new Uint32Array(buffer, exports.formed_at(), 43);
    /** @param {Uint32Array} of */
    const refusal = (of = words)=>`${WHY[of[0]]} at ${of[1].toString(16)}`;
    return {
        /** The answer's words (`Answer`). */
        words,
        /** The same of the region formed last (`form_region`). */
        formed,
        bytes,
        exports,
        module,
        /** Ready again after a call that did not come back. */
        again(){
            top.value = stack + STACK;
        },
        /**
         * Emits the region at `entry` of the `length` bytes of code at `from` in the memory, whose
         * guest address is `at`; answers why it is not this emitter's, 0 where it is.
         *
         * @type {(from: number, length: number, at: number, entry: number, ramSize: number)
         *     => number}
         */
        emit: exports.emit,
        /** The module emitted last, in the memory. */
        wasm: ()=>bytes.subarray(words[Answer.WASM],
            words[Answer.WASM] + words[Answer.WASM_LENGTH]),
        /** What the last region was refused for, or by `formed` the last not formed. */
        refusal,
    };
}
