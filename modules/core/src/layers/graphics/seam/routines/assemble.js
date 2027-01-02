/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How a device's guest routines are put together: the prologue that finds the
 * object's block and leaves for the host when it cannot answer, the device's
 * lock taken and let go, and the trap a routine's slow label jumps to
 * (`routine`). The routines themselves are in the files beside this one.
 */

import { D3DERR_INVALIDCALL } from '../../d3d8/constants.js';
import {
    COMMAND, FLAG_SLOW_PATH, FLAG_STALE, HELD_GUEST, HELD_HOST, HELD_TRIES, SHADOW, TEXTURE,
} from '../block.js';
import { relaid } from './volatile.js';
import { assemble, imm32 } from '../../../../system/x86.js';

export { assemble, imm32 };

/** `jmp rel32` from `from` to `to`. @param {number} from @param {number} to */
const jump = (from, to)=>[0xe9, ...imm32((to - (from + 5)) | 0)];

/**
 * `op reg, [esp+disp]` or `op [esp+disp], reg` (the ModR/M form of `opcode`,
 * `reg` a ModR/M register number or an opcode extension): a byte of
 * displacement where it fits. In long mode the same bytes address [rsp+disp].
 *
 * @param {number[]} opcode @param {number} reg @param {number} disp
 */
const onStack = (opcode, reg, disp)=>(disp < 0x80
    ? [...opcode, 0x44 | reg << 3, 0x24, disp]
    : [...opcode, 0x84 | reg << 3, 0x24, ...imm32(disp)]);

/**
 * The ModR/M bytes of `[base+disp]` with `reg` beside it, the shortest form:
 * no displacement, a byte, or a dword. `base` is neither ESP nor EBP, which
 * would need a SIB byte or mean no base at all.
 *
 * @param {number} reg @param {number} base @param {number} disp
 */
const memoryOperand = (reg, base, disp)=>(disp === 0 ? [reg << 3 | base]
    : disp >= -0x80 && disp < 0x80 ? [0x40 | reg << 3 | base, disp & 0xff]
        : [0x80 | reg << 3 | base, ...imm32(disp)]);

