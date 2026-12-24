/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A CONTEXT record's groups by offset at either width, and the calling thread's own context:
 * read as it stands in its call, and gone on from. SetThreadContext and NtSetContextThread of
 * the caller and NtContinue are one act - the groups the record names become the thread's, the
 * others stay, and it goes on: from the record's instruction and stack with the control group,
 * from its call's return without it. They differ in the answer alone.
 *
 * A thread in a call stands in the call's own code with its caller's return address on the
 * stack, as Windows shows it: a record read there and put back returns from the call that put it.
 */

import { guestFields } from '../../../system/port.js';
import { wholeAddress } from '../common/pointers.js';
import { debugGroupOf, setDebugRegisters, writeDebugGroup } from './debug-registers.js';
import { restoreFloatGroups } from './fpu-context.js';
import { SELECTORS, eflagsOf } from './seh.js';

/** The 32-bit CONTEXT: its groups' flags, its registers' offsets and its size (winnt.h). */
export const CONTEXT_CONTROL = 0x10001;
export const CONTEXT_INTEGER = 0x10002;
export const CONTEXT_SEGMENTS = 0x10004;
export const CONTEXT_BYTES = 0x2cc;
const CONTEXT_INTEGERS = /** @type {const} */ ([['edi', 0x9c], ['esi', 0xa0], ['ebx', 0xa4],
    ['edx', 0xa8], ['ecx', 0xac], ['eax', 0xb0]]);
const CONTEXT_CONTROLS = /** @type {const} */ ([['ebp', 0xb4], ['eip', 0xb8], ['eflags', 0xc0],
    ['esp', 0xc4]]);

/**
 * The 64-bit CONTEXT (CONTEXT_AMD64): its flags, MXCSR, the segments from CS, the flags word,
 * the sixteen general registers from RAX in the encoding's order, RIP, and FXSAVE's image, the
 * XMM registers in it. Control is RSP, RIP, the flags, CS and SS; integer the other fifteen.
 */
export const CONTEXT64 = Object.freeze({ FLAGS: 0x30, MXCSR: 0x34, CS: 0x38, DS: 0x3a, ES: 0x3c,
    FS: 0x3e, GS: 0x40, SS: 0x42, EFLAGS: 0x44, RAX: 0x78, RIP: 0xf8, SAVED: 0x100,
    XMM0: 0x1a0, SIZE: 0x4d0 });
const CONTEXT64_CONTROL = 0x100001;
const CONTEXT64_INTEGER = 0x100002;
const CONTEXT64_SEGMENTS = 0x100004;
const CONTEXT64_FLOATING_POINT = 0x100008;
/** FXSAVE's image in the record, and the x87's part of it, before the XMM registers. */
const SAVED_BYTES = CONTEXT64.XMM0 - CONTEXT64.SAVED;
const EXTENDED_BYTES = 512;
/** RSP's index among the sixteen general registers. */
export const RSP_INDEX = 4;
/** What code of a 64-bit program reads its segment registers as (cork's `SELECTORS`). */
const SELECTORS64 = Object.freeze({ CODE: 0x08, DATA: 0x10, FS: 0x18 });

/**
 * A 64-bit thread's registers, as a record's groups are written from them.
 *
 * @typedef {Object} LongRegisters
 * @property {(index: number) => bigint} gpr
 * @property {number} rip @property {number} eflags
 * @property {Uint8Array} xmm  the sixteen, 256 bytes
 * @property {number} mxcsr
 * @property {Uint8Array | null} extended  FXSAVE's image, for the x87's part
 */

/**
 * Writes the groups a 64-bit record's flags name, the debug registers among them, and nothing
 * else.
 *
 * @param {import('../common/guest.js').Guest} guest @param {number} at
 * @param {LongRegisters} registers @param {any} thread
 */
