/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Translation records have a one-byte kind so a store can read old bodies
 * alongside the ones it writes now.
 *
 *   0   the record as it is
 *   1   raw deflate without a length (read only)
 *   2   a little-endian uint32 length followed by raw deflate
 *
 * The length lets an executor reserve the exact room in the cache before
 * inflating between slices. Both directions run synchronously so a worker
 * can reuse its tables as soon as the call returns.
 */

/** Records under this many bytes are kept as they are: a region's few hundred. */
const SMALLEST_COMPRESSED = 1024;

/** The kind byte and the record's length ahead of the compressed bytes. */
const HEAD = 5;

/** How many earlier places a match is looked for at. A translator packs as code waits for it:
 * four times as many took half as long again, for 3 % fewer bytes. */
const TRIES = 16;

/** @typedef {{ length: number, write: (into: Uint8Array) => void }} Framed */

/** An uncompressed record, written before returning borrowed bytes. @param {Uint8Array} bytes
 * @returns {Framed} */
const asIs = bytes=>({ length: bytes.length + 1, write: into=>{
    into[0] = 0;
    into.set(bytes, 1);
} });

/**
 * The store lends the input until write. A relay may wait for room across
 * another compression, so only the latest writer can use the bytes in place.
 *
 * @param {Uint8Array} bytes
 * @returns {Framed}
 */
export function framing(bytes){
    if (bytes.length < SMALLEST_COMPRESSED)
    {
        return asIs(bytes);
    }
    const packed = deflateRaw(bytes);
    const length = HEAD + packed.length;
    if (length >= bytes.length)
    {
        return asIs(bytes);
    }
    const generation = packed.generation;
    return { length, write: into=>{
        if (generation !== packed.generation)
        {
            deflateRaw(bytes);
        }
        into[0] = 2;
        into[1] = bytes.length;
        into[2] = bytes.length >>> 8;
        into[3] = bytes.length >>> 16;
        into[4] = bytes.length >>> 24;
        for (let i = HEAD; i < length; i++)
        {
            into[i] = packed.output[i - HEAD];
        }
        packed.rest();
    } };
}

/**
 * The record framed, in an array of its own: a seed's record.
 *
 * @param {Uint8Array} bytes
 * @returns {Uint8Array}
 */
export function frame(bytes){
    const framed = framing(bytes);
    const out = new Uint8Array(framed.length);
    framed.write(out);
    return out;
}

/**
 * The record framed as it is: the first piece of one that grows by appends.
 *
 * @param {Uint8Array} bytes
 */
export function plain(bytes){
    const out = new Uint8Array(bytes.length + 1);
    out.set(bytes, 1);
    return out;
}

/** A compressed frame's record length. @param {Uint8Array} framed */
const lengthOf = framed=>new DataView(framed.buffer, framed.byteOffset, HEAD).getUint32(1, true);

/**
 * The record's bytes back, or null for a frame of no known kind (another
 * version's, or a record cut short).
 *
 * @param {Uint8Array} framed
 * @param {Uint8Array} [room]  Scratch for a frame with a known length.
 * @returns {Uint8Array | null}
 */
export function unframe(framed, room){
    if (framed.length === 0)
    {
        return null;
    }
    if (framed[0] === 0)
    {
        return framed.subarray(1);
    }
    try
    {
        if (framed[0] === 2 && framed.length > HEAD)
        {
            return inflateRaw(framed.subarray(HEAD), room ?? new Uint8Array(lengthOf(framed)));
        }
        if (framed[0] === 1)
        {
            return inflateRaw(framed.subarray(1));
        }
    }
    catch {
        return null;
    }
    return null;
}

/**
 * The length of the record a frame holds compressed behind it (kind 2): -1 for
 * any other frame.
 *
 * @param {Uint8Array} framed
 */
export function compressedLength(framed){
    return framed[0] === 2 && framed.length > HEAD ? lengthOf(framed) : -1;
}

/**
 * Inflates a compressed frame's record (`compressedLength`) into `into`, of its
 * length, not into an array of its own. Throws where it does not read.
 *
 * @param {Uint8Array} framed @param {Uint8Array} into
 */
