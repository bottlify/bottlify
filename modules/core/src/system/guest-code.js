/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { createParts } from './parts.js';

/**
 * The machine code the build made of the `@guestCode` functions
 * (`scripts/build-guest-code.mjs`), as the engine reaches it: what a function
 * takes and answers is declared (`*.calls.js`) and always there, its bytes are
 * a module for each width, loaded for the width of a process before its
 * layers are made (`loadGuestCode`). A thread that runs 32-bit programs alone
 * never loads x86-64.
 */

/**
 * What a `@guestCode` function takes and answers; `uses`, the helpers its source takes.
 *
 * @typedef {Object} GuestCall
 * @property {'cdecl' | 'stdcall' | 'thiscall'} convention
 * @property {readonly ('i32' | 'u32' | 'ptr' | 'f64' | 'f32' | 'f32bits' | 'x87' | 'i64')[]} params
 * @property {'i32' | 'u32' | 'ptr' | 'f64' | 'f32' | 'i64' | 'void'} returns
 * @property {readonly string[]} uses
 * @property {string} [sig]  its C prototype, `RET Name(params)`, where its comment has one
 */

/**
 * A stretch of a routine whose access violation is not the program's: it goes on at `at`, with
 * the registers it was called with, those of its `args` first arguments too. `heard`: `handled`
 * once the vectored handlers have heard of it, `unheard` before anyone does.
 *
 * @typedef {{ from: number, to: number, at: number, args: number,
 *     heard: 'handled' | 'unheard' }} FaultStretch
 */

/**
 * The function at one width: `host`, where the jump to the host's trap takes its target
 * (a `jmp rel32`'s displacement, or a `mov eax`'s address); `tables`, the addresses the
 * placing fills in; `faults`, where an access violation is no fault of the program's.
 *
 * @typedef {GuestCall & { code: Uint8Array, host?: number, leaf?: boolean,
 *     faults?: readonly FaultStretch[],
 *     tables?: Readonly<Record<string, number | readonly number[]>> }} CompiledGuestCode
 */

/**
 * The function whatever the width: `wide` where the build made x86-64 of it too, `at` its
 * code for a width, undefined where there is none.
 *
 * @typedef {GuestCall & { wide: boolean }} GuestSignature
 * @typedef {GuestSignature & { at: (bits: 32 | 64) => CompiledGuestCode | undefined }}
 *     GuestFunction
 */

/** Every table declared on this thread. @type {ReturnType<typeof createParts<32 | 64, any>>[]} */
const tables = [];
/** The widths this thread has loaded. @type {Set<32 | 64>} */
const widths = new Set();

/** The widths of guest code this thread has loaded. @returns {Iterable<32 | 64>} */
export const widthsLoaded = ()=>widths;

/**
 * Declares a module's functions, their code to be loaded by width.
 *
 * @template {Readonly<Record<string, GuestSignature>>} F
 * @param {string} source  The `@guestCode` module, as an error names it.
 * @param {F} functions
 * @param {Record<32 | 64, () => Promise<{ COMPILED: Readonly<Record<string, any>> }>>} imports
 * @returns {{ readonly [name in keyof F]: GuestFunction }}
 */
export function declareGuestCode(source, functions, imports){
    const table = createParts(`guest code of ${source}`, imports);
    tables.push(table);
    /** @param {string} name @param {GuestSignature} signature */
    const declared = (name, signature)=>{
        const { wide, ...called } = signature;
        /** @type {Partial<Record<32 | 64, CompiledGuestCode>>} */
        const made = {};
        /** @param {32 | 64} bits */
        const at = bits=>{
            const built = table.get(bits).COMPILED[name];
            if (built === undefined && (bits === 32 || wide))
            {
                throw new Error(`guest code: ${source} has no ${name} at ${bits} bits`);
            }
            return built && (made[bits] ??= Object.freeze({ ...called, ...built }));
        };
        return Object.freeze({ ...signature, at });
    };
    return /** @type {any} */ (Object.freeze(Object.fromEntries(Object.entries(functions)
        .map(([name, signature])=>[name, declared(name, signature)]))));
}

/**
 * Loads a width's code of every table declared, before a process of that
 * width is made.
 *
 * @param {32 | 64} bits
 */
export async function loadGuestCode(bits){
    widths.add(bits);
    await Promise.all(tables.map(table=>table.load(bits)));
}

/**
 * The function two compiled records are, for code compiled in hand.
 *
 * @param {CompiledGuestCode} i386 @param {CompiledGuestCode} [long]
 * @returns {GuestFunction}
 */
export function guestFunctionOf(i386, long){
    const { convention, params, returns, uses, sig } = i386;
    return Object.freeze({ convention, params, returns, uses, sig, wide: long !== undefined,
        at: (/** @type {32 | 64} */ bits)=>(bits === 64 ? long : i386) });
}

/**
 * A function's code as bytes placed at `at`: its `return host()` goes to
 * `trap`, the export's or method's own, and each table of one address that
 * `addresses` names holds the address given.
 *
 * @param {CompiledGuestCode | undefined} compiled
 * @param {number} at @param {number} trap
 * @param {Readonly<Record<string, number>>} [addresses]
 * @returns {Uint8Array<ArrayBuffer>}
 */
export function compiledAt(compiled, at, trap, addresses = {}){
    if (compiled === undefined)
    {
        throw new Error('guest code: a function the build refused at this width is placed');
    }
    const bytes = new Uint8Array(compiled.code);
    const view = new DataView(bytes.buffer);
    const { host } = compiled;
    if (host !== undefined)
    {
        // An address after `mov eax`, else a displacement from the end of the jump.
        view.setUint32(host, bytes[host - 1] === 0xb8
            ? trap >>> 0 : (trap - (at + host + 4)) >>> 0, true);
    }
    for (const [name, address] of Object.entries(addresses))
    {
        const places = compiled.tables?.[name];
        if (places === undefined)
        {
            throw new Error(`guest code: no table ${name} to hold an address`);
        }
        for (const place of [places].flat())
        {
            view.setUint32(place, address >>> 0, true);
        }
    }
    return bytes;
}

/**
 * A function's code placed in pages for guest code, `compiledAt` where it lies.
 *
 * @param {CompiledGuestCode | undefined} compiled
 * @param {number} trap
 * @param {{ allocateCode: (bytes: number, faults?: CompiledGuestCode['faults']) => number,
 *     guest: { setBytes: (address: number, bytes: Uint8Array) => void } }} into
 * @param {Readonly<Record<string, number>>} [addresses]
 * @returns {number} where it lies, or `trap` where there is no room for it
 */
export function placeCompiled(compiled, trap, { allocateCode, guest }, addresses){
    const at = compiled === undefined ? 0
        : allocateCode(compiled.code.length, compiled.faults);
    if (at === 0)
    {
        return trap;
    }
    guest.setBytes(at, compiledAt(compiled, at, trap, addresses));
    return at;
}
