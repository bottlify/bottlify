/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The WebAssembly binary encoder: the one place cork writes wasm bytes.
 *
 * A module is built from parts in any order -- types, imports, globals, a
 * function table, functions with their bodies, element segments -- and laid
 * out in the section order the format requires when `toBytes()` is asked. A
 * body is an instruction stream with the block structure checked as it is
 * written, so a `block` left open is an error here, with a line to look at,
 * rather than a validation failure naming a byte offset.
 *
 * Only what the translator emits is here; nothing is generated from a table
 * of every instruction. Numbers are LEB128 as the format wants them, and
 * every helper that takes a signed constant encodes it signed.
 *
 * A branch can be marked unlikely (`Body.unlikely`): the module then carries
 * the `metadata.code.branch_hint` custom section, which an engine that reads
 * it (Chromium 141's V8 does by default, node 22's behind
 * `--experimental-wasm-branch-hinting`) takes to lay the branch's code out of
 * line and to spill there rather than on the path taken; one that does not
 * skips the section.
 */

import { FRAME_ENTRY_BITS } from '@bottlify/cellar';
import { KeptList } from '../kept-list.js';
import { functionReferences } from './calls.js';

/** Value types, by their byte. */
export const ValType = Object.freeze({
    i32: 0x7f, i64: 0x7e, f32: 0x7d, f64: 0x7c, v128: 0x7b, funcref: 0x70,
});

/** The block type of a block that leaves nothing on the stack. */
export const EMPTY = 0x40;

/**
 * The types of a function's locals, by a function after another: emptied, it keeps its room, where
 * a list set to no length gives it up and grows from nothing again.
 */
export class LocalTypes {
    types = new Uint8Array(256);
    length = 0;

    clear(){
        this.length = 0;
    }

    /** @param {number} type */
    push(type){
        if (this.length === this.types.length)
        {
            const { types } = this;
            this.types = new Uint8Array(2 * types.length);
            this.types.set(types);
        }
        this.types[this.length++] = type;
    }

    /** @param {number} index */
    at(index){
        return index < this.length ? this.types[index] : undefined;
    }

    /** @param {number} index @param {number} type */
    set(index, type){
        this.types[index] = type;
    }
}

/** `list` with `one` more: the shared empty list is not written to.
 * @template T @param {T[]} list @param {T} one */
function grownBy(list, one){
    if (list.length === 0)
    {
        return [one];
    }
    list.push(one);
    return list;
}

/** What a function's locals are given as: a list of their types.
 * @typedef {{ readonly length: number, at(index: number): number | undefined }} Locals */

/** Wasm declares runs of equal types, their count first: how many. @param {Locals} locals */
function runsOf(locals){
    let runs = 0;
    for (let i = 0; i < locals.length; i++)
    {
        if (i === 0 || locals.at(i) !== locals.at(i - 1))
        {
            runs++;
        }
    }
    return runs;
}

/** `value` as unsigned LEB128 into `out` at `at`; past it.
 * @param {Uint8Array} out @param {number} at @param {number} value */
function writeUnsigned(out, at, value){
    unsigned(value);
    let rest = value;
    while (rest >= 0x80)
    {
        out[at++] = rest & 0x7f | 0x80;
        rest >>>= 7;
    }
    out[at++] = rest;
    return at;
}

/** The bytes from `from` up to `end` of one buffer to `at` in another, one by one: the engine's
 * own copy takes a view of them, made for it.
 * @param {Uint8Array} out @param {number} at @param {Uint8Array} source @param {number} from
 * @param {number} end */
function copyBytes(out, at, source, from, end){
    for (let i = from; i < end; i++)
    {
        out[at++] = source[i];
    }
}

/**
 * Unsigned LEB128.
 *
 * @param {number} value  0 .. 2^32 - 1
 * @returns {number[]}
 */
export function leb128u(value){
    return appendUnsigned([], value);
}

/** @param {number[]} out @param {number} value */
function appendUnsigned(out, value){
    unsigned(value);
    let rest = value;
    for (;;)
    {
        const byte = rest % 128;
        rest = Math.floor(rest / 128);
        out.push(rest > 0 ? byte | 0x80 : byte);
        if (rest === 0)
        {
            return out;
        }
    }
}

/** @param {number} value */
function unsigned(value){
    if (!Number.isInteger(value) || value < 0 || value > 0xffffffff)
    {
        throw new Error(`encoder: ${value} is not an unsigned 32-bit integer`);
    }
}

/**
 * Signed LEB128 of a 32-bit value (an i32 constant, a branch depth's
 * signed forms are not needed).
 *
 * @param {number} value  -2^31 .. 2^32 - 1, taken as its 32-bit pattern
 * @returns {number[]}
 */
export function leb128s32(value){
    const out = [];
    let rest = value | 0;
    for (;;)
    {
        const byte = rest & 0x7f;
        rest >>= 7;
        const done = (rest === 0 && (byte & 0x40) === 0) || (rest === -1 && (byte & 0x40) !== 0);
        out.push(done ? byte : byte | 0x80);
        if (done)
        {
            return out;
        }
    }
}

/**
 * Signed LEB128 of a 64-bit value.
 *
 * @param {bigint} value
 * @returns {number[]}
 */
export function leb128s64(value){
    const out = [];
    let rest = BigInt.asIntN(64, value);
    for (;;)
    {
        const byte = Number(rest & 0x7fn);
        rest >>= 7n;
        const done = (rest === 0n && (byte & 0x40) === 0) || (rest === -1n && (byte & 0x40) !== 0);
        out.push(done ? byte : byte | 0x80);
        if (done)
        {
            return out;
        }
    }
}

const UTF8 = new TextEncoder();

/** The bytes `leb128u` writes for `value`, below 2^32. @param {number} value */
export const leb128Length = value=>(value < 0x80 ? 1 : value < 0x4000 ? 2 : value < 0x200000 ? 3
    : value < 0x10000000 ? 4 : 5);

/** Signed LEB128 needs one sign bit after the last bit unlike the sign.
 * @param {number} low @param {number} [high] */
export function signedLength(low, high = low >> 31){
    const sign = high >> 31;
    const bits = high === sign ? 32 - Math.clz32(low ^ sign) : 64 - Math.clz32(high ^ sign);
    return 1 + Math.floor(bits / 7);
}

/** @param {string} text @returns {number[]} a name as the format writes one */
function name(text){
    const bytes = UTF8.encode(text);
    return vector([...bytes], bytes.length);
}

/** @param {number[]} bytes @param {number} count @returns {number[]} a vector with its count */
function vector(bytes, count){
    return [...leb128u(count), ...bytes];
}

/** Memory access opcodes by kind, with the natural alignment of each. */
const LOADS = Object.freeze({
    i32: [0x28, 2], i64: [0x29, 3], f32: [0x2a, 2], f64: [0x2b, 3],
    i32_8s: [0x2c, 0], i32_8u: [0x2d, 0], i32_16s: [0x2e, 1], i32_16u: [0x2f, 1],
    i64_8s: [0x30, 0], i64_8u: [0x31, 0], i64_16s: [0x32, 1], i64_16u: [0x33, 1],
    i64_32s: [0x34, 2], i64_32u: [0x35, 2],
});
const STORES = Object.freeze({
    i32: [0x36, 2], i64: [0x37, 3], f32: [0x38, 2], f64: [0x39, 3],
    i32_8: [0x3a, 0], i32_16: [0x3b, 1], i64_8: [0x3c, 0], i64_16: [0x3d, 1], i64_32: [0x3e, 2],
});
/**
 * Atomic memory access, the threads proposal's 0xfe space, by operation and
 * width, with the natural alignment each must be written with: `load_i32`,
 * `store_i32_8`, `add_i32_16`, `cmpxchg_i64` and so on. The read-modify-writes
 * answer the value memory held before.
 */
const ATOMICS = Object.freeze(Object.fromEntries(
    /** @type {[string, number][]} */ ([['load', 0x10], ['store', 0x17], ['add', 0x1e],
        ['sub', 0x25], ['and', 0x2c], ['or', 0x33], ['xor', 0x3a], ['xchg', 0x41],
        ['cmpxchg', 0x48]])
        .flatMap(([operation, base])=>[[`${operation}_i32`, [base, 2]],
            [`${operation}_i64`, [base + 1, 3]], [`${operation}_i32_8`, [base + 2, 0]],
            [`${operation}_i32_16`, [base + 3, 1]]])));
/**
 * The type of the value a store of `kind` writes: `i32_8` an i32, `f64` an f64.
 *
 * @param {string} kind
 */
const valueOf = kind=>(kind.startsWith('i64') ? ValType.i64 : kind.startsWith('f32')
    ? ValType.f32 : kind.startsWith('f64') ? ValType.f64 : ValType.i32);
/** A float constant's little-endian bytes, written here and copied out. */
const FLOAT_BYTES = new Uint8Array(8);
const FLOAT_VIEW = new DataView(FLOAT_BYTES.buffer);
/** A push taken off a body's end (`Body.lift`): an opcode and an operand, six bytes at most. */
const LIFTED = new Uint8Array(6);
/** v128 memory access, as SIMD opcodes: `v128.load` and `v128.store`. */
const SIMD_LOAD = 0;
const SIMD_STORE = 11;
/** An i64's high half, as a mask. */
const HIGH_HALF = -(2n ** 32n);

/** Of a body that calls nothing and hints at nothing, or one that came as bytes.
 * @type {number[]} */
const NOWHERE = [];
/** Lists for where calls are written and hints are, given back by the bodies and modules done
 * with: what is past their count is stale. */
const SPARE_LISTS = /** @type {number[][]} */ ([]);

/** @param {number[]} list  one done with @returns {number[]}  what stands in its place */
function spareList(list){
    if (list !== NOWHERE && SPARE_LISTS.length < 16)
    {
        SPARE_LISTS.push(list);
    }
    return NOWHERE;
}

/** @type {string[]} */
const NO_NAMES = [];
/** Of a module that has none of its own yet. @type {number[][]} */
const NO_ENTRIES = [];
/** @type {{ offset: number, functions: number[] }[]} */
const NO_ELEMENTS = [];

/** Of a function with no locals. @type {Locals} */
const NO_TYPES = Object.freeze([]);
/** @type {{ exportAs?: string, hints?: number[], at?: number }} */
const NO_OPTIONS = Object.freeze({});

/** An import's or an export's kind: a function. */
const FUNCTION = 0;

/** @param {number[]} entry  an import's, its two names under 128 bytes each */
function kindOf(entry){
    const field = 1 + entry[0];
    return entry[field + 1 + entry[field]];
}

/** What `functionReferences` fills. @type {number[]} */
const named = [];

/**
 * A function of a module under construction: where the declarations of its locals and its body,
 * `end` included, lie in the module's buffers; where in the module's `calls` its own begin, and
 * how many, -1 where the body came as bytes; `hints` and `hinted` the same of its hints.
 * @typedef {{ typeIndex: number, locals: Uint8Array, localsAt: number, localsLength: number,
 *     body: Uint8Array, at: number, length: number, hints: number, hinted: number,
 *     calls: number, called: number }} FunctionRow
 */