export function inflateInto(framed, into){
    inflateRaw(framed.subarray(HEAD), into);
}

/**
 * `unframe` where the reader may wait: the platform's own inflate, three times
 * this file's, where it has one.
 *
 * @param {Uint8Array | null} framed
 * @returns {Promise<Uint8Array | null>}
 */
export async function unframeLater(framed){
    if (framed === null || (framed[0] !== 1 && framed[0] !== 2)
        || typeof DecompressionStream !== 'function')
    {
        return framed === null ? null : unframe(framed);
    }
    try
    {
        const from = framed[0] === 2 ? HEAD : 1;
        const part = /** @type {BlobPart} */ (framed.subarray(from));
        const stream = new Blob([part]).stream()
            .pipeThrough(new DecompressionStream('deflate-raw'));
        if (framed[0] === 1)
        {
            return new Uint8Array(await new Response(stream).arrayBuffer());
        }
        // Read into one array of the record's length, not joined after.
        const out = new Uint8Array(lengthOf(framed));
        const reader = stream.getReader();
        let at = 0;
        for (let read = await reader.read(); !read.done; read = await reader.read())
        {
            if (at + read.value.length > out.length)
            {
                return null;
            }
            out.set(read.value, at);
            at += read.value.length;
        }
        return at === out.length ? out : null;
    }
    catch {
        return null;
    }
}

/* Raw deflate (RFC 1951, section 3.2), read whole. */

/** Lengths 257-285: base and extra bits. */
const LENGTH_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59,
    67, 83, 99, 115, 131, 163, 195, 227, 258];
const LENGTH_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4,
    5, 5, 5, 5, 0];
/** Distances 0-29: base and extra bits. */
const DISTANCE_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385,
    513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DISTANCE_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10,
    10, 11, 11, 12, 12, 13, 13];
/** The order the code length code's lengths come in. */
const CODE_LENGTH_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
/** The longest code deflate allows. */
const MAX_BITS = 15;

/** A code's counts by length and next code, made once. */
const count = new Uint16Array(MAX_BITS + 1);
const next = new Uint16Array(MAX_BITS + 2);

const fixedLiterals = new Uint8Array(288).fill(8);
fixedLiterals.fill(9, 144, 256);
fixedLiterals.fill(7, 256, 280);
const fixedDistances = new Uint8Array(30).fill(5);

/** RFC 1951 section 3.2.2, reversed for a low-bit-first buffer in either direction.
 * @param {Uint8Array} lengths @param {Uint16Array} codes */
function canonical(lengths, codes){
    let bits = 0;
    count.fill(0);
    for (let i = 0; i < lengths.length; i++)
    {
        const length = lengths[i];
        count[length]++;
        bits = Math.max(bits, length);
    }
    count[0] = 0;
    let code = 0;
    for (let length = 1; length <= MAX_BITS; length++)
    {
        code = (code + count[length - 1]) << 1;
        next[length] = code;
    }
    for (let symbol = 0; symbol < lengths.length; symbol++)
    {
        const length = lengths[symbol];
        if (length === 0)
        {
            continue;
        }
        // The code's bits reversed: the stream gives them first bit first.
        let reversed = 0;
        for (let i = 0, c = next[length]++; i < length; i++, c >>= 1)
        {
            reversed = (reversed << 1) | (c & 1);
        }
        codes[symbol] = reversed;
    }
    return bits;
}

/* Read a block through a table indexed by its longest code. */

const codes = new Uint16Array(288);

/**
 * A canonical Huffman code as a lookup table over its longest code's bits (the
 * symbol low, its length above, 0 for none), made in a reused `table`: a table
 * per block was most of what an inflate made.
 *
 * @param {Uint8Array} lengths  a code length per symbol, 0 for none
 * @param {Int32Array} [table]  where to make it; a new array where not given
 * @returns {{ table: Int32Array, bits: number }}
 */
