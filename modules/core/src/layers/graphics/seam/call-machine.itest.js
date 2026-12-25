/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The machine the seam's gates run a program's calls on: the real processor, the bridge's
 * method tables in its memory, and each trap answered by the handler registered for it. A
 * 64-bit one makes a call as an x86-64 caller does and reads a trap's arguments by the
 * bridge's own decode (`readLongArguments`).
 */

import assert from 'node:assert/strict';
import { createCorkHost } from '../../cpu/internal/cork-host.js';
import * as cork from '../../../../../cork/src/index.js';
import { argumentPlan, readLongArguments } from '../../bridge/internal/arguments.js';
import { createVtables } from '../../bridge/internal/vtable.js';
import { withPointers } from '../../memory/pointers.fixture.js';
import { testAccount } from '../../cpu/testing.fixture.js';
import { argBytesOf } from '../../../system/signature.js';
import { stagingRun } from './staging.fixture.js';

export const PROGRAM = 0x8000;
export const STACK = 0x300000;
/** One `hlt` per method the bridge registers: where a call reaches the host. */
export const TRAPS = 0x100000;
/** Where the routines the seam and the bridge place go. */
export const CODE = 0x200000;
/** The arena interface blocks, device blocks, rings and count words come out of. */
export const HEAP = 0x400000;
export const HEAP_END = 0x3f00000;

/** The long-mode registers by number, as an instruction names them. */
const LONG_REGISTERS = ['rax', 'rcx', 'rdx', 'rbx', 'rsp', 'rbp', 'rsi', 'rdi',
    'r8', 'r9', 'r10', 'r11', 'r12', 'r13', 'r14', 'r15'];
/** What each register a 64-bit callee keeps for its caller holds at a call, checked after it. */
const KEPT_LONG = Object.freeze({
    rbx: 0x1111111111111111n, rbp: 0x4444444444444444n, rsi: 0x2222222222222222n,
    rdi: 0x3333333333333333n, r12: 0xc2c2c2c2c2c2c2c2n, r13: 0xd3d3d3d3d3d3d3d3n,
    r14: 0xe4e4e4e4e4e4e4e4n, r15: 0xf5f5f5f5f5f5f5f5n,
});
/** What a register that carries no argument holds at a call. */
const NO_ARGUMENT = 0xc5c5c5c5c5c5c5c5n;

/** A quadword's eight bytes, low first. @param {bigint} value @returns {number[]} */
const quad = value=>Array.from({ length: 8 },
    (unused, i)=>Number((BigInt.asUintN(64, value) >> BigInt(8 * i)) & 0xffn));

/** @param {number} value @returns {number[]} */
export const u32 = value=>[
    value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff,
];

/**
 * An argument: a dword, whose slot's upper half the x64 convention leaves as it is; a value
 * as wide as a pointer; or a FLOAT by value, its bits.
 *
 * @typedef {{ value: number, kind: 'dword' | 'pointer' | 'float' }} Argument
 */

/**
 * What a call came back with: EAX, the traps it reached by method name, and the handler that
 * threw, which the bridge would end the process on.
 *
 * @typedef {{ eax: number, traps: string[], threw: string | null }} Returned
 */

/** What a counted heap fills with what it is given back. */
const FREED = 0xdd;

/**
 * A machine's heap as a layer holds it: what is out, and whether anything was written into a
 * block after it was given back, which is never handed out again.
 *
 * @param {(bytes: number) => number} place
 * @param {{ readBytes: (at: number, length: number) => Uint8Array,
 *     writeBytes: (at: number, bytes: Uint8Array) => void }} memory
 */
