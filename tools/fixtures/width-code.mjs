/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The instructions a program of either width is made of, for the fixtures that
 * write one (`call-program.mjs`, `width-program.mjs`): a value into a register, a
 * call as the width's convention passes it, an instruction on memory. An address
 * is a constant as wide as a pointer, put in a register: right wherever the
 * program is linked.
 */

/** @param {number} value @param {number} bytes */
export const le = (value, bytes)=>Array.from({ length: bytes },
    (_, i)=>Math.floor(value / 256 ** i) % 256);

/** The frame pointer's own address of something: `[ebp]`, for a program that keeps one. */
export const FRAME = Object.freeze({ frame: true });

/**
 * @typedef {number | { of: string } | typeof FRAME} Value  a number, the variable whose value it
 *     is, or the frame's address
 * @typedef {Value | { float: number }} Arg  or a FLOAT by value, its bits
 * @typedef {import('./make-pe.mjs').AsmPart} Part
 */

/**
 * @param {{ long: boolean, at: (name: string) => number, iat: (name: string) => number }} program
 *     `at`: a variable's address; `iat`: an import's
 */
export function widthCode({ long, at, iat }){
    const width = long ? 8 : 4;
    /** The prefix that makes an instruction on EAX to EDI one on the whole register. */
    const rex = long ? [0x48] : [];
    /** @type {Part[]} */
    const parts = [];
    const put = (/** @type {Part[]} */ ...more)=>void parts.push(...more);

    /** A value into a register by its number, and nothing else changed. */
    const load = (/** @type {number} */ reg, /** @type {Value} */ value)=>{
        if (typeof value === 'object' && 'frame' in value)
        {
            // lea reg, [ebp]
            put(...long ? [0x48 | (reg >> 3) * 4] : [], 0x8d, 0x45 | (reg & 7) << 3, 0);
            return;
        }
        const constant = typeof value === 'number' ? value : at(value.of);
        put(...long ? [0x48 | reg >> 3] : [], 0xb8 | reg & 7, ...le(constant, width));
        if (typeof value !== 'number')
        {
            // mov reg, [reg]
            put(...long ? [0x48 | (reg >> 3) * 5] : [], 0x8b, (reg & 7) * 9);
        }
    };
    /** The arguments where a call finds them; at 64 bits the caller has the stack's room. */
    const pass = (/** @type {Arg[]} */ args)=>[...args.entries()].reverse()
        .forEach(([i, value])=>{
            const float = typeof value === 'object' && 'float' in value;
            if (long && i < 4 && !float)
            {
                load([1, 2, 8, 9][i], value);
                return;
            }
            load(0, float ? value.float : value);
            if (long && i < 4)
            {
                put(0x66, 0x0f, 0x6e, 0xc0 | i << 3); // movd xmm(i), eax
                return;
            }
            put(...long ? [0x48, 0x89, 0x44, 0x24, 8 * i] : [0x50]);
        });
    /**
     * An instruction whose operand is memory at `place`, a frame offset or an address, which
     * ECX is given for: its bytes before the ModRM, the ModRM's middle field, what follows.
     *
     * @type {(place: number | { frame: true, offset: number }, op: number[], field: number,
     *     ...tail: number[]) => void} */
    const on = (place, op, field, ...tail)=>{
        if (typeof place === 'number')
        {
            load(1, place);
            put(...op, field << 3 | 1, ...tail);
            return;
        }
        put(...op, field << 3 | 0x45, place.offset, ...tail);
    };
    return {
        width, rex, parts, put, load, pass, on,
        call(/** @type {string} */ name, /** @type {Arg[]} */ ...args){
            pass(args);
            load(0, iat(name));
            put(0xff, 0x10); // call [eax]
        },
        /** A method of the COM object a variable points at. @type {(object: string, slot: number,
         *     ...args: Arg[]) => void} */
        method(object, slot, ...args){
            pass([{ of: object }, ...args]);
            load(0, { of: object });
            put(...rex, 0x8b, 0x00, 0xff, 0x90, ...le(slot * width, 4)); // call [[eax]+slot]
        },
        /** The last answer, whole, to memory. @param {number} address */
        keep: address=>on(address, [...rex, 0x89], 0),
    };
}