export function writeLongGroups(guest, at, registers, thread){
    const flags = guest.u32(at + CONTEXT64.FLAGS);
    /** @param {number} group */
    const named = group=>(flags & group) === group;
    writeDebugGroup(thread, guest, at, flags);
    if (named(CONTEXT64_SEGMENTS))
    {
        guest.set16(at + CONTEXT64.DS, SELECTORS64.DATA);
        guest.set16(at + CONTEXT64.ES, SELECTORS64.DATA);
        guest.set16(at + CONTEXT64.FS, SELECTORS64.FS);
        guest.set16(at + CONTEXT64.GS, SELECTORS64.DATA);
    }
    if (named(CONTEXT64_INTEGER))
    {
        for (let index = 0; index < 16; index++)
        {
            if (index !== RSP_INDEX)
            {
                guest.set64(at + CONTEXT64.RAX + index * 8, registers.gpr(index));
            }
        }
    }
    if (named(CONTEXT64_CONTROL))
    {
        guest.set64(at + CONTEXT64.RAX + RSP_INDEX * 8, registers.gpr(RSP_INDEX));
        guest.set64(at + CONTEXT64.RIP, registers.rip);
        guest.set32(at + CONTEXT64.EFLAGS, registers.eflags);
        guest.set16(at + CONTEXT64.CS, SELECTORS64.CODE);
        guest.set16(at + CONTEXT64.SS, SELECTORS64.DATA);
    }
    if (named(CONTEXT64_FLOATING_POINT))
    {
        if (registers.extended)
        {
            guest.setBytes(at + CONTEXT64.SAVED, registers.extended.subarray(0, SAVED_BYTES));
        }
        guest.setBytes(at + CONTEXT64.XMM0, registers.xmm);
        guest.set32(at + CONTEXT64.MXCSR, registers.mxcsr);
        guest.set32(at + CONTEXT64.SAVED + 0x18, registers.mxcsr);
    }
}

/**
 * The registers of a 64-bit thread that goes on with a record's groups, the rest its own; `rip`
 * and `eflags` only where the record names the control group. The x87's part goes into `context`,
 * a stopped thread's, or into the running thread with null.
 *
 * @param {import('../common/guest.js').Guest} guest @param {number} at
 * @param {{ gpr: (index: number) => bigint, xmm: () => Uint8Array, mxcsr: () => number }} own
 *     `xmm`: bytes the answer may keep
 * @param {import('./fpu-context.js').FloatState | null | undefined} float @param {any} context
 */
export function longGroupsOver(guest, at, own, float, context){
    const view = guestFields(guest, at, CONTEXT64.SIZE);
    const flags = view.getUint32(CONTEXT64.FLAGS, true);
    const control = (flags & CONTEXT64_CONTROL) === CONTEXT64_CONTROL;
    const integer = (flags & CONTEXT64_INTEGER) === CONTEXT64_INTEGER;
    const floating = (flags & CONTEXT64_FLOATING_POINT) === CONTEXT64_FLOATING_POINT;
    const gpr = Array.from({ length: 16 }, (_, index)=>
        (index === RSP_INDEX ? control : integer)
            ? view.getBigUint64(CONTEXT64.RAX + index * 8, true) : own.gpr(index));
    const xmm = own.xmm();
    if (floating)
    {
        guest.snapshot(at + CONTEXT64.XMM0, 256, xmm);
        float?.restore(context, { extended: guest.snapshot(at + CONTEXT64.SAVED, EXTENDED_BYTES) });
    }
    return {
        integer,
        long: { gpr, xmm, mxcsr: floating ? view.getUint32(CONTEXT64.MXCSR, true) : own.mxcsr() },
        ...control ? { rip: Number(view.getBigUint64(CONTEXT64.RIP, true)),
            eflags: view.getUint32(CONTEXT64.EFLAGS, true) } : {},
    };
}

/**
 * The registers a 32-bit record's integer and control groups name, by name.
 *
 * @param {import('../common/guest.js').Guest} guest @param {number} at
 * @returns {Record<string, number>}
 */
export function namedRegisters(guest, at){
    const view = guestFields(guest, at, CONTEXT_BYTES);
    const flags = view.getUint32(0, true);
    /** @type {Record<string, number>} */
    const values = {};
    for (const [group, fields] of /** @type {const} */ ([
        [CONTEXT_INTEGER, CONTEXT_INTEGERS], [CONTEXT_CONTROL, CONTEXT_CONTROLS]]))
    {
        for (const [name, offset] of (flags & group) === group ? fields : [])
        {
            values[name] = view.getUint32(offset, true);
        }
    }
    return values;
}

/**
 * Writes the integer, control and segment groups a 32-bit record's flags name.
 *
 * @param {import('../common/guest.js').Guest} guest @param {number} at
 * @param {Record<string, number>} registers
 */
