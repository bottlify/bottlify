/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Compiler runtime helpers a region runs as instructions of its own.
 *
 * A compiler links the same few helpers into every program it builds, byte
 * for byte, and some are called in a program's hottest loops. MSVC's `_ftol2`
 * -- the float-to-integer conversion every `(int)f` compiles to -- is twenty
 * x87 instructions through a 16-byte aligned frame, where the conversion it
 * computes is one instruction the translator already has. A direct call whose
 * target is such a helper, recognised by the fingerprint of its exact bytes
 * (never by an address, which differs from program to program), is formed as
 * that instruction instead of a call: the same result in the same registers,
 * for every program built with that compiler.
 *
 * `_ftol2` rounds ST0 by the control word, subtracts the rounded value, and
 * moves the result one toward zero by the sign of that difference stored as a
 * single; an integer of 0 or the integer indefinite goes back as it is. With
 * the registers held as doubles that is truncation toward zero -- a difference
 * the single cannot hold would need a double within 2^-149 of an integer
 * other than zero, and a double near a nonzero integer is at least 2^-53 away
 * -- with NaN and anything out of range giving the indefinite, which is
 * `fisttp`: so the call is `fisttp qword [esp-8]` and the two dwords into
 * edx:eax. The helper's own frame lies below esp too, where the call has just
 * written its return address, so the eight bytes written there are bytes the
 * program already gave up. What differs is EFLAGS (the helper's last
 * arithmetic leaves them; a compiled caller never reads them after a call).
 */

import { decode, MODE_64 } from './decode/decoder.js';
import { ARITH_FLAGS } from './decode/flag-bits.js';
import { CRT_DICTIONARY } from './crt-dictionary.js';
import { FNV_OFFSET, FNV_PRIME, POSITION_OFFSET } from './hash.js';
import { flagWordOf } from './decode/flag-word.js';

/**
 * @typedef {Object} RuntimeHelper
 * @property {string} name
 * @property {number} length   the helper's bytes, from its entry to its `ret`; with `spans`,
 *     from the first span's start to the last one's end
 * @property {string} hash     their fingerprint (`fingerprint`, or `maskedFingerprint` with
 *     `spans`)
 * @property {readonly number[]} [body]   what a call to it is formed as, `esp`-relative
 *     (after `does`, when both are given)
 * @property {Crt} [does]      the operation a call to it is formed as (`emit/crt.js`):
 *     done whole, or, where it cannot be done here, the call made as it was
 * @property {32 | 64} [bits]  the code it is: 32-bit unless said
 * @property {readonly (readonly number[])[]} [spans]  where its code lies, `[offset,
 *     length]` from its entry: the code reachable from it, without the tables between
 * @property {readonly number[]} [masks]  the offsets read as zeroes: what differs
 *     between copies linked at two places (`tools/generators/crt-dictionary.mjs`)
 * @property {string} [quick]  the fingerprint of its first `QUICK_BYTES` bytes, masked
 * @property {number} [word]   the offset in it of an absolute address the operation reads
 *     a dword at when it runs (a global the runtime set), taken as linked (`crtWord`)
 * @property {boolean} [wordRip]  `word` is a RIP-relative displacement, its instruction
 *     ending four bytes past it
 * @property {boolean} [shape]  the operation is what these bytes do whatever their masked
 *     ones hold: a short stub too few of whose bytes are its own for a signature to tell it
 *     apart, formed as the test it makes of a global and of its argument, its other way
 *     (where the masked jump goes) made as the call was
 * @property {RuntimeHelper & { at: number, offset?: number }} [via]  a second signature
 *     the helper is told apart by: the code a rel32 at its offset `at` leads to, `offset`
 *     bytes past there -- one entry point of a runtime whose stubs are alike to the byte
 *     and differ only in where they jump (MSVC's `_CIsin`, `_CIcos`, ...)
 * @property {readonly number[]} [lead]   what a call to it is formed as before its
 *     operation's test (`does`): the argument put where the test reads it, below esp
 * @property {boolean} [precise]  formed only while the x87's precision control is double
 *     or extended: the function computes at it, single precision rounding its result
 */

/** A C function's call leaves no arithmetic flag's value. */
const LEFT_UNDEFINED = flagWordOf({ r: 0, w: 0, u: ARITH_FLAGS });