/** What a function is named by (`Columns.named`): nothing, a text of its own, a region's address,
 * or that for the function of its copies. */
const NAMELESS = 0, BY_TEXT = 1, BY_REGION = 2, BY_COPIES = 3;

/** What a module defines, names and exports, a list a column: past their counts they hold what is
 * stale, and they keep their room for the next module. */
class Columns {
    /** @type {FunctionRow[]} */
    functions = [];
    /** By function index. @type {number[]} */
    named = [];
    /** @type {string[]} */
    texts = [];
    /** @type {number[]} */
    addresses = [];
    /** By export. @type {string[]} */
    fields = [];
    /** @type {number[]} */
    kinds = [];
    /** @type {number[]} */
    indexes = [];
}

/** The builders of modules done with (`ModuleBuilder.done`). @type {ModuleBuilder[]} */
const SPARE_BUILDERS = [];

/** A builder of an empty module, one given back where there is one. What `ModuleBuilder` takes.
 * @param {(length: number) => Uint8Array} [lend] */
export function moduleBuilder(lend){
    return SPARE_BUILDERS.pop()?.begin(lend) ?? new ModuleBuilder(lend);
}

/** The function index written at `at`. @param {Uint8Array} body @param {number} at */
function indexAt(body, at){
    let index = 0;
    for (let shift = 0; ; shift += 7)
    {
        const byte = body[at++];
        index |= (byte & 127) << shift;
        if (byte < 128)
        {
            return index;
        }
    }
}

/** No bytes, shared and never written: a body's touched locals before it touches one, a
 * released body's buffer. */
const NONE = new Uint8Array(0);
const NO_LOCALS = new Int32Array(0);
/** Standalone bodies live outside translation scopes. @param {number} words */
const localWords = words=>new Int32Array(words);
/** A reserved function's body until it is written: `unreachable`. */
const TRAPS = Uint8Array.of(0x00, 0x0b);

/**
 * The buffers of big bodies done with (`Body.release`), by size, for the next body that
 * grows that big: a region's function is written into tens of kilobytes, and a batch of
 * them made and dropped one buffer a region and more as each grew. A body's bytes past its
 * length are never read, so a buffer is taken as it was left.
 * @type {Map<number, Uint8Array[]>}
 */
const SPARE = new Map();
/**
 * The least buffer kept, and how many of a size: as many as bodies grow at once. A typed
 * array of 64 bytes or fewer lives in its object on V8's heap; past that it has a backing
 * store of its own, which a body growing from sixty-four bytes would make and drop at
 * every doubling.
 */
const SPARE_LEAST = 128;
const SPARE_KEPT = 4;
// Four per power of two through 128 KiB, and those of the idle bodies (`BODIES_KEPT`), keep
// less than 1.5 MiB per JS thread.
// A large batch must not set the idle footprint for the rest of the run.
const SPARE_LARGEST = 128 * 1024;
/**
 * A module's bodies are copied one after another into buffers this big (`place`), the
 * largest kept spare, so a batch's are the next batch's.
 */
const CHUNK = SPARE_LARGEST;

/** Drop only idle buffers, returning the bytes released by this thread. */
export function trimBodyBuffers(){
    let bytes = 0;
    for (const [size, buffers] of SPARE)
    {
        bytes += size * buffers.length;
    }
    SPARE.clear();
    for (let i = 0; i < SPARE_BODIES.length; i++)
    {
        bytes += SPARE_BODIES[i].buffer.length;
        SPARE_BODIES[i].buffer = NONE;
    }
    return bytes;
}

/**
 * A buffer of at least `size` bytes: a spare one where one of its size is kept, a power of
 * two from `SPARE_LEAST` on, else one `lend` gives or a new one.
 *
 * @param {number} size @param {(length: number) => Uint8Array} [lend]
 */
function bufferOf(size, lend = undefined){
    if (size < SPARE_LEAST)
    {
        return new Uint8Array(size);
    }
    if (size > SPARE_LARGEST)
    {
        return lend?.(size) ?? new Uint8Array(size);
    }
    const whole = 2 ** Math.ceil(Math.log2(size));
    return SPARE.get(whole)?.pop() ?? lend?.(whole) ?? new Uint8Array(whole);
}

/** A buffer no body writes any more, kept for `bufferOf`. @param {Uint8Array} buffer */
function spare(buffer){
    const size = buffer.length;
    // A lent buffer (`ModuleBuilder.lend`) lies in the run's memory and is not this thread's.
    if (size < SPARE_LEAST || size > SPARE_LARGEST || (size & size - 1) !== 0
        || !(buffer.buffer instanceof ArrayBuffer))
    {
        return;
    }
    let kept = SPARE.get(size);
    if (kept === undefined)
    {
        kept = [];
        SPARE.set(size, kept);
    }
    if (kept.length < SPARE_KEPT)
    {
        kept.push(buffer);
    }
}

/**
 * An instruction stream, with the block nesting checked as it is written.
 *
 * The bytes go straight into a buffer that grows by doubling, each number
 * LEB128-encoded in place: a region's body is thousands of instructions, and
 * building each one's bytes as an array of its own would be most of the cost
 * of emitting it.
 */
/**
 * An address in the process's own range - its executors' state, its tables - as its
 * offset from where the range lies, which a region function is given as a parameter
 * (`Body.range`) and the rest read from the module's first imported global
 * (`RANGE_GLOBAL`): one module, compiled once, serves every process
 * wherever its range lies, and is never moved or copied to be loaded.
 *
 * @typedef {{ place: number }} Placed
 */

/**
 * The global a module with placed addresses reads its range's place from: it imports it
 * first (`importBases`), and `function` refuses a body that reads it otherwise.
 */
export const RANGE_GLOBAL = 0;

/** The import a module's range's place comes from (`RANGE_GLOBAL`). */
export const RANGE_IMPORT = Object.freeze({ module: 'env', field: 'rangeAt' });

const I32_SUB = 0x6b;
/** How many targets the constant and the subtraction that leave them out are worth. */
const START_COST = 4;

/** Where a `br_table`'s targets end, what goes to the fallback after them left out.
 * @param {{ [at: number]: number, length?: number }} depths @param {number} fallback
 * @param {number} [count] */
export function tableEnd(depths, fallback, count = /** @type {number} */ (depths.length)){
    let end = count;
    while (end > 0 && depths[end - 1] === fallback)
    {
        end--;
    }
    return end;
}

/** Where they start: past those to the fallback, where these pay for being left out.
 * @param {{ [at: number]: number }} depths @param {number} fallback @param {number} end */
export function tableStart(depths, fallback, end){
    let first = 0;
    while (first < end && depths[first] === fallback)
    {
        first++;
    }
    return first > START_COST ? first : 0;
}

/**
 * The room a body has from each look at it (`Body.look`: at each instruction of the guest's, and
 * where a control instruction is written) to the next: what is written between is written without a
 * look. The most met was 535 bytes (emit-digest.mjs, 9729 modules), and past it a look throws.
 * A look at every byte, and the growing behind it, was inlined into some hundred functions each:
 * JavaScriptCore keeps a record of every variable for every place one may be left.
 */
const STRETCH = 4096;
/** What a region's fixups add at most: 24 KB is the most met. */
const FIXUPS_MOST = 32 * 1024;
/** What a body begins with, so that one seldom grows. */
const FIRST_ROOM = 2 * STRETCH;

/** The bodies modules drafted and laid out, done with (`ModuleBuilder.draft`, `layout`).
 * @type {Body[]} */
const SPARE_BODIES = [];
const BODIES_KEPT = 4;

export class Body {
    /** @param {number | Uint8Array} [capacity] Initial capacity or storage from the module.
     * @param {(words: number)=>Int32Array} [allocate] */
    constructor(capacity = FIRST_ROOM, allocate = localWords){
        this.buffer = typeof capacity === 'number' ? bufferOf(Math.max(capacity, FIRST_ROOM))
            : capacity;
        /** Up to where a stretch begun has its room: past it `look` grows the body. */
        this.limit = this.buffer.length - STRETCH;
        this.spanStart = 0;
        this.spanHint = 0;
        this.spanCall = 0;
        /** Bytes written. */
        this.size = 0;
        /**
         * Where the last `local.set` ends while it is the body's last instruction and no
         * one has read the body's length since, else -1: a `local.get` of its local then
         * makes it a `local.tee` (`localGet`).
         */
        this.setEnd = -1;
        /** That set's local. */
        this.setLocal = -1;
        /**
         * The constant that set stored where a constant pushed just before it was its value
         * (`setWide`: an i64), else undefined: the same constant pushed again makes the
         * set a tee (`teesConstant`).
         * @type {number | undefined}
         */
        this.setConstant = undefined;
        this.setWide = false;
        /** Where the last constant pushed ends, and which it is. */
        this.constantEnd = -1;
        /** @type {number | undefined} */
        this.constantKey = undefined;
        this.constantWide = false;
        /** Where the last push of a local or a constant starts and ends (`lift`). */
        this.pushAt = -1;
        this.pushEnd = -1;
        /** Where the last `if` without a result ends, and where the branch that is all there is in
         * it does, that branch's depth beside it (`leapAlone`); -1 for none. */
        this.ifEnd = -1;
        this.leapEnd = -1;
        this.leapDepth = 0;
        this.depth = 0;
        // A pair of bits per local, read or written and written.
        this.allocate = allocate;
        /** @type {Int32Array} */
        this.touched = NO_LOCALS;
        /** Where the branches marked unlikely start, in bytes, `hinted` of them, in a list as
         * `calls` is. */
        this.marks = NOWHERE;
        this.hinted = 0;
        /** Where the functions its calls name are written, in bytes, `called` of them: a list of
         * the spare ones from its first call on, what is past them stale. */
        this.calls = NOWHERE;
        this.called = 0;
        /** Whether the body reads where the process's range lies from the global (`rangeAt`). */
        this.ranged = false;
        /** The parameter that carries where the range lies, else -1 (`rangeAt`). */
        this.range = -1;
        /** Who holds the places an instance is given in locals, by their globals (`base`).
         * @type {{ heldBase: (global: number) => number } | null} */
        this.bases = null;
        /**
         * Where the locals written from now on are added too, when given: the
         * region emitter's account of what each block writes.
         * @type {import('./local-set.js').LocalSet | null}
         */
        this.written = null;
        /**
         * Where the locals read before this point's code wrote them are added
         * too, when given, and the locals it wrote at `mustDepth` -- code no
         * branch inside the block skips -- into `must`: the region emitter's
         * account of what a block needs from before it (`planPaths`).
         * @type {import('./local-set.js').LocalSet | null}
         */
        this.exposed = null;
        /** @type {import('./local-set.js').LocalSet | null} */
        this.must = null;
        this.mustDepth = -1;
        /**
         * A space past 4 GiB (cork's `spaceLayout`), when given: the local `whole`
         * holds the i64 address of the access whose i32 low half the code has,
         * the frame's index taken from it (`frameSlot`, `widenGuest`); `frameMask`
         * the frame table's entries less one, as a byte offset; `low` where every
         * address the code takes lies below 4 GiB, its frame found by it alone.
         * @type {{ whole: number, frameMask: number, low: boolean } | null}
         */
        this.space = null;
        /**
         * The frame table every guest access goes through (`framed`):
         * where it lies, the local an address is held in while its frame is
         * read, and a store's values meanwhile (`scratch(type, 1)` the second
         * of a compare-exchange's two).
         * `base` is where the RAM begins in the memory: what of a memarg's offset
         * is the access's own displacement is the rest.
         * `armed`, where not -1, the local of the delta the next access adds in
         * place of looking it up: its group's, found at the group's check.
         * @type {{ at: number | Placed, base: number, address: () => number,
         *     scratch: (type: number, second?: number) => number, armed: number } | null}
         */
        this.frames = null;
        /**
         * A memory64's (Cellar's `address: 'i64'`, its frame entries 8 bytes), when given:
         * every access takes an i64 address. The code's own addresses stay i32 and are
         * widened as each access is made (`widened`) - offsets from the process's range
         * where `ranged` (a placed layout), the range's i64 place added there - all but a
         * guest access's place, the address widened and its frame's i64 delta added
         * (`framed`), and one an access marks `place`. `scratch` holds a store's values
         * meanwhile; `place` where every address the body takes is the memory's already (a
         * helper handed places).
         * @type {{ ranged: boolean, scratch: (type: number, second?: number) => number,
         *     place?: boolean } | null}
         */
        this.memory64 = null;
    }

