/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A JPEG decoder for what a texture library of this era hands its decoder.
 *
 * Sequential and progressive Huffman coding (SOF0/SOF1/SOF2), one to four
 * components, any sampling factors, restart intervals, 8-bit samples.
 * Arithmetic, lossless and hierarchical coding are refused rather than
 * guessed at, the refusal naming the frame. The components come
 * out as they were coded, interleaved and in the frame's order: a texture
 * stored as four components is four channels the caller already knows the
 * meaning of, and a colour conversion here would be a guess about a file the
 * caller is about to interpret itself.
 *
 * Hosted because the program's own decoder runs as emulated x86 and takes a
 * noticeable share of the machine whenever textures arrive in a burst; the
 * arithmetic is the same, the cost is not.
 */

/**
 * @typedef {Object} DecodedJpeg
 * @property {number} width
 * @property {number} height
 * @property {number} components   1 to 4
 * @property {Uint8Array} samples  width * height * components, interleaved, top-down
 * @property {boolean} adobe       Whether an Adobe marker was present.
 * @property {number} transform    The Adobe transform flag (0 = none), when present.
 */

/** @typedef {{ width: number, height: number, components: number }} JpegHeader */

export const ZIGZAG = Uint8Array.of(
    0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48,
    41, 34, 27, 20, 13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23,
    30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63);

/**
 * A Huffman table as the lookup the decoder walks: for each code length, the
 * first code of that length and the symbols in code order.
 *
 * @param {Uint8Array} counts   Sixteen counts, one per code length.
 * @param {Uint8Array} symbols  The symbols in order of increasing code.
 */
function buildHuffman(counts, symbols){
    /** @type {{ maxcode: Int32Array, valptr: Int32Array, mincode: Int32Array,
     *           symbols: Uint8Array }} */
    const table = {
        maxcode: new Int32Array(18).fill(-1),
        valptr: new Int32Array(17),
        mincode: new Int32Array(17),
        symbols,
    };
    let code = 0;
    let k = 0;
    for (let length = 1; length <= 16; length++)
    {
        const n = counts[length - 1];
        table.valptr[length] = k;
        table.mincode[length] = code;
        code += n;
        k += n;
        table.maxcode[length] = n > 0 ? code - 1 : -1;
        code <<= 1;
    }
    return table;
}

/** A reader over the entropy-coded segment: bits, with byte stuffing and markers honoured. */
class BitReader {
    /** @param {Uint8Array} bytes @param {number} at */
    constructor(bytes, at){
        this.bytes = bytes;
        this.at = at;
        this.bits = 0;
        this.count = 0;
        /** A marker met inside the segment; the segment ends there. */
        this.marker = 0;
    }

    /** @returns {number} the next bit, or zeroes once a marker was reached */
    bit(){
        if (this.count === 0)
        {
            if (this.marker !== 0 || this.at >= this.bytes.length)
            {
                // Past the end of the segment a decoder reads zero bits: this
                // is what lets a truncated scan finish rather than fault.
                return 0;
            }
            let byte = this.bytes[this.at++];
            if (byte === 0xff)
            {
                const next = this.bytes[this.at];
                if (next === 0)
                {
                    this.at++;
                }
                else
                {
                    // A marker: RSTn is consumed by the caller at a restart
                    // boundary, anything else ends the scan.
                    this.marker = next;
                    this.at--;
                    return 0;
                }
            }
            this.bits = byte;
            this.count = 8;
        }
        this.count--;
        return (this.bits >> this.count) & 1;
    }

    /** @param {number} n */
    receive(n){
        let value = 0;
        for (let i = 0; i < n; i++)
        {
            value = (value << 1) | this.bit();
        }
        return value;
    }

    /** @param {number} n */
    receiveExtend(n){
        if (n === 0)
        {
            return 0;
        }
        const value = this.receive(n);
        return value < (1 << (n - 1)) ? value - (1 << n) + 1 : value;
    }