/**
 * What a routine's code depends on the process's width for, so that one
 * source builds a routine for a 32-bit process and a 64-bit one alike.
 *
 * In a 32-bit process a method is stdcall: its arguments on the stack past
 * the return address, `this` first, popped by `ret n`. In a 64-bit one the
 * first four are in RCX, RDX, R8 and R9 and the rest past 32 bytes of home
 * space the caller leaves for them. The routine's first act there is to put
 * the four into their home slots (`entry`), after which argument `i` is at
 * [rsp + 8 + 8i] as it is at [esp + 4 + 4i] in the i386, the four registers
 * free; the slow way puts them back (`reload`) before the jump to the trap,
 * which reads the call as it came. It pushes nothing and changes none of RBX,
 * RSI and RDI (`lay`): to an unwinder, code without unwind data is a leaf,
 * which leaves RSP and those registers the caller's.
 *
 * A pointer of the program's - where a getter writes, what a setter copies,
 * a rectangle, a lock's out-pointer - may lie anywhere in a 64-bit process's
 * address space, past 4 GiB too: the routine reads it whole (`pointer`),
 * tests it whole for null (`testPointer`, `pointerOp`) and addresses through
 * the whole register, which is long mode's address size. What the engine
 * gives out - an interface, its block, a device's ring, a buffer's storage -
 * lies below 4 GiB (the engine's placement), so the routine keeps it in a
 * register's low half, as a 32-bit operation leaves it zero-extended, and
 * records it as a dword; an interface argument past 4 GiB is no interface of
 * the engine's, and goes to the host (`highZero`).
 *
 * An interface pointer's block is the word after the method table's: [this+4]
 * and [this+8] (`createVtables`), and a pointer a routine writes out is that
 * wide (`storePointer`).
 *
 * @typedef {Object} Width
 * @property {32 | 64} bits
 * @property {4 | 8} word  a pointer's bytes
 * @property {(reg: number, index: number, pushed?: number) => number[]} arg
 *     `mov reg, argument` - its low half - with `pushed` words pushed since the entry
 * @property {(opcode: number[], reg: number, index: number, pushed?: number) => number[]} argOp
 *     the ModR/M form of `opcode` with the argument's slot as its memory operand
 * @property {(index: number, slow: string, pushed?: number) => any[]} highZero
 *     to `slow` where an argument's upper half is not zero: nothing in a 32-bit process
 * @property {(dst: number, src: number) => number[]} blockOf  `mov dst, [src+word]`
 * @property {(base: number, src: number, disp: number) => number[]} storePointer
 *     `mov [base+disp], src` as a pointer, the upper half zero
 * @property {(args: number) => number[]} ret  the return of a method of `args` arguments
 * @property {() => number[]} entry @property {() => number[]} reload
 * @property {(reg: number, index: number, pushed?: number) => number[]} pointer
 *     `mov reg, argument` for an argument that is the program's pointer: all of it in a
 *     64-bit process, where it may lie past 4 GiB
 * @property {(opcode: number[], reg: number, index: number, pushed?: number) => number[]} pointerOp
 *     the ModR/M form of `opcode` on such an argument's slot, all of it (`cmp [..], 0`)
 * @property {(reg: number) => number[]} testPointer  `test reg, reg` on such a pointer
 * @property {(dst: number, src: number) => number[]} movePointer  `mov dst, src` of one
 * @property {(regs: number[]) => number[]} save  keeps registers the convention has the
 *     routine keep: pushed in a 32-bit process, nothing in a 64-bit one, whose routine
 *     never touches them (`lay`)
 * @property {(regs: number[]) => number[]} restore  gives them back, in `save`'s reverse
 * @property {(bytes: number[]) => number[]} lay  a run of the body's whole instructions as
 *     the process runs them: as written in a 32-bit one; in a 64-bit one with R9, R10 and
 *     R11 for EBX, ESI and EDI and `rep movs` as a loop over them (`volatile.js`), so that
 *     the routine changes no register an unwinder takes a leaf to keep
 */

/** @type {Width} */
export const I386 = Object.freeze({
    bits: /** @type {32} */ (32),
    word: /** @type {4} */ (4),
    arg: (reg, index, pushed = 0)=>onStack([0x8b], reg, 4 * (1 + index + pushed)),
    argOp: (opcode, reg, index, pushed = 0)=>onStack(opcode, reg, 4 * (1 + index + pushed)),
    highZero: ()=>[],
    blockOf: (dst, src)=>[0x8b, 0x40 | dst << 3 | src, 4],
    storePointer: (base, src, disp)=>[0x89, ...memoryOperand(src, base, disp)],
    ret: args=>[0xc2, 4 * args, 0x00],
    entry: ()=>[],
    reload: ()=>[],
    pointer: (reg, index, pushed = 0)=>onStack([0x8b], reg, 4 * (1 + index + pushed)),
    pointerOp: (opcode, reg, index, pushed = 0)=>onStack(opcode, reg, 4 * (1 + index + pushed)),
    testPointer: reg=>[0x85, 0xc0 | reg << 3 | reg],
    movePointer: (dst, src)=>[0x89, 0xc0 | src << 3 | dst],
    save: regs=>regs.map(reg=>0x50 + reg),
    restore: regs=>regs.map(reg=>0x58 + reg),
    lay: bytes=>bytes,
});

/** The four argument registers' home slots: mov [rsp+8], rcx .. mov [rsp+32], r9. */
const HOMES = [[0x48, 1, 8], [0x48, 2, 16], [0x4c, 0, 24], [0x4c, 1, 32]];