/**
 * What a C runtime function a call is formed as does (`emit/crt.js`):
 *   memmove  copies, the source and destination as they may overlap
 *   memcpy   copies a source and destination that do not overlap; where they
 *            do the call is made as it was, the function's own way with them
 *            being its own
 *   memset   fills with the byte of its second argument
 *   strlen   counts the bytes before the first zero
 *   sqrt     no operation of its own: the call is made as it was unless its
 *            argument is a number not below zero, the `body` after it the square
 *            root (a negative or a NaN sets errno, which only the function does)
 * Each answers as the function does: its result in eax (rax), the source,
 * destination or string the arguments say, the callee-saved registers as
 * they were.
 *
 * And the compiler's own helpers of 32-bit code (`emit/crt.js`): `allmul`, `alldiv`,
 * `aulldiv`, `allrem`, `aullrem`, `alldvrm`, `aulldvrm` (quadwords off the stack,
 * popped), `allshl`, `allshr`, `aullshr` (edx:eax by cl) and `chkstk` (esp down
 * by eax).
 *
 * And `floor` and `ceil`: as `sqrt`, the call made as it was unless the argument is
 * finite, the `body` after it the rounding.
 *
 * @typedef {'memmove' | 'memcpy' | 'memset' | 'strlen' | 'sqrt' | 'floor' | 'ceil'
 *     | 'allmul' | 'alldiv'
 *     | 'aulldiv' | 'allrem' | 'aullrem' | 'alldvrm' | 'aulldvrm' | 'allshl' | 'allshr'
 *     | 'aullshr' | 'chkstk' | 'chkstk64' | 'memcmp' | 'strcmp' | 'memchr' | 'strchr'
 *     | 'ftol2sse' | 'gscookie' | 'gscookie64' | 'cisin' | 'cicos' | 'citan' | 'ciatan'
 *     | 'ciasin' | 'ciacos' | 'cilog' | 'cilog10' | 'ciexp' | 'cipow'} Crt
 */

/**
 * What each operation leaves changed of the registers, as the forming's
 * register model (`emit/memory.js`) takes it: those it writes, and what it
 * moves esp by (`null`: by a count it reads).
 *
 * @type {Readonly<Record<Crt, { writes: readonly number[], esp: number | null }>>}
 */
export const CRT_EFFECTS = Object.freeze({
    memmove: { writes: [0], esp: 0 }, memcpy: { writes: [0], esp: 0 },
    memset: { writes: [0], esp: 0 }, strlen: { writes: [0], esp: 0 }, sqrt: { writes: [], esp: 0 },
    floor: { writes: [], esp: 0 }, ceil: { writes: [], esp: 0 },
    allmul: { writes: [0, 2], esp: 16 }, alldiv: { writes: [0, 2], esp: 16 },
    aulldiv: { writes: [0, 2], esp: 16 }, allrem: { writes: [0, 2], esp: 16 },
    aullrem: { writes: [0, 2], esp: 16 }, alldvrm: { writes: [0, 1, 2, 3], esp: 16 },
    aulldvrm: { writes: [0, 1, 2, 3], esp: 16 }, allshl: { writes: [0, 1, 2], esp: 0 },
    allshr: { writes: [0, 1, 2], esp: 0 }, aullshr: { writes: [0, 1, 2], esp: 0 },
    chkstk: { writes: [0], esp: null }, chkstk64: { writes: [], esp: 0 },
    memcmp: { writes: [0], esp: 0 }, strcmp: { writes: [0], esp: 0 },
    memchr: { writes: [0], esp: 0 }, strchr: { writes: [0], esp: 0 },
    ftol2sse: { writes: [], esp: 0 }, gscookie: { writes: [], esp: 0 },
    gscookie64: { writes: [1], esp: 0 }, cisin: { writes: [], esp: 0 },
    cicos: { writes: [], esp: 0 }, citan: { writes: [], esp: 0 }, ciatan: { writes: [], esp: 0 },
    ciasin: { writes: [], esp: 0 }, ciacos: { writes: [], esp: 0 },
    cilog: { writes: [], esp: 0 }, cilog10: { writes: [], esp: 0 },
    ciexp: { writes: [], esp: 0 }, cipow: { writes: [], esp: 0 },
});

