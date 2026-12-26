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
import { MODULE_BASE64, STATICS, TABLE } from './emit-rust.bytes.js';
import { bufferReaching } from '@bottlify/cellar';
import { withSharedMemoryImport } from './wasm/shared-import.js';

/** Why a region is not its own, by the answer's first word (`Why` of `emit-rust/lib.rs`). */
export const WHY = Object.freeze(['emitted', 'undecodable', 'forming', 'helper', 'shape', 'room',
    'ways out', ...['decoding', 'integers', 'accesses', 'functions', 'x87 and vectors'].map(what=>
        `long mode: ${what}`)]);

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

/** The module's bytes, no object made of each. */
function moduleBytes(){
    const text = atob(MODULE_BASE64);
    const bytes = new Uint8Array(text.length);
    for (let at = 0; at < bytes.length; at++)
    {
        bytes[at] = text.charCodeAt(at);
    }
    return bytes;
}

/** The emitter's module, compiled. */
export const compileRustEmitter = ()=>new WebAssembly.Module(
    /** @type {Uint8Array<ArrayBuffer>} */ (withSharedMemoryImport(moduleBytes())));

/**
 * An instance in the memory the guest's code lies in: one thread's, `room` bytes from `at` its
 * own. A region whose tables pass that room is left (`WHY`).
 *
 * @param {WebAssembly.Memory} memory  shared @param {number} at
 * @param {WebAssembly.Module} [module] @param {number} [room]
 */
export function createRustEmitter(memory, at, module = compileRustEmitter(), room = PLACE_BYTES){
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
        /** The memory's bytes, as far as `end` at least: it may have grown.
         * @param {number} end */
        bytesTo: end=>(end <= buffer.byteLength ? bytes
            : new Uint8Array(bufferReaching(memory, end))),
        /** The bytes of its tables. */
        room: room - BEFORE,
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
