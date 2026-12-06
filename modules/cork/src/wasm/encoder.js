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

/** Value types, by their byte. */
export const ValType = Object.freeze({
    i32: 0x7f, i64: 0x7e, f32: 0x7d, f64: 0x7c, v128: 0x7b, funcref: 0x70,
});

/** The block type of a block that leaves nothing on the stack. */
export const EMPTY = 0x40;

/**
 * Unsigned LEB128.
 *
 * @param {number} value  0 .. 2^32 - 1
 * @returns {number[]}
 */
export function leb128u(value){
    if (!Number.isInteger(value) || value < 0 || value > 0xffffffff)
    {
        throw new Error(`encoder: ${value} is not an unsigned 32-bit integer`);
    }
    const out = [];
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

/** @param {string} text @returns {number[]} a name as the format writes one */
function name(text){
    // A batch names every function and export: ASCII, the names cork makes, is
    // its own UTF-8 without an encoder's round trip.
    let ascii = true;
    for (let i = 0; i < text.length && ascii; i++)
    {
        ascii = text.charCodeAt(i) < 0x80;
    }
    if (!ascii)
    {
        const bytes = [...UTF8.encode(text)];
        return [...leb128u(bytes.length), ...bytes];
    }
    const out = leb128u(text.length);
    for (let i = 0; i < text.length; i++)
    {
        out.push(text.charCodeAt(i));
    }
    return out;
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
/** v128 memory access, as SIMD opcodes: `v128.load` and `v128.store`. */
const SIMD_LOAD = 0;
const SIMD_STORE = 11;
/** `v128.and`. */
const SIMD_AND = 78;
/**
 * The lane and zero-extending vector accesses by opcode as a wide window
 * makes them on an engine that misreads them there (`Body.simdScalar`): the
 * scalar access, whether it stores, and the splat (with the bytes of its first
 * lane kept, `zero`) or the lane's replace or extract.
 * @type {Map<number, { kind: string, store: boolean, zero?: number, lane: number }>}
 */
export const SIMD_SCALAR = new Map([
    [92, { kind: 'i32', store: false, zero: 4, lane: 17 }],
    [93, { kind: 'i64', store: false, zero: 8, lane: 18 }],
    [84, { kind: 'i32_8u', store: false, lane: 23 }],
    [85, { kind: 'i32_16u', store: false, lane: 26 }],
    [86, { kind: 'i32', store: false, lane: 28 }],
    [87, { kind: 'i64', store: false, lane: 30 }],
    [88, { kind: 'i32_8', store: true, lane: 22 }],
    [89, { kind: 'i32_16', store: true, lane: 25 }],
    [90, { kind: 'i32', store: true, lane: 27 }],
    [91, { kind: 'i64', store: true, lane: 29 }],
]);

/** A body's touched locals before it touches one: shared, never written. */
const UNTOUCHED = new Uint8Array(0);
/** A reserved function's body until it is written: `unreachable`. */
const TRAPS = Uint8Array.of(0x00, 0x0b);
/** Up to how many bytes `insertFrom` copies a piece by hand. */
const SMALL_COPY = 32;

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

/**
 * A buffer of at least `size` bytes: a spare one where one of its size is kept, a power of
 * two from `SPARE_LEAST` on.
 *
 * @param {number} size
 */
function bufferOf(size){
    if (size < SPARE_LEAST)
    {
        return new Uint8Array(size);
    }
    const whole = 2 ** Math.ceil(Math.log2(size));
    return SPARE.get(whole)?.pop() ?? new Uint8Array(whole);
}

/** A buffer no body writes any more, kept for `bufferOf`. @param {Uint8Array} buffer */
function spare(buffer){
    const size = buffer.length;
    if (size < SPARE_LEAST || (size & size - 1) !== 0)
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
 * An address in the process's own range - its executors' state, its tables - written for
 * a range at 0 and moved to where the process's range lies as the module is loaded
 * (`withRangeAt`): a translation is made, stored and found for no place.
 *
 * @typedef {{ place: number }} Placed
 */

/** The name of the custom section a module's placed addresses are listed in. */
export const PLACES_SECTION = 'cork.places';

/**
 * A placed address as a five-byte LEB128 at `at`: the same bytes as an unsigned or a
 * signed one below 2 GiB, so an offset and an `i32.const` are written and moved alike.
 *
 * @param {Uint8Array} bytes @param {number} at @param {number} value
 */
function writePlaced(bytes, at, value){
    bytes[at] = value & 0x7f | 0x80;
    bytes[at + 1] = value >>> 7 & 0x7f | 0x80;
    bytes[at + 2] = value >>> 14 & 0x7f | 0x80;
    bytes[at + 3] = value >>> 21 & 0x7f | 0x80;
    bytes[at + 4] = value >>> 28 & 0x07;
}

/** The value of a placed address written at `at`. @param {Uint8Array} bytes @param {number} at */
const readPlaced = (bytes, at)=>(bytes[at] & 0x7f | (bytes[at + 1] & 0x7f) << 7
    | (bytes[at + 2] & 0x7f) << 14 | (bytes[at + 3] & 0x7f) << 21 | (bytes[at + 4] & 0x07) << 28)
    >>> 0;

/**
 * `use`'s answer for a module's bytes with every placed address (the `cork.places`
 * section) moved by `at`, the place of the process's range: moved where they lie and
 * moved back once `use` is done, so no copy is made - a compile takes its own as it is
 * called. The bytes are the caller's alone while it runs.
 *
 * @template T
 * @param {Uint8Array} bytes @param {number} at
 * @param {(bytes: Uint8Array<ArrayBuffer>) => T} use
 * @returns {T}
 */
export function withRangeAt(bytes, at, use){
    const places = at === 0 ? [] : placesOf(bytes);
    // Five bytes hold an address under 2 GiB: one moved past it would be cut, not refused.
    for (const place of places)
    {
        const address = readPlaced(bytes, place);
        if (address + at >= 2 ** 31)
        {
            throw new RangeError(`encoder: the placed address 0x${address.toString(16)} at`
                + ` byte ${place}, moved by 0x${at.toString(16)}, lies past 2 GiB`);
        }
    }
    for (const place of places)
    {
        writePlaced(bytes, place, readPlaced(bytes, place) + at);
    }
    try
    {
        return use(/** @type {Uint8Array<ArrayBuffer>} */ (bytes));
    }
    finally
    {
        for (const place of places)
        {
            writePlaced(bytes, place, readPlaced(bytes, place) - at);
        }
    }
}

/**
 * Where a module's placed addresses stand, read off its `cork.places` section: none
 * where it has none.
 *
 * @param {Uint8Array} bytes
 * @returns {number[]}
 */
export function placesOf(bytes){
    /** An unsigned LEB128 at `at`: its value and where it ends. @param {number} at */
    const leb = at=>{
        let value = 0;
        let shift = 0;
        for (;;)
        {
            const byte = bytes[at++];
            value += (byte & 0x7f) * 2 ** shift;
            shift += 7;
            if ((byte & 0x80) === 0)
            {
                return [value, at];
            }
        }
    };
    const title = new TextEncoder().encode(PLACES_SECTION);
    for (let at = 8; at < bytes.length;)
    {
        const id = bytes[at];
        const [size, start] = leb(at + 1);
        const end = start + size;
        if (id === 0)
        {
            const [length, nameAt] = leb(start);
            if (length === title.length && title.every((byte, k)=>bytes[nameAt + k] === byte))
            {
                let [count, from] = leb(nameAt + length);
                /** @type {number[]} */
                const places = [];
                let last = 0;
                for (; count > 0; count--)
                {
                    const [gap, next] = leb(from);
                    last += gap;
                    places.push(last);
                    from = next;
                }
                return places;
            }
        }
        at = end;
    }
    return [];
}

export class Body {
    /**
     * @param {number} [capacity]  bytes to start with: sixty-four by default,
     *     which V8 keeps in the object itself, as a region makes a body for
     *     every exit's register stores; a body known to grow big starts big,
     *     where doubling from sixty-four copied a region's tens of kilobytes
     *     ten times over.
     */
    constructor(capacity = 64){
        /** @type {Uint8Array} */
        this.buffer = bufferOf(capacity);
        /** Bytes written. */
        this.length = 0;
        this.depth = 0;
        /** By local index: 1 when the body reads or writes it, 2 when it writes it; made at
         * the first local touched, as a region makes a body for every way out and most
         * touch none. */
        this.touched = UNTOUCHED;
        /** Where the branches marked unlikely start, in bytes. @type {number[]} */
        this.hints = [];
        /**
         * Where an address of the process's own range stands (`Placed`), in bytes: a
         * five-byte LEB128 written for a range at 0, which `withRangeAt` moves to the
         * range's place as the module is loaded.
         * @type {number[]}
         */
        this.places = [];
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
         * A wide window's guest accesses (cork's `wideLayout`), when given: an
         * access marked `guest` goes to `memory`, a `memory64` one, at the i64
         * address the local `whole` holds with the i32 it was given for its low
         * half (`widenGuest`), the value a store writes kept meanwhile in
         * `scratch(type)`; `lanes` where the engine reads and writes the lane and
         * zero-extending vector accesses there as they are (`wideLanes`), else
         * each is made its scalar access (`simdScalar`).
         * @type {{ memory: number, whole: number, scratch: (type: number) => number,
         *     lanes?: boolean } | null}
         */
        this.guest = null;
        /**
         * The frame table a 4 GiB layout's guest accesses go through (`framed`):
         * where it lies, the local an address is held in while its frame is
         * read, and a store's values meanwhile (`scratch(type, 1)` the second
         * of a compare-exchange's two). Null where none is (a wide window's).
         * `base` is where the RAM begins in the memory: what of a memarg's offset
         * is the access's own displacement is the rest.
         * `armed`, where not -1, the local of the delta the next access adds in
         * place of looking it up: its group's, found at the group's check.
         * @type {{ at: number | Placed, base: number, address: () => number,
         *     scratch: (type: number, second?: number) => number, armed: number } | null}
         */
        this.frames = null;
    }

    /** Whether the body reads or writes a local. @param {number} index */
    uses(index){
        return index < this.touched.length && (this.touched[index] & 1) !== 0;
    }

    /** Whether the body writes a local. @param {number} index */
    writes(index){
        return index < this.touched.length && (this.touched[index] & 2) !== 0;
    }

    /** @param {number} index @param {number} how  1 read, 3 written */
    touch(index, how){
        if (index >= this.touched.length)
        {
            const grown = new Uint8Array(Math.max(index + 1, 64, this.touched.length * 2));
            grown.set(this.touched);
            this.touched = grown;
        }
        this.touched[index] |= how;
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

    /** The next instruction, an `if` or a `br_if`, is a branch rarely taken. */
    unlikely(){
        this.hints.push(this.length);
        return this;
    }

    /** Room for `count` more bytes. @param {number} count */
    reserve(count){
        if (this.length + count > this.buffer.length)
        {
            this.grow(count);
        }
    }

    /** @param {number} count */
    grow(count){
        // From one byte at least: a released body's buffer is empty.
        let size = Math.max(1, this.buffer.length * 2);
        while (size < this.length + count)
        {
            size *= 2;
        }
        const grown = bufferOf(size);
        grown.set(this.buffer.subarray(0, this.length));
        spare(this.buffer);
        this.buffer = grown;
    }

    /**
     * The body is done with, its bytes taken (`toBytes`): its buffer goes to the next body
     * that grows as big, and this one is left empty, writing into a buffer of its own if
     * written again.
     */
    release(){
        spare(this.buffer);
        this.buffer = new Uint8Array(0);
        this.length = 0;
        this.hints = [];
        this.places = [];
        return this;
    }

    /** @param {number} value */
    byte(value){
        if (this.length === this.buffer.length)
        {
            this.grow(1);
        }
        this.buffer[this.length++] = value;
        return this;
    }

    /** Unsigned LEB128, 0 .. 2^32 - 1. @param {number} value */
    u32(value){
        this.reserve(5);
        let rest = value >>> 0;
        while (rest >= 0x80)
        {
            this.buffer[this.length++] = rest & 0x7f | 0x80;
            rest >>>= 7;
        }
        this.buffer[this.length++] = rest;
        return this;
    }

    /** Signed LEB128 of a 32-bit pattern. @param {number} value */
    s32(value){
        this.reserve(5);
        let rest = value | 0;
        for (;;)
        {
            const byte = rest & 0x7f;
            rest >>= 7;
            if ((rest === 0 && (byte & 0x40) === 0) || (rest === -1 && (byte & 0x40) !== 0))
            {
                this.buffer[this.length++] = byte;
                return this;
            }
            this.buffer[this.length++] = byte | 0x80;
        }
    }

    /**
     * An address of the process's own range (`Placed`), as a five-byte LEB128 whose place
     * is kept: the same bytes signed or not, the address being under 2 GiB.
     *
     * @param {Placed} value
     */
    placed(value){
        const address = value.place;
        if (!(Number.isInteger(address) && address >= 0 && address < 2 ** 31))
        {
            throw new RangeError(`encoder: a placed address of ${address}`);
        }
        this.reserve(5);
        this.places.push(this.length);
        writePlaced(this.buffer, this.length, address);
        this.length += 5;
        return this;
    }

    /**
     * Another body's bytes put in at `at`, a place this one kept for them
     * (the locals they name are not added to this one's).
     *
     * @param {number} at @param {Body} other
     */
    insert(at, other){
        this.reserve(other.length);
        this.buffer.copyWithin(at + other.length, at, this.length);
        this.buffer.set(other.buffer.subarray(0, other.length), at);
        this.length += other.length;
        this.places = [...this.places.filter(place=>place < at),
            ...other.places.map(place=>place + at),
            ...this.places.filter(place=>place >= at).map(place=>place + other.length)];
        if (other.hints.length > 0)
        {
            // In order still: the ones before, the other's, the ones moved on.
            this.hints = [...this.hints.filter(hint=>hint < at),
                ...other.hints.map(hint=>hint + at),
                ...this.hints.filter(hint=>hint >= at).map(hint=>hint + other.length)];
        }
        else
        {
            for (let i = this.hints.length - 1; i >= 0 && this.hints[i] >= at; i--)
            {
                this.hints[i] += other.length;
            }
        }
        return this;
    }

    /**
     * Pieces of another body put in at the places this one kept for them, in one pass:
     * what `insert` of each would leave, from the last place to the first, where each
     * `insert` moved the whole rest of the body along. The pieces are written one after
     * another into `source`, so a body with hundreds of them makes no body of each.
     *
     * @param {Body} source
     * @param {readonly number[]} places  three numbers a piece: its place in this body,
     *     and where it starts and ends in `source`; by place, and where two share one, in
     *     the order they are to follow each other
     */
    insertFrom(source, places){
        let added = 0;
        for (let i = 0; i < places.length; i += 3)
        {
            added += places[i + 2] - places[i + 1];
        }
        const out = bufferOf(Math.max(this.buffer.length, this.length + added));
        const { buffer } = source;
        const own = this.buffer;
        const pieceHints = source.hints;
        const piecePlaces = source.places;
        /** @type {number[]} */
        const hints = [];
        /** @type {number[]} */
        const moved = [];
        let place = 0;
        let from = 0;
        let written = 0;
        let hint = 0;
        for (let i = 0; i < places.length; i += 3)
        {
            const at = places[i];
            const start = places[i + 1];
            const end = places[i + 2];
            // By hand, as the pieces: a view of what lies between two places, made for
            // each, was most of what the insert made.
            for (let k = from; k < at; k++)
            {
                out[written + k - from] = own[k];
            }
            // The body's own hints before the ones at its place: an insert puts
            // what was there after what it puts in.
            for (; hint < this.hints.length && this.hints[hint] < at; hint++)
            {
                hints.push(this.hints[hint] + written - from);
            }
            for (; place < this.places.length && this.places[place] < at; place++)
            {
                moved.push(this.places[place] + written - from);
            }
            written += at - from;
            from = at;
            if (end - start <= SMALL_COPY)
            {
                // Most pieces are a few loads or stores: copied by hand, not through a view
                // made of each.
                for (let k = start; k < end; k++)
                {
                    out[written + k - start] = buffer[k];
                }
            }
            else
            {
                out.set(buffer.subarray(start, end), written);
            }
            for (let k = 0; k < pieceHints.length; k++)
            {
                if (pieceHints[k] >= start && pieceHints[k] < end)
                {
                    hints.push(pieceHints[k] - start + written);
                }
            }
            for (let k = 0; k < piecePlaces.length; k++)
            {
                if (piecePlaces[k] >= start && piecePlaces[k] < end)
                {
                    moved.push(piecePlaces[k] - start + written);
                }
            }
            written += end - start;
        }
        out.set(own.subarray(from, this.length), written);
        for (; hint < this.hints.length; hint++)
        {
            hints.push(this.hints[hint] + written - from);
        }
        for (; place < this.places.length; place++)
        {
            moved.push(this.places[place] + written - from);
        }
        spare(own);
        this.buffer = out;
        this.length += added;
        this.hints = hints;
        this.places = moved;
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
            this.reserve(immediates.length);
            for (const value of immediates)
            {
                this.buffer[this.length++] = value;
            }
        }
        return this;
    }

    /** A SIMD instruction by its number in the 0xfd space. @param {number} opcode */
    simd(opcode){
        return this.byte(0xfd).u32(opcode);
    }

    /**
     * A SIMD memory instruction: opcode, memarg and, for the lane forms, the
     * lane index.
     *
     * @param {number} opcode
     * @param {{ align: number, offset: number, lane?: number, memory?: number,
     *     guest?: boolean }} memarg  align as its log2; `guest` as `load`'s
     */
    simdMem(opcode, { align, offset, lane, memory, guest = false }){
        const scalar = SIMD_SCALAR.get(opcode);
        if (guest && this.guest !== null && !this.guest.lanes && scalar !== undefined)
        {
            return this.simdScalar(opcode, scalar, offset, lane ?? 0);
        }
        // A lane's load or store, and a whole store, take the vector above the address.
        memory = guest ? this.guestAddress(lane !== undefined || opcode === SIMD_STORE
            ? ValType.v128 : undefined, memory, false, offset) : memory;
        this.byte(0xfd).u32(opcode).memarg(align, offset, memory);
        return lane === undefined ? this : this.byte(lane);
    }

    /**
     * A wide window's lane and zero-extending vector access as the scalar access
     * and the lane operation it comes to, on an engine that misreads the access
     * itself there (`wideLanes`, false): V8 12 (node 22.21) read a `load64_zero`,
     * `load32_zero` or lane load from a `memory64` memory at a computed address
     * past 4 GiB as zeros, where its scalar loads read the bytes there. Seven
     * machine instructions more a `movss` load than the access alone.
     *
     * @param {number} opcode @param {{ kind: string, store: boolean, zero?: number,
     *     lane: number }} scalar  the access, and the splat or the lane's replace or
     *     extract @param {number} offset @param {number} lane
     */
    simdScalar(opcode, scalar, offset, lane){
        const wide = /** @type {NonNullable<Body['guest']>} */ (this.guest);
        const type = scalar.kind.startsWith('i64') ? ValType.i64 : ValType.i32;
        if (scalar.zero !== undefined)
        {
            // A splat of the value, its first lane kept.
            const mask = new Array(16).fill(0).fill(0xff, 0, scalar.zero);
            this.load(/** @type {keyof typeof LOADS} */ (scalar.kind), { offset, guest: true });
            return this.simd(scalar.lane).v128const(mask).simd(SIMD_AND);
        }
        const held = wide.scratch(ValType.v128);
        this.localSet(held);
        if (scalar.store)
        {
            this.localGet(held).simd(scalar.lane).byte(lane);
            return this.store(/** @type {keyof typeof STORES} */ (scalar.kind),
                { offset, guest: true });
        }
        const value = wide.scratch(type);
        this.load(/** @type {keyof typeof LOADS} */ (scalar.kind), { offset, guest: true })
            .localSet(value);
        return this.localGet(held).localGet(value).simd(scalar.lane).byte(lane);
    }

    /**
     * A guest access's address made the wide window's (`guest`), the i32 below
     * the `above` value (none for a load) widened and its high half put in;
     * answers the memory the access goes to. In 4 GiB, the address goes through the
     * frame table where the body has one (`framed`).
     *
     * @param {number | undefined} above  the type of the value over the address
     * @param {number | undefined} memory
     * @param {boolean} [twice]  two values of that type over it (a compare-exchange)
     * @param {number | Placed} [offset]  the access's memarg offset: a guest address's
     *     displacement, never one of the process's range
     * @returns {number | undefined}
     */
    guestAddress(above, memory, twice = false, offset = 0){
        if (typeof offset !== 'number')
        {
            throw new Error('encoder: a guest access at a placed offset');
        }
        const wide = this.guest;
        if (wide === null)
        {
            if (this.frames !== null)
            {
                this.framed(above, twice, offset - this.frames.base);
            }
            return memory;
        }
        const scratch = above === undefined ? -1 : wide.scratch(above);
        if (scratch >= 0)
        {
            this.localSet(scratch);
        }
        this.widenGuest();
        if (scratch >= 0)
        {
            this.localGet(scratch);
        }
        return wide.memory;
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
        const top = above === undefined ? -1 : frames.scratch(above);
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
            // Its group's frame, found at the group's check.
            this.localGet(frames.armed).byte(0x6a);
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
        return this;
    }

    /**
     * The address on the stack with its frame's delta added, looked up.
     *
     * @param {NonNullable<Body['frames']>} frames @param {number} displacement
     */
    lookUpFrame(frames, displacement){
        const address = frames.address();
        // address + table[(address + displacement) >>> 16]
        this.localTee(address).localGet(address);
        if (displacement !== 0)
        {
            this.i32const(displacement).byte(0x6a);
        }
        this.i32const(16).byte(0x76).i32const(2).byte(0x74)
            .load('i32', { offset: frames.at }).i32const(-4).byte(0x71).byte(0x6a);
        return this;
    }

    /**
     * The i32 guest address on the stack as a wide window's i64 one: `whole`
     * (`guest`) with the i32 for its low half; as it is in 4 GiB. What a helper
     * given a guest address takes in a wide window.
     *
     * Written as `whole ^ zext(wrap(whole) ^ address)`, not as the high half
     * or-ed in: where the i32 is `whole`'s own low half - an address computed
     * once and used as it is, the usual access - the engine sees one value
     * xor-ed with itself and the access takes `whole` as it stands, where the
     * halves cut apart and put together again cost it three instructions an
     * access.
     */
    widenGuest(){
        if (this.guest === null)
        {
            return this;
        }
        const { whole } = this.guest;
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
        return this.byte(0x02).byte(type);
    }

    /** @param {number} type */
    loop(type = EMPTY){
        this.depth++;
        return this.byte(0x03).byte(type);
    }

    /** @param {number} type */
    if(type = EMPTY){
        this.depth++;
        return this.byte(0x04).byte(type);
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
        return this.byte(0x0b);
    }

    /** @param {number} depth */
    br(depth){
        return this.byte(0x0c).u32(depth);
    }

    /** @param {number} depth */
    brIf(depth){
        return this.byte(0x0d).u32(depth);
    }

    /** @param {number[]} depths @param {number} fallback */
    brTable(depths, fallback){
        this.byte(0x0e).u32(depths.length);
        for (const depth of depths)
        {
            this.u32(depth);
        }
        return this.u32(fallback);
    }

    return(){
        return this.byte(0x0f);
    }

    /** @param {number} functionIndex */
    call(functionIndex){
        return this.byte(0x10).u32(functionIndex);
    }

    /** @param {number} typeIndex @param {number} table */
    callIndirect(typeIndex, table = 0){
        return this.byte(0x11).u32(typeIndex).u32(table);
    }

    /** A tail call. @param {number} functionIndex */
    returnCall(functionIndex){
        return this.byte(0x12).u32(functionIndex);
    }

    /** @param {number} typeIndex @param {number} table */
    returnCallIndirect(typeIndex, table = 0){
        return this.byte(0x13).u32(typeIndex).u32(table);
    }

    drop(){
        return this.byte(0x1a);
    }

    select(){
        return this.byte(0x1b);
    }

    /** @param {number} index */
    localGet(index){
        this.touch(index, 1);
        return this.byte(0x20).u32(index);
    }

    /** @param {number} index */
    localSet(index){
        this.touch(index, 3);
        return this.byte(0x21).u32(index);
    }

    /** @param {number} index */
    localTee(index){
        this.touch(index, 3);
        return this.byte(0x22).u32(index);
    }

    /** @param {number} index */
    globalGet(index){
        return this.byte(0x23).u32(index);
    }

    /** @param {number} index */
    globalSet(index){
        return this.byte(0x24).u32(index);
    }

    /**
     * A memarg: the alignment's log2 and the offset, and a memory other than
     * the first (multi-memory) as the alignment's bit 6 and the memory's index.
     *
     * @param {number} align @param {number | Placed} offset @param {number} [memory]
     */
    memarg(align, offset, memory){
        const written = memory ? this.u32(align | 0x40).u32(memory) : this.u32(align);
        return typeof offset === 'number' ? written.u32(offset) : written.placed(offset);
    }

    /**
     * @param {keyof typeof LOADS} kind
     * @param {{ offset?: number | Placed, align?: number, memory?: number,
     *     guest?: boolean }} [options]
     *     `align` as log2, natural by default; `memory` the module's memory, the first by
     *     default; `guest` for an access to the guest's RAM at an i32 address, which a wide
     *     window makes its own (`guestAddress`)
     */
    load(kind, { offset = 0, align, memory, guest = false } = {}){
        const [opcode, natural] = LOADS[kind];
        memory = guest ? this.guestAddress(undefined, memory, false, offset) : memory;
        return this.byte(opcode).memarg(align ?? natural, offset, memory);
    }

    /**
     * @param {keyof typeof STORES} kind
     * @param {{ offset?: number | Placed, align?: number, memory?: number,
     *     guest?: boolean }} [options]
     */
    store(kind, { offset = 0, align, memory, guest = false } = {}){
        const [opcode, natural] = STORES[kind];
        memory = guest ? this.guestAddress(valueOf(kind), memory, false, offset) : memory;
        return this.byte(opcode).memarg(align ?? natural, offset, memory);
    }

    /**
     * An atomic access (`ATOMICS`): sequentially consistent, and a trap where
     * the address is not a multiple of its width -- the caller tests that first.
     *
     * @param {string} kind
     * @param {{ offset?: number | Placed, memory?: number, guest?: boolean }} [options]
     */
    atomic(kind, { offset = 0, memory, guest = false } = {}){
        const entry = ATOMICS[/** @type {keyof typeof ATOMICS} */ (kind)];
        if (entry === undefined)
        {
            throw new Error(`encoder: no such atomic (${kind})`);
        }
        if (guest && this.guest !== null && kind.startsWith('cmpxchg'))
        {
            // Two values over the address: no wide window's code makes one yet.
            throw new Error(`encoder: ${kind} into a wide window's RAM`);
        }
        const [opcode, natural] = entry;
        memory = guest ? this.guestAddress(kind.startsWith('load') ? undefined
            : valueOf(kind.replace(/^[a-z]+_/, '')), memory, kind.startsWith('cmpxchg'), offset)
            : memory;
        return this.byte(0xfe).u32(opcode).memarg(natural, offset, memory);
    }

    /** `atomic.fence`: every access before it is seen before any after it. */
    atomicFence(){
        return this.byte(0xfe).u32(0x03).byte(0);
    }

    /** @param {{ offset?: number | Placed, align?: number, memory?: number,
     *     guest?: boolean }} [options] */
    loadV128({ offset = 0, align = 4, memory, guest = false } = {}){
        memory = guest ? this.guestAddress(undefined, memory, false, offset) : memory;
        return this.byte(0xfd).u32(SIMD_LOAD).memarg(align, offset, memory);
    }

    /** @param {{ offset?: number | Placed, align?: number, memory?: number,
     *     guest?: boolean }} [options] */
    storeV128({ offset = 0, align = 4, memory, guest = false } = {}){
        memory = guest ? this.guestAddress(ValType.v128, memory, false, offset) : memory;
        return this.byte(0xfd).u32(SIMD_STORE).memarg(align, offset, memory);
    }

    /** @param {number | Placed} value */
    i32const(value){
        return typeof value === 'number' ? this.byte(0x41).s32(value)
            : this.byte(0x41).placed(value);
    }

    /** @param {bigint} value */
    i64const(value){
        // A value an i32 holds has the same signed LEB128 at 64 bits: written as one,
        // with no BigInt made a byte and no array of the bytes.
        if (value >= -0x80000000 && value <= 0x7fffffff)
        {
            return this.byte(0x42).s32(Number(value));
        }
        const bytes = leb128s64(value);
        this.reserve(1 + bytes.length);
        this.buffer[this.length++] = 0x42;
        for (const byte of bytes)
        {
            this.buffer[this.length++] = byte;
        }
        return this;
    }

    /** @param {number} value */
    f32const(value){
        FLOAT_VIEW.setFloat32(0, value, true);
        this.reserve(5);
        this.buffer[this.length++] = 0x43;
        for (let i = 0; i < 4; i++)
        {
            this.buffer[this.length++] = FLOAT_BYTES[i];
        }
        return this;
    }

    /** @param {number} value */
    f64const(value){
        FLOAT_VIEW.setFloat64(0, value, true);
        this.reserve(9);
        this.buffer[this.length++] = 0x44;
        for (let i = 0; i < 8; i++)
        {
            this.buffer[this.length++] = FLOAT_BYTES[i];
        }
        return this;
    }

    /** Sixteen bytes as a v128 constant. @param {Uint8Array | number[]} lanes */
    v128const(lanes){
        if (lanes.length !== 16)
        {
            throw new Error('encoder: a v128 constant is sixteen bytes');
        }
        return this.byte(0xfd).u32(12).op(lanes[0], [...lanes].slice(1));
    }

    /** The bytes written so far, a copy. */
    get bytes(){
        return this.buffer.slice(0, this.length);
    }

    /** The finished body's instructions, `end` included. @returns {Uint8Array<ArrayBuffer>} */
    toBytes(){
        if (this.depth !== 0)
        {
            throw new Error(`encoder: block left open (${this.depth} deep)`);
        }
        const out = new Uint8Array(this.length + 1);
        out.set(this.buffer.subarray(0, this.length));
        out[this.length] = 0x0b;
        return out;
    }
}

/**
 * A module under construction.
 */
export class ModuleBuilder {
    constructor(){
        /** @type {string[]} signatures, as "params|results" keys, by type index */
        this.types = [];
        /** @type {number[][]} */
        this.typeBytes = [];
        /** @type {number[][]} import entries, in declaration order */
        this.imports = [];
        this.importedFunctions = 0;
        this.importedGlobals = 0;
        /** By function, its body's place in `code`, `end` included.
         * @type {{ typeIndex: number, locals: number[], at: number, length: number,
         *     hints: number[], places: number[] }[]} */
        this.functions = [];
        /**
         * Every function's body, one after another as they are added, in a buffer the
         * bodies share (`bufferOf`): a body handed over is copied here once and its own
         * buffer goes to the next body, and `toBytes` lays these out into the module, so
         * the module's bytes are the one buffer a module leaves behind - where an exact
         * copy of each body, made to be held until then, was most of a region's garbage
         * beside its module.
         */
        this.code = new Body();
        /** Whether `toBytes` has been asked: the bodies' buffer is given back then. */
        this.encoded = false;
        /** @type {number[][]} */
        this.globals = [];
        /** @type {number[][]} */
        this.exports = [];
        /** @type {number | null} */
        this.tableMin = null;
        this.importedTable = false;
        /** @type {{ offset: number, functions: number[] }[]} */
        this.elements = [];
        /** @type {[number, string][]} function index and name, for the `name` section */
        this.functionNames = [];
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
        this.types.push(key);
        this.typeBytes.push([
            0x60, ...vector(params, params.length), ...vector(results, results.length),
        ]);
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
        this.imports.push([...name(module), ...name(field), 0x02, ...limits]);
        return this;
    }

    /**
     * @param {string} module @param {string} field @param {number} typeIndex
     * @returns {number} the function index
     */
    importFunction(module, field, typeIndex){
        if (this.functions.length > 0)
        {
            throw new Error('encoder: imports come before functions, which index after them');
        }
        this.imports.push([...name(module), ...name(field), 0x00, ...leb128u(typeIndex)]);
        return this.importedFunctions++;
    }

    /**
     * @param {string} module @param {string} field @param {number} valType @param {boolean} mutable
     * @returns {number} the global index
     */
    importGlobal(module, field, valType, mutable){
        if (this.globals.length > 0)
        {
            throw new Error('encoder: imported globals come before defined ones');
        }
        this.imports.push([...name(module), ...name(field), 0x03, valType, mutable ? 1 : 0]);
        return this.importedGlobals++;
    }

    /**
     * A defined global with a constant initialiser.
     *
     * @param {number} valType @param {boolean} mutable @param {number | bigint} init
     * @returns {number} the global index
     */
    global(valType, mutable, init){
        const initial = new Body();
        switch (valType)
        {
            case ValType.i32: initial.i32const(Number(init)); break;
            case ValType.i64: initial.i64const(BigInt(init)); break;
            case ValType.f32: initial.f32const(Number(init)); break;
            case ValType.f64: initial.f64const(Number(init)); break;
            default:
                throw new Error(`encoder: no initialiser for value type 0x${valType.toString(16)}`);
        }
        this.globals.push([valType, mutable ? 1 : 0, ...initial.toBytes()]);
        return this.importedGlobals + this.globals.length - 1;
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
        this.imports.push([...name(module), ...name(field), 0x01, ValType.funcref, 0x00,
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
        const index = this.importedFunctions + this.functions.length;
        this.functions.push({ typeIndex, locals: [], ...this.stored(TRAPS), hints: [],
            places: [] });
        return index;
    }

    /**
     * @param {number} typeIndex
     * @param {number[]} locals  value types, one entry per local
     * @param {Body | Uint8Array} body  a finished body, which the module takes: its bytes
     *     and `end` are copied into the module's and it is released (`Body.release`); or a
     *     body's bytes as `Body.toBytes()` gives them, copied
     * @param {{ exportAs?: string, hints?: number[], places?: number[], at?: number }}
     *     [options]  hints: the body's `hints`; places: those bytes' `places`, a Body
     *     carrying its own; at: an index `reserveFunction` handed out, written here
     * @returns {number} the function index
     */
    function(typeIndex, locals, body, { exportAs, hints = [], places = [], at = undefined } = {}){
        const index = at ?? this.importedFunctions + this.functions.length;
        const own = body instanceof Body ? body.places.slice() : places;
        const entry = { typeIndex, locals, ...this.stored(body), hints, places: own };
        if (at === undefined)
        {
            this.functions.push(entry);
        }
        else
        {
            this.functions[at - this.importedFunctions] = entry;
        }
        if (exportAs !== undefined)
        {
            this.exports.push([...name(exportAs), 0x00, ...leb128u(index)]);
        }
        return index;
    }

    /**
     * A body's bytes put after the others in `code`, `end` included; a Body is released.
     *
     * @param {Body | Uint8Array} body
     * @returns {{ at: number, length: number }}
     */
    stored(body){
        if (this.encoded)
        {
            throw new Error('encoder: a function added to a module already encoded');
        }
        const code = this.code;
        const at = code.length;
        if (body instanceof Body)
        {
            if (body.depth !== 0)
            {
                throw new Error(`encoder: block left open (${body.depth} deep)`);
            }
            code.reserve(body.length + 1);
            code.buffer.set(body.buffer.subarray(0, body.length), at);
            code.buffer[at + body.length] = 0x0b;
            code.length += body.length + 1;
            body.release();
        }
        else
        {
            code.reserve(body.length);
            code.buffer.set(body, at);
            code.length += body.length;
        }
        return { at, length: code.length - at };
    }

    /**
     * A function's body, `end` included: a view of the module's own bytes, good until the
     * next function is added or the module encoded, so one to keep is copied.
     *
     * @param {number} functionIndex
     */
    bodyOf(functionIndex){
        const { at, length } = this.functions[functionIndex - this.importedFunctions];
        return this.code.buffer.subarray(at, at + length);
    }

    /**
     * Names a function in the module's custom `name` section, which a
     * browser's profiler reads: a region function named by its address shows
     * in a CPU profile as itself rather than as `wasm-function[0]`.
     *
     * @param {number} functionIndex @param {string} functionName
     */
    nameFunction(functionIndex, functionName){
        this.functionNames.push([functionIndex, functionName]);
        return this;
    }

    /** @param {string} field @param {number} functionIndex */
    exportFunction(field, functionIndex){
        const entry = name(field);
        entry.push(0x00);
        for (const byte of leb128u(functionIndex))
        {
            entry.push(byte);
        }
        this.exports.push(entry);
        return this;
    }

    /** @param {string} field @param {number} globalIndex */
    exportGlobal(field, globalIndex){
        this.exports.push([...name(field), 0x03, ...leb128u(globalIndex)]);
        return this;
    }

    /** @param {string} field */
    exportTable(field){
        this.exports.push([...name(field), 0x01, 0x00]);
        return this;
    }

    /** Functions placed into the table from `offset`. @param {number} offset @param {number[]} functions */
    element(offset, functions){
        this.elements.push({ offset, functions });
        return this;
    }

    /**
     * The module's bytes; once asked, the module is done with and its bodies' buffer goes
     * to the next body (`code`). `before`: bytes left free ahead of them in their buffer,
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
        // The module's pieces, laid out once into its bytes at the end: a body is
        // a typed array and stays one, never spread through a JavaScript array
        // nor copied into a buffer of its own function's first (a batch of
        // hundreds of regions spent longer being assembled than compiled).
        /** @type {(number[] | Uint8Array)[]} */
        const parts = [];
        let total = 0;
        /** @param {number[] | Uint8Array} piece */
        const put = piece=>{
            parts.push(piece);
            total += piece.length;
        };
        /** @param {number[]} out @param {ArrayLike<number>} bytes */
        const append = (out, bytes)=>{
            for (let i = 0; i < bytes.length; i++)
            {
                out.push(bytes[i]);
            }
            return out;
        };
        /** A section with its id and size, or nothing when its content is empty.
         * @param {number} id @param {number[]} content */
        const section = (id, content)=>{
            if (content.length > 0)
            {
                put(append([id], leb128u(content.length)));
                put(content);
            }
        };
        /** @param {number[][]} entriesOf */
        const entries = entriesOf=>{
            const out = leb128u(entriesOf.length);
            for (const entry of entriesOf)
            {
                append(out, entry);
            }
            return out;
        };

        // The branch hints, by function: its index and count, then an offset, a size of
        // 1 and 0 (unlikely) each -- written into one buffer, as a region can have
        // hundreds and a batch hundreds of regions.
        const hints = new Body();
        let hinted = 0;
        /** Each function's size, local declarations and body, in order. @type {(number[] | Uint8Array)[]} */
        const codes = [];
        /** Where the placed addresses stand, from the code section's content after its count. */
        /** @type {number[]} */
        const placedInCode = [];
        let codeLength = 0;
        for (let at = 0; at < this.functions.length; at++)
        {
            const { locals, at: bodyAt, length, hints: marked } = this.functions[at];
            const body = this.code.buffer.subarray(bodyAt, bodyAt + length);
            // Runs of one type are one entry: "3 × i32, 1 × f64".
            /** @type {number[][]} */
            const runs = [];
            for (const local of locals)
            {
                const last = runs[runs.length - 1];
                if (last && last[1] === local)
                {
                    last[0]++;
                }
                else
                {
                    runs.push([1, local]);
                }
            }
            const declared = leb128u(runs.length);
            for (const [count, type] of runs)
            {
                append(declared, leb128u(count)).push(type);
            }
            if (marked.length > 0)
            {
                // In the order the body was written, which inserts keep; an offset
                // counts from the body's start, its local declarations included.
                hinted++;
                hints.u32(this.importedFunctions + at).u32(marked.length);
                for (const offset of marked)
                {
                    hints.u32(declared.length + offset).byte(1).byte(0);
                }
            }
            const size = leb128u(declared.length + body.length);
            codes.push(size, declared, body);
            // Each placed address from the code section's start; made whole below.
            for (const place of this.functions[at].places)
            {
                placedInCode.push(codeLength + size.length + declared.length + place);
            }
            codeLength += size.length + declared.length + body.length;
        }
        const functionTypes = leb128u(this.functions.length);
        for (const { typeIndex } of this.functions)
        {
            append(functionTypes, leb128u(typeIndex));
        }
        const table = this.tableMin === null
            ? []
            : [ValType.funcref, 0x00, ...leb128u(this.tableMin)];
        const elements = this.elements.map(({ offset, functions })=>[
            0x00, ...new Body().i32const(offset).toBytes(),
            ...vector(functions.flatMap(index=>leb128u(index)), functions.length),
        ]);

        put([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
        section(1, entries(this.typeBytes));
        section(2, entries(this.imports));
        section(3, functionTypes);
        section(4, this.tableMin === null ? [] : vector(table, 1));
        section(6, entries(this.globals));
        section(7, entries(this.exports));
        section(9, entries(elements));
        if (hinted > 0)
        {
            // Custom, but before the code section: an engine reads it while it compiles.
            const title = name('metadata.code.branch_hint');
            const count = leb128u(hinted);
            const content = hints.buffer.subarray(0, hints.length);
            put(append([0x00], leb128u(title.length + count.length + content.length)));
            put(title);
            put(count);
            put(content);
        }
        /** @type {number[]} */
        const placed = [];
        if (this.functions.length > 0)
        {
            const count = leb128u(this.functions.length);
            put(append([10], leb128u(count.length + codeLength)));
            put(count);
            for (const place of placedInCode)
            {
                placed.push(total + place);
            }
            for (const piece of codes)
            {
                put(piece);
            }
        }
        if (this.functionNames.length > 0)
        {
            // The custom `name` section, last: its function-names subsection (1)
            // maps indices to names.
            // In the order of the indices, as the section has them: a function
            // written into a reserved index is named after the ones above it.
            const map = leb128u(this.functionNames.length);
            for (const [index, functionName] of [...this.functionNames].sort((a, b)=>a[0] - b[0]))
            {
                append(append(map, leb128u(index)), name(functionName));
            }
            const head = append(append(name('name'), [0x01]), leb128u(map.length));
            put(append([0x00], leb128u(head.length + map.length)));
            put(head);
            put(map);
        }
        if (placed.length > 0)
        {
            // Where the process's range's addresses stand (`withRangeAt`), after all else:
            // each from the one before, a byte or two where the whole was three.
            const list = leb128u(placed.length);
            let last = 0;
            for (const place of placed)
            {
                if (place < last + 5)
                {
                    throw new Error(`encoder: a placed address at ${place}, after ${last}`);
                }
                append(list, leb128u(place - last));
                last = place;
            }
            const title = name(PLACES_SECTION);
            put(append([0x00], leb128u(title.length + list.length)));
            put(title);
            put(list);
        }

        const out = new Uint8Array(before + total).subarray(before);
        let at = 0;
        for (const piece of parts)
        {
            out.set(piece, at);
            at += piece.length;
        }
        this.encoded = true;
        this.code.release();
        hints.release();
        return out;
    }
}
