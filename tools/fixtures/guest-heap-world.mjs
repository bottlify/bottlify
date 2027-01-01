/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The guest's heap routines on cork's test machine, over the same memory the host's half reads and
 * writes: each call either answered in the guest or handed to its trap, a stub here that marks
 * the hand-over, after which a test answers it as the host would.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../../modules/core/scripts/guest-code/loaded.mjs';
import { createTestMachine } from '../../modules/cork/src/testing/machine.js';
import { ALIGNMENT_64, createHeapAllocator } from '../../modules/core/src/layers/win32/kernel32/heap.js';
import {
    beforeLong, callocCode, createGuestHeap, freeCode, heapAllocCode, heapFreeCode,
    heapReAllocCode, heapSizeCode, mallocCode, msizeCode, reallocCode,
} from '../../modules/core/src/layers/win32/kernel32/guest-heap.js';
import {
    beforeLong as longAfter, callocLongCode, freeLongCode, heapAllocLongCode, heapFreeLongCode,
    heapReAllocLongCode, heapSizeLongCode, mallocLongCode, msizeLongCode, reallocLongCode,
} from '../../modules/core/src/layers/win32/kernel32/guest-heap-long.js';
import {
    ENTRY_64, KEPT_64, argumentOf, longMachine,
} from '../../modules/core/scripts/guest-code/long.mjs';

export const ARENA = { base: 0x100000, size: 0x300000 };
const CODE = 0x10000;
const HALT = 0xf000;
const STACK = 0x8000;
/** Where a trap stub marks that its routine handed the call over. */
const HANDED = 0xe000;
export const HEAP_ZERO_MEMORY = 0x8;
export const HEAP_REALLOC_IN_PLACE_ONLY = 0x10;

/** @param {number} value */
const u32 = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff];

/** Where the 64-bit trap stub keeps RCX, RDX, R8 and R9 as it found them. */
const ARGS = 0xe100;

/**
 * What each routine's arguments are at 64 bits: a DWORD's upper half is
 * undefined, and the call gives it a pattern; a pointer's and a size's are
 * the value's own.
 *
 * @type {Record<string, ('word' | 'dword')[]>}
 */
const KINDS = {
    HeapAlloc: ['word', 'dword', 'word'],
    HeapFree: ['word', 'dword', 'word'],
    HeapSize: ['word', 'dword', 'word'],
    HeapReAlloc: ['word', 'dword', 'word', 'word'],
    malloc: ['word'],
    calloc: ['word', 'word'],
    free: ['word'],
    realloc: ['word', 'word'],
    _msize: ['word'],
};

/**
 * The guest memory the host's half is handed, over a machine's RAM.
 *
 * @param {() => Uint8Array} ram @param {() => DataView} view
 */
export function heapMemory(ram, view){
    return {
        readU16: (/** @type {number} */ at)=>view().getUint16(at, true),
        readU32: (/** @type {number} */ at)=>view().getUint32(at, true),
        writeU16: (/** @type {number} */ at, /** @type {number} */ value)=>{
            view().setUint16(at, value, true);
        },
        writeU32: (/** @type {number} */ at, /** @type {number} */ value)=>{
            view().setUint32(at, value >>> 0, true);
        },
        readBytes: (/** @type {number} */ at, /** @type {number} */ length)=>
            ram().slice(at, at + length),
        writeBytes: (/** @type {number} */ at, /** @type {Uint8Array} */ bytes)=>{
            ram().set(bytes, at);
        },
        copyBytes: (/** @type {number} */ to, /** @type {number} */ from,
            /** @type {number} */ length)=>void ram().copyWithin(to, from, from + length),
        /** @param {number} at @param {number} value @param {number} length */
        fillBytes(at, value, length){
            ram().fill(value, at, at + length);
        },
    };
}

/**
 * The guest heap over a machine's memory, with the heaps the tests use.
 *
 * @param {ReturnType<typeof heapMemory>} memory
 * @param {number} [alignment]  16 for a 64-bit process's
 */
export function heapsOver(memory, alignment){
    const backend = createHeapAllocator({ ...ARENA, alignment });
    const guest = createGuestHeap({ allocator: backend, arena: ARENA, memory, alignment });
    const heap = guest.createHeap();
    const other = guest.createHeap();
    const placement = /** @type {import('../../modules/core/src/layers/win32/kernel32/guest-heap.js').Placement} */ (guest.placement());
    return { backend, guest, heap, other, placement, allocator: guest.wrap() };
}