function huffman(lengths, table){
    const bits = canonical(lengths, codes);
    const size = 1 << Math.max(bits, 1);
    const made = table && table.length >= size ? table : new Int32Array(size);
    made.fill(0, 0, size);
    for (let symbol = 0; symbol < lengths.length; symbol++)
    {
        const length = lengths[symbol];
        if (length === 0)
        {
            continue;
        }
        for (let fill = codes[symbol]; fill < size; fill += 1 << length)
        {
            made[fill] = (length << 16) | symbol;
        }
    }
    return { table: made, bits };
}

// A worker may never read a compressed record. Grow only to the longest code seen.
/** @type {{ lengths?: Int32Array, literals?: Int32Array, distances?: Int32Array }} */
const tables = {};
/** A dynamic block's code lengths: literals and distances, at most 288 + 32 as counted. */
const codeLengths = new Uint8Array(19);
const blockLengths = new Uint8Array(288 + 32);

/** The fixed codes (section 3.2.6), made once. */
let fixed = /** @type {{ literals: ReturnType<typeof huffman>,
    distances: ReturnType<typeof huffman> } | null} */ (null);

/**
 * @param {Uint8Array} input
 * @param {Uint8Array} [into]  the output's array, of its exact length where known: then
 *     never grown, and output past it is no record
 * @returns {Uint8Array}
 */
export function inflateRaw(input, into){
    let out = into ?? new Uint8Array(Math.max(1024, input.length * 4));
    let written = 0;
    let at = 0;
    let bitBuffer = 0;
    let bitCount = 0;
    /** @param {number} n */
    const need = n=>{
        while (bitCount < n)
        {
            if (at >= input.length)
            {
                throw new Error('deflate: input ends inside a block');
            }
            bitBuffer |= input[at++] << bitCount;
            bitCount += 8;
        }
    };
    /** @param {number} n */
    const take = n=>{
        need(n);
        const value = bitBuffer & ((1 << n) - 1);
        bitBuffer >>>= n;
        bitCount -= n;
        return value;
    };
    /** @param {ReturnType<typeof huffman>} code */
    const symbol = code=>{
        // Peeks at the table's width, or what the input has left at its end.
        while (bitCount < code.bits && at < input.length)
        {
            bitBuffer |= input[at++] << bitCount;
            bitCount += 8;
        }
        const entry = code.table[bitBuffer & ((1 << code.bits) - 1)];
        const length = entry >>> 16;
        if (length === 0 || length > bitCount)
        {
            throw new Error('deflate: no such code');
        }
        bitBuffer >>>= length;
        bitCount -= length;
        return entry & 0xffff;
    };
    /** @param {number} n */
    const room = n=>{
        if (written + n > out.length)
        {
            if (into !== undefined)
            {
                throw new Error('deflate: longer than the record says');
            }
            const grown = new Uint8Array(Math.max(out.length * 2, written + n));
            grown.set(out.subarray(0, written));
            out = grown;
        }
    };
    let last = 0;
    while (!last)
    {
        last = take(1);
        const type = take(2);
        if (type === 0)
        {
            // Stored: to the byte, then a length and its complement.
            // A lookup in the preceding block may have read past the padding.
            at -= bitCount >>> 3;
            bitBuffer = 0;
            bitCount = 0;
            if (at + 4 > input.length)
            {
                throw new Error('deflate: stored block cut short');
            }
            const length = input[at] | (input[at + 1] << 8);
            if ((length ^ (input[at + 2] | (input[at + 3] << 8))) !== 0xffff)
            {
                throw new Error('deflate: stored block length');
            }
            at += 4;
            if (at + length > input.length)
            {
                throw new Error('deflate: stored block cut short');
            }
            room(length);
            out.set(input.subarray(at, at + length), written);
            written += length;
            at += length;
            continue;
        }
        let literals;
        let distances;
        if (type === 1)
        {
            if (fixed === null)
            {
                fixed = { literals: huffman(fixedLiterals), distances: huffman(fixedDistances) };
            }
            ({ literals, distances } = fixed);
        }
        else if (type === 2)
        {
            const literalCount = take(5) + 257;
            const distanceCount = take(5) + 1;
            const codeCount = take(4) + 4;
            codeLengths.fill(0);
            for (let i = 0; i < codeCount; i++)
            {
                codeLengths[CODE_LENGTH_ORDER[i]] = take(3);
            }
            const lengthCode = huffman(codeLengths, tables.lengths);
            tables.lengths = lengthCode.table;
            const lengths = blockLengths.subarray(0, literalCount + distanceCount);
            lengths.fill(0);
            for (let i = 0; i < lengths.length;)
            {
                const s = symbol(lengthCode);
                if (s < 16)
                {
                    lengths[i++] = s;
                    continue;
                }
                let repeat;
                let value = 0;
                if (s === 16)
                {
                    if (i === 0)
                    {
                        throw new Error('deflate: a repeat with nothing before it');
                    }
                    value = lengths[i - 1];
                    repeat = 3 + take(2);
                }
                else
                {
                    repeat = s === 17 ? 3 + take(3) : 11 + take(7);
                }
                if (i + repeat > lengths.length)
                {
                    throw new Error('deflate: code lengths overrun');
                }
                lengths.fill(value, i, i + repeat);
                i += repeat;
            }
            literals = huffman(lengths.subarray(0, literalCount), tables.literals);
            tables.literals = literals.table;
            distances = huffman(lengths.subarray(literalCount), tables.distances);
            tables.distances = distances.table;
        }
        else
        {
            throw new Error('deflate: block type 3');
        }
        for (;;)
        {
            const s = symbol(literals);
            if (s < 256)
            {
                if (written === out.length)
                {
                    room(1);
                }
                out[written++] = s;
                continue;
            }
            if (s === 256)
            {
                break;
            }
            const index = s - 257;
            if (index >= LENGTH_BASE.length)
            {
                throw new Error('deflate: length symbol');
            }
            const length = LENGTH_BASE[index] + take(LENGTH_EXTRA[index]);
            const d = symbol(distances);
            if (d >= DISTANCE_BASE.length)
            {
                throw new Error('deflate: distance symbol');
            }
            const distance = DISTANCE_BASE[d] + take(DISTANCE_EXTRA[d]);
            if (distance > written)
            {
                throw new Error('deflate: distance past the start');
            }
            room(length);
            const from = written - distance;
            if (distance >= length && length > 16)
            {
                out.copyWithin(written, from, from + length);
                written += length;
            }
            else
            {
                // Byte by byte: a copy may overlap what it writes.
                for (let i = 0; i < length; i++)
                {
                    out[written++] = out[from + i];
                }
            }
        }
    }
    if (into !== undefined && written !== into.length)
    {
        throw new Error('deflate: shorter than the record says');
    }
    return out.subarray(0, written);
}