    /** Begins again as one just made. What `constructor` takes.
     * @param {number | Uint8Array} capacity @param {(words: number)=>Int32Array} [allocate] */
    restart(capacity, allocate = localWords){
        const { buffer } = this;
        this.buffer = NONE;
        this.release();
        const wanted = typeof capacity === 'number' ? Math.max(capacity, FIRST_ROOM) : Infinity;
        if (buffer.length >= wanted)
        {
            this.buffer = buffer;
        }
        else
        {
            buffer !== capacity && spare(buffer);
            this.buffer = typeof capacity === 'number' ? bufferOf(wanted) : capacity;
        }
        this.limit = this.buffer.length - STRETCH;
        this.setLocal = this.pushAt = -1;
        this.setConstant = this.constantKey = undefined;
        this.setWide = this.constantWide = false;
        this.leapDepth = this.depth = 0;
        this.allocate = allocate;
        this.touched = NO_LOCALS;
        this.written = this.exposed = this.must = null;
        this.mustDepth = -1;
        this.space = this.frames = this.memory64 = null;
        return this;
    }

    /** A position may mark a fixup, so a tee cannot fuse across it. */
    get length(){
        this.setEnd = this.pushEnd = this.ifEnd = this.leapEnd = -1;
        return this.size;
    }

    /** Whether the body reads or writes a local. @param {number} index */
    uses(index){
        return (this.touched[index >>> 4] & 1 << ((index & 15) * 2)) !== 0;
    }

    /** Whether the body writes a local. @param {number} index */
    writes(index){
        return (this.touched[index >>> 4] & 2 << ((index & 15) * 2)) !== 0;
    }

    /** @param {number} index @param {number} how  1 read, 3 written */
    touch(index, how){
        const word = index >>> 4;
        if (word >= this.touched.length)
        {
            // A power of two of words, as a table's kept view is met by its length.
            const grown = this.allocate(1 << 32 - Math.clz32(Math.max(word, 15)));
            grown.set(this.touched);
            grown.fill(0, this.touched.length);
            this.touched = grown;
        }
        this.touched[word] |= how << ((index & 15) * 2);
        if (how === 3)
        {
            this.written?.add(index);
            if (this.depth === this.mustDepth)
            {
                this.must?.add(index);
            }
        }
        else if (this.must !== null && !this.must.has(index))
        {
            this.exposed?.add(index);
        }
    }

    /** A body with no such branch, as most small ones, has no list. @param {number} at */
    hint(at){
        if (this.marks === NOWHERE)
        {
            this.marks = SPARE_LISTS.pop() ?? [];
        }
        this.marks[this.hinted++] = at;
    }

    /** Those places, in a list of the caller's. */
    get hints(){
        return this.marks.slice(0, this.hinted);
    }

    /** The next instruction, an `if` or a `br_if`, is a branch rarely taken. */
    unlikely(){
        this.hint(this.size);
        return this;
    }

    /** Room for the next stretch (`STRETCH`). */
    look(){
        if (this.size > this.limit)
        {
            this.grow(0);
        }
        return this;
    }

    /** Room for `count` more bytes and the stretch after them. @param {number} count */
    reserve(count){
        if (this.size + count > this.limit)
        {
            this.grow(count);
        }
    }

    /** @param {number} count */
    grow(count){
        this.whole();
        const grown = bufferOf(Math.max(2 * this.buffer.length, this.size + count + FIRST_ROOM));
        copyBytes(grown, 0, this.buffer, 0, this.size);
        spare(this.buffer);
        this.buffer = grown;
        this.limit = grown.length - STRETCH;
    }

    /** Nothing written lies past the buffer, where the engine drops it without a word. */
    whole(){
        if (this.size > this.buffer.length)
        {
            throw new Error(`encoder: ${this.size - this.limit} bytes written from one look for`
                + ` room to the next (${STRETCH})`);
        }
    }

    /**
     * The body is done with, its bytes taken (`toBytes`): its buffer goes to the next body
     * that grows as big, and this one is left empty, with no room till it is looked for.
     */
    release(){
        spare(this.buffer);
        this.buffer = NONE;
        this.limit = -1;
        this.spanStart = 0;
        this.spanHint = 0;
        this.spanCall = 0;
        this.size = 0;
        this.setEnd = -1;
        this.constantEnd = -1;
        this.pushEnd = -1;
        this.ifEnd = -1;
        this.leapEnd = -1;
        this.marks = spareList(this.marks);
        this.hinted = 0;
        this.calls = spareList(this.calls);
        this.called = 0;
        this.ranged = false;
        this.range = -1;
        this.bases = null;
        return this;
    }

    /** @param {number} value */
    byte(value){
        this.buffer[this.size++] = value;
        return this;
    }

    /** Unsigned LEB128, 0 .. 2^32 - 1. @param {number} value */
    u32(value){
        let rest = value >>> 0;
        while (rest >= 0x80)
        {
            this.buffer[this.size++] = rest & 0x7f | 0x80;
            rest >>>= 7;
        }
        this.buffer[this.size++] = rest;
        return this;
    }

    /** An instruction of one byte and an unsigned number. @param {number} opcode
     * @param {number} value */
    put(opcode, value){
        const { buffer } = this;
        let at = this.size;
        buffer[at++] = opcode;
        let rest = value >>> 0;
        while (rest >= 0x80)
        {
            buffer[at++] = rest & 0x7f | 0x80;
            rest >>>= 7;
        }
        buffer[at++] = rest;
        this.size = at;
        return this;
    }

    /** Signed LEB128 of a 32-bit pattern. @param {number} value */
    s32(value){
        let rest = value | 0;
        while (rest >= 64 || rest < -64)
        {
            this.buffer[this.size++] = rest & 0x7f | 0x80;
            rest >>= 7;
        }
        this.buffer[this.size++] = rest & 0x7f;
        return this;
    }

    /**
     * Where the process's range lies, on the stack: the parameter that carries it in a
     * function that has one (`range`), else the module's global (`RANGE_GLOBAL`).
     */
    rangeAt(){
        if (this.memory64?.ranged === true)
        {
            // The code's addresses are offsets from the range, which each access adds.
            return this.byte(0x41).byte(0);
        }
        return this.rangePlace();
    }

    /** The range's place as the parameter or the global holds it: an i64 in a memory64. */
    rangePlace(){
        if (this.range >= 0)
        {
            return this.localGet(this.range);
        }
        this.ranged = true;
        return this.base(RANGE_GLOBAL);
    }

    /** One of the places an instance is given, on the stack: a region's function holds each it
     * reads in a local (`bases`), any other body reads its global. @param {number} global */
    base(global){
        const local = this.bases === null ? -1 : this.bases.heldBase(global);
        return local < 0 ? this.globalGet(global) : this.localGet(local);
    }

    /** The range's place added to the i32 address on the stack: in a memory64 each access adds it. */
    addRange(){
        return this.memory64?.ranged === true ? this : this.rangePlace().byte(0x6a);
    }

    /**
     * The i32 address under `above` values (two of them, `twice`) made a memory64's: widened,
     * and from the range where its addresses are offsets from it. Nothing for a `place`, an
     * address already the memory's, or in a memory32.
     *
     * @param {number | undefined} above @param {boolean} [twice] @param {boolean} [place]
     */
    widened(above, twice = false, place = false){
        const wide = this.memory64;
        if (wide === null || place || wide.place === true)
        {
            return;
        }
        const top = above === undefined ? -1 : wide.scratch(above);
        const under = twice && above !== undefined ? wide.scratch(above, 1) : -1;
        if (top >= 0)
        {
            this.localSet(top);
        }
        if (under >= 0)
        {
            this.localSet(under);
        }
        // i64.extend_i32_u, and the range's place: i64.add
        this.byte(0xad);
        if (wide.ranged)
        {
            this.rangePlace().byte(0x7c);
        }
        if (under >= 0)
        {
            this.localGet(under);
        }
        if (top >= 0)
        {
            this.localGet(top);
        }
    }

    /** `memory.copy` of the places and the i32 length on the stack. */
    memoryCopy(){
        return this.lengthWidened().put(0xfc, 0x0a).byte(0).byte(0);
    }

    /** `memory.fill` of the place, the byte and the i32 length on the stack. */
    memoryFill(){
        return this.lengthWidened().put(0xfc, 0x0b).byte(0);
    }

    /** A bulk operation's i32 length made a memory64's i64. */
    lengthWidened(){
        return this.memory64 === null ? this : this.byte(0xad);
    }

    /**
     * Consume through `end` in order. A hint at the boundary belongs to the next span,
     * after any fixups there. No tee can cross a fixup, even an empty one.
     * @param {Body} source @param {number} end
     */
    span(source, end){
        const start = source.spanStart;
        if (end < start || end > source.size)
        {
            throw new RangeError('encoder: span outside the remaining body');
        }
        const shift = this.size - start;
        this.reserve(end - start);
        const { buffer, marks, calls } = source;
        for (let i = start; i < end; i++)
        {
            this.buffer[i + shift] = buffer[i];
        }
        while (source.spanHint < source.hinted && marks[source.spanHint] < end)
        {
            this.hint(marks[source.spanHint++] + shift);
        }
        while (source.spanCall < source.called && calls[source.spanCall] < end)
        {
            this.noteCall(calls[source.spanCall++] + shift);
        }
        source.spanStart = end;
        this.size = end + shift;
        this.setEnd = this.constantEnd = this.pushEnd = this.ifEnd = this.leapEnd = -1;
        this.ranged ||= source.ranged;
        return this;
    }

    /** @param {number} opcode @param {number[]} [immediates] */
    op(opcode, immediates){
        if (!Number.isInteger(opcode))
        {
            // A misspelt name would otherwise encode as byte 0: unreachable.
            throw new Error(`encoder: no such opcode (${String(opcode)})`);
        }
        this.byte(opcode);
        if (immediates !== undefined)
        {
            for (let k = 0; k < immediates.length; k++)
            {
                this.buffer[this.size++] = immediates[k];
            }
        }
        return this;
    }