/**
 * A machine with the guest heap over its memory, every routine placed, and a
 * call that says which side answered.
 */
export function world(){
    const m = createTestMachine({ ramSize: 4 << 20 });
    const ram = ()=>new Uint8Array(m.memory.buffer, m.layout.ramBase, 4 << 20);
    const view = ()=>new DataView(m.memory.buffer, m.layout.ramBase, 4 << 20);
    const memory = heapMemory(ram, view);
    const { backend, guest, heap, other, placement, allocator } = heapsOver(memory);
    m.write(HALT, [0xf4]);
    /** @type {Record<string, number>} */
    const at = {};
    let next = CODE;
    /**
     * @param {string} name @param {number} pop
     * @param {(p: import('../../modules/core/src/layers/win32/kernel32/guest-heap.js').Placement, at: number, trap: number)
     *     => Uint8Array} make
     */
    const place = (name, pop, make)=>{
        // The trap: mark the hand-over, answer 0, and return as the routine would.
        const trap = next;
        m.write(trap, [0xc7, 0x05, ...u32(HANDED), ...u32(1), 0x31, 0xc0,
            ...pop === 0 ? [0xc3] : [0xc2, pop, 0]]);
        const code = make(placement, trap + 0x20, trap);
        m.write(trap + 0x20, code);
        at[name] = trap + 0x20;
        next = (trap + 0x20 + code.length + 0xff) & ~0xff;
    };
    place('HeapAlloc', 12, beforeLong(heapAllocCode, 'longAlloc'));
    place('HeapFree', 12, beforeLong(heapFreeCode, 'longFree'));
    place('HeapSize', 12, beforeLong(heapSizeCode, 'longSize'));
    place('HeapReAlloc', 16, beforeLong(heapReAllocCode, 'longReAlloc'));
    place('malloc', 0, beforeLong((p, where, trap)=>mallocCode(p, where, trap, heap), 'longMalloc',
        heap));
    place('calloc', 0, beforeLong((p, where, trap)=>callocCode(p, where, trap, heap), 'longCalloc',
        heap));
    place('free', 0, beforeLong(freeCode, 'longFreeOfC'));
    place('realloc', 0, beforeLong(reallocCode, 'longRealloc', heap));
    place('_msize', 0, beforeLong(msizeCode, 'longMsize'));
    /**
     * @param {string} name @param {number[]} args
     * @returns {{ eax: number, handed: boolean }}
     */
    const call = (name, args)=>{
        m.writeU32(HANDED, 0);
        m.writeU32(STACK, HALT);
        args.forEach((value, i)=>m.writeU32(STACK + 4 + i * 4, value));
        m.setReg('esp', STACK);
        for (const register of ['ebx', 'esi', 'edi', 'ebp'])
        {
            m.setReg(register, 0x5a5a0000 + register.charCodeAt(1));
        }
        const exit = m.runProgram(at[name]);
        assert.equal(exit.kind, 3, `${name} ran to its return: ${JSON.stringify(exit)}`);
        for (const register of ['ebx', 'esi', 'edi', 'ebp'])
        {
            assert.equal(m.reg(register), 0x5a5a0000 + register.charCodeAt(1),
                `${name} kept ${register}`);
        }
        return { eax: m.reg('eax'), handed: m.readU32(HANDED) === 1 };
    };
    return { m, memory, ram, guest, heap, other, allocator, backend, call };
}

/**
 * The same over cork's long-mode machine: the x86-64 routines, each placed
 * after a trap stub that marks the hand-over and keeps RCX, RDX, R8 and R9,
 * and a call made as the x64 convention makes one, every register a pattern.
 * A hand-over is held to the arguments the call was made with; a routine's
 * answer to its upper half being zero; and every call to the registers the
 * convention says a callee keeps.
 */