/* Write one block at a time, keeping the window across blocks. */

class Alphabet {
    /** @param {Uint8Array} lengths */
    constructor(lengths){
        this.lengths = lengths;
        this.codes = new Uint16Array(lengths.length);
        this.counts = new Uint16Array(lengths.length);
        this.used = lengths.length;
        canonical(lengths, this.codes);
    }

    /** @param {Uint8Array} lengths */
    cost(lengths){
        let bits = 0;
        for (let i = 0; i < this.used; i++)
        {
            bits += this.counts[i] * lengths[i];
        }
        return bits;
    }
}

// Sorted leaves and the parents in creation order are two queues by weight.
// The low ten bits name a node, so equal weights favour the shallower leaves.
class Tree {
    leaves = new Uint32Array(286);
    parents = new Uint32Array(286);
    parent = new Uint16Array(572);
    depth = new Uint16Array(572);
    leaf = 0;
    branch = 0;
    end = 0;

    take(){
        return this.branch === this.end || this.leaves[this.leaf] < this.parents[this.branch]
            ? this.leaves[this.leaf++] : this.parents[this.branch++];
    }

    /** @param {Alphabet} alphabet @param {number} limit */
    build(alphabet, limit){
        const { counts, lengths } = alphabet;
        let used = counts.length;
        while (used > 1 && !counts[used - 1])
        {
            used--;
        }
        alphabet.used = used;
        lengths.fill(0);
        // Flatten skewed weights until the longest code fits. At equal weights
        // the depth is at most nine (five for the code length alphabet).
        for (let shift = 0; ; shift++)
        {
            let size = 0;
            for (let i = 0; i < used; i++)
            {
                if (counts[i])
                {
                    this.leaves[size++] = ((((counts[i] - 1) >> shift) + 1) << 10) | i;
                }
            }
            if (size <= 1)
            {
                lengths[size ? this.leaves[0] & 1023 : 0] = 1;
                return;
            }
            // A sentinel above every weight that still fits a small integer.
            this.leaves.fill(0x3fffffff, size);
            this.leaves.sort();
            this.leaf = this.branch = this.end = 0;
            for (let node = used; node < used + size - 1; node++)
            {
                const a = this.take();
                const b = this.take();
                this.parent[a & 1023] = this.parent[b & 1023] = node;
                this.parents[this.end++] = ((a & ~1023) + (b & ~1023)) | node;
            }
            const root = used + size - 2;
            this.depth[root] = 0;
            for (let i = root - 1; i >= used; i--)
            {
                this.depth[i] = this.depth[this.parent[i]] + 1;
            }
            let longest = 0;
            for (let i = 0; i < size; i++)
            {
                const symbol = this.leaves[i] & 1023;
                const depth = this.depth[this.parent[symbol]] + 1;
                lengths[symbol] = depth;
                longest = Math.max(longest, depth);
            }
            if (longest <= limit)
            {
                return;
            }
        }
    }
}