// A 64-bit process's routine pushes nothing and keeps nothing (`save`): its body is laid out
// on registers the caller does not expect back (`lay`, `volatile.js`). So an argument's slot is
// where the entry found it whatever the i386 pushed by then: `pushed` counts for the i386 alone.
/** @type {Width} */
export const X64 = Object.freeze({
    bits: /** @type {64} */ (64),
    word: /** @type {8} */ (8),
    arg: (reg, index)=>onStack([0x8b], reg, 8 * (1 + index)),
    argOp: (opcode, reg, index)=>onStack(opcode, reg, 8 * (1 + index)),
    highZero: (index, slow)=>[
        [...onStack([0x83], 7, 8 * (1 + index) + 4), 0x00],       // cmp dword [rsp+d+4], 0
        { jcc: 0x75, to: slow, near: true },                         // jne slow
    ],
    pointer: (reg, index)=>onStack([0x48, 0x8b], reg, 8 * (1 + index)),
    pointerOp: (opcode, reg, index)=>onStack([0x48, ...opcode], reg, 8 * (1 + index)),
    testPointer: reg=>[0x48, 0x85, 0xc0 | reg << 3 | reg],
    movePointer: (dst, src)=>[0x48, 0x89, 0xc0 | src << 3 | dst],
    save: ()=>[],
    restore: ()=>[],
    lay: relaid,
    blockOf: (dst, src)=>[0x8b, 0x40 | dst << 3 | src, 8],
    storePointer: (base, src, disp)=>[0x48, 0x89, ...memoryOperand(src, base, disp)],
    ret: ()=>[0xc3],
    entry: ()=>HOMES.flatMap(([rex, reg, disp])=>onStack([rex, 0x89], reg, disp)),
    reload: ()=>HOMES.flatMap(([rex, reg, disp])=>onStack([rex, 0x8b], reg, disp)),
});

/** `movss [rsp+disp], xmmN` and `movsd`: an argument register of a float's or a double's. */
const FLOATED = Object.freeze({ f: [0xf3, 0x0f, 0x11], d: [0xf2, 0x0f, 0x11] });

/**
 * `X64` for a function whose arguments are not all dwords, by their letters
 * (`opengl/registry.js`): a routine names an argument by its dword as a 32-bit process has them, a
 * double's two apart, and here each has a slot, a double's dwords its halves. A float among the
 * first four comes in the XMM register of its place, which nothing changes: put into its home
 * from there, it needs no putting back for the slow way.
 *
 * @param {string} letters @returns {Width}
 */
export function functionWidth(letters){
    /** Where each dword of the arguments is, from the return address. @type {number[]} */
    const places = [];
    for (let slot = 0; slot < letters.length; slot++)
    {
        const at = 8 * (1 + slot);
        places.push(at);
        if (letters[slot] === 'd' || letters[slot] === 'l')
        {
            places.push(at + 4);
        }
    }
    const homes = HOMES.slice(0, letters.length);
    /** @param {number} slot */
    const floated = slot=>FLOATED[/** @type {'f' | 'd'} */ (letters[slot])];
    return Object.freeze({
        // cold: a routine is assembled once.
        ...X64,
        // cold: a routine is assembled once.
        arg: (reg, index)=>onStack([0x8b], reg, places[index]),
        // cold: a routine is assembled once.
        argOp: (opcode, reg, index)=>onStack(opcode, reg, places[index]),
        // cold: a routine is assembled once.
        highZero: (index, slow)=>[
            // cold: with it.
            [...onStack([0x83], 7, places[index] + 4), 0x00],    // cmp dword [rsp+d+4], 0
            { jcc: 0x75, to: slow, near: true },                     // jne slow
        ],
        // cold: a routine is assembled once.
        pointer: (reg, index)=>onStack([0x48, 0x8b], reg, places[index]),
        // cold: a routine is assembled once.
        pointerOp: (opcode, reg, index)=>onStack([0x48, ...opcode], reg, places[index]),
        // cold: a routine is assembled once.
        entry: ()=>homes.flatMap(([rex, reg, disp], slot)=>(floated(slot)
            // cold: with it.
            ? onStack([...floated(slot)], slot, disp) : onStack([rex, 0x89], reg, disp))),
        // cold: a routine is assembled once.
        reload: ()=>homes.flatMap(([rex, reg, disp], slot)=>(floated(slot)
            // cold: with it.
            ? [] : onStack([rex, 0x8b], reg, disp))),
    });
}