/**
 * MSVC 7.1 and 8's `_ftol2`. Its 117 bytes are its signature whole, no byte
 * masked; the quick key of its first sixteen (taken from a copy a program
 * links) lets `helperAt` turn every other call away without hashing all 117.
 *
 * @type {RuntimeHelper}
 */
export const FTOL2 = Object.freeze({
    name: '_ftol2',
    length: 117,
    hash: '9e06322641c7a9f8',
    spans: Object.freeze([Object.freeze([0, 117])]),
    quick: 'ad4c6c0c8c36fade',
    body: Object.freeze([
        0xdd, 0x4c, 0x24, 0xf8,             // fisttp qword [esp-8]
        0x8b, 0x44, 0x24, 0xf8,             // mov eax, [esp-8]
        0x8b, 0x54, 0x24, 0xfc,             // mov edx, [esp-4]
    ]),
});

/**
 * What a call is formed as, by what it does and the bytes around it: every 32-bit helper is of
 * one, known by `kindOfRoutine`. The Rust emitter's table is made of these.
 * @param {readonly RuntimeHelper[]} helpers
 * @returns {Map<string, RuntimeHelper>}
 */
export const routineKinds = helpers=>{
    const kinds = new Map();
    for (const helper of helpers)
    {
        const key = kindOfRoutine(helper.does ?? helper.name, helper.precise);
        if ((helper.bits ?? 32) === 32 && !kinds.has(key))
        {
            kinds.set(key, helper);
        }
    }
    return kinds;
};

/** @param {string} does  what it does, or its name where it is a body alone
 * @param {boolean} [precise] */
export const kindOfRoutine = (does, precise = false)=>(precise ? `${does}, precise` : does);

/**
 * Every helper a call is looked up against: the compiler's own, and the C
 * runtime's functions of the dictionary (`crt-dictionary.js`).
 * @type {readonly RuntimeHelper[]}
 */
export const RUNTIME_HELPERS = Object.freeze([FTOL2, ...CRT_DICTIONARY]);

/**
 * The fingerprint of `length` bytes at `address`: the two FNV lanes a region's
 * hash takes, so a fingerprint collides no more often than a region does.
 *
 * @param {(address: number) => number} read
 * @param {number} address @param {number} length
 */
export const fingerprint = (read, address, length)=>maskedFingerprint(read, address,
    [[0, length]], []);

/**
 * How many bytes of a function's first span its quick key covers: the look a
 * call's target is turned away by before its whole fingerprint is taken.
 */
export const QUICK_BYTES = 16;

/**
 * The fingerprint of a function's code by its spans -- `[offset, length]` from
 * `address`, in order -- with the bytes at `masks` (offsets, sorted) read as
 * zeroes: what differs between two copies of one function linked at two places
 * (`tools/generators/crt-dictionary.mjs`). The same lanes as `fingerprint`, the position
 * a byte's offset in the spans taken together.
 *
 * @param {(address: number) => number} read
 * @param {number} address
 * @param {readonly (readonly number[])[]} spans
 * @param {readonly number[]} masks
 */
export function maskedFingerprint(read, address, spans, masks){
    maskedHash(read, address, spans, masks);
    const high = lanes[0] * 0x10000 + lanes[1];
    const low = lanes[2] * 0x10000 + lanes[3];
    return high.toString(16).padStart(8, '0') + low.toString(16).padStart(8, '0');
}

/**
 * The two lanes (`hash.js`), each as its high and low 16 bits: the position lane, then
 * FNV-1a's. A 32-bit lane past 2^30 is no small integer where the engine compresses its
 * pointers (as a browser does), and code not yet optimised boxed it at every byte: a
 * lookup's garbage. In halves every value of a step is a small integer.
 */
const lanes = [0, 0, 0, 0];
/** FNV's prime is 2^24 + `PRIME_LOW`. */
const PRIME_LOW = FNV_PRIME - (1 << 24);

/** Both lanes at their offsets. */
function startLanes(){
    lanes[0] = POSITION_OFFSET >>> 16;
    lanes[1] = POSITION_OFFSET & 0xffff;
    lanes[2] = FNV_OFFSET >>> 16;
    lanes[3] = FNV_OFFSET & 0xffff;
}