const WINDOW = 32768;
const TOKENS = 16384;

/** @param {number[]} bases @param {number} max */
function indices(bases, max){
    const table = new Uint8Array(max + 1);
    for (let i = 0; i < bases.length; i++)
    {
        table.fill(i, bases[i], bases[i + 1]);
    }
    return table;
}

/** Room for one full stored block before a larger body needs to grow. */
const OUTPUT_LEAST = 65535 + 5;
/** The largest output buffer a thread keeps between records. */
const OUTPUT_KEPT = 1 << 20;

class Deflater {
    heads = new Int32Array(WINDOW);
    previous = new Int32Array(WINDOW);
    tokens = new Uint32Array(TOKENS);
    lengthIndex = indices(LENGTH_BASE, 258);
    distanceIndex = indices(DISTANCE_BASE, WINDOW);
    tree = new Tree();
    fixedLiteral = new Alphabet(fixedLiterals);
    fixedDistance = new Alphabet(fixedDistances);
    literals = new Alphabet(new Uint8Array(286));
    distances = new Alphabet(new Uint8Array(30));
    header = new Alphabet(new Uint8Array(19));
    runs = new Uint16Array(316);
    runCount = 0;
    headerSize = 0;
    output = new Uint8Array(OUTPUT_LEAST);
    generation = 0;
    length = 0;
    buffer = 0;
    bits = 0;
    distance = 0;

    /** Lets a large record's output go once it is written: the next is as often a small one. */
    rest(){
        if (this.output.length > OUTPUT_KEPT)
        {
            this.output = new Uint8Array(OUTPUT_LEAST);
            // Another write of this record compresses it again.
            this.generation++;
        }
    }

    /** @param {number} value @param {number} width */
    put(value, width){
        this.buffer |= value << this.bits;
        this.bits += width;
        while (this.bits >= 8)
        {
            this.output[this.length++] = this.buffer;
            this.buffer >>>= 8;
            this.bits -= 8;
        }
    }

    /** @param {Alphabet} alphabet @param {number} symbol */
    send(alphabet, symbol){
        this.put(alphabet.codes[symbol], alphabet.lengths[symbol]);
    }

    /** @param {Uint8Array} input @param {number} at */
    insert(input, at){
        const key = (input[at] << 16) | (input[at + 1] << 8) | input[at + 2];
        const hash = Math.imul(key, 0x9e3779b1) >>> 17;
        const head = this.heads[hash];
        this.previous[at & (WINDOW - 1)] = head;
        this.heads[hash] = at;
        return head;
    }