export function countedHeap(place, { readBytes, writeBytes }){
    /** @type {Map<number, number>} */
    const held = new Map();
    /** @type {Map<number, number>} */
    const freed = new Map();
    return {
        /** @param {number} bytes */
        allocate(bytes){
            const at = place(bytes);
            if (at !== 0)
            {
                held.set(at, bytes);
            }
            return at;
        },
        /** @param {number} at */
        free(at){
            const bytes = held.get(at);
            assert.ok(bytes !== undefined, `0x${at.toString(16)} freed, which nobody holds`);
            held.delete(at);
            freed.set(at, bytes);
            writeBytes(at, new Uint8Array(bytes).fill(FREED));
        },
        /** The bytes out. */
        held: ()=>[...held.values()].reduce((sum, bytes)=>sum + bytes, 0),
        /** The blocks written into after they were given back. */
        writtenFreed: ()=>[...freed].filter(([at, bytes])=>
            readBytes(at, bytes).some(byte=>byte !== FREED))
            .map(([at, bytes])=>`${bytes} bytes at 0x${at.toString(16)}`),
    };
}

/**
 * @param {{ bits?: 32 | 64, space?: any }} [options]  `space`: the run's memory the process
 *     lies in, in a space over it, as a process's does; none has a RAM of its own.
 */