    /** A SIMD instruction by its number in the 0xfd space. @param {number} opcode */
    simd(opcode){
        return this.put(0xfd, opcode);
    }

    /** A vector operation on one lane. @param {number} opcode @param {number} lane */
    simdLane(opcode, lane){
        return this.put(0xfd, opcode).byte(lane);
    }

    /** The bytes of two vectors by their numbers, 16 on the second's.
     * @param {ArrayLike<number>} bytes */
    shuffle(bytes){
        return this.put(0xfd, 13).sixteen(bytes);
    }

    /** @param {ArrayLike<number>} bytes */
    sixteen(bytes){
        for (let k = 0; k < 16; k++)
        {
            this.buffer[this.size++] = bytes[k];
        }
        return this;
    }

    /**
     * A SIMD memory instruction: opcode, memarg and, for the lane forms, the
     * lane index.
     *
     * @param {number} opcode
     * @param {{ align: number, offset: number, lane?: number, memory?: number,
     *     guest?: boolean, place?: boolean }} memarg  align as its log2; `guest` and
     *     `place` as `load`'s
     */
    simdMem(opcode, { align, offset, lane, memory, guest = false, place = false }){
        // A lane's load or store, and a whole store, take the vector above the address.
        const above = lane !== undefined || opcode === SIMD_STORE ? ValType.v128 : undefined;
        memory = guest ? this.guestAddress(above, memory, false, offset) : memory;
        this.widened(above, false, guest || place);
        this.put(0xfd, opcode).memarg(align, offset, memory);
        return lane === undefined ? this : this.byte(lane);
    }

    /**
     * A guest access's address made where it lies in the memory, through the
     * frame table (`framed`); answers the memory the access goes to.
     *
     * @param {number | undefined} above  the type of the value over the address
     * @param {number | undefined} memory
     * @param {boolean} [twice]  two values of that type over it (a compare-exchange)
     * @param {number} [offset]  the access's memarg offset: a guest address's displacement
     * @returns {number | undefined}
     */
    guestAddress(above, memory, twice = false, offset = 0){
        if (this.frames !== null)
        {
            this.framed(above, twice, offset - this.frames.base);
        }
        return memory;
    }

    /**
     * The i32 guest address below the `above` value (two of them, `twice`)
     * made where it lies in the RAM: the delta of the frame the address and
     * the access's displacement fall in added, read from the frame table
     * (`roadmap/mmu.md`). A displacement past the address's own frame (an
     * argument above esp on the stack) finds its own.
     *
     * @param {number | undefined} above @param {boolean} twice @param {number} displacement
     */
    framed(above, twice, displacement){
        const frames = /** @type {NonNullable<Body['frames']>} */ (this.frames);
        // A looked up frame writes locals the value may be read from: it is parked there.
        const lifted = above === undefined || twice || frames.armed < 0 ? 0 : this.lift();
        const top = above === undefined || lifted > 0 ? -1 : frames.scratch(above);
        const under = twice && above !== undefined ? frames.scratch(above, 1) : -1;
        if (top >= 0)
        {
            this.localSet(top);
        }
        if (under >= 0)
        {
            this.localSet(under);
        }
        if (frames.armed >= 0)
        {
            // Its group's frame, found at the group's check: in a memory64 an i64 delta
            // with the address's high half in it.
            if (this.memory64 !== null)
            {
                this.byte(0xad).localGet(frames.armed).byte(0x7c);
            }
            else
            {
                this.localGet(frames.armed).byte(0x6a);
            }
        }
        else
        {
            this.lookUpFrame(frames, displacement);
        }
        if (under >= 0)
        {
            this.localGet(under);
        }
        if (top >= 0)
        {
            this.localGet(top);
        }
        return this.lower(lifted);
    }

    /**
     * The address on the stack with its frame's delta added, looked up. The entry
     * less its low 16 bits (Cellar's `deltaOf`): a frame with a closed page carries
     * CHECK and CLOSED, and less its low two bits it was four bytes off.
     *
     * @param {NonNullable<Body['frames']>} frames @param {number} displacement
     */
    lookUpFrame(frames, displacement){
        const address = frames.address();
        // address + table[(address + displacement) >>> 16]
        this.localTee(address);
        if (this.memory64 !== null)
        {
            // An 8-byte entry's delta is of the whole address: the high half added too.
            this.byte(0xad);
        }
        this.localGet(address);
        if (displacement !== 0)
        {
            this.i32const(displacement).byte(0x6a);
        }
        if (this.memory64 === null)
        {
            return this.frameSlot().loadAt('i32', frames.at).i32const(~FRAME_ENTRY_BITS)
                .byte(0x71).byte(0x6a);
        }
        // i64.and, i64.add
        this.frameSlot().loadAt('i64', frames.at).i64const(~FRAME_ENTRY_BITS)
            .byte(0x83).byte(0x7c);
        return this.space === null || this.space.low ? this
            : this.localGet(this.space.whole).i64const(HIGH_HALF).byte(0x83).byte(0x7c);
    }

    /**
     * The i32 guest address on the stack made the offset of its frame's entry in
     * the frame table: its bits from 16 on, four bytes an entry. A space past
     * 4 GiB takes them from the whole address (`widenGuest`), Cellar's 4-byte
     * entries holding a delta of the low half, and masks them: an address past
     * the space finds an entry inside the table, as a 4 GiB one's does.
     */
    frameSlot(){
        // Four bytes an entry, eight in a memory64.
        const shift = this.memory64 === null ? 2 : 3;
        if (this.space === null || this.space.low)
        {
            return this.i32const(16).byte(0x76).i32const(shift).byte(0x74);
        }
        // i64.const 16 - shift, i64.shr_u, i32.wrap_i64, i32.const mask, i32.and
        return this.widenGuest().i64const(shift === 2 ? 14n : 13n).byte(0x88).byte(0xa7)
            .i32const(this.space.frameMask).byte(0x71);
    }

    /**
     * The i32 guest address on the stack as a space's i64 one: `whole`
     * (`space`) with the i32 for its low half; as it is in 4 GiB. What a helper
     * given a guest address takes in a space past 4 GiB.
     *
     * Written as `whole ^ zext(wrap(whole) ^ address)`, not as the high half
     * or-ed in: where the i32 is `whole`'s own low half - an address computed
     * once and used as it is, the usual access - the engine sees one value
     * xor-ed with itself and the access takes `whole` as it stands, where the
     * halves cut apart and put together again cost it three instructions an
     * access.
     */
    widenGuest(){
        if (this.space === null)
        {
            return this;
        }
        if (this.space.low)
        {
            return this.op(0xad);
        }
        const { whole } = this.space;
        return this.localGet(whole).op(0xa7).op(0x73).op(0xad).localGet(whole).op(0x85);
    }

    unreachable(){
        return this.byte(0x00);
    }

    nop(){
        return this.byte(0x01);
    }

    /** @param {number} type  A value type, or EMPTY. */
    block(type = EMPTY){
        this.depth++;
        return this.look().byte(0x02).byte(type);
    }

    /** @param {number} type */
    loop(type = EMPTY){
        this.depth++;
        return this.look().byte(0x03).byte(type);
    }

    /** The loop that starts `at` made a block, where nothing went back to it.
     * @param {number} at */
    loopAsBlock(at){
        this.buffer[at] = 0x02;
        return this;
    }

    /** @param {number} type */
    if(type = EMPTY){
        this.depth++;
        this.look().byte(0x04).byte(type);
        this.ifEnd = type === EMPTY ? this.size : -1;
        return this;
    }

    else(){
        if (this.depth === 0)
        {
            throw new Error('encoder: else outside any if');
        }
        return this.byte(0x05);
    }

    end(){
        if (this.depth === 0)
        {
            throw new Error('encoder: end with no block open');
        }
        this.depth--;
        if (this.leapEnd === this.size)
        {
            return this.leapAlone();
        }
        return this.look().byte(0x0b);
    }

    /** An `if` of a branch alone is a `br_if`, of which JavaScriptCore holds 9 bytes less. */
    leapAlone(){
        const depth = this.leapDepth;
        this.size = this.ifEnd - 2;
        this.leapEnd = this.ifEnd = -1;
        return this.brIf(depth - 1);
    }

    /** @param {number} depth */
    br(depth){
        const alone = this.ifEnd === this.size && depth > 0;
        this.put(0x0c, depth);
        this.leapEnd = alone ? this.size : -1;
        this.leapDepth = depth;
        return this;
    }

    /** @param {number} depth */
    brIf(depth){
        return this.put(0x0d, depth);
    }

    /**
     * The ends of the table that go where an index past it does are not written: JavaScriptCore
     * holds 12 bytes a target beside the code. Those before the first come off the index, which
     * wraps below it.
     * @param {{ [at: number]: number, length?: number }} depths @param {number} fallback
     * @param {number} [count]  of the depths, a table's
     */
    brTable(depths, fallback, count = /** @type {number} */ (depths.length)){
        this.reserve(5 * count);
        const end = tableEnd(depths, fallback, count);
        const first = tableStart(depths, fallback, end);
        if (first > 0)
        {
            this.i32const(first).byte(I32_SUB);
        }
        this.put(0x0e, end - first);
        for (let i = first; i < end; i++)
        {
            this.u32(depths[i]);
        }
        return this.u32(fallback);
    }

    return(){
        return this.byte(0x0f);
    }

    /** Notes where a function that is called is written. @param {number} at */
    noteCall(at){
        if (this.calls === NOWHERE)
        {
            this.calls = SPARE_LISTS.pop() ?? [];
        }
        this.calls[this.called++] = at;
        return this;
    }

    /** @param {number} functionIndex */
    call(functionIndex){
        return this.look().noteCall(this.size + 1).put(0x10, functionIndex);
    }

    /** @param {number} typeIndex @param {number} table */
    callIndirect(typeIndex, table = 0){
        return this.put(0x11, typeIndex).u32(table);
    }

    /** A tail call. @param {number} functionIndex */
    returnCall(functionIndex){
        return this.noteCall(this.size + 1).put(0x12, functionIndex);
    }

    /** @param {number} typeIndex @param {number} table */
    returnCallIndirect(typeIndex, table = 0){
        return this.put(0x13, typeIndex).u32(table);
    }

    drop(){
        return this.byte(0x1a);
    }

    select(){
        return this.byte(0x1b);
    }

    /**
     * A get just after a set of the same local makes the set a tee: two bytes fewer,
     * the same code.
     *
     * @param {number} index
     */
    localGet(index){
        this.touch(index, 1);
        if (this.setEnd === this.size && this.setLocal === index)
        {
            this.buffer[this.size - leb128Length(index) - 1] = 0x22;
            this.setEnd = -1;
            return this;
        }
        this.pushAt = this.size;
        this.put(0x20, index);
        this.pushEnd = this.size;
        return this;
    }