    /** @param {ReturnType<typeof buildHuffman>} table */
    decode(table){
        let code = 0;
        for (let length = 1; length <= 16; length++)
        {
            code = (code << 1) | this.bit();
            if (table.maxcode[length] >= 0 && code <= table.maxcode[length]
                && code >= table.mincode[length])
            {
                return table.symbols[table.valptr[length] + code - table.mincode[length]];
            }
        }
        throw new Error('jpeg: a code no table has');
    }

    /** Drops the bits of the current byte and steps over an RSTn marker. */
    restart(){
        this.count = 0;
        // The marker may already have been met -- a decoder that read to the
        // end of the interval touched it -- or may still lie ahead, when the
        // interval ended with bits to spare in the last byte.
        if (this.marker >= 0xd0 && this.marker <= 0xd7)
        {
            this.at += 2;
            this.marker = 0;
        }
        else if (this.bytes[this.at] === 0xff && this.bytes[this.at + 1] >= 0xd0
            && this.bytes[this.at + 1] <= 0xd7)
        {
            this.at += 2;
        }
    }
}

/**
 * The inverse DCT of one block, separable and in floating point: the transform
 * by its definition, which is what a test can check against, with the terms
 * that are exactly zero left out.
 *
 * Leaving them out is not an approximation. A sum here starts at +0 and every
 * skipped term is a product with an integer zero, so it adds +0 or -0 -- and
 * adding either to a float leaves it alone, including when that float is the
 * +0 the sum started as. Every output byte is therefore the one the full sum
 * produces, which matters because this decoder's output is compared exactly.
 *
 * It is worth the two extra branches because of what a quantised block looks
 * like: most of the sixty-four coefficients of a photograph survive
 * quantisation as zero, and the emptiest rows are the ones the naive transform
 * spends the same thousand multiplications on as the fullest.
 */
const COS = new Float32Array(64);
function fillCosines(){
    for (let x = 0; x < 8; x++)
    {
        for (let u = 0; u < 8; u++)
        {
            COS[x * 8 + u] = (u === 0 ? Math.SQRT1_2 : 1)
                * Math.cos((2 * x + 1) * u * Math.PI / 16);
        }
    }
}
fillCosines();

/**
 * The first pass's output, between the two passes. One block is transformed at
 * a time and nothing here yields, so a single buffer serves every block of
 * every picture -- and a buffer per block is an allocation per block, which a
 * picture has thousands of.
 */
const PASS = new Float32Array(64);

/** Which rows of the first pass held anything, in ascending order. */
const LIVE = new Uint8Array(8);

/**
 * One block, transformed and written into its plane as samples. The transform
 * and the write are one function because the second pass already has the value
 * in hand: staging sixty-four floats and reading them back was a pass over the
 * block for nothing.
 *
 * `Math.fround` is what keeps that merge honest -- the staging buffer was
 * single precision, so its rounding is part of every sample this decoder has
 * ever produced, and dropping it would shift bytes by one.
 *
 * @param {Int32Array} coefficients  64, in natural order, already dequantised.
 * @param {Uint8Array} plane         The component's own plane.
 * @param {number} at               Where this block's top-left sample goes.
 * @param {number} planeWidth
 */
