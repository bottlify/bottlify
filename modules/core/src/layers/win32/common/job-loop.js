/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The loops of the threads the engine makes for a program's routines: the thread pool's, a
 * wave device's notices, multimedia timers. Each is a few guest instructions that ask the
 * host for the next routine, call it and ask again, so that a routine is an ordinary call
 * from an ordinary thread. A loop is written once, in steps a process's width gives.
 *
 * The guest-code compiler has no such loop: it follows ESP itself, and in an i386 process a
 * routine takes off as many arguments as it has, or none.
 */

import { imm32 } from '../../../system/x86.js';
import { struct } from '../../../system/layout.js';
import { assemble } from '../msvcrt/guest-code.js';

/** What the asking trap answers when the record holds a routine to call. */
export const RUN = 0x10000;
/** What the loop tells the trap when a routine returned, and the first time it asks. */
export const RAN = 0x20000;
/** What the trap answers when the thread is done. Anything else, a wake, asks again. */
export const ENDED = 0x40000;

/** @typedef {4 | 8} Width  a pointer's bytes in the process */

/** By how many arguments it has room for. @type {Map<number, ReturnType<typeof struct>>} */
const records = new Map();
/**
 * The record a routine is handed through, on the thread's own stack: its address, then
 * `count` arguments, a pointer's width each.
 * @param {number} count
 */
const recordOf = count=>{
    const made = records.get(count) ?? struct([['entry', 'ptr'], ['args', 'ptr', count]]);
    records.set(count, made);
    return made;
};

/**
 * The next routine written where the loop reads it, the arguments it has none for zero.
 *
 * @param {import('./guest.js').Guest} guest @param {number} at  the record
 * @param {number} count  the arguments the loop passes
 * @param {number} entry
 * @param {readonly (number | bigint)[]} args  a bigint a quadword as it is, in a 64-bit
 *     process: a LONGLONG, or a double's bits, which the loop passes in XMM0 to XMM3 too
 */
export function writeJob(guest, at, count, entry, args){
    const record = recordOf(count).at(guest.pointerSize);
    guest.setPtr(at + record.entry, entry);
    for (let i = 0; i < count; i++)
    {
        const value = args[i] ?? 0;
        const place = at + record.args + i * guest.pointerSize;
        if (typeof value === 'bigint')
        {
            guest.set64(place, value);
        }
        else
        {
            guest.setPtr(place, value);
        }
    }
}

/** @param {number} trap  mov eax, trap; call eax */
const callTrap = trap=>[0xb8, ...imm32(trap), 0xff, 0xd0];
/** @param {number} count */
const range = count=>Array.from({ length: count }, (_, i)=>i);

/**
 * i386: the record at ESP; EBX the stack a routine is called from, which it keeps, as
 * routines differ in how many arguments they take and who removes them.
 */
const I386 = Object.freeze({
    /** @param {number} count */
    job: count=>{
        const size = recordOf(count).sizeOf(4);
        return {
            enter: [0x83, 0xec, size, //                         sub esp, the record
                0x31, 0xd2], //                                  xor edx, edx
            ask: (/** @type {number} */ trap)=>[
                0x8d, 0x0c, 0x24, //                             lea ecx, [esp]
                0x52, 0x50, 0x51, ...callTrap(trap)], //         push edx; push eax; push ecx
            run: [
                0x89, 0xe3, //                                   mov ebx, esp
                ...range(count).reverse()
                    .flatMap(i=>[0xff, 0x73, 4 + 4 * i]), //     push [ebx+n], the last first
                0xff, 0x13, 0x89, 0xdc, //                       call [ebx]; mov esp, ebx
                0x89, 0xc2], //                                  mov edx, eax
            leave: [0x83, 0xc4, size, 0xc2, 0x04, 0x00], //      add esp, the record; ret 4
        };
    },
    parameter: {
        enter: [0x8b, 0x5c, 0x24, 0x04], //                      mov ebx, [esp+4]
        ask: (/** @type {number} */ trap)=>[
            0x50, 0x53, ...callTrap(trap)], //                   push eax; push ebx
        wait: (/** @type {number} */ trap)=>[
            0x53, ...callTrap(trap)], //                         push ebx
        leave: [0xc2, 0x04, 0x00], //                            ret 4
    },
});

/** ModRM bytes of `mov rcx, rdx, r8, r9, [rsp+n]`, each with its REX. */
const LOADS = [[0x48, 0x4c], [0x48, 0x54], [0x4c, 0x44], [0x4c, 0x4c]];
/** The home space a callee has above its return address. */
const HOME = 32;