    /**
     * Takes the last instruction off the body where it pushed a local or a constant and
     * nothing else, answering its bytes' count (0 where it did not): code for what lies
     * under it goes in, then `lower` puts it back. Parked in a scratch local meanwhile it
     * was four bytes more at every store.
     */
    lift(){
        if (this.pushEnd !== this.size)
        {
            return 0;
        }
        const count = this.size - this.pushAt;
        for (let i = 0; i < count; i++)
        {
            LIFTED[i] = this.buffer[this.pushAt + i];
        }
        this.size = this.pushAt;
        this.setEnd = this.constantEnd = this.pushEnd = -1;
        return count;
    }

    /** The push `lift` took off, back on top. @param {number} count */
    lower(count){
        for (let i = 0; i < count; i++)
        {
            this.buffer[this.size++] = LIFTED[i];
        }
        return this;
    }

    /** @param {number} index */
    localSet(index){
        this.touch(index, 3);
        this.setConstant = this.constantEnd === this.size ? this.constantKey : undefined;
        this.setWide = this.constantWide;
        this.put(0x21, index);
        this.setEnd = this.size;
        this.setLocal = index;
        return this;
    }

    /**
     * Whether a constant pushed now is the one the last instruction, a set, stored: the
     * set is then made a tee, which leaves it, and nothing is written. Noted as the last
     * constant either way.
     *
     * @param {number} key @param {boolean} wide  whether it is an i64
     */
    teesConstant(key, wide){
        const fused = this.setEnd === this.size && this.setConstant === key
            && this.setWide === wide;
        if (fused)
        {
            this.buffer[this.size - leb128Length(this.setLocal) - 1] = 0x22;
            this.setEnd = -1;
        }
        this.constantKey = key;
        this.constantWide = wide;
        return fused;
    }

    /** @param {number} index */
    localTee(index){
        this.touch(index, 3);
        return this.put(0x22, index);
    }

    /** @param {number} index */
    globalGet(index){
        return this.put(0x23, index);
    }

    /** @param {number} index */
    globalSet(index){
        return this.put(0x24, index);
    }

    /**
     * A memarg: the alignment's log2 and the offset, and a memory other than
     * the first (multi-memory) as the alignment's bit 6 and the memory's index.
     *
     * @param {number} align @param {number} offset @param {number} [memory]
     */
    memarg(align, offset, memory){
        const written = memory ? this.u32(align | 0x40).u32(memory) : this.u32(align);
        return offset <= 0xffffffff ? written.u32(offset) : written.u53(offset);
    }

    /** Unsigned LEB128 of a whole number past 2^32: a memory64's offset. @param {number} value */
    u53(value){
        let rest = value;
        while (rest >= 0x80)
        {
            this.byte(rest % 0x80 | 0x80);
            rest = Math.floor(rest / 0x80);
        }
        return this.byte(rest);
    }

    /**
     * @param {keyof typeof LOADS} kind
     * @param {{ offset?: number | Placed, align?: number, memory?: number,
     *     guest?: boolean, place?: boolean }} [options]
     *     `align` as log2, natural by default; `memory` the module's memory, the first by
     *     default; `guest` for an access to the guest's RAM at an i32 address, through the
     *     frame table (`guestAddress`); a placed `offset` the address on the stack
     *     moved to where the process's range lies first; `place` for an address that is
     *     the memory's already (`memory64`)
     */
    load(kind, { offset = 0, align, memory, guest = false, place = false } = {}){
        const opcode = LOADS[kind][0], natural = LOADS[kind][1];
        if (typeof offset !== 'number')
        {
            if (guest)
            {
                throw new Error('encoder: a guest access at a placed offset');
            }
            this.addRange();
            offset = offset.place;
        }
        memory = guest ? this.guestAddress(undefined, memory, false, offset) : memory;
        this.widened(undefined, false, guest || place);
        return this.byte(opcode).memarg(align ?? natural, offset, memory);
    }

    /**
     * `load(kind, { offset })`, the emitter's common access, with no options object made
     * for it: an object a load, thousands a region, was garbage left by every translation.
     *
     * @param {keyof typeof LOADS} kind @param {number | Placed | undefined} offset
     */
    loadAt(kind, offset){
        if (typeof offset !== 'number')
        {
            return this.load(kind, { offset });
        }
        const entry = LOADS[kind];
        this.widened(undefined, false, false);
        return this.byte(entry[0]).memarg(entry[1], offset, undefined);
    }

    /**
     * `store(kind, { offset })` with no options object made (`loadAt`).
     * @param {keyof typeof STORES} kind @param {number | undefined} offset
     */
    storeAt(kind, offset){
        if (typeof offset !== 'number')
        {
            return this.store(kind, { offset });
        }
        const entry = STORES[kind];
        this.widened(valueOf(kind), false, false);
        return this.byte(entry[0]).memarg(entry[1], offset, undefined);
    }

    /**
     * A store at a placed address puts the range's place into the address itself
     * (`i32const` of a `Placed`): the value lies over it here.
     *
     * @param {keyof typeof STORES} kind
     * @param {{ offset?: number, align?: number, memory?: number,
     *     guest?: boolean, place?: boolean }} [options]
     */
    store(kind, { offset = 0, align, memory, guest = false, place = false } = {}){
        const opcode = STORES[kind][0], natural = STORES[kind][1];
        memory = guest ? this.guestAddress(valueOf(kind), memory, false, offset) : memory;
        this.widened(valueOf(kind), false, guest || place);
        return this.byte(opcode).memarg(align ?? natural, offset, memory);
    }

    /**
     * An atomic access (`ATOMICS`): sequentially consistent, and a trap where
     * the address is not a multiple of its width -- the caller tests that first.
     *
     * @param {string} kind
     * @param {{ offset?: number, memory?: number, guest?: boolean, place?: boolean }} [options]
     */
    atomic(kind, { offset = 0, memory, guest = false, place = false } = {}){
        const entry = ATOMICS[/** @type {keyof typeof ATOMICS} */ (kind)];
        if (entry === undefined)
        {
            throw new Error(`encoder: no such atomic (${kind})`);
        }
        const opcode = entry[0], natural = entry[1];
        const above = kind.startsWith('load') ? undefined : valueOf(kind.replace(/^[a-z]+_/, ''));
        const twice = kind.startsWith('cmpxchg');
        memory = guest ? this.guestAddress(above, memory, twice, offset) : memory;
        this.widened(above, twice, guest || place);
        return this.put(0xfe, opcode).memarg(natural, offset, memory);
    }

    /** `atomic.fence`: every access before it is seen before any after it. */
    atomicFence(){
        return this.put(0xfe, 0x03).byte(0);
    }

    /** @param {{ offset?: number, align?: number, memory?: number,
     *     guest?: boolean, place?: boolean }} [options] */
    loadV128({ offset = 0, align = 4, memory, guest = false, place = false } = {}){
        memory = guest ? this.guestAddress(undefined, memory, false, offset) : memory;
        this.widened(undefined, false, guest || place);
        return this.put(0xfd, SIMD_LOAD).memarg(align, offset, memory);
    }

    /** @param {{ offset?: number, align?: number, memory?: number,
     *     guest?: boolean, place?: boolean }} [options] */
    storeV128({ offset = 0, align = 4, memory, guest = false, place = false } = {}){
        memory = guest ? this.guestAddress(ValType.v128, memory, false, offset) : memory;
        this.widened(ValType.v128, false, guest || place);
        return this.put(0xfd, SIMD_STORE).memarg(align, offset, memory);
    }

    /** `loadV128({ offset })` with no options object made (`loadAt`). @param {number} offset */
    loadV128At(offset){
        this.widened(undefined, false, false);
        return this.put(0xfd, SIMD_LOAD).memarg(4, offset, undefined);
    }

    /** `storeV128({ offset })` so. @param {number} offset */
    storeV128At(offset){
        this.widened(ValType.v128, false, false);
        return this.put(0xfd, SIMD_STORE).memarg(4, offset, undefined);
    }

    /** A placed `value` is where the process's range lies, past it by its offset.
     * @param {number | Placed} value */
    i32const(value){
        if (typeof value === 'number')
        {
            if (!this.teesConstant(value | 0, false))
            {
                this.pushAt = this.size;
                this.byte(0x41).s32(value);
                this.pushEnd = this.size;
            }
            this.constantEnd = this.size;
            return this;
        }
        if (this.memory64?.ranged === true)
        {
            // An offset from the range, which each access adds (`widened`).
            return this.byte(0x41).s32(value.place);
        }
        return value.place === 0 ? this.rangeAt()
            : this.rangeAt().byte(0x41).s32(value.place).byte(0x6a);
    }

    /** A signed immediate assembled from lanes, without a bigint per byte.
     * @param {number} low @param {number} high */
    i64Parts(low, high){
        let n = signedLength(low, high);
        this.byte(0x42);
        while (--n > 0)
        {
            this.buffer[this.size++] = low & 127 | 128;
            low = low >>> 7 | high << 25;
            high >>= 7;
        }
        this.buffer[this.size++] = low & 127;
        return this;
    }

    /** An i64 of two dwords. @param {number} low @param {number} high */
    i64Of(low, high){
        return high === low >> 31 ? this.i64const(low) : this.i64Parts(low, high);
    }

    /** @param {number | bigint} value  a number an integer below 2^53: no BigInt made for it */
    i64const(value){
        // A value an i32 holds has the same signed LEB128 at 64 bits: written as one,
        // with no BigInt made a byte and no array of the bytes.
        if (value >= -0x80000000 && value <= 0x7fffffff)
        {
            const small = Number(value);
            if (!this.teesConstant(small, true))
            {
                this.pushAt = this.size;
                this.byte(0x42).s32(small);
                this.pushEnd = this.size;
            }
            this.constantEnd = this.size;
            return this;
        }
        if (typeof value === 'number')
        {
            return this.i64Parts(value | 0, Math.floor(value / 2 ** 32) | 0);
        }
        return this.i64Parts(Number(BigInt.asIntN(32, value)),
            Number(BigInt.asIntN(32, value >> 32n)));
    }

    /** @param {number} value */
    f32const(value){
        FLOAT_VIEW.setFloat32(0, value, true);
        this.buffer[this.size++] = 0x43;
        for (let i = 0; i < 4; i++)
        {
            this.buffer[this.size++] = FLOAT_BYTES[i];
        }
        return this;
    }

    /** @param {number} value */
    f64const(value){
        FLOAT_VIEW.setFloat64(0, value, true);
        this.buffer[this.size++] = 0x44;
        for (let i = 0; i < 8; i++)
        {
            this.buffer[this.size++] = FLOAT_BYTES[i];
        }
        return this;
    }

    /** Sixteen bytes as a v128 constant. @param {Uint8Array | number[]} lanes */
    v128const(lanes){
        if (lanes.length !== 16)
        {
            throw new Error('encoder: a v128 constant is sixteen bytes');
        }
        return this.put(0xfd, 12).sixteen(lanes);
    }

    /** The bytes written so far, a copy. */
    get bytes(){
        return this.buffer.slice(0, this.size);
    }

    /** The finished body's instructions, `end` included. @returns {Uint8Array<ArrayBuffer>} */
    toBytes(){
        if (this.depth !== 0)
        {
            throw new Error(`encoder: block left open (${this.depth} deep)`);
        }
        this.whole();
        const out = new Uint8Array(this.size + 1);
        copyBytes(out, 0, this.buffer, 0, this.size);
        out[this.size] = 0x0b;
        return out;
    }
}