/**
 * A part of a routine whose bytes depend on the process's width, written
 * where the routine reads an argument, checks a pointer argument's upper
 * half, finds an object's block or its count, or returns; `routine` lays
 * each out for its `Width`. A routine's pieces made apart from it - a
 * command's mirror, a guard - say so with these, and are the same data at
 * both widths.
 *
 * @typedef {{ argOp: number[], reg: number, index: number, tail: number[], pushed: number }
 *     | { high: number, to: string, pushed: number }
 *     | { block: [number, number] } | { count: [number, number] } | { ret: number }
 *     | { pointer: [number, number, number] } | { testPointer: number }
 *     | { movePointer: [number, number] } | { save: number[] } | { restore: number[] }} Wide
 * @typedef {number[] | { label: string } | { jcc: number, to: string, near?: boolean }
 *     | Wide} Part
 */

/** What runs nearly always, and what it leaves for: laid after the routine's return, it jumps
 * back. @typedef {{ hot: Part[], cold: Part[] }} Roads */
/** What a routine keeps of its call; or, given the code that proves the call no error, both: one
 * that knows that by what it keeps leaves the proof to the rest.
 * @typedef {readonly Part[] | ((proved: Roads) => Roads)} Mirror */

/**
 * `op reg, argument` or `op argument, reg` - the ModR/M form of `opcode` with
 * argument `index` (`this` the first of a method) as its memory operand, then
 * `tail` (an immediate) - with `pushed` words pushed since the entry.
 *
 * @param {number[]} opcode @param {number} reg @param {number} index
 * @param {number[]} [tail] @param {number} [pushed]
 * @returns {Wide}
 */
export const argAt = (opcode, reg, index, tail = [], pushed = 0)=>({ argOp: opcode, reg, index,
    tail, pushed });

/**
 * To `to` where argument `index`'s upper half is not zero: a pointer the
 * routine reads through or records must be a guest address below 4 GiB.
 * Nothing in a 32-bit process.
 *
 * @param {number} index @param {string} to @param {number} [pushed]
 * @returns {Wide}
 */
export const highAt = (index, to, pushed = 0)=>({ high: index, to, pushed });

/** `mov dst, [src + word]`: an interface's block. @param {number} dst @param {number} src */
export const blockAt = (dst, src)=>/** @type {Wide} */ ({ block: [dst, src] });

/**
 * `mov dst, [src + 2*word]`: the word an interface's count is kept in, the
 * third of its block (`bridge/internal/vtable.js`).
 *
 * @param {number} dst @param {number} src
 */
export const countAt = (dst, src)=>/** @type {Wide} */ ({ count: [dst, src] });

/** The return of a method of `args` arguments, `this` among them. @param {number} args */
export const retOf = args=>/** @type {Wide} */ ({ ret: args });

/**
 * `mov reg, argument` of a program's pointer, whole in a 64-bit process (`pointer`).
 *
 * @param {number} reg @param {number} index @param {number} [pushed]
 */
export const pointerAt = (reg, index, pushed = 0)=>/** @type {Wide} */ ({ pointer: [reg, index,
    pushed] });

/** `test reg, reg` of a program's pointer (`testPointer`). @param {number} reg */
export const testPointerOf = reg=>/** @type {Wide} */ ({ testPointer: reg });

/** `mov dst, src` of a program's pointer (`movePointer`). @param {number} dst @param {number} src */
export const movePointerOf = (dst, src)=>/** @type {Wide} */ ({ movePointer: [dst, src] });