export function world64(){
    const m = longMachine();
    const ram = ()=>m.bytes().subarray(0, 4 << 20);
    const view = ()=>new DataView(m.bytes().buffer, 0, 4 << 20);
    const memory = heapMemory(ram, view);
    const { backend, guest, heap, other, placement, allocator } = heapsOver(memory, ALIGNMENT_64);
    m.write(HALT, [0xf4]);
    /** @type {Record<string, number>} */
    const at = {};
    let next = CODE;
    /**
     * @param {string} name
     * @param {(p: import('../../modules/core/src/layers/win32/kernel32/guest-heap.js').Placement, heap: number)
     *     => import('../../modules/core/src/layers/win32/kernel32/guest-heap-long.js').LongRoutine} make
     */
    const place = (name, make)=>{
        const trap = next;
        m.write(trap, [
            0xc7, 0x04, 0x25, ...u32(HANDED), ...u32(1),     // mov dword [HANDED], 1
            0x48, 0x89, 0x0c, 0x25, ...u32(ARGS),            // mov [ARGS], rcx
            0x48, 0x89, 0x14, 0x25, ...u32(ARGS + 8),        // mov [ARGS + 8], rdx
            0x4c, 0x89, 0x04, 0x25, ...u32(ARGS + 16),       // mov [ARGS + 16], r8
            0x4c, 0x89, 0x0c, 0x25, ...u32(ARGS + 24),       // mov [ARGS + 24], r9
            0x31, 0xc0, 0xc3,                                // xor eax, eax; ret
        ]);
        const { code, jump } = make(placement, heap);
        const where = trap + 0x40;
        const bytes = code.slice();
        new DataView(bytes.buffer).setInt32(jump, trap - (where + jump + 4), true);
        m.write(where, bytes);
        at[name] = where;
        next = (where + bytes.length + 0xff) & ~0xff;
    };
    place('HeapAlloc', longAfter(heapAllocLongCode, 'longAlloc'));
    place('HeapFree', longAfter(heapFreeLongCode, 'longFree'));
    place('HeapSize', longAfter(heapSizeLongCode, 'longSize'));
    place('HeapReAlloc', longAfter(heapReAllocLongCode, 'longReAlloc'));
    place('malloc', longAfter(mallocLongCode, 'longMalloc'));
    place('calloc', longAfter(callocLongCode, 'longCalloc'));
    place('free', longAfter(freeLongCode, 'longFreeOfC'));
    place('realloc', longAfter(reallocLongCode, 'longRealloc'));
    place('_msize', longAfter(msizeLongCode, 'longMsize'));
    const ARGUMENTS = ['rcx', 'rdx', 'r8', 'r9'];
    /**
     * @param {string} name @param {(number | bigint)[]} args  A bigint is passed whole.
     * @returns {{ eax: number, handed: boolean }}
     */
    const call = (name, args)=>{
        view().setUint32(HANDED, 0, true);
        const given = args.map((value, i)=>(typeof value === 'bigint' ? value
            : KINDS[name][i] === 'dword' ? argumentOf(value, i) : BigInt(value >>> 0)));
        /** @type {Record<string, bigint>} */
        const registers = { ...ENTRY_64, rcx: 0xc5c5c5c5c5c5c5c5n, rdx: 0xd5d5d5d5d5d5d5d5n,
            r8: 0x8888888888888888n, r9: 0x9999999999999999n, rsp: BigInt(STACK) };
        given.forEach((value, i)=>{
            registers[ARGUMENTS[i]] = value;
        });
        view().setBigUint64(STACK, BigInt(HALT), true);
        ram().fill(0xcd, STACK + 8, STACK + 40);
        const { halted } = m.call(at[name], registers);
        assert.ok(halted && m.rip() === HALT + 1, `${name} ran to its return`);
        assert.equal(m.reg('rsp'), BigInt(STACK + 8), `${name} took its frame down`);
        for (const register of KEPT_64)
        {
            assert.equal(m.reg(register), registers[register], `${name} kept ${register}`);
        }
        const handed = view().getUint32(HANDED, true) === 1;
        const rax = m.reg('rax');
        if (handed)
        {
            given.forEach((value, i)=>assert.equal(view().getBigUint64(ARGS + i * 8, true), value,
                `${name} handed over ${ARGUMENTS[i]} as it came`));
        }
        else if (name !== 'free')
        {
            assert.equal(rax >> 32n, 0n, `${name}'s answer is whole in RAX`);
        }
        // free answers nothing: its RAX is no answer.
        return { eax: name === 'free' ? 0 : Number(rax & 0xffffffffn), handed };
    };
    return { m, memory, ram, guest, heap, other, allocator, backend, call };
}

/**
 * A test on both machines: the i386 routines, then their x86-64.
 *
 * @param {string} name
 * @param {(w: ReturnType<typeof world>, width: 4 | 8) => void} body
 */
export function both(name, body){
    test(name, ()=>body(world(), 4));
    test(`${name} (x86-64)`, ()=>body(/** @type {any} */ (world64()), 8));
}
