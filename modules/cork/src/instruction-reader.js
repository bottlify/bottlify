/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What an instruction is, read by the translator's own decoder (`emit-rust/decode.rs`) in the
 * module of the threads that run a program (`emit-rust/interp.rs`): for the unwinder, which
 * follows a routine of ours by its bytes.
 */

import { bufferReaching } from '@bottlify/cellar';
import { withSharedMemoryImport } from './wasm/shared-import.js';

/** The builds, for a memory of 32-bit addresses and for a memory64. */
const BUILDS = {
    i32: ()=>import('./interp-rust.bytes.js'), i64: ()=>import('./interp-rust-m64.bytes.js'),
};
/** @typedef {keyof typeof BUILDS} Build */

/** @typedef {{ STATICS: number, OPERATIONS: string[], MODULE_BASE64: string }} Built */
/** @type {Map<Build, Built>} */
const loaded = new Map();
/** Compiled once a thread, by the build and whether its memory is shared.
 * @type {Map<string, WebAssembly.Module>} */
const compiled = new Map();

/** Loads the build for a memory of these addresses: a reader waits for nothing.
 * @param {Build} [address] */
export async function loadInstructionReader(address = 'i32'){
    loaded.set(address, await BUILDS[address]());
}

/** The bytes a reader keeps in the run's memory: its module's statics, the instruction's bytes
 * and what it is, and a stack. */
export const INSTRUCTION_READER_BYTES = 24576;
const STACK = 2048;
/** The longest instruction there is. */
const LONGEST = 15;
/** `read_instruction`'s words: the operation and the count, then so many an operand. */
const [HEAD, WORDS, OPERANDS] = [2, 7, 3];
/** Where the instruction's bytes and its words lie among a reader's own. */
const SAID_AT = INSTRUCTION_READER_BYTES - STACK - 4 * (HEAD + WORDS * OPERANDS) & ~15;
const BYTES_AT = SAID_AT - 16;
/** The operands' kinds by the numbers of `decode.rs`. */
const KINDS = ['none', 'reg', 'mem', 'imm', 'rel', 'none', 'seg', 'x87', 'xmm', 'mm'];

/** `base` and `index` are -1 for none; `disp` is from them, or an address's low 32 bits where it
 * has neither; `target` is a branch's, `value` an immediate's low 32 bits.
 * @typedef {{ kind: string, size: number, reg: number, base: number, index: number,
 *     disp: number, target: number, value: number }} ReadOperand */
/** @typedef {{ op: string, length: number, operands: ReadOperand[], refused?: boolean }}
 *     ReadInstruction  a condition's operation is `jcc`, `setcc` or `cmovcc` */

const REFUSED = Object.freeze({ op: '', length: 0, operands: [], refused: true });

/** @param {Build} build @param {boolean} shared */
function moduleOf(build, shared){
    const key = `${build}${shared ? 's' : ''}`;
    let module = compiled.get(key);
    if (module === undefined)
    {
        const { MODULE_BASE64 } = /** @type {Built} */ (loaded.get(build));
        const bytes = Uint8Array.from(atob(MODULE_BASE64), text=>text.charCodeAt(0));
        module = new WebAssembly.Module(shared
            ? /** @type {Uint8Array<ArrayBuffer>} */ (withSharedMemoryImport(bytes)) : bytes);
        compiled.set(key, module);
    }
    return module;
}

/**
 * A reader over `INSTRUCTION_READER_BYTES` of `memory` at `at`, a multiple of 16. Its module is
 * compiled at the first instruction asked for: most runs unwind through no routine of ours.
 *
 * @param {{ memory: WebAssembly.Memory, at: number, bits?: 32 | 64, address?: Build }} where
 * @returns {(read: (address: number) => number, address: number) => ReadInstruction}
 */
export function createInstructionReader({ memory, at, bits = 32, address: build = 'i32' }){
    const held = loaded.get(build);
    if (held === undefined)
    {
        throw new Error('cork: the instruction reader is not loaded (loadInstructionReader)');
    }
    const { STATICS, OPERATIONS } = held;
    const [bytesAt, saidAt] = [at + BYTES_AT, at + SAID_AT];
    if (STATICS > BYTES_AT || at % 16 !== 0)
    {
        throw new Error(`cork: no instruction reader at ${at}: ${STATICS} bytes of statics for`
            + ` ${BYTES_AT}`);
    }
    const place = (/** @type {number} */ value)=>(build === 'i64' ? BigInt(value) : value);
    /** @type {((from: any, eip: number, long: number, out: any) => number) | null} */
    let readInstruction = null;
    /** @type {DataView} */
    let view;
    const open = ()=>{
        const buffer = bufferReaching(memory, at + INSTRUCTION_READER_BYTES);
        view = new DataView(buffer);
        const global = (/** @type {number} */ value, mutable = false)=>new WebAssembly.Global(
            { value: build, mutable }, place(value));
        const exports = /** @type {any} */ (new WebAssembly.Instance(moduleOf(build,
            typeof SharedArrayBuffer === 'function' && buffer instanceof SharedArrayBuffer), {
            env: { memory, __memory_base: global(at), __table_base: global(0),
                __stack_pointer: global(at + INSTRUCTION_READER_BYTES, true) } }).exports);
        exports.__wasm_apply_data_relocs?.();
        readInstruction = exports.read_instruction;
    };
    return (read, address)=>{
        readInstruction ?? open();
        for (let k = 0; k < LONGEST; k++)
        {
            view.setUint8(bytesAt + k, read(address + k));
        }
        const length = /** @type {NonNullable<typeof readInstruction>} */ (readInstruction)(
            place(bytesAt), address | 0, bits === 64 ? 1 : 0, place(saidAt));
        if (length === 0)
        {
            return REFUSED;
        }
        const word = (/** @type {number} */ k)=>view.getInt32(saidAt + 4 * k, true);
        // An address is told in its block of 4 GiB, and what lies past the block above it.
        const block = address - (address >>> 0);
        return { op: OPERATIONS[word(0)], length,
            operands: Array.from({ length: word(1) }, (_, k)=>{
                const from = HEAD + WORDS * k;
                const value = word(from + 5);
                return { kind: KINDS[word(from)], size: word(from + 1), reg: word(from + 2),
                    base: word(from + 3), index: word(from + 4), disp: value, value: value >>> 0,
                    target: block + word(from + 6) * 2 ** 32 + (value >>> 0) };
            }) };
    };
}