/**
 * x86-64: the home space, the arguments past the fourth, then the record; RSP a multiple of
 * 16 at a call, which an odd number of quadwords below the return address makes it.
 */
const X64 = Object.freeze({
    /** @param {number} count */
    job: count=>{
        const spilled = range(count).slice(4);
        const record = HOME + 8 * spilled.length;
        const frame = record + recordOf(count).sizeOf(8);
        const argument = (/** @type {number} */ i)=>record + 8 + 8 * i;
        return {
            enter: [0x48, 0x83, 0xec, frame, //                  sub rsp, the frame
                0x45, 0x31, 0xc0], //                            xor r8d, r8d
            ask: (/** @type {number} */ trap)=>[
                0x48, 0x8d, 0x4c, 0x24, record, //               lea rcx, [rsp+record]
                0x89, 0xc2, ...callTrap(trap)], //               mov edx, eax
            run: [
                ...LOADS.flatMap(([rex, modrm], i)=>[
                    rex, 0x8b, modrm, 0x24, argument(i), //      mov rcx.., [rsp+n]
                    0xf3, 0x0f, 0x7e, 0x44 | i << 3, 0x24, argument(i)]), // movq xmm0.., [rsp+n]
                ...spilled.flatMap(i=>[
                    0x48, 0x8b, 0x44, 0x24, argument(i), //      mov rax, [rsp+n]
                    0x48, 0x89, 0x44, 0x24, 8 * i]), //          mov [rsp+its place], rax
                0xff, 0x54, 0x24, record, //                     call [rsp+record]
                0x49, 0x89, 0xc0], //                            mov r8, rax
            leave: [0x48, 0x83, 0xc4, frame, 0xc3], //           add rsp, the frame; ret
        };
    },
    parameter: {
        // The parameter in its own home, above the return address.
        enter: [0x48, 0x83, 0xec, 0x28, //                       sub rsp, 40
            0x48, 0x89, 0x4c, 0x24, 0x30], //                    mov [rsp+48], rcx
        ask: (/** @type {number} */ trap)=>[
            0x48, 0x8b, 0x4c, 0x24, 0x30, //                     mov rcx, [rsp+48]
            0x89, 0xc2, ...callTrap(trap)], //                   mov edx, eax
        wait: (/** @type {number} */ trap)=>[
            0x48, 0x8b, 0x4c, 0x24, 0x30, ...callTrap(trap)], // mov rcx, [rsp+48]
        leave: [0x48, 0x83, 0xc4, 0x28, 0xc3], //                add rsp, 40; ret
    },
});

/** @param {Width} width */
const of = width=>(width === 8 ? X64 : I386);

/**
 * The loop of a thread that calls routines of up to `count` arguments, at least four. Its
 * trap takes (the record, what happened last, what the routine answered): `RAN` after a
 * routine, else what the trap itself answered. The record is one address for the thread's
 * life, and its own, so it may name the running call.
 *
 * @param {number} trap @param {number} count @param {Width} [width]
 * @returns {Uint8Array}
 */
export function jobLoopCode(trap, count, width = 4){
    const job = of(width).job(count);
    const ran = [0xb8, ...imm32(RAN)]; //                        mov eax, RAN
    return assemble([
        job.enter, ran,
        'loop', job.ask(trap),
        [0x3d, ...imm32(ENDED)], { jump: [0x74], to: 'exit', short: true }, // cmp eax; je exit
        [0x3d, ...imm32(RUN)], { jump: [0x75], to: 'loop', short: true }, //   cmp eax; jne loop
        job.run, ran, { jump: [0xeb], to: 'loop', short: true },
        'exit', job.leave,
    ]);
}

/** What `jobLoopCode`'s trap is called as. */
export const JOB_TRAP = 'DWORD NextJob(void *record, DWORD last, DWORD answer)';

/** What `waitLoopCode`'s two traps are called as. */
export const WAIT_STEP = 'DWORD NextWait(void *thread)';
export const WAIT_DONE = 'DWORD WaitAnswered(void *thread, DWORD answer)';

/**
 * The loop of a thread whose parameter names it to two traps in turn: one that waits, and one
 * told the parameter and what the wait answered, until that answers 0.
 *
 * @param {number} wait @param {number} after @param {Width} [width]
 * @returns {Uint8Array}
 */
export function waitLoopCode(wait, after, width = 4){
    const { parameter } = of(width);
    return assemble([
        parameter.enter,
        'loop', parameter.wait(wait), parameter.ask(after),
        [0x85, 0xc0], { jump: [0x75], to: 'loop', short: true }, // test eax, eax; jnz loop
        parameter.leave,
    ]);
}