function inverseDct(coefficients, plane, at, planeWidth){
    let count = 0;
    for (let y = 0; y < 8; y++)
    {
        const base = y * 8;
        // Bitwise, not a sum: coefficients that cancel must still count as
        // present, and only an OR cannot lose one.
        let ac = 0;
        for (let u = 1; u < 8; u++)
        {
            ac |= coefficients[base + u];
        }
        if (ac === 0)
        {
            const dc = coefficients[base];
            if (dc === 0)
            {
                PASS.fill(0, base, base + 8);
                continue;
            }
            // Only the constant term, which every x shares. COS[0] rather than
            // Math.SQRT1_2: the table is single precision, and the general sum
            // multiplies by what the table holds.
            PASS.fill(COS[0] * dc / 2, base, base + 8);
            LIVE[count++] = y;
            continue;
        }
        for (let x = 0; x < 8; x++)
        {
            let sum = 0;
            for (let u = 0; u < 8; u++)
            {
                const c = coefficients[base + u];
                if (c !== 0)
                {
                    sum += COS[x * 8 + u] * c;
                }
            }
            PASS[base + x] = sum / 2;
        }
        LIVE[count++] = y;
    }
    if (count === 0)
    {
        for (let y = 0; y < 8; y++)
        {
            plane.fill(128, at + y * planeWidth, at + y * planeWidth + 8);
        }
        return;
    }
    // Rows outermost, so the samples are written in the order they lie. The
    // second pass sums down a column and the transform would rather be written
    // that way round, but then every store of a 512-wide plane lands on a
    // different cache line, and the sums are independent of each other anyway.
    for (let y = 0; y < 8; y++)
    {
        const row = at + y * planeWidth;
        for (let x = 0; x < 8; x++)
        {
            let sum = 0;
            for (let i = 0; i < count; i++)
            {
                const v = LIVE[i];
                sum += COS[y * 8 + v] * PASS[v * 8 + x];
            }
            const value = Math.round(Math.fround(sum / 2) + 128);
            plane[row + x] = value < 0 ? 0 : value > 255 ? 255 : value;
        }
    }
}

/**
 * Only the frame header: the size and the component count, which a caller
 * asks for before it has anywhere to put the pixels.
 *
 * @param {Uint8Array} bytes
 * @returns {JpegHeader}
 */
export function readJpegHeader(bytes){
    return parse(bytes, true).header;
}

/** @typedef {(length: number, components: number) => Uint8Array} SampleBuffer */

/**
 * @param {Uint8Array} bytes @param {SampleBuffer} [allocate]
 * @returns {DecodedJpeg}
 */
export function decodeJpeg(bytes, allocate){
    const { image } = parse(bytes, false, allocate);
    if (!image)
    {
        throw new Error('jpeg: no image');
    }
    return image;
}

/**
 * @param {Uint8Array} bytes
 * @param {boolean} headerOnly @param {SampleBuffer} [allocate]
 * @returns {{ header: JpegHeader, image: DecodedJpeg | null }}
 */