    // The record is its own window. Stop at the oldest slot before following
    // the link that inserting this position has just overwritten.
    /** @param {Uint8Array} input @param {number} at @param {number} end */
    match(input, at, end){
        const limit = Math.min(258, end - at);
        if (limit < 3)
        {
            return 0;
        }
        let from = this.insert(input, at);
        let best = 2;
        let tries = TRIES;
        while (from >= 0 && at - from <= WINDOW && tries-- > 0)
        {
            if (input[from + best] === input[at + best] && input[from] === input[at])
            {
                let n = 1;
                while (n < limit && input[from + n] === input[at + n])
                {
                    n++;
                }
                if (n > best && (n > 3 || at - from <= 4096))
                {
                    best = n;
                    this.distance = at - from;
                    if (best >= 128 || best === limit)
                    {
                        break;
                    }
                }
            }
            if (at - from === WINDOW)
            {
                break;
            }
            from = this.previous[from & (WINDOW - 1)];
        }
        return best > 2 ? best : 0;
    }

    /** @param {number} symbol @param {number} [extra] */
    run(symbol, extra = 0){
        this.runs[this.runCount++] = symbol | (extra << 5);
        this.header.counts[symbol]++;
    }

    /** RFC 1951 section 3.2.7. @param {Alphabet} alphabet */
    describe(alphabet){
        const { lengths, used } = alphabet;
        for (let i = 0; i < used;)
        {
            const value = lengths[i++];
            let n = 1;
            while (i < used && lengths[i] === value)
            {
                i++;
                n++;
            }
            if (value)
            {
                this.run(value);
                n--;
            }
            while (n >= 3)
            {
                if (value)
                {
                    const repeat = Math.min(n, 6);
                    this.run(16, repeat - 3);
                    n -= repeat;
                }
                else if (n >= 11)
                {
                    const repeat = Math.min(n, 138);
                    this.run(18, repeat - 11);
                    n -= repeat;
                }
                else
                {
                    this.run(17, n - 3);
                    n = 0;
                }
            }
            while (n-- > 0)
            {
                this.run(value);
            }
        }
    }

    dynamicCost(){
        const { literals, distances, header, tree } = this;
        literals.counts[256]++;
        tree.build(literals, 15);
        tree.build(distances, 15);
        this.runCount = 0;
        header.counts.fill(0);
        this.describe(literals);
        this.describe(distances);
        tree.build(header, 7);
        let used = 19;
        while (used > 4 && !header.lengths[CODE_LENGTH_ORDER[used - 1]])
        {
            used--;
        }
        const repeats = header.counts;
        this.headerSize = used;
        return 14 + 3 * used + header.cost(header.lengths)
            + 2 * repeats[16] + 3 * repeats[17] + 7 * repeats[18]
            + literals.cost(literals.lengths) + distances.cost(distances.lengths);
    }

    sendHeader(){
        const { header, literals, distances } = this;
        canonical(header.lengths, header.codes);
        canonical(literals.lengths, literals.codes);
        canonical(distances.lengths, distances.codes);
        this.put(literals.used - 257, 5);
        this.put(distances.used - 1, 5);
        this.put(this.headerSize - 4, 4);
        for (let i = 0; i < this.headerSize; i++)
        {
            this.put(header.lengths[CODE_LENGTH_ORDER[i]], 3);
        }
        for (let i = 0; i < this.runCount; i++)
        {
            const run = this.runs[i];
            const symbol = run & 31;
            this.send(header, symbol);
            if (symbol >= 16)
            {
                this.put(run >> 5, symbol === 16 ? 2 : symbol === 17 ? 3 : 7);
            }
        }
    }