export function writeNamedRegisters(guest, at, registers){
    const flags = guest.u32(at);
    if ((flags & CONTEXT_SEGMENTS) === CONTEXT_SEGMENTS)
    {
        guest.set32s(at + 0x8c, [SELECTORS.GS, SELECTORS.FS, SELECTORS.DATA, SELECTORS.DATA]);
    }
    for (const [group, fields] of /** @type {const} */ ([
        [CONTEXT_INTEGER, CONTEXT_INTEGERS], [CONTEXT_CONTROL, CONTEXT_CONTROLS]]))
    {
        for (const [name, offset] of (flags & group) === group ? fields : [])
        {
            guest.set32(at + offset, registers[name] ?? (name === 'eflags' ? 0x202 : 0));
        }
    }
    if ((flags & CONTEXT_CONTROL) === CONTEXT_CONTROL)
    {
        guest.set32(at + 0xbc, SELECTORS.CODE);
        guest.set32(at + 0xc8, SELECTORS.DATA);
    }
}

/**
 * @typedef {Object} OwnContextHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {number} [pointerSize]
 * @property {() => any} currentThread
 * @property {() => Record<string, number>} [registers]  a 32-bit thread's, by name
 * @property {() => { gpr: bigint[], xmm: Uint8Array, mxcsr: number, eflags: number, rip: number }}
 *     [longRegisters]  a 64-bit thread's whole, and where it stands
 * @property {import('./fpu-context.js').FloatState | null} [float]
 * @property {(registers: any, options: { below: number }) => any} [continueAt]  the answer that
 *     sends the calling thread on with registers of its own, the calls below `below` abandoned
 * @property {(api: string, detail: string) => void} [divergence]
 */

/** @param {OwnContextHost} host */
export function createOwnContext(host){
    const { guest } = host;
    const wide = host.pointerSize === 8;

    /** @param {number} at @param {number | undefined} answer */
    const longRecord = (at, answer)=>{
        const own = /** @type {NonNullable<OwnContextHost['longRegisters']>} */ (
            host.longRegisters)();
        const { long, rip = own.rip, eflags = own.eflags } = longGroupsOver(guest, at, {
            gpr: index=>own.gpr[index], xmm: ()=>own.xmm.slice(0, 256), mxcsr: ()=>own.mxcsr,
        }, host.float, null);
        if (answer !== undefined)
        {
            long.gpr[0] = BigInt(answer >>> 0);
        }
        return { eip: wholeAddress(rip), esp: Number(long.gpr[RSP_INDEX]),
            eflags: eflagsOf(eflags), long };
    };

    /** @param {number} at @param {number | undefined} answer @param {string} api */
    const shortRecord = (at, answer, api)=>{
        const own = /** @type {NonNullable<OwnContextHost['registers']>} */ (host.registers)();
        /** @type {Record<string, any>} */
        const registers = { ...own, ...namedRegisters(guest, at) };
        if (!restoreFloatGroups(guest, at, guest.u32(at), host.float, null))
        {
            host.divergence?.(api, 'the floating-point registers of a context are not put back');
        }
        return { ...registers, eflags: eflagsOf(registers.eflags ?? 0x202),
            ...answer === undefined ? {} : { eax: answer >>> 0 } };
    };

    return {
        /** Whether the caller can be sent on at all. */
        able: ()=>host.continueAt !== undefined,

        /**
         * The calling 64-bit thread's groups, as they stand in its call.
         * @param {number} at
         */
        writeLong(at){
            const own = /** @type {NonNullable<OwnContextHost['longRegisters']>} */ (
                host.longRegisters)();
            writeLongGroups(guest, at, { ...own, gpr: index=>own.gpr[index],
                xmm: own.xmm.subarray(0, 256),
                extended: host.float?.images()?.extended ?? null }, host.currentThread());
        },

        /**
         * The calling thread goes on with the record's groups.
         *
         * @param {number} at @param {string} api  the call that asks
         * @param {number} [answer]  what the call leaves in the answer's register; the
         *     record's own, or what is there, where it is left out
         */
        goOn(at, api, answer){
            const debug = debugGroupOf(guest, at);
            if (debug !== null)
            {
                setDebugRegisters(host.currentThread(), debug, host.divergence, api);
            }
            /** @type {Record<string, any>} */
            const registers = wide ? longRecord(at, answer) : shortRecord(at, answer, api);
            // The bridge takes where a call goes on from a promise's answer.
            return Promise.resolve(/** @type {NonNullable<OwnContextHost['continueAt']>} */ (
                host.continueAt)(registers, { below: registers.esp }));
        },
    };
}