/**
 * A module under construction.
 */
export class ModuleBuilder {
    columns = new Columns();
    /** Signatures by type index, as "params|results" keys: the prepared imports' own list
     * (`useImports`) while `typesShared`, copied before it grows. @type {string[]} */
    types = NO_NAMES;
    typesShared = true;
    /** The fields of the functions imported, by index, shared so too. @type {string[]} */
    functionFields = NO_NAMES;
    fieldsShared = true;
    /** @type {ReturnType<ModuleBuilder['preparedImports']> | undefined} */
    prefix = undefined;
    /** @type {number[][]} */
    typeBytes = NO_ENTRIES;
    /** Import entries, in declaration order. @type {number[][]} */
    imports = NO_ENTRIES;
    /** @type {{ offset: number, functions: number[] }[]} */
    elements = NO_ELEMENTS;
    importedFunctions = 0;
    importedGlobals = 0;
    /** Whether its first global is where the process's range lies (`RANGE_GLOBAL`). */
    importsRange = false;
    importedTable = false;
    /** @type {number | null} */
    tableMin = null;
    /** How many functions it defines, how many exports it has, how many globals of its own. */
    defined = 0;
    exported = 0;
    globals = 0;
    /** Those globals as the module has them, one after another. */
    globalBytes = new Body();
    /** By function, where in its body the functions it calls are written, `called` in all.
     * @type {number[]} */
    calls = [];
    called = 0;
    /** And where in it its hints are, `hinted` in all. @type {number[]} */
    hints = [];
    hinted = 0;
    /**
     * The buffers the bodies lie in until `toBytes` lays them out into the module and
     * gives these to the next bodies: chunks a body is copied into after the others
     * (`place`), and one of its own for a big body. One buffer of every body
     * that doubled as it grew left a copy of the batch in each buffer it outgrew.
     * @type {KeptList<Uint8Array>}
     */
    held = new KeptList();
    /** The chunk bodies are copied into now, and its bytes taken. @type {Uint8Array} */
    chunk = NONE;
    chunkUsed = 0;
    /** The buffers of a draft and of a layout past the spare ones, for this module's next.
     * @type {Uint8Array} */
    scratch = NONE;
    /** @type {Uint8Array} */
    wide = NONE;
    /** The body `layout` gave last, until `function` takes it. @type {Body | null} */
    laid = null;
    /** Whether `toBytes` has been asked: the bodies' buffers are given back then. */
    encoded = false;
    /** Functions named, of those below `namesEnd`: reserved ones out of order. */
    named = 0;
    namesEnd = 0;

    /** @param {(length: number) => Uint8Array} [lend]  gives buffers for the module's bytes
     *     and for bodies past the spare ones, the lender's again once the module is done with */
    constructor(lend = undefined){
        this.lend = lend;
    }

    /** Of an empty module again, encoded as it is. @param {(length: number) => Uint8Array} [lend] */
    begin(lend = undefined){
        this.lend = lend;
        // Copied before either grows, as a prefix's are.
        this.types = this.functionFields = NO_NAMES;
        this.typesShared = this.fieldsShared = true;
        this.prefix = undefined;
        this.typeBytes = this.imports = NO_ENTRIES;
        this.elements = NO_ELEMENTS;
        this.importedFunctions = this.importedGlobals = 0;
        this.importsRange = this.importedTable = false;
        this.tableMin = null;
        this.defined = this.exported = this.globals = 0;
        this.called = this.hinted = 0;
        this.chunkUsed = 0;
        this.encoded = false;
        this.named = this.namesEnd = 0;
        return this;
    }

    /** Nobody asks it any more, encoded: the next module's (`moduleBuilder`). */
    done(){
        if (!this.encoded)
        {
            throw new Error('encoder: a module given back before it was encoded');
        }
        if (SPARE_BUILDERS.length < BODIES_KEPT)
        {
            SPARE_BUILDERS.push(this.begin());
        }
    }

    /** Pack the common prefix once. More types or imports follow it in each module. */
    preparedImports(){
        if (this.prefix)
        {
            throw new Error('encoder: imports already prepared');
        }
        return {
            types: this.types.slice(), typeBytes: Uint8Array.from(this.typeBytes.flat()),
            imports: this.imports, functionFields: this.functionFields,
            importedFunctions: this.importedFunctions, importedGlobals: this.importedGlobals,
            importsRange: this.importsRange, importedTable: this.importedTable,
        };
    }

    /** @param {ReturnType<ModuleBuilder['preparedImports']>} prefix */
    useImports(prefix){
        if (this.prefix || this.types.length || this.imports.length || this.defined > 0
            || this.globals > 0 || this.tableMin !== null)
        {
            throw new Error('encoder: prepared imports need an empty module');
        }
        this.prefix = prefix;
        this.types = prefix.types;
        this.typesShared = true;
        this.functionFields = prefix.functionFields;
        this.fieldsShared = true;
        this.importedFunctions = prefix.importedFunctions;
        this.importedGlobals = prefix.importedGlobals;
        this.importsRange = prefix.importsRange;
        this.importedTable = prefix.importedTable;
    }

    /**
     * A function type, deduplicated.
     *
     * @param {{ params: number[], results: number[] }} signature
     * @returns {number} the type index
     */
    type({ params, results }){
        const key = `${params.join(',')}|${results.join(',')}`;
        const known = this.types.indexOf(key);
        if (known >= 0)
        {
            return known;
        }
        if (this.typesShared)
        {
            this.types = this.types.slice();
            this.typesShared = false;
        }
        this.types.push(key);
        this.typeBytes = grownBy(this.typeBytes,
            [0x60, ...vector(params, params.length), ...vector(results, results.length)]);
        return this.types.length - 1;
    }

    /**
     * @param {string} module @param {string} field
     * @param {{ min: number, max?: number, shared?: boolean, index64?: boolean }} limits  in
     *     pages; `index64` for a `memory64` memory, addressed with i64
     */
    importMemory(module, field, { min, max, shared = false, index64 = false }){
        const flag = (max === undefined ? 0 : 1) | (shared ? 2 : 0) | (index64 ? 4 : 0);
        const limits = [flag, ...leb128u(min), ...(max === undefined ? [] : leb128u(max))];
        this.imports = grownBy(this.imports,
            [...name(module), ...name(field), 0x02, ...limits]);
        return this;
    }

    /**
     * @param {string} module @param {string} field @param {number} typeIndex
     * @returns {number} the function index
     */
    importFunction(module, field, typeIndex){
        if (this.defined > 0)
        {
            throw new Error('encoder: imports come before functions, which index after them');
        }
        this.imports = grownBy(this.imports,
            [...name(module), ...name(field), FUNCTION, ...leb128u(typeIndex)]);
        if (this.fieldsShared)
        {
            this.functionFields = this.functionFields.slice();
            this.fieldsShared = false;
        }
        this.functionFields.push(field);
        return this.importedFunctions++;
    }

    /**
     * @param {string} module @param {string} field @param {number} valType @param {boolean} mutable
     * @returns {number} the global index
     */
    importGlobal(module, field, valType, mutable){
        if (this.globals > 0)
        {
            throw new Error('encoder: imported globals come before defined ones');
        }
        this.imports = grownBy(this.imports,
            [...name(module), ...name(field), 0x03, valType, mutable ? 1 : 0]);
        if (this.importedGlobals === RANGE_GLOBAL && module === RANGE_IMPORT.module
            && field === RANGE_IMPORT.field)
        {
            this.importsRange = true;
        }
        return this.importedGlobals++;
    }

    /**
     * A defined global with a constant initialiser.
     *
     * @param {number} valType @param {boolean} mutable @param {number | bigint} init
     * @returns {number} the global index
     */
    global(valType, mutable, init){
        const initial = this.globalBytes.look().byte(valType).byte(mutable ? 1 : 0);
        switch (valType)
        {
            case ValType.i32: initial.i32const(Number(init)); break;
            case ValType.i64: initial.i64const(init); break;
            case ValType.f32: initial.f32const(Number(init)); break;
            case ValType.f64: initial.f64const(Number(init)); break;
            default:
                throw new Error(`encoder: no initialiser for value type 0x${valType.toString(16)}`);
        }
        initial.byte(0x0b);
        return this.importedGlobals + this.globals++;
    }

    /** One funcref table. @param {number} min */
    table(min){
        if (this.tableMin !== null || this.importedTable)
        {
            throw new Error('encoder: one table');
        }
        this.tableMin = min;
        return 0;
    }

    /**
     * The one table, imported instead: the host's, shared between modules.
     *
     * @param {string} module @param {string} field @param {number} min
     * @returns {number} the table index
     */
    importTable(module, field, min){
        if (this.tableMin !== null || this.importedTable)
        {
            throw new Error('encoder: one table');
        }
        this.importedTable = true;
        this.imports = grownBy(this.imports,
            [...name(module), ...name(field), 0x01, ValType.funcref, 0x00,
                ...leb128u(min)]);
        return 0;
    }

    /**
     * A function's index handed out before its body is written, for a function
     * written first that calls it: `function` with `at` writes it there. Until
     * then it is a function of that type that traps, so a module whose writer
     * failed between the two is still whole.
     *
     * @param {number} typeIndex
     * @returns {number} the function index
     */
    reserveFunction(typeIndex){
        const index = this.importedFunctions + this.defined;
        const row = this.rowAt(this.defined++);
        this.store(row, TRAPS);
        this.declare(row, NO_TYPES);
        row.typeIndex = typeIndex;
        row.hints = row.hinted = row.calls = row.called = 0;
        return index;
    }

    /**
     * @param {number} typeIndex
     * @param {Locals} locals  value types, one entry per local
     * @param {Body | Uint8Array} body  a finished body, which the module takes with its
     *     `end` and releases (`Body.release`); or a body's bytes as `Body.toBytes()` gives
     *     them, copied
     * @param {{ exportAs?: string, hints?: number[], at?: number }}
     *     [options]  hints: of a body given as bytes, its `hints`; at: an index
     *     `reserveFunction` handed out, written here
     * @returns {number} the function index
     */
    function(typeIndex, locals, body, { exportAs, hints = NOWHERE, at = undefined } = NO_OPTIONS){
        if (body instanceof Body && hints !== NOWHERE)
        {
            throw new Error('encoder: a body has its own hints (`Body.hint`)');
        }
        if (body instanceof Body && body.ranged && !this.importsRange)
        {
            throw new Error('encoder: a body reads where the process\'s range lies, and the'
                + ' module does not import it as its first global (`RANGE_GLOBAL`)');
        }
        const index = at ?? this.importedFunctions + this.defined;
        const called = body instanceof Body ? body.called : -1;
        const calls = this.noteCalls(body instanceof Body ? body.calls : NOWHERE, called);
        const hinted = body instanceof Body ? body.hinted : hints.length;
        const from = this.noteHints(body instanceof Body ? body.marks : hints, hinted);
        const row = this.rowAt(index - this.importedFunctions);
        this.store(row, body);
        this.declare(row, locals);
        row.typeIndex = typeIndex;
        row.hints = from;
        row.hinted = hinted;
        row.calls = calls;
        row.called = called;
        if (at === undefined)
        {
            this.defined++;
        }
        if (exportAs !== undefined)
        {
            this.exportFunction(exportAs, index);
        }
        return index;
    }