/**
 * One unit (below 256) into the lane at `at`: `Math.imul(lane ^ unit, FNV_PRIME)`, the
 * prime's 2^24 the low half's low byte moved to the top byte.
 *
 * @param {number} at @param {number} unit
 */
function stepLane(at, unit){
    const low = lanes[at + 1] ^ unit;
    const product = low * PRIME_LOW;
    lanes[at] = lanes[at] * PRIME_LOW + (product >>> 16) + ((low & 0xff) << 8) & 0xffff;
    lanes[at + 1] = product & 0xffff;
}

/** A byte at its place `at` into both lanes (`fnv1aStep`, `positionStep`).
 * @param {number} byte @param {number} at */
function stepBoth(byte, at){
    stepLane(2, byte);
    stepLane(0, byte ^ at & 0xff);
}

const EMPTY_MASKS = Object.freeze(/** @type {number[]} */ ([]));

/** Compare the lanes directly to avoid building a string for each candidate.
 * @param {string} hash */
function matches(hash){
    if (hash.length !== 16)
    {
        return false;
    }
    for (let i = 0; i < 16; i++)
    {
        const digit = lanes[i >>> 2] >>> (12 - (i & 3) * 4) & 15;
        if (hash.charCodeAt(i) !== (digit < 10 ? 48 : 87) + digit)
        {
            return false;
        }
    }
    return true;
}

/**
 * @param {(address: number) => number} read
 * @param {number} address
 * @param {readonly (readonly number[])[] | number} spans  a number for one span at zero
 * @param {readonly number[]} masks
 */
function maskedHash(read, address, spans, masks){
    startLanes();
    let at = 0;
    let mask = 0;
    let next = masks.at(0);
    const count = typeof spans === 'number' ? 1 : spans.length;
    for (let i = 0; i < count; i++)
    {
        const offset = typeof spans === 'number' ? 0 : spans[i][0];
        const length = typeof spans === 'number' ? spans : spans[i][1];
        for (let k = 0; k < length; k++, at++)
        {
            const where = offset + k;
            while (next !== undefined && next < where)
            {
                mask++;
                next = masks.at(mask);
            }
            stepBoth(next === where ? 0 : read(address + where), at);
        }
    }
}

/**
 * Whether `helper`'s code lies at `target`.
 *
 * @param {(address: number) => number} read
 * @param {number} target @param {RuntimeHelper} helper
 * @returns {boolean}
 */
function isAt(read, target, helper){
    const { spans, masks = EMPTY_MASKS, quick, via } = helper;
    if (spans === undefined)
    {
        maskedHash(read, target, helper.length, EMPTY_MASKS);
        return matches(helper.hash);
    }
    if (quick !== undefined)
    {
        maskedHash(read, target, Math.min(QUICK_BYTES, spans[0][1]), masks);
        if (!matches(quick))
        {
            return false;
        }
    }
    maskedHash(read, target, spans, masks);
    if (!matches(helper.hash))
    {
        return false;
    }
    if (via === undefined)
    {
        return true;
    }
    const at = target + via.at;
    const displacement = read(at) | read(at + 1) << 8 | read(at + 2) << 16 | read(at + 3) << 24;
    return isAt(read, at + 4 + displacement + (via.offset ?? 0), via);
}

/**
 * The helper whose bytes lie at `target`, or null.
 *
 * @param {(address: number) => number} read
 * @param {number} target
 * @param {readonly RuntimeHelper[]} [helpers]
 * @param {32 | 64} [bits]  the code's: only helpers of that width are looked for
 * @returns {RuntimeHelper | null}
 */