    /** @param {number} tokens @param {number} bytes @param {number} extra */
    block(tokens, bytes, extra){
        const { literals, distances } = this;
        const dynamic = this.dynamicCost();
        const fixedCost = literals.cost(fixedLiterals) + distances.cost(fixedDistances);
        const padding = (8 - ((this.bits + 2) & 7)) & 7;
        const stored = 32 + padding + bytes * 8;
        const coded = Math.min(dynamic, fixedCost) + extra;
        // A large record can still have a tiny body: grow by what the chosen
        // blocks need, not by what the record could come to.
        const needed = this.length + Math.ceil((this.bits + 2 + Math.min(stored, coded)) / 8);
        if (needed > this.output.length)
        {
            const grown = new Uint8Array(2 ** Math.ceil(Math.log2(needed)));
            grown.set(this.output);
            this.output = grown;
        }
        if (stored <= coded)
        {
            this.put(0, 2 + padding);
            this.put(bytes, 16);
            this.put(bytes ^ 65535, 16);
            return false;
        }
        this.put(dynamic < fixedCost ? 2 : 1, 2);
        if (dynamic < fixedCost)
        {
            this.sendHeader();
        }
        const lit = dynamic < fixedCost ? literals : this.fixedLiteral;
        const dist = dynamic < fixedCost ? distances : this.fixedDistance;
        for (let i = 0; i < tokens; i++)
        {
            const token = this.tokens[i];
            if (token < 256)
            {
                this.send(lit, token);
                continue;
            }
            const n = token >>> 16;
            const distance = token & 65535;
            const l = this.lengthIndex[n];
            const d = this.distanceIndex[distance];
            this.send(lit, 257 + l);
            this.put(n - LENGTH_BASE[l], LENGTH_EXTRA[l]);
            this.send(dist, d);
            this.put(distance - DISTANCE_BASE[d], DISTANCE_EXTRA[d]);
        }
        this.send(lit, 256);
        return true;
    }

    /** @param {Uint8Array} input */
    encode(input){
        this.generation++;
        this.bits = this.buffer = this.length = 0;
        this.heads.fill(-1);
        let at = 0;
        do {
            const start = at;
            const end = Math.min(input.length, at + 65535);
            this.literals.counts.fill(0);
            this.distances.counts.fill(0);
            let tokens = 0;
            let extra = 0;
            while (at < end && tokens < TOKENS)
            {
                let n = this.match(input, at, end);
                let inserted = at + 1;
                if (n === 0)
                {
                    const value = input[at++];
                    this.tokens[tokens++] = value;
                    this.literals.counts[value]++;
                    continue;
                }
                let distance = this.distance;
                // A short match can hide a much longer one a byte later.
                if (n < 16 && tokens + 1 < TOKENS)
                {
                    const longer = this.match(input, at + 1, end);
                    inserted++;
                    if (longer > n)
                    {
                        const value = input[at++];
                        this.tokens[tokens++] = value;
                        this.literals.counts[value]++;
                        n = longer;
                        distance = this.distance;
                    }
                }
                const l = this.lengthIndex[n];
                const d = this.distanceIndex[distance];
                this.tokens[tokens++] = (n << 16) | distance;
                this.literals.counts[257 + l]++;
                this.distances.counts[d]++;
                extra += LENGTH_EXTRA[l] + DISTANCE_EXTRA[d];
                at += n;
                while (inserted < at && inserted + 2 < input.length)
                {
                    this.insert(input, inserted++);
                }
            }
            this.put(at === input.length ? 1 : 0, 1);
            if (!this.block(tokens, at - start, extra))
            {
                for (let i = start; i < at; i++)
                {
                    this.output[this.length++] = input[i];
                }
            }
        } while (at < input.length);
        this.put(0, (8 - this.bits) & 7);
        return this;
    }
}

/** @type {Deflater | undefined} */
let workspace;

/** Borrowed until the next call on this thread. @param {Uint8Array} input */
export function deflateRaw(input){
    workspace ??= new Deflater();
    return workspace.encode(input);
}

/** The most pieces beside a record that grew by additions. */
const PIECES = 16;

/**
 * The keys of a record's pieces, in the order they were added: a store may keep what it is given
 * to `append` as these, so that an addition writes itself and not all before it again. What reads
 * the record reads those there are after it.
 * @param {string} key
 */
export const pieceKeys = key=>Array.from({ length: PIECES }, (_, i)=>`${key}/+${i}`);