    /** The row of the function `at` from the first defined. @param {number} at */
    rowAt(at){
        return this.columns.functions[at] ??= { typeIndex: 0, locals: NONE, localsAt: 0,
            localsLength: 0, body: NONE, at: 0, length: 0, hints: 0, hinted: 0, calls: 0,
            called: 0 };
    }

    /** Lets go of the functions past the first `count`. @param {number} count */
    keepFirst(count){
        this.defined = count;
    }

    /** The declarations of a function's locals, after its body, which `layout` may have begun at
     * the chunk's end. @param {FunctionRow} row @param {Locals} locals */
    declare(row, locals){
        const runs = runsOf(locals);
        this.room(5 + 6 * runs);
        const { chunk } = this;
        let at = writeUnsigned(chunk, this.chunkUsed, runs);
        for (let i = 0; i < locals.length;)
        {
            const first = i++;
            const type = /** @type {number} */ (locals.at(first));
            while (i < locals.length && locals.at(i) === type)
            {
                i++;
            }
            at = writeUnsigned(chunk, at, i - first);
            chunk[at++] = type;
        }
        row.locals = chunk;
        row.localsAt = this.chunkUsed;
        row.localsLength = at - this.chunkUsed;
        this.chunkUsed = at;
    }

    /** Keeps where a function's calls are written. @param {number[]} calls
     * @param {number} called @returns {number}  where they begin in `calls` */
    noteCalls(calls, called){
        const from = this.called;
        for (let k = 0; k < called; k++)
        {
            this.calls[this.called++] = calls[k];
        }
        return from;
    }

    /** Keeps where a function's hints are. @param {number[]} hints
     * @param {number} hinted @returns {number}  where they begin in `hints` */
    noteHints(hints, hinted){
        const from = this.hinted;
        for (let k = 0; k < hinted; k++)
        {
            this.hints[this.hinted++] = hints[k];
        }
        return from;
    }

    /** The hints of a function, from its code's first byte on. @param {number} index */
    hintsOf(index){
        const { hints, hinted } = this.columns.functions[index - this.importedFunctions];
        return this.hints.slice(hints, hints + hinted);
    }

    /** A function as another module has it, its locals' declarations and its code in one, copied.
     * @param {number} typeIndex @param {Uint8Array} bytes
     * @param {number[]} hints  counted from the declarations on
     * @param {number[]} calls  where the functions it calls are written, counted so too
     * @param {number} called  how many */
    whole(typeIndex, bytes, hints, calls, called){
        const row = this.rowAt(this.defined);
        this.store(row, bytes);
        row.localsLength = 0;
        row.typeIndex = typeIndex;
        row.hints = this.noteHints(hints, hints.length);
        row.hinted = hints.length;
        row.calls = this.noteCalls(calls, called);
        row.called = called;
        this.defined++;
    }

    /**
     * A body's bytes kept until the module is encoded, `end` included; a Body is released.
     *
     * @param {FunctionRow} row @param {Body | Uint8Array} body
     */
    store(row, body){
        if (this.encoded)
        {
            throw new Error('encoder: a function added to a module already encoded');
        }
        if (!(body instanceof Body))
        {
            this.place(row, body, body.length);
            return;
        }
        if (body.depth !== 0)
        {
            throw new Error(`encoder: block left open (${body.depth} deep)`);
        }
        body.byte(0x0b).whole();
        this.place(row, body.buffer, body.length);
        if (body !== this.laid)
        {
            body.release();
            return;
        }
        this.laid = null;
        if (body.buffer.length > SPARE_LARGEST)
        {
            this.wide = body.buffer;
        }
        this.idle(body);
    }

    /** A large draft can serve the next function in this batch without
     * raising the ceiling for buffers kept between batches. @param {number} capacity
     * @param {(words: number)=>Int32Array} [allocate] Scratch for this function only. */
    draft(capacity, allocate){
        const buffer = this.scratch;
        this.scratch = NONE;
        // The largest kept, whatever it is for: one that has to grow is a rare thing then.
        return this.body(buffer.length ? buffer : Math.max(capacity, SPARE_LARGEST),
            allocate);
    }

    /** A body of this module's, one done with where there is one. What `Body` takes.
     * @param {number | Uint8Array} capacity @param {(words: number)=>Int32Array} [allocate] */
    body(capacity, allocate){
        return SPARE_BODIES.pop()?.restart(capacity, allocate) ?? new Body(capacity, allocate);
    }

    /** Nobody writes or reads it any more. It keeps its buffer: the chunks of a large batch took
     * each one spared, and the next layout made its own anew. @param {Body} body */
    idle(body){
        if (SPARE_BODIES.length === BODIES_KEPT)
        {
            body.release();
            return;
        }
        // Of the region it was of it keeps nothing.
        SPARE_BODIES.push(body.restart(body.buffer.length > SPARE_LARGEST ? NONE : body.buffer));
    }

    /** What `draft` gave goes on in what `layout` did, and is done with.
     * @param {Body} source @param {Body} out */
    finishLayout(source, out){
        out.span(source, source.length);
        if (source.buffer.length > SPARE_LARGEST)
        {
            this.scratch = source.buffer;
        }
        this.idle(source);
    }

    /**
     * The body `source` goes on in once its fixups are known (`finishLayout`), with room for
     * those: `function` copies it into the module, once.
     * @param {Body} source
     */
    layout(source){
        if (source.depth !== 0)
        {
            throw new Error(`encoder: block left open (${source.depth} deep)`);
        }
        if (this.encoded)
        {
            throw new Error('encoder: layout after encoding');
        }
        const wanted = Math.max(SPARE_LARGEST, source.length + FIXUPS_MOST + FIRST_ROOM);
        const wide = this.wide.length >= wanted;
        this.laid = this.body(wide ? this.wide : wanted, source.allocate);
        this.wide = wide ? NONE : this.wide;
        return this.laid;
    }

    /** @param {number} length */
    room(length){
        if (this.chunkUsed + length > this.chunk.length)
        {
            this.chunk = bufferOf(CHUNK, this.lend);
            this.chunkUsed = 0;
            this.held.push(this.chunk);
        }
    }

    /** Copies a body into the chunk.
     * @param {FunctionRow} row @param {Uint8Array} bytes @param {number} length */
    place(row, bytes, length){
        if (length > CHUNK / 2)
        {
            // A buffer of its own, to the byte: the chunk's end is another's.
            const own = this.lend?.(length) ?? new Uint8Array(length);
            copyBytes(own, 0, bytes, 0, length);
            this.held.push(own);
            row.body = own;
            row.at = 0;
            row.length = length;
            return;
        }
        this.room(length);
        copyBytes(this.chunk, this.chunkUsed, bytes, 0, length);
        row.body = this.chunk;
        row.at = this.chunkUsed;
        row.length = length;
        this.chunkUsed += length;
    }

    /**
     * A function's body, `end` included: a view of the module's own bytes, good until the
     * module is encoded, so one to keep is copied.
     *
     * @param {number} functionIndex
     */
    bodyOf(functionIndex){
        const { body, at, length } = this.columns.functions[functionIndex - this.importedFunctions];
        return body.subarray(at, at + length);
    }

    /** How long that body is. @param {number} functionIndex */
    lengthOf(functionIndex){
        return this.columns.functions[functionIndex - this.importedFunctions].length;
    }

    /** The declarations of a function's locals as the format has them, for tests.
     * @param {number} functionIndex */
    localsOf(functionIndex){
        const { locals, localsAt, localsLength }
            = this.columns.functions[functionIndex - this.importedFunctions];
        return locals.slice(localsAt, localsAt + localsLength);
    }

    /**
     * Names a function in the module's custom `name` section, which a
     * browser's profiler reads: a region function named by its address shows
     * in a CPU profile as itself rather than as `wasm-function[0]`.
     *
     * @param {number} functionIndex @param {string} functionName
     */
    nameFunction(functionIndex, functionName){
        this.columns.texts[functionIndex] = functionName;
        this.name(functionIndex, BY_TEXT);
        return this;
    }

    /** Names a region's function by its address, `r` and eight digits, and its copies' with
     * `-copies` after: with no text made. @param {number} functionIndex
     * @param {number} address @param {boolean} copies */
    nameRegion(functionIndex, address, copies){
        this.columns.addresses[functionIndex] = address | 0;
        this.name(functionIndex, copies ? BY_COPIES : BY_REGION);
    }

    /** @param {number} functionIndex @param {number} how */
    name(functionIndex, how){
        if (functionIndex >= this.importedFunctions + this.defined)
        {
            throw new Error('encoder: name for an unknown function');
        }
        unsigned(functionIndex);
        const { named: hows } = this.columns;
        while (this.namesEnd <= functionIndex)
        {
            hows[this.namesEnd++] = NAMELESS;
        }
        this.named += hows[functionIndex] === NAMELESS ? 1 : 0;
        hows[functionIndex] = how;
    }

    /** @param {string} field @param {number} functionIndex */
    exportFunction(field, functionIndex){
        return this.exportAs(field, FUNCTION, functionIndex);
    }

    /** @param {string} field @param {number} globalIndex */
    exportGlobal(field, globalIndex){
        return this.exportAs(field, 3, globalIndex);
    }

    /** @param {string} field */
    exportTable(field){
        return this.exportAs(field, 1, 0);
    }

    /** @param {string} field @param {number} kind @param {number} index */
    exportAs(field, kind, index){
        const { fields, kinds, indexes } = this.columns;
        fields[this.exported] = field;
        kinds[this.exported] = kind;
        indexes[this.exported++] = index;
        return this;
    }

    /** Functions placed into the table from `offset`. @param {number} offset @param {number[]} functions */
    element(offset, functions){
        this.elements = grownBy(this.elements, { offset, functions });
        return this;
    }

    /**
     * The module's bytes; once asked, the module is done with and its bodies' buffers go
     * to the next bodies (`held`). `before`: bytes left free ahead of them in their buffer,
     * which a record of the module lays its header in (`packRegion`) rather than copy them.
     *
     * @param {number} [before]
     * @returns {Uint8Array<ArrayBuffer>}
     */
    toBytes(before = 0){
        if (this.encoded)
        {
            throw new Error('encoder: a module encoded twice');
        }
        const writer = idle ?? new Sections();
        idle = undefined;
        const out = writer.encode(this, before);
        idle = writer;
        this.encoded = true;
        for (let i = 0; i < this.held.length; i++)
        {
            spare(this.held.items[i]);
        }
        this.held.clear();
        this.globalBytes.size = 0;
        // The next module's, with nothing of this one's buffers.
        const { functions } = this.columns;
        for (let i = 0; i < this.defined; i++)
        {
            functions[i].locals = functions[i].body = NONE;
        }
        this.chunk = NONE;
        this.scratch = this.wide = NONE;
        return out;
    }
}

/** One synchronous assembly at a time. Only the cursors stay here between modules.
 * @type {Sections | undefined} */
let idle;