function parse(bytes, headerOnly, allocate){
    if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8)
    {
        throw new Error('jpeg: not a JPEG stream');
    }
    /** @type {Uint8Array[]} */
    const quant = [];
    /** @type {ReturnType<typeof buildHuffman>[]} */
    const dcTables = [];
    /** @type {ReturnType<typeof buildHuffman>[]} */
    const acTables = [];
    /** @type {{ id: number, h: number, v: number, tq: number, blocksPerLine: number,
     *           blocksPerColumn: number, blocks: Int16Array, pred: number, td: number,
     *           ta: number, scanWidth: number, scanHeight: number }[]} */
    let components = [];
    let width = 0;
    let height = 0;
    let restartInterval = 0;
    let adobe = false;
    let transform = 0;
    let mcusPerLine = 0;
    let mcusPerColumn = 0;
    let progressive = false;
    let hmax = 1;
    let vmax = 1;
    let at = 2;
    const be16 = (/** @type {number} */ p)=>(bytes[p] << 8) | bytes[p + 1];

    while (at < bytes.length)
    {
        if (bytes[at] !== 0xff)
        {
            at++;
            continue;
        }
        const marker = bytes[at + 1];
        at += 2;
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)
            || marker === 0xff)
        {
            if (marker === 0xff)
            {
                at--;
            }
            continue;
        }
        if (marker === 0xd9)
        {
            break;
        }
        const length = be16(at);
        const segment = at + 2;
        const end = at + length;
        switch (marker){
            case 0xdb: { // DQT
                let p = segment;
                while (p < end)
                {
                    const precision = bytes[p] >> 4;
                    const id = bytes[p] & 15;
                    p++;
                    const table = new Uint8Array(64);
                    for (let i = 0; i < 64; i++)
                    {
                        table[ZIGZAG[i]] = precision ? be16(p + i * 2) : bytes[p + i];
                    }
                    p += precision ? 128 : 64;
                    quant[id] = table;
                }
                break;
            }
            case 0xc4: { // DHT
                let p = segment;
                while (p < end)
                {
                    const cls = bytes[p] >> 4;
                    const id = bytes[p] & 15;
                    p++;
                    const counts = bytes.subarray(p, p + 16);
                    p += 16;
                    const total = counts.reduce((sum, n)=>sum + n, 0);
                    const symbols = bytes.slice(p, p + total);
                    p += total;
                    (cls === 0 ? dcTables : acTables)[id] = buildHuffman(counts, symbols);
                }
                break;
            }
            case 0xdd: // DRI
                restartInterval = be16(segment);
                break;
            case 0xee: // APP14, Adobe: says whether the components were transformed
                if (bytes[segment] === 0x41 && bytes[segment + 1] === 0x64)
                {
                    adobe = true;
                    transform = bytes[segment + 11];
                }
                break;
            // SOF0 baseline, SOF1 extended sequential, SOF2 progressive
            case 0xc0: case 0xc1: case 0xc2: {
                progressive = marker === 0xc2;
                if (bytes[segment] !== 8)
                {
                    throw new Error('jpeg: only 8-bit samples');
                }
                height = be16(segment + 1);
                width = be16(segment + 3);
                const count = bytes[segment + 5];
                components = [];
                for (let i = 0; i < count; i++)
                {
                    const p = segment + 6 + i * 3;
                    components.push({
                        id: bytes[p], h: bytes[p + 1] >> 4, v: bytes[p + 1] & 15, tq: bytes[p + 2],
                        blocksPerLine: 0, blocksPerColumn: 0, blocks: new Int16Array(0),
                        pred: 0, td: 0, ta: 0, scanWidth: 0, scanHeight: 0,
                    });
                }
                if (headerOnly)
                {
                    return { header: { width, height, components: count }, image: null };
                }
                hmax = Math.max(...components.map(c=>c.h));
                vmax = Math.max(...components.map(c=>c.v));
                mcusPerLine = Math.ceil(width / (8 * hmax));
                mcusPerColumn = Math.ceil(height / (8 * vmax));
                for (const c of components)
                {
                    c.blocksPerLine = mcusPerLine * c.h;
                    c.blocksPerColumn = mcusPerColumn * c.v;
                    // The component's own extent, which a scan of it alone walks
                    // block by block rather than by the frame's MCU grid.
                    c.scanWidth = Math.ceil(width * c.h / hmax);
                    c.scanHeight = Math.ceil(height * c.v / vmax);
                    c.blocks = new Int16Array(c.blocksPerLine * c.blocksPerColumn * 64);
                }
                break;
            }
            case 0xc3: case 0xc5: case 0xc6: case 0xc7:
            case 0xc9: case 0xca: case 0xcb: case 0xcd: case 0xce: case 0xcf:
                throw new Error(`jpeg: SOF${marker - 0xc0} is not decoded, only sequential and`
                    + ' progressive Huffman coding');
            case 0xda: { // SOS
                if (components.length === 0)
                {
                    throw new Error('jpeg: a scan before the frame');
                }
                const count = bytes[segment];
                /** @type {typeof components} */
                const scan = [];
                for (let i = 0; i < count; i++)
                {
                    const id = bytes[segment + 1 + i * 2];
                    const tables = bytes[segment + 2 + i * 2];
                    const c = components.find(entry=>entry.id === id);
                    if (!c)
                    {
                        throw new Error('jpeg: a scan of a component the frame lacks');
                    }
                    c.td = tables >> 4;
                    c.ta = tables & 15;
                    c.pred = 0;
                    scan.push(c);
                }
                const reader = new BitReader(bytes, end);
                const frame = { mcusPerLine, mcusPerColumn, restartInterval, dcTables, acTables };
                if (progressive)
                {
                    const band = segment + 1 + count * 2;
                    decodeProgressiveScan(reader, scan, { ...frame, ss: bytes[band],
                        se: bytes[band + 1], ah: bytes[band + 2] >> 4, al: bytes[band + 2] & 15 });
                }
                else
                {
                    decodeScan(reader, scan, components.length === scan.length && scan.length > 1,
                        frame);
                }
                at = reader.at;
                continue;
            }
            default:
                break;
        }
        at = end;
    }

    if (components.length === 0)
    {
        throw new Error('jpeg: no frame');
    }
    return {
        header: { width, height, components: components.length },
        image: assemble(components, quant, width, height, hmax, vmax, adobe, transform, allocate),
    };
}