/** Registers kept for the caller (`save`). @param {number[]} regs */
export const saveOf = regs=>/** @type {Wide} */ ({ save: regs });

/** The same given back (`restore`). @param {number[]} regs */
export const restoreOf = regs=>/** @type {Wide} */ ({ restore: regs });

/**
 * A routine's parts as `width`'s process runs them: each `Wide` one laid out
 * for it, and every run of bytes on its registers (`lay`).
 *
 * @param {Part[]} parts @param {Width} width
 * @returns {(number[] | { label: string } | { jcc: number, to: string, near?: boolean })[]}
 */
export const laidParts = (parts, width)=>{
    const laid = [];
    for (let i = 0; i < parts.length; i++)
    {
        const part = parts[i];
        if ('high' in part)
        {
            for (const one of width.highZero(part.high, part.to, part.pushed))
            {
                laid.push(Array.isArray(one) ? width.lay(one) : one);
            }
        }
        else
        {
            laid.push('label' in part || 'jcc' in part ? part : width.lay(bytesOf(part, width)));
        }
    }
    return laid;
};

/**
 * A part that is bytes, with a `Wide` one laid out for `width`.
 *
 * @param {Exclude<Part, { label: string } | { jcc: number } | { high: number }>} part
 * @param {Width} width @returns {number[]}
 */
const bytesOf = (part, width)=>{
    if (Array.isArray(part))
    {
        return part;
    }
    if ('argOp' in part)
    {
        return [...width.argOp(part.argOp, part.reg, part.index, part.pushed), ...part.tail];
    }
    if ('block' in part)
    {
        return width.blockOf(...part.block);
    }
    if ('count' in part)
    {
        const [dst, src] = part.count;
        return [0x8b, 0x40 | dst << 3 | src, 2 * width.word];
    }
    if ('pointer' in part)
    {
        return width.pointer(...part.pointer);
    }
    if ('testPointer' in part)
    {
        return width.testPointer(part.testPointer);
    }
    if ('movePointer' in part)
    {
        return width.movePointer(...part.movePointer);
    }
    if ('save' in part)
    {
        return width.save(part.save);
    }
    if ('restore' in part)
    {
        return width.restore(part.restore);
    }
    return width.ret(part.ret);
};

/**
 * What every routine starts with: the object's block into ECX, and the two
 * cases that are the host's whatever the call -- no block, or the host's flag.
 *
 *     mov ecx, [esp+4]            ; this
 *     mov ecx, [ecx+4]            ; the block
 *     test ecx, ecx
 *     jz slow                     ; no block: the host's
 *     test dword [ecx], 1         ; the host wants the slow path?
 *     jnz slow
 *
 * @param {string} [slow]  The label those two cases go to.
 * @param {number} [flags] @param {Width} [width]
 * @returns {(number[] | { jcc: number, to: string })[]}
 */
export const prologue = (slow = 'slow', flags = FLAG_SLOW_PATH, width = I386)=>[
    width.arg(ECX, 0),                                       // mov ecx, [esp+4]
    width.blockOf(ECX, ECX),                                 // mov ecx, [ecx+4]
    [0x85, 0xc9],                                            // test ecx, ecx
    { jcc: 0x74, to: slow },                                 // jz slow
    [0xf7, 0x01, ...imm32(flags)],                           // test dword [ecx], flags
    { jcc: 0x75, to: slow },                                 // jnz slow
];

/**
 * Counts a routine's leaving for the host in a word of the device's block,
 * `base` a ModR/M register number: a locked increment, as routines on other
 * executors count into the same word.
 *
 *     lock inc dword [base+word]
 *
 * @param {number} base @param {number} word
 */
export const countLeft = (base, word)=>[0xf0, 0xff, 0x80 | base, ...imm32(word)];

/** An instruction's first bytes and the word they end in. @param {number[]} first
 * @param {number} value */
// cold: once a routine built.
const withWord = (first, value)=>[...first, ...imm32(value)];