export function callMachine({ bits = 32, space = null } = {}){
    const long = bits === 64;
    /** A pointer's bytes. @type {4 | 8} */
    const word = long ? 8 : 4;
    const host = createCorkHost({ memoryBudget: testAccount(),
        memorySize: 64 * 1024 * 1024, trapPort: 0xb077, entryVector: 0x7000,
        initialStack: STACK, engine: cork,
        // A 64-bit process's space is the smallest that long mode has a frame table for.
        ...space ? { space: long ? 2 ** 33 : 2 ** 31, run: space,
            cork: { sliceMs: Infinity, hashSlots: 1 << 16 } } : { cork: { sliceMs: Infinity } },
        ...long ? { bits: /** @type {64} */ (64) } : {},
    });
    if (space)
    {
        assert.equal(host.back(0, 0x4000000), true, 'the RAM the program uses, backed');
    }
    host.writePhysical(0x7000, new Uint8Array(u32(PROGRAM)));
    /** @param {number} at @param {number} length */
    const readBytes = (at, length)=>host.readPhysical(at >>> 0, length).slice();
    /** @param {number} at @param {Uint8Array} bytes */
    const writeBytes = (at, bytes)=>host.writePhysical(at >>> 0, bytes);
    /** @param {number} at */
    const readU32 = at=>{
        const b = host.readPhysical(at >>> 0, 4);
        return (b[0] | b[1] << 8 | b[2] << 16 | b[3] << 24) >>> 0;
    };
    /** @param {number} at @param {number} value */
    const writeU32 = (at, value)=>writeBytes(at, new Uint8Array(u32(value >>> 0)));
    const memory = withPointers({ run: stagingRun, readBytes, writeBytes, readMemory: readBytes,
        // The RAM itself, as the engine's window hands it: a ring read in place.
        windowMemory: (/** @type {number} */ at, /** @type {number} */ length)=>
            host.readPhysical(at >>> 0, length),
        writeMemory: writeBytes,
        readU32, writeU32 }, word);

    let heap = HEAP;
    let code = CODE;
    /** @param {number} bytes */
    const allocate = bytes=>{
        const align = bytes >= 4096 ? 4096 : 16;
        const at = (heap + align - 1) & -align;
        if (at + bytes > HEAP_END)
        {
            return 0;
        }
        heap = at + bytes;
        return at;
    };
    /** @param {number} bytes */
    const allocateCode = bytes=>{
        const at = (code + 15) & -16;
        code = at + bytes;
        assert.ok(code < HEAP, 'the routines fit below the arena');
        return at;
    };

    /** @type {Map<number, { name: string, fn: any }>} */
    const handlers = new Map();
    let nextTrap = TRAPS;
    const vtables = createVtables({
        memory,
        heap: { allocate, allocateCode },
        long: ()=>long,
        register: (name, fn)=>{
            const at = nextTrap++;
            host.writePhysical(at, new Uint8Array([0xf4]));
            handlers.set(at, { name, fn });
            return at;
        },
    });

    /** The registers as a trap's stub leaves them: RDX kept in R11. */
    const atTrap = {
        readRegHalf: (/** @type {string} */ name, /** @type {boolean} */ high)=>
            host.readRegHalf(name === 'r11' ? 'rdx' : name, high),
        readXmm: (/** @type {number} */ index)=>host.readXmm(index),
    };
    /** @param {any} fn @param {number} rsp @param {Argument[]} given */
    const longArguments = (fn, rsp, given)=>{
        const count = argBytesOf(fn) >>> 2;
        // Passed in one file of registers and read from the other, both arms would read alike.
        assert.deepEqual(Object.keys(fn.floats ?? {}).map(Number),
            given.flatMap(({ kind }, i)=>(kind === 'float' ? [i + 1] : [])),
            'a FLOAT is passed where the method declares one');
        const args = /** @type {any} */ (new Array(count).fill(0));
        args.high = new Array(count).fill(0);
        readLongArguments(argumentPlan(count, fn), atTrap, memory, rsp, args, args.high);
        return args;
    };

    /** The i386 program of a call, pushed right to left. @param {number[]} values @param {number} slot */
    const program = ([self, ...values], slot)=>[
        ...values.reverse().flatMap(value=>[0x68, ...u32(value)]),
        0x68, ...u32(self), //                           push this
        0xb8, ...u32(self), //                           mov eax, this
        0x8b, 0x00, //                                   mov eax, [eax]
        0xff, 0x90, ...u32(slot * 4), //                 call [eax + slot*4]
        0xf4,
    ];

    /**
     * The x86-64 one: the first four arguments in RCX, RDX, R8 and R9, a float among them in
     * its XMM register alone, the rest past 32 bytes of home space, RSP 8 past a multiple of 16
     * at the entry, and every register the callee keeps with a value of its own.
     *
     * @param {Argument[]} given  `this` first @param {number} slot
     */
    const longProgram = (given, slot)=>{
        const quads = given.map(({ value, kind }, i)=>(kind !== 'pointer' && value !== 0
            ? BigInt(value) | BigInt(Math.imul(0x9e3779b9, i) >>> 0) << 32n : BigInt(value)));
        const stacked = quads.slice(4);
        const frame = (32 + 8 * stacked.length + 15) & -16;
        /** @type {number[]} */
        const bytes = [0x48, 0x81, 0xec, ...u32(frame)]; //              sub rsp, frame
        stacked.forEach((value, k)=>{
            bytes.push(0x48, 0xb8, ...quad(value)); //                     mov rax, imm64
            bytes.push(0x48, 0x89, 0x84, 0x24, ...u32(32 + 8 * k)); //     mov [rsp+d], rax
        });
        given.slice(0, 4).forEach(({ kind }, i)=>{
            if (kind === 'float')
            {
                bytes.push(0x48, 0xb8, ...quad(quads[i])); //              mov rax, imm64
                bytes.push(0x66, 0x48, 0x0f, 0x6e, 0xc0 | i << 3); //      movq xmm(i), rax
            }
        });
        // mov rcx, rdx, r8, r9: imm64
        [[0x48, 0xb9], [0x48, 0xba], [0x49, 0xb8], [0x49, 0xb9]].forEach(([rex, op], i)=>{
            bytes.push(rex, op, ...quad(i >= quads.length || given[i].kind === 'float'
                ? NO_ARGUMENT : quads[i]));
        });
        for (const [register, value] of Object.entries(KEPT_LONG))
        {
            const index = LONG_REGISTERS.indexOf(register);
            bytes.push(0x48 | index >> 3, 0xb8 + (index & 7), ...quad(value));
        }
        bytes.push(0x48, 0xb8, ...quad(quads[0])); //                      mov rax, this
        bytes.push(0x48, 0x8b, 0x00); //                                   mov rax, [rax]
        bytes.push(0xff, 0x90, ...u32(slot * 8)); //                       call [rax + slot*8]
        bytes.push(0x48, 0x81, 0xc4, ...u32(frame)); //                    add rsp, frame
        bytes.push(0xf4);
        return bytes;
    };

    /** The width's own of what the loop below does. */
    const cpu = long ? {
        start(){
            host.writeReg64('rip', BigInt(PROGRAM));
            host.writeReg64('rsp', BigInt(STACK));
        },
        ip: ()=>Number(host.readReg64('rip')),
        sp: ()=>Number(host.readReg64('rsp')),
        /** @param {any} fn @param {number} sp @param {Argument[]} given */
        args(fn, sp, given){
            assert.equal(sp % 16, 8, 'a trap is reached with RSP as at a call');
            return longArguments(fn, sp, given);
        },
        /** @param {any} fn @param {number} sp @param {number} answer */
        back(fn, sp, answer){
            host.writeReg64('rax', BigInt.asUintN(64, BigInt(answer | 0)));
            host.writeReg64('rsp', BigInt(sp + 8));
            host.writeReg64('rip', BigInt(readU32(sp)));
        },
        eax: ()=>Number(host.readReg64('rax') & 0xffffffffn),
    } : {
        start(){
            host.writeReg32('eip', PROGRAM);
            host.writeReg32('esp', STACK);
        },
        ip: ()=>host.readReg32('eip'),
        sp: ()=>host.readReg32('esp'),
        args: (/** @type {any} */ fn, /** @type {number} */ sp)=>Array.from(
            { length: argBytesOf(fn) >>> 2 }, (unused, i)=>readU32(sp + 4 + 4 * i)),
        /** @param {any} fn @param {number} sp @param {number} answer */
        back(fn, sp, answer){
            host.writeReg32('eax', answer >>> 0);
            host.writeReg32('esp', sp + 4 + argBytesOf(fn));
            host.writeReg32('eip', readU32(sp));
        },
        eax: ()=>host.readReg32('eax'),
    };

    /**
     * One call through the table of the object at `self`, from a fresh stack until it returns.
     *
     * @param {string} label @param {number} self @param {number} slot @param {Argument[]} given
     * @returns {Returned}
     */
    const call = (label, self, slot, given)=>{
        const bytes = long ? longProgram([{ value: self, kind: 'pointer' }, ...given], slot)
            : program([self, ...given.map(({ value })=>value)], slot);
        const end = PROGRAM + bytes.length;
        host.writePhysical(PROGRAM, new Uint8Array(bytes));
        cpu.start();
        /** @type {string[]} */
        const traps = [];
        for (let slices = 0; ; slices++)
        {
            assert.ok(slices < 1000, `${label} returns`);
            host.runSlice(1 << 16);
            const ip = cpu.ip();
            if (!host.halted())
            {
                continue;
            }
            if (ip === end)
            {
                break;
            }
            const entry = handlers.get(ip - 1);
            assert.ok(entry, `${label} stopped at 0x${ip.toString(16)}, no trap`);
            const sp = cpu.sp();
            const args = cpu.args(entry.fn, sp, given);
            /** @type {any} */
            let answer;
            try
            {
                answer = entry.fn.handler(args);
            }
            catch (e){
                return { eax: 0xffffffff, traps: [...traps, entry.name],
                    threw: `${entry.name} threw: ${/** @type {Error} */ (e).message}` };
            }
            assert.ok(typeof answer?.then !== 'function', `${entry.name} answers at once`);
            traps.push(entry.name.replace(/^.*::/, ''));
            cpu.back(entry.fn, sp, answer ?? 0);
        }
        assert.equal(cpu.sp(), STACK, `${label} left the stack as it was`);
        for (const [register, value] of long ? Object.entries(KEPT_LONG) : [])
        {
            assert.equal(host.readReg64(register), value, `${label} kept ${register}`);
        }
        return { eax: cpu.eax(), traps, threw: null };
    };

    return { host, memory, vtables, word, readBytes, writeBytes, readU32, writeU32, allocate,
        allocateCode, call,
        /** Whether an address is a trap: a method in the host. @param {number} at */
        isTrap: at=>handlers.has(at) };
}