/** Section sizes precede the bytes they measure. Leave those positions for the
 * final span pass, just as for exits in a function. Bodies stay in their chunks. */
class Sections extends Body {
    constructor(){
        super(NONE);
        this.out = new Body(NONE);
        /** @type {number[]} */
        this.positions = [];
        /** @type {number[]} */
        this.lengths = [];
        this.count = 0;
        this.extra = 0;
        /** Where each imported function goes, -1 for one left out, and past them how many stay;
         * `placed` in all, none for a module written as it is (`keepCalled`). @type {number[]} */
        this.places = [];
        this.placed = 0;
    }

    /** @param {number} value */
    u32(value){
        unsigned(value);
        return super.u32(value);
    }

    /** @param {number} id */
    begin(id){
        this.byte(id);
        this.positions[this.count] = this.size;
        this.lengths[this.count] = this.size + this.extra;
        return this.count++;
    }

    /** Inner lengths count towards the enclosing section.
     * @param {number} slot */
    finish(slot){
        const length = this.size + this.extra - this.lengths[slot];
        this.lengths[slot] = length;
        this.extra += leb128Length(length);
    }

    /** @param {number} id @param {number[][]} entries @param {number} count  of those before
     * them, packed @param {Uint8Array} packed @param {number} length  of the packed */
    vectorOf(id, entries, count, packed, length){
        const slot = this.begin(id);
        this.u32(count + entries.length);
        this.packed(packed, length);
        for (let i = 0; i < entries.length; i++)
        {
            this.entry(entries[i]);
        }
        this.finish(slot);
    }

    /** @param {Uint8Array} bytes @param {number} length */
    packed(bytes, length){
        this.reserve(length);
        copyBytes(this.buffer, this.size, bytes, 0, length);
        this.size += length;
    }

    /** @param {number[]} entry */
    entry(entry){
        this.reserve(entry.length);
        for (let k = 0; k < entry.length; k++)
        {
            this.buffer[this.size++] = entry[k];
        }
    }

    /** Letters of ASCII, without their count. @param {string} text */
    letters(text){
        for (let i = 0; i < text.length; i++)
        {
            this.byte(text.charCodeAt(i));
        }
    }

    /** @param {string} text */
    text(text){
        const start = this.size;
        this.u32(text.length).reserve(text.length);
        for (let i = 0; i < text.length; i++)
        {
            const code = text.charCodeAt(i);
            if (code > 127)
            {
                const bytes = UTF8.encode(text);
                this.size = start;
                this.u32(bytes.length).reserve(bytes.length);
                this.buffer.set(bytes, this.size);
                this.size += bytes.length;
                return this;
            }
            this.buffer[this.size++] = code;
        }
        return this;
    }

    /**
     * Finds which of the functions a module imports it calls or names, and writes every function
     * index its bodies name as the module without the others has it (`placeOf`), in as many bytes
     * as it took, so that no body moves. An engine makes a stub for each import of each module:
     * 390 bytes of machine code in WebKit 2.52.6, and twenty were given where four were called.
     *
     * @param {ModuleBuilder} m
     */
    keepCalled(m){
        const { importedFunctions: imported, defined } = m;
        const { functions, kinds, indexes } = m.columns;
        const { places } = this;
        this.placed = 0;
        for (let i = 0; i < defined; i++)
        {
            const one = functions[i];
            if (one.called < 0)
            {
                const count = functionReferences(one.body, named, one.at, one.at + one.length);
                if (count < 0)
                {
                    // An instruction whose length is not known: the module as it is.
                    return;
                }
                for (let k = 0; k < count; k++)
                {
                    named[k] = named[3 * k] - one.at;
                }
                one.calls = m.noteCalls(named, count);
                one.called = count;
            }
        }
        for (let i = 0; i < imported; i++)
        {
            places[this.placed++] = -1;
        }
        for (let i = 0; i < defined; i++)
        {
            const { body, at, calls, called } = functions[i];
            for (let k = calls; k < calls + called; k++)
            {
                this.keep(indexAt(body, at + m.calls[k]));
            }
        }
        for (let i = 0; i < m.exported; i++)
        {
            if (kinds[i] === FUNCTION)
            {
                this.keep(indexes[i]);
            }
        }
        for (let i = 0; i < m.elements.length; i++)
        {
            const { functions: placed } = m.elements[i];
            for (let k = 0; k < placed.length; k++)
            {
                this.keep(placed[k]);
            }
        }
        let kept = 0;
        for (let i = 0; i < imported; i++)
        {
            places[i] = places[i] < 0 ? -1 : kept++;
        }
        places[this.placed++] = kept;
        for (let i = 0; i < defined; i++)
        {
            const { body, at: begins, calls, called } = functions[i];
            for (let k = calls; k < calls + called; k++)
            {
                let at = begins + m.calls[k];
                let index = this.placeOf(indexAt(body, at));
                for (let more = 128; more; at++, index >>>= 7)
                {
                    more = body[at] & 128;
                    body[at] = index & 127 | more;
                }
            }
        }
    }

    /** @param {number} index */
    keep(index){
        if (index < this.placed)
        {
            this.places[index] = 0;
        }
    }

    /** Where a function lies in the module as it is written: its own after the imports kept
     * (`keepCalled`). @param {number} index  as the module's builder counts */
    placeOf(index){
        const { places } = this;
        const imported = this.placed - 1;
        return imported < 0 ? index
            : index < imported ? places[index] : index - imported + places[imported];
    }

    /** The import section, without the functions nothing calls. @param {ModuleBuilder} m */
    importsOf(m){
        const { places } = this;
        const slot = this.begin(2);
        const shared = m.prefix?.imports ?? NO_ENTRIES;
        const all = shared.length + m.imports.length;
        const dropped = this.placed === 0 ? 0 : this.placed - 1 - places[this.placed - 1];
        this.u32(all - dropped);
        for (let i = 0, functions = 0; i < all; i++)
        {
            const entry = i < shared.length ? shared[i] : m.imports[i - shared.length];
            if (kindOf(entry) === FUNCTION && this.placeOf(functions++) < 0)
            {
                continue;
            }
            this.entry(entry);
        }
        this.finish(slot);
    }

    /** @param {ModuleBuilder} m @param {number} before */
    encode(m, before){
        this.buffer = bufferOf(FIRST_ROOM);
        this.limit = this.buffer.length - STRETCH;
        this.size = this.spanStart = this.count = this.extra = 0;
        this.byte(0).byte(0x61).byte(0x73).byte(0x6d).byte(1).byte(0).byte(0).byte(0);
        const types = m.prefix?.typeBytes ?? NONE;
        this.vectorOf(1, m.typeBytes, m.prefix?.types.length ?? 0, types, types.length);
        this.keepCalled(m);
        this.importsOf(m);
        const { defined } = m;
        const { functions, fields, kinds, indexes } = m.columns;
        const declared = this.begin(3);
        this.u32(defined);
        let hinted = 0;
        let codeLength = 0;
        for (let i = 0; i < defined; i++)
        {
            const fn = functions[i];
            this.look().u32(fn.typeIndex);
            if (fn.hinted > 0)
            {
                hinted++;
            }
            const length = fn.localsLength + fn.length;
            codeLength += leb128Length(length) + length;
        }
        this.finish(declared);
        if (m.tableMin !== null)
        {
            const table = this.begin(4);
            this.u32(1).byte(ValType.funcref).byte(0).u32(m.tableMin);
            this.finish(table);
        }
        this.vectorOf(6, NO_ENTRIES, m.globals, m.globalBytes.buffer, m.globalBytes.length);
        const exports = this.begin(7);
        this.u32(m.exported);
        for (let i = 0; i < m.exported; i++)
        {
            this.text(fields[i]).byte(kinds[i])
                .u32(kinds[i] === FUNCTION ? this.placeOf(indexes[i]) : indexes[i]);
        }
        this.finish(exports);
        const elements = this.begin(9);
        this.u32(m.elements.length);
        for (let i = 0; i < m.elements.length; i++)
        {
            const entry = m.elements[i];
            this.byte(0).i32const(entry.offset).byte(0x0b).u32(entry.functions.length);
            for (let k = 0; k < entry.functions.length; k++)
            {
                const index = entry.functions[k];
                this.look().u32(this.placeOf(index));
            }
        }
        this.finish(elements);
        if (hinted)
        {
            // An engine reads hints before code. Its offsets include local declarations.
            const hints = this.begin(0);
            this.text('metadata.code.branch_hint').u32(hinted);
            for (let i = 0; i < defined; i++)
            {
                const { localsLength, hints: from, hinted: count } = functions[i];
                if (count > 0)
                {
                    this.u32(this.placeOf(m.importedFunctions + i)).u32(count);
                    for (let k = from; k < from + count; k++)
                    {
                        this.look().u32(localsLength + m.hints[k]).byte(1).byte(0);
                    }
                }
            }
            this.finish(hints);
        }
        let code = -1;
        if (defined > 0)
        {
            code = this.begin(10);
            this.u32(defined);
            this.extra += codeLength;
            this.finish(code);
        }
        const bodiesAt = this.size;
        if (m.named)
        {
            const names = this.begin(0);
            this.text('name');
            const map = this.begin(1);
            this.u32(m.named);
            const { named: how, texts, addresses } = m.columns;
            for (let i = 0; i < m.namesEnd; i++)
            {
                if (how[i] === NAMELESS)
                {
                    continue;
                }
                this.look().u32(this.placeOf(i));
                if (how[i] === BY_TEXT)
                {
                    this.text(texts[i]);
                    continue;
                }
                this.u32(how[i] === BY_COPIES ? 16 : 9).byte(0x72);
                for (let shift = 28; shift >= 0; shift -= 4)
                {
                    const digit = addresses[i] >>> shift & 15;
                    this.byte(digit + (digit < 10 ? 0x30 : 0x57));
                }
                if (how[i] === BY_COPIES)
                {
                    this.letters('-copies');
                }
            }
            this.finish(map);
            this.finish(names);
        }

        const length = before + this.size + this.extra;
        const bytes = /** @type {Uint8Array<ArrayBuffer>} */ (
            m.lend?.(length) ?? new Uint8Array(length));
        const out = this.out;
        out.buffer = bytes;
        // Of the length its bytes come to: it grows by no look, and is measured at the end.
        out.limit = bytes.length;
        out.size = before;
        for (let i = 0; i < this.count; i++)
        {
            out.span(this, this.positions[i]).u32(this.lengths[i]);
            if (i === code)
            {
                out.span(this, bodiesAt);
                for (let k = 0; k < defined; k++)
                {
                    const { locals, localsAt, localsLength, body, at, length: long } = functions[k];
                    out.u32(localsLength + long);
                    copyBytes(bytes, out.size, locals, localsAt, localsAt + localsLength);
                    out.size += localsLength;
                    copyBytes(bytes, out.size, body, at, at + long);
                    out.size += long;
                }
            }
        }
        out.span(this, this.size);
        if (out.size !== bytes.length || out.buffer !== bytes)
        {
            throw new Error('encoder: section layout disagrees with module length');
        }
        out.buffer = NONE;
        spare(this.buffer);
        this.buffer = NONE;
        return before ? bytes.subarray(before) : bytes;
    }
}