/** Each `takeHeld` its own label. */
let heldSites = 0;

/**
 * Takes the device's lock (`SHADOW.HELD`), the device's block in `base` (a ModR/M register number),
 * EAX its own and EDI kept as it was, or leaves for `busy`, the host: at once where the host holds
 * it, and after `HELD_TRIES` looks where a routine on another executor does. Read before it is
 * exchanged, so that who waits does not write over whose it is.
 *
 * @param {number} base @param {string} busy
 * @returns {Part[]}
 */
export const takeHeld = (base, busy)=>{
    const site = heldSites++;
    const got = `got ${site}`, held = `held ${site}`, look = `look ${site}`;
    const again = `again ${site}`, host = `host ${site}`, out = `out ${site}`;
    const taking = [
        withWord([0xb8], HELD_GUEST),                        // mov eax, HELD_GUEST
        withWord([0x87, 0x80 | base], SHADOW.HELD),          // xchg [base+HELD], eax
        [0x85, 0xc0],                                        // test eax, eax
    ];
    return [
        withWord([0x83, 0xb8 | base], SHADOW.HELD).concat(0), // cmp dword [base+HELD], 0
        { jcc: 0x75, to: held },                             // jne held
        taking[0], taking[1], taking[2],
        { jcc: 0x74, to: got },                              // jz got
        { label: held },
        saveOf([EDI]),                                       // push edi
        withWord([0xbf], HELD_TRIES),                        // mov edi, HELD_TRIES
        { label: look },
        withWord([0x8b, 0x80 | base], SHADOW.HELD),          // mov eax, [base+HELD]
        [0x83, 0xf8, HELD_HOST],                             // cmp eax, HELD_HOST
        { jcc: 0x74, to: host },                             // je host
        [0x85, 0xc0],                                        // test eax, eax
        { jcc: 0x75, to: again },                            // jnz again
        taking[0], taking[1], taking[2],
        { jcc: 0x75, to: again },                            // jnz again
        countLeft(base, SHADOW.HELD_WAITED),                 // lock inc dword [base+WAITED]
        restoreOf([EDI]),                                    // pop edi
        { jcc: 0xeb, to: got },                              // jmp got
        { label: again },
        [0xf3, 0x90],                                        // pause
        [0x83, 0xef, 0x01],                                  // sub edi, 1
        { jcc: 0x75, to: look },                             // jnz look
        countLeft(base, SHADOW.LEFT_HELD),                   // lock inc dword [base+LEFT_HELD]
        { jcc: 0xeb, to: out },                              // jmp out
        { label: host },
        countLeft(base, SHADOW.LEFT_HOST),                   // lock inc dword [base+LEFT_HOST]
        { label: out },
        restoreOf([EDI]),                                    // pop edi
        { jcc: 0xeb, to: busy, near: true },                 // jmp busy
        { label: got },
    ];
};

/**
 * Lets the device's lock go, the device's block in `base`, with a locked
 * instruction rather than a `mov`: on several executors it is an atomic store,
 * whose order the host's taking of the lock reads everything the routine wrote
 * under it after. A plain store gives no such order where the host reorders
 * stores (arm64): the host found the lock free and the record, the buffer's
 * block or the vertices the program wrote before the call not yet there.
 * Every site's next instructions read no flags.
 *
 *     lock and dword [base+HELD], 0
 *
 * @param {number} base
 */
export const letHeldGo = base=>[0xf0, 0x83, 0xa0 | base, ...imm32(SHADOW.HELD), 0x00];

/** ModR/M register numbers. */
export const EAX = 0;
export const ECX = 1;
export const EDX = 2;
export const EBX = 3;
export const ESI = 6;
export const EDI = 7;

/**
 * Room for a record of `length` bytes taken in the ring of the block in ECX, EAX its address and
 * the call's slot written; to `full` with nothing taken where there is none. EDX is its own.
 * `lock cmpxchg`, so two threads never take the same bytes, and a host that empties the ring
 * meanwhile is seen.
 *
 * @param {number} slot @param {number} length @param {string} full @returns {Part[]}
 */