/**
 * One scan's entropy-coded data into the components' coefficient blocks.
 *
 * @param {BitReader} reader
 * @param {any[]} scan
 * @param {boolean} interleaved
 * @param {{ mcusPerLine: number, mcusPerColumn: number, restartInterval: number,
 *           dcTables: any[], acTables: any[] }} frame
 */
function decodeScan(reader, scan, interleaved, frame){
    const { mcusPerLine, mcusPerColumn, restartInterval, dcTables, acTables } = frame;

    /** @param {any} c @param {number} row @param {number} column */
    const decodeBlock = (c, row, column)=>{
        const dc = dcTables[c.td];
        const ac = acTables[c.ta];
        if (!dc || !ac)
        {
            throw new Error('jpeg: a scan without its tables');
        }
        const offset = (row * c.blocksPerLine + column) * 64;
        const blocks = c.blocks;
        const t = reader.decode(dc);
        c.pred += reader.receiveExtend(t);
        blocks[offset] = c.pred;
        for (let k = 1; k < 64;)
        {
            const rs = reader.decode(ac);
            const s = rs & 15;
            const r = rs >> 4;
            if (s === 0)
            {
                if (r < 15)
                {
                    break; // end of block
                }
                k += 16;
                continue;
            }
            k += r;
            if (k > 63)
            {
                break;
            }
            blocks[offset + ZIGZAG[k]] = reader.receiveExtend(s);
            k++;
        }
    };

    walkScan(reader, scan, interleaved, { mcusPerLine, mcusPerColumn, restartInterval },
        decodeBlock, ()=>{
            for (const c of scan)
            {
                c.pred = 0;
            }
        });
}

/**
 * Visits a scan's blocks in the order they are coded: MCU by MCU for an
 * interleaved scan, block by block over its one component's own extent --
 * not the MCU grid -- otherwise. Every `restartInterval` units it steps over
 * the restart marker and calls `reset`.
 *
 * @param {BitReader} reader @param {any[]} scan @param {boolean} interleaved
 * @param {{ mcusPerLine: number, mcusPerColumn: number, restartInterval: number }} frame
 * @param {(c: any, row: number, column: number) => void} visit
 * @param {() => void} reset
 */
function walkScan(reader, scan, interleaved, frame, visit, reset){
    const { mcusPerLine, mcusPerColumn, restartInterval } = frame;
    if (interleaved)
    {
        const total = mcusPerLine * mcusPerColumn;
        for (let mcu = 0; mcu < total;)
        {
            const row = Math.floor(mcu / mcusPerLine);
            const column = mcu % mcusPerLine;
            for (const c of scan)
            {
                for (let v = 0; v < c.v; v++)
                {
                    for (let h = 0; h < c.h; h++)
                    {
                        visit(c, row * c.v + v, column * c.h + h);
                    }
                }
            }
            mcu++;
            if (restartInterval && mcu % restartInterval === 0 && mcu < total)
            {
                reader.restart();
                reset();
            }
        }
        return;
    }
    const c = scan[0];
    const rows = Math.ceil(c.scanHeight / 8);
    const columns = Math.ceil(c.scanWidth / 8);
    let n = 0;
    for (let row = 0; row < rows; row++)
    {
        for (let column = 0; column < columns; column++)
        {
            visit(c, row, column);
            n++;
            if (restartInterval && n % restartInterval === 0 && n < rows * columns)
            {
                reader.restart();
                reset();
            }
        }
    }
}

