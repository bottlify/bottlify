/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Programs for the gates of what a way out stores and a call's return reloads (`planPaths`):
 * functions that write registers and flags on some paths and not on others.
 */

export const CODE = 0x401000;
const FUNCTIONS = 0x402000;
export const DATA = 0x700000;
export const STACK = 0xf00000;

/** @param {number} value */
const le = value=>[value & 0xff, value >> 8 & 0xff, value >> 16 & 0xff, value >>> 24];

/**
 * A program: functions of register and flag writes, some under a branch, some
 * in a frame or between a push and a pop, calls and early returns, and a loop in
 * main calling them with the same around each call.
 *
 * @param {number} seed @param {32 | 64} [bits]  long mode's: sixteen quadword registers
 * @param {number} [past]  how far past `CODE` its code lies, some 8 KiB of it
 * @returns {{ at: number, code: number[] }[]}
 */
export function pathProgram(seed, bits = 32, past = 0){
    const long = bits === 64;
    /** The registers a program writes as it likes: all but esp. */
    const free = Array.from({ length: long ? 16 : 8 }, (_, r)=>r).filter(r=>r !== 4);
    /** An instruction of a register and another in ModR/M's own place, quadwords in long mode.
     * @param {number[]} op @param {number} reg @param {number} rm @param {number} [wide] */
    const pair = (op, reg, rm, wide = 1)=>[...long
        ? [0x40 | wide << 3 | reg >> 3 << 2 | rm >> 3] : [], ...op, 0xc0 | (reg & 7) << 3 | rm & 7];
    /** One of a register, or an operation's number, and memory at `at`, `wide` a quadword's.
     * @param {number} op @param {number} reg @param {number} at @param {number} [wide] */
    const memory = (op, reg, at, wide = 1)=>(long
        ? [0x40 | wide << 3 | reg >> 3 << 2, op, 4 | (reg & 7) << 3, 0x25, ...le(at)]
        : [op, 5 | reg << 3, ...le(at)]);
    /** One whose opcode names the register. @param {number} op @param {number} r */
    const named = (op, r)=>(r < 8 ? [op + r] : [0x41, op + (r & 7)]);
    let state = seed >>> 0;
    /** @param {number} n */
    const pick = n=>{
        state = (Math.imul(state, 1103515245) + 12345) >>> 0;
        return (state >>> 8) % n;
    };
    const reg = ()=>free[pick(free.length)];
    const slot = ()=>DATA + pick(48) * 4;
    /** A register written, whatever it held. */
    const write = ()=>{
        const r = reg();
        switch (pick(5))
        {
            case 0: return [...named(0xb8, r), ...le(pick(1 << 31))]; // mov r, imm32
            case 1: return long ? pair([0xff], 0, r) : [0x40 + r]; // inc r
            case 2: // lea r, [r+imm8]
                return long ? [0x48 | r >> 3 << 2 | r >> 3, 0x8d, 0x44 | (r & 7) << 3,
                    0x20 | r & 7, pick(128)] : [0x8d, 0x40 | r << 3 | r, pick(128)];
            case 3: return pair([0x01], reg(), r); // add r, r2
            default: return memory(0x8b, r, slot()); // mov r, [m]
        }
    };
    const flags = [
        ()=>pair([0x39], reg(), reg()), // cmp r, r2
        ()=>pair([0x85], reg(), reg()), // test r, r2
        // dec r: the carry is the one before
        ()=>(long ? pair([0xff], 1, reg()) : [0x48 + reg()]),
        ()=>[0xf9], // stc
    ];
    const readers = [
        ()=>pair([0x11], reg(), reg()), // adc r, r2
        ()=>[0x0f, 0x92, 0xc1], // setc cl
        ()=>[0x9c, ...memory(0x8f, 0, slot())], // pushf; pop [m]
    ];
    /** A register into memory: what it holds there read. */
    const store = ()=>memory(0x89, reg(), slot()); // mov [m], r
    /** @param {(() => number[])[]} kinds */
    const one = kinds=>kinds[pick(kinds.length)]();
    /** A write the branch before it may skip. */
    const maybe = ()=>{
        const skipped = write();
        // test r, r2; jz/jnz over it
        return [...pair([0x85], reg(), reg()), 0x74 + pick(2), skipped.length, ...skipped];
    };
    /** @type {(() => number[])[]} */
    const parts = [write, write, maybe, maybe, store, ()=>one(flags), ()=>one(readers)];

    /** @type {{ at: number, code: number[], calls: { at: number, to: number }[] }[]} */
    const fns = [];
    let next = FUNCTIONS + past;
    /**
     * Calls into the functions made so far: direct, or through edx.
     *
     * @param {number[]} code @param {{ at: number, to: number }[]} calls
     */
    const call = (code, calls)=>{
        const to = pick(fns.length);
        if (pick(3) === 0)
        {
            // push the address; pop edx; call edx
            code.push(0x68, ...le(fns[to].at), 0x5a, 0xff, 0xd2);
            return;
        }
        code.push(0xe8, 0, 0, 0, 0);
        calls.push({ at: code.length - 4, to });
    };
    for (let k = 4 + pick(5); k > 0; k--)
    {
        /** @type {number[]} */
        const code = [];
        /** @type {{ at: number, to: number }[]} */
        const calls = [];
        const frame = pick(3) === 0;
        if (frame)
        {
            code.push(0x55, ...long ? [0x48] : [], 0x89, 0xe5); // push ebp; mov ebp, esp
        }
        const saved = pick(3) === 0 ? 6 + pick(long ? 10 : 2) : -1;
        if (saved >= 0)
        {
            code.push(...named(0x50, saved)); // push esi / edi, or an upper one
        }
        for (let part = 1 + pick(7); part > 0; part--)
        {
            code.push(...one(parts));
            if (fns.length > 0 && pick(4) === 0)
            {
                call(code, calls);
            }
            if (!frame && saved < 0 && pick(9) === 0)
            {
                // test r, r2; jnz +1; ret: an early way back
                code.push(...pair([0x85], reg(), reg()), 0x75, 0x01, 0xc3);
            }
        }
        if (saved >= 0)
        {
            code.push(...named(0x58, saved));
        }
        if (frame)
        {
            code.push(0x5d); // pop ebp
        }
        code.push(0xc3);
        fns.push({ at: next, code, calls });
        next += (code.length + 15) & ~15;
    }
    // mov eax..edi but esp, imm32; [DATA+0x180] = n; L: the calls, with parts
    // around them; dec [DATA+0x180]; jnz L; the registers and flags stored; hlt
    const main = free.flatMap(r=>[...named(0xb8, r), ...le(pick(1 << 31))]);
    main.push(...memory(0xc7, 0, DATA + 0x180, 0), ...le(10 + pick(30)));
    const start = main.length;
    /** @type {{ at: number, to: number }[]} */
    const calls = [];
    for (let site = 2 + pick(5); site > 0; site--)
    {
        for (let before = pick(3); before > 0; before--)
        {
            main.push(...one(parts));
        }
        call(main, calls);
        // After the call: nothing, a read, a write or a store of what it left.
        for (let after = pick(3); after > 0; after--)
        {
            main.push(...one(parts));
        }
    }
    main.push(...memory(0xff, 1, DATA + 0x180, 0), 0x0f, 0x85);
    main.push(...le(start - (main.length + 4)),
        ...free.flatMap(r=>memory(0x89, r, DATA + 0x100 + r * bits / 8)),
        0x9c, 0x58, 0x83, 0xe0, 0xef, ...memory(0x89, 0, DATA + 0x188, 0), 0xfc, 0xf4);
    /** @param {{ at: number, code: number[], calls: { at: number, to: number }[] }} fn */
    const place = fn=>{
        const code = [...fn.code];
        for (const { at, to } of fn.calls)
        {
            code.splice(at, 4, ...le(fns[to].at - (fn.at + at + 4)));
        }
        return { at: fn.at, code };
    };
    return [place({ at: CODE + past, code: main, calls }), ...fns.map(place)];
}