export function helperAt(read, target, helpers = RUNTIME_HELPERS, bits = 32){
    const { looks, heads, always, candidates } = (lookups.get(helpers) ?? lookupOf(helpers))[bits];
    for (let i = 0; i < heads.length; i++)
    {
        const at = heads[i];
        head[at] = read(target + at);
    }
    let count = 0;
    for (let i = 0; i < always.length; i++)
    {
        candidates[count++] = always[i];
    }
    for (let k = 0; k < looks.length; k++)
    {
        const { length, masks, helpers: keyed } = looks[k];
        // `maskedHash` of the head under this look's masks, from the bytes read once.
        startLanes();
        let mask = 0;
        for (let at = 0; at < length; at++)
        {
            let byte = head[at];
            if (mask < masks.length && masks[mask] === at)
            {
                byte = 0;
                mask++;
            }
            stepBoth(byte, at);
        }
        // `keyOf` of the lanes, from their halves.
        const found = keyed.get((lanes[0] & 0x3fff) << 16 | (lanes[1] ^ lanes[2]));
        if (found !== undefined)
        {
            // Each helper belongs to just one look. Keep matches in dictionary order.
            for (let i = 0; i < found.length; i++)
            {
                let j = count++;
                while (j > 0 && candidates[j - 1] > found[i])
                {
                    candidates[j] = candidates[j - 1];
                    j--;
                }
                candidates[j] = found[i];
            }
        }
    }
    for (let i = 0; i < count; i++)
    {
        const index = candidates[i];
        if (isAt(read, target, helpers[index]))
        {
            return helpers[index];
        }
    }
    return null;
}

/** A target's head as `helperAt` read it: one buffer, as nothing runs between two lookups. */
const head = new Uint8Array(QUICK_BYTES);

/**
 * A function known by its whole code: its name, the operation it does (a `Crt`),
 * its bytes.
 *
 * @typedef {{ name: string, does: string, code: ArrayLike<number>, bits?: 32 | 64 }} KnownRoutine
 */

/**
 * An entry for a function whose whole code is known as bytes -- an engine's own
 * routine in place of a runtime's, written where its export lies -- told by all
 * of them (`helpersAlso`).
 *
 * @param {KnownRoutine} routine
 * @returns {RuntimeHelper}
 */
export function routineHelper({ name, does, code, bits }){
    return Object.freeze({ name, does: /** @type {Crt} */ (does), length: code.length,
        ...bits === 64 ? { bits: /** @type {64} */ (64) } : {},
        hash: fingerprint(at=>code[at] ?? 0, 0, code.length) });
}

/**
 * The quick looks a list of helpers turns a call away by, for each width:
 * helpers whose quick keys cover the same bytes under the same masks share
 * one look, and each look indexes its helpers by their keys. A target's head
 * is read once (`heads`: every byte some look takes), each look hashed from
 * it, and only the helpers whose key that hash finds are looked at whole, in
 * the list's order - formRegion asks this of every call it meets, and the
 * dictionary's sixty-odd keys compared one by one cost 73 thousand machine
 * instructions a call site, a third of forming (`tools/translator/
 * emit-count.mjs`). A helper with no quick key is looked at whole for every
 * target (`always`).
 *
 * @typedef {{ length: number, masks: number[], helpers: Map<number, number[]> }} Look
 * @typedef {{ looks: Look[], heads: number[], always: number[], candidates: number[] }} Lookup
 * @type {WeakMap<readonly RuntimeHelper[], { 32: Lookup, 64: Lookup }>}
 */
const lookups = new WeakMap();

/**
 * A small integer keeps the map lookup unboxed. A hit checks both lanes in full.
 *
 * @param {number} high @param {number} low
 */
const keyOf = (high, low)=>(high ^ low >>> 16) & 0x3fffffff;

/** @param {readonly RuntimeHelper[]} helpers */
function lookupOf(helpers){
    /** @param {32 | 64} bits @returns {Lookup} */
    const widthOf = bits=>{
        /** @type {Look[]} */
        const looks = [];
        /** @type {Map<string, Look>} */
        const byShape = new Map();
        /** @type {number[]} */
        const always = [];
        const heads = new Set();
        helpers.forEach((helper, index)=>{
            if ((helper.bits ?? 32) !== bits)
            {
                return;
            }
            const { spans, masks = [], quick } = helper;
            if (spans === undefined || quick === undefined)
            {
                always.push(index);
                return;
            }
            const length = Math.min(QUICK_BYTES, spans[0][1]);
            const within = masks.filter(mask=>mask < length);
            const shape = `${length}:${within.join(',')}`;
            let look = byShape.get(shape);
            if (look === undefined)
            {
                look = { length, masks: within, helpers: new Map() };
                looks.push(look);
                byShape.set(shape, look);
                for (let at = 0; at < length; at++)
                {
                    if (!within.includes(at))
                    {
                        heads.add(at);
                    }
                }
            }
            const key = keyOf(parseInt(quick.slice(0, 8), 16), parseInt(quick.slice(8), 16));
            const found = look.helpers.get(key);
            if (found === undefined)
            {
                look.helpers.set(key, [index]);
            }
            else
            {
                found.push(index);
            }
        });
        return { looks, heads: [...heads].sort((a, b)=>a - b), always, candidates: [] };
    };
    const made = { 32: widthOf(32), 64: widthOf(64) };
    lookups.set(helpers, made);
    return made;
}