export const recordCode = (slot, length, full)=>[
    { label: `reserve or ${full}` },
    [0x8b, 0x81, ...imm32(SHADOW.COMMAND_HEAD)],             // mov eax, [ecx+HEAD]
    [0x8d, 0x90, ...imm32(length)],                          // lea edx, [eax+length]
    [0x3b, 0x91, ...imm32(SHADOW.COMMAND_BYTES)],            // cmp edx, [ecx+COMMAND_BYTES]
    { jcc: 0x77, to: full, near: true },                     // ja full
    [0xf0, 0x0f, 0xb1, 0x91, ...imm32(SHADOW.COMMAND_HEAD)], // lock cmpxchg [ecx+HEAD], edx
    { jcc: 0x75, to: `reserve or ${full}`, near: true },     // jne reserve
    [0x03, 0x81, ...imm32(SHADOW.COMMANDS)],                 // add eax, [ecx+COMMANDS]
    [0xc7, 0x00, ...imm32(slot)],                            // mov dword [eax], slot
];

/**
 * The record at EAX made whole: its length last, with `xchg` - an atomic store on several
 * executors, so a host that reads it finds the record's words, and the bytes the program wrote
 * before the call, there with it.
 *
 * @param {number} length @returns {Part[]}
 */
export const wholeCode = length=>[
    [0xba, ...imm32(length)],                                // mov edx, length
    [0x87, 0x50, COMMAND.BYTES],                             // xchg [eax+BYTES], edx
];

/** A getter's prologue: a block the ring may have made stale is the host's too. */
/** @param {Width} [width] */
export const getterPrologue = (width = I386)=>prologue('slow', FLAG_SLOW_PATH | FLAG_STALE, width);

/**
 * The prologue of a function rather than a method: the block is the calling
 * thread's, in its TEB where Windows keeps the thread's current OpenGL
 * context (`GlContext`), written by the host when a context is made current. Every call of
 * the thread asks this, some twenty-six thousand a frame, so it asks no more: a block there has
 * its ring for good and no `FLAG_SLOW_PATH`, which `pointThread` (`seam/shadow.js`) sees to.
 *
 *     mov ecx, fs:[TEB_GL_CONTEXT]
 *     test ecx, ecx
 *     jz slow                     ; no context current: the host's
 *
 * A 64-bit process's TEB is behind GS, and the slot where its own layout has it.
 *
 * @param {string} [slow] @param {Width} [width]
 * @returns {(number[] | { jcc: number, to: string })[]}
 */
export const threadPrologue = (slow = 'slow', width = I386)=>[
    // cold: a routine is assembled once.
    width.bits === 64 ? [0x65, 0x8b, 0x0c, 0x25, ...imm32(TEB64_GL_CONTEXT)] // mov ecx, gs:[disp]
        : [0x64, 0x8b, 0x0d, ...imm32(TEB_GL_CONTEXT)],      // mov ecx, fs:[disp]
    [0x85, 0xc9],                                            // test ecx, ecx
    { jcc: 0x74, to: slow },                                 // jz slow
];

/**
 * The prologue of a texture's AddDirtyRect or AddDirtyBox: the object's block
 * is the texture's (`TEXTURE`), which the rectangle or box must lie within,
 * not empty along any axis, as the device takes one; then the device's block,
 * whose ring the record goes into, is the routine's. None -- all of the
 * texture -- is the host's, and so is one the checks refuse, which the host
 * refuses. Unsigned compares refuse a negative edge with the rest.
 *
 *     mov ecx, [esp+4]
 *     mov ecx, [ecx+4]            ; the texture's block
 *     test ecx, ecx
 *     jz slow
 *     test dword [ecx], 1
 *     jnz slow
 *     mov eax, [esp+8]            ; the rectangle or box
 *     test eax, eax
 *     jz slow
 *     mov edx, [eax+8]            ; right
 *     cmp edx, [ecx+WIDTH]
 *     ja slow
 *     cmp [eax], edx              ; left
 *     jae slow
 *     (bottom and top against HEIGHT, [back and front against DEPTH])
 *     mov ecx, [ecx+DEVICE]
 *     test ecx, ecx
 *     jz slow
 *     test dword [ecx], 1
 *     jnz slow
 *
 * @param {'rect' | 'box'} kind @param {string} slow @param {Width} [width]
 * @returns {Part[]}
 */