/**
 * One scan of a progressive frame into the coefficient blocks (T.81, G.1.2):
 * a spectral band, Ss to Se, of every block the scan covers -- its first
 * pass, the coefficients shifted up by Al, or one more bit of each, Ah being
 * the bit the last pass left off at. Only a DC scan may interleave
 * components; an AC scan holds one. An end-of-band run carries over blocks,
 * and a restart ends it.
 *
 * @param {BitReader} reader @param {any[]} scan
 * @param {{ mcusPerLine: number, mcusPerColumn: number, restartInterval: number,
 *           dcTables: any[], acTables: any[], ss: number, se: number, ah: number,
 *           al: number }} frame
 */
function decodeProgressiveScan(reader, scan, frame){
    const { dcTables, acTables, ss, se, ah, al } = frame;
    if (ss > se || se > 63 || (ss === 0) !== (se === 0) || (ss > 0 && scan.length !== 1))
    {
        throw new Error('jpeg: a progressive scan of a band no scan can hold');
    }
    const one = 1 << al;
    const minusOne = -1 << al;
    let eobrun = 0;

    /** @param {any[]} tables @param {number} id */
    const tableOf = (tables, id)=>{
        const table = tables[id];
        if (!table)
        {
            throw new Error('jpeg: a scan without its tables');
        }
        return table;
    };

    /** The first pass of the DC coefficient: its difference, shifted up. */
    const dcFirst = (/** @type {any} */ c, /** @type {number} */ offset)=>{
        c.pred += reader.receiveExtend(reader.decode(tableOf(dcTables, c.td)));
        c.blocks[offset] = c.pred << al;
    };

    /** One more bit of the DC coefficient. */
    const dcRefine = (/** @type {any} */ c, /** @type {number} */ offset)=>{
        if (reader.bit())
        {
            c.blocks[offset] |= one;
        }
    };

    /** The first pass of a band: values shifted up, or a run of bands with none. */
    const acFirst = (/** @type {any} */ c, /** @type {number} */ offset)=>{
        if (eobrun > 0)
        {
            eobrun--;
            return;
        }
        const table = tableOf(acTables, c.ta);
        for (let k = ss; k <= se;)
        {
            const rs = reader.decode(table);
            const size = rs & 15;
            const run = rs >> 4;
            if (size === 0)
            {
                if (run < 15)
                {
                    // EOBn: this band and the next 2^n - 1 + bits are done.
                    eobrun = (1 << run) - 1 + (run > 0 ? reader.receive(run) : 0);
                    return;
                }
                k += 16;
                continue;
            }
            k += run;
            if (k > se)
            {
                return;
            }
            c.blocks[offset + ZIGZAG[k]] = reader.receiveExtend(size) * one;
            k++;
        }
    };

    /**
     * One more bit of a band. A coefficient already nonzero takes a
     * correction bit wherever the coder passes it; a newly nonzero one is
     * +1 or -1 at this bit, after a run of coefficients still zero.
     *
     * @param {any} c @param {number} offset
     */
    const acRefine = (c, offset)=>{
        const blocks = c.blocks;
        /** @param {number} at */
        const correct = at=>{
            if (reader.bit() && (blocks[at] & one) === 0)
            {
                blocks[at] += blocks[at] >= 0 ? one : minusOne;
            }
        };
        let k = ss;
        if (eobrun === 0)
        {
            const table = tableOf(acTables, c.ta);
            for (; k <= se; k++)
            {
                const rs = reader.decode(table);
                let run = rs >> 4;
                let value = 0;
                if ((rs & 15) !== 0)
                {
                    value = reader.bit() ? one : minusOne;
                }
                else if (run < 15)
                {
                    eobrun = (1 << run) + (run > 0 ? reader.receive(run) : 0);
                    break;
                }
                // Past the coefficients already nonzero, each with its bit, and
                // `run` still zero, to the one this symbol is about.
                for (; k <= se; k++)
                {
                    const at = offset + ZIGZAG[k];
                    if (blocks[at] !== 0)
                    {
                        correct(at);
                    }
                    else if (--run < 0)
                    {
                        break;
                    }
                }
                if (value !== 0 && k <= se)
                {
                    blocks[offset + ZIGZAG[k]] = value;
                }
            }
        }
        if (eobrun > 0)
        {
            for (; k <= se; k++)
            {
                const at = offset + ZIGZAG[k];
                if (blocks[at] !== 0)
                {
                    correct(at);
                }
            }
            eobrun--;
        }
    };

    const decode = ss === 0
        ? (ah === 0 ? dcFirst : dcRefine)
        : (ah === 0 ? acFirst : acRefine);
    walkScan(reader, scan, scan.length > 1, frame,
        (c, row, column)=>decode(c, (row * c.blocksPerLine + column) * 64), ()=>{
            for (const c of scan)
            {
                c.pred = 0;
            }
            eobrun = 0;
        });
}