/**
 * Where a helper's bytes lie from its entry: `[first, end)` as offsets.
 *
 * @param {RuntimeHelper} helper
 * @returns {[number, number]}
 */
export function helperExtent(helper){
    const { spans } = helper;
    if (spans === undefined)
    {
        return [0, helper.length];
    }
    return [Math.min(...spans.map(([offset])=>offset)),
        Math.max(...spans.map(([offset, length])=>offset + length))];
}

/**
 * The address a helper's `word` names, as linked: the dword there, or past the
 * end of its instruction by the displacement there (`wordRip`).
 *
 * @param {RuntimeHelper} helper @param {number} target
 * @param {(address: number) => number} read
 */
function wordOf(helper, target, read){
    const at = target + /** @type {number} */ (helper.word);
    const word = [0, 1, 2, 3].reduce((sum, k)=>sum + read(at + k) * 2 ** (8 * k), 0);
    return helper.wordRip === true ? at + 4 + (word | 0) : word;
}

/**
 * The instructions a call to `helper` at `call` is formed as. Each carries the
 * call's own address, so an exit before any of them re-runs the call on the
 * host; the last carries the call's length, so what follows is the call's
 * return address; and each names the helper, whose bytes the region's hash
 * and pages take. A helper's operation (`does`) is one instruction of its own,
 * `crt`, which reads and writes no flag the code after a call may read, and
 * leaves them all undefined as a call does.
 *
 * @param {RuntimeHelper} helper
 * @param {import('./decode/decoder.js').Instruction} call
 * @param {number} target
 * @param {(address: number) => number} [read]  the guest's bytes, for a helper's `word`
 * @returns {import('./decode/decoder.js').Instruction[]}
 */
export function helperInstructions(helper, call, target, read){
    const [first, end] = helperExtent(helper);
    const named = { name: helper.name, address: target + first, length: end - first };
    const body = helper.body ?? [];
    /** @type {import('./decode/decoder.js').Instruction[]} */
    const out = [];
    const mode = (helper.bits ?? 32) === 64 ? MODE_64 : undefined;
    /**
     * Bytes formed as instructions at the call's address, the last one's length the
     * call's where it ends the call (`last`).
     * @param {readonly number[]} bytes @param {boolean} last
     */
    const formed = (bytes, last)=>{
        for (let at = 0; at < bytes.length;)
        {
            const offset = at;
            const decoded = decode(address=>bytes[address - call.eip + offset] ?? 0, call.eip,
                mode);
            if ('refused' in decoded)
            {
                throw new Error(`cork: ${helper.name}'s bytes do not decode at byte ${offset}`);
            }
            at += decoded.length;
            out.push({ ...decoded, length: last && at === bytes.length ? call.length : 0,
                helper: named });
        }
    };
    formed(helper.lead ?? [], false);
    if (helper.does !== undefined)
    {
        out.push({
            eip: call.eip, length: body.length === 0 ? call.length : 0, op: 'crt',
            crt: helper.does, operands: [], size: call.size,
            flags: LEFT_UNDEFINED, faults: 'none',
            memory: false, prefixes: call.prefixes, opcode: call.opcode, helper: named,
            ...out.length === 0 ? {} : { crtLead: out.length },
            ...helper.precise === true ? { crtPrecise: true } : {},
            ...helper.word === undefined || read === undefined ? {}
                : { crtWord: wordOf(helper, target, read),
                    ...helper.wordRip === true ? { crtWordInBlock: true } : {} },
        });
    }
    formed(body, true);
    return out;
}