export const dirtyPrologue = (kind, slow, width = I386)=>[
    ...prologue(slow, FLAG_SLOW_PATH, width),
    pointerAt(EAX, 1),                                       // mov eax, [esp+8]
    testPointerOf(EAX),                                      // test eax, eax
    { jcc: 0x74, to: slow },                                 // jz slow
    ...[[8, 0, TEXTURE.WIDTH], [12, 4, TEXTURE.HEIGHT],
        ...(kind === 'box' ? [[20, 16, TEXTURE.DEPTH]] : [])].flatMap(([far, near, extent])=>[
        [0x8b, 0x50, far],                                   // mov edx, [eax+far]
        [0x3b, 0x51, extent],                                // cmp edx, [ecx+extent]
        { jcc: 0x77, to: slow },                             // ja slow
        [0x39, 0x50, near],                                  // cmp [eax+near], edx
        { jcc: 0x73, to: slow },                             // jae slow
    ]),
    [0x8b, 0x49, TEXTURE.DEVICE],                            // mov ecx, [ecx+76]
    [0x85, 0xc9],                                            // test ecx, ecx
    { jcc: 0x74, to: slow },                                 // jz slow
    [0xf7, 0x01, ...imm32(FLAG_SLOW_PATH)],                  // test dword [ecx], 1
    { jcc: 0x75, to: slow },                                 // jnz slow
];

/** Where a thread's block is in its TEB: the slot Windows keeps its GL context in. */
export const TEB_GL_CONTEXT = 0xbf0;
/** The same in a 64-bit process's TEB. */
export const TEB64_GL_CONTEXT = 0x1248;

/**
 * A routine's bytes: its entry (`Width`), its body, then a jump for each of
 * `exits` -- a label the body branches to, and the address outside it the
 * label goes on to -- and last the jump to the trap its slow label lands on,
 * the argument registers put back first in a 64-bit process.
 *
 * @param {number} at @param {number} trap @param {Part[]} parts
 * @param {Record<string, number>} [exits]
 * @param {Width} [width]
 */
export const routine = (at, trap, parts, exits = {}, width = I386)=>{
    const names = Object.keys(exits);
    const reload = width.reload();
    const body = assemble([width.entry(), ...laidParts(parts, width),
        ...names.flatMap(name=>[{ label: name }, [0xe9, 0, 0, 0, 0]]), { label: 'slow' }, reload]);
    names.forEach((name, i)=>{
        const from = body.length - reload.length - (names.length - i) * 5;
        body.set(jump(at + from, exits[name]), from);
    });
    const code = new Uint8Array(body.length + 5);
    code.set(body);
    code.set(jump(at + body.length, trap), body.length);
    return code;
};

/**
 * The tail a routine answers an argument out of range with: the refusal the
 * interface documents, without a crossing to fetch it.
 *
 *   invalid:
 *     mov eax, D3DERR_INVALIDCALL
 *     ret n
 *
 * @param {number} popped  the bytes a 32-bit process's method pops @param {Width} [width]
 * @returns {(number[] | { label: string })[]}
 */
export const invalidTail = (popped, width = I386)=>[
    { label: 'invalid' },
    [0xb8, ...imm32(D3DERR_INVALIDCALL)],                        // mov eax, D3DERR_INVALIDCALL
    width.ret(popped / 4),                                       // ret n
];