/**
 * Dequantises, transforms and interleaves every component into one buffer.
 *
 * @param {any[]} components @param {Uint8Array[]} quant
 * @param {number} width @param {number} height @param {number} hmax @param {number} vmax
 * @param {boolean} adobe @param {number} transform @param {SampleBuffer} [allocate]
 * @returns {DecodedJpeg}
 */
function assemble(components, quant, width, height, hmax, vmax, adobe, transform, allocate){
    const count = components.length;
    const length = width * height * count;
    const samples = allocate ? allocate(length, count) : new Uint8Array(length);
    const coefficients = new Int32Array(64);
    // Sampling never goes back to a previous block row. Keep eight lines
    // of the widest component and reuse them across all components.
    const band = new Uint8Array(Math.ceil(width / (8 * hmax)) * hmax * 64);
    components.forEach((c, index)=>{
        const q = quant[c.tq];
        if (!q)
        {
            throw new Error('jpeg: a component without its quantisation table');
        }
        const planeWidth = c.blocksPerLine * 8;
        if (!planeWidth || !c.blocksPerColumn)
        {
            return;
        }
        let current = -1;
        const sx = c.h / hmax;
        const sy = c.v / vmax;
        // A component sampled at the frame's own rate needs no sampling: this
        // is every component of an unsubsampled picture and the luma of every
        // other one, so the cheap path is the common one, and a multiply and a
        // floor per pixel of it is a million of each for a 512-square texture.
        const direct = sx === 1 && sy === 1;
        for (let y = 0; y < height; y++)
        {
            const py = direct ? y : Math.floor(y * sy);
            let to = y * width * count + index;
            const row = py >> 3;
            if (row !== current)
            {
                for (let column = 0; column < c.blocksPerLine; column++)
                {
                    const offset = (row * c.blocksPerLine + column) * 64;
                    for (let i = 0; i < 64; i++)
                    {
                        coefficients[i] = c.blocks[offset + i] * q[i];
                    }
                    inverseDct(coefficients, band, column * 8, planeWidth);
                }
                current = row;
            }
            const from = (py & 7) * planeWidth;
            if (direct)
            {
                for (let x = 0; x < width; x++)
                {
                    samples[to] = band[from + x];
                    to += count;
                }
                continue;
            }
            for (let x = 0; x < width; x++)
            {
                samples[to] = band[from + Math.floor(x * sx)];
                to += count;
            }
        }
    });
    return { width, height, components: count, samples, adobe, transform };
}
