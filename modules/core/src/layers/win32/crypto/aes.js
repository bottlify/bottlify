/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * AES, one 128-bit block at a time, written out from its definition in
 * FIPS 197: SubBytes, ShiftRows, MixColumns and AddRoundKey, and the key
 * expansion for 128-, 192- and 256-bit keys. The S-box is computed as the
 * standard defines it (the inverse in GF(2^8), then the affine map), not
 * copied as a table. What bcrypt's symmetric keys are built from.
 */

/** Multiplication by x in GF(2^8), modulo x^8 + x^4 + x^3 + x + 1. @param {number} a */
const xtime = a=>((a << 1) ^ (a & 0x80 ? 0x1b : 0)) & 0xff;

/** @param {number} a @param {number} b */
const multiply = (a, b)=>{
    let product = 0;
    for (; b; b >>= 1, a = xtime(a))
    {
        if (b & 1)
        {
            product ^= a;
        }
    }
    return product;
};

const FORWARD = [2, 3, 1, 1];
const INVERSE = [14, 11, 13, 9];
const SBOX = new Uint8Array(256);
const INVERSE_SBOX = new Uint8Array(256);
function fillBoxes(){
    for (let x = 0; x < 256; x++)
    {
        // The multiplicative inverse (0 for 0), then the affine transformation (5.1.1).
        let inverse = 0;
        for (let y = 1; y < 256 && inverse === 0; y++)
        {
            if (multiply(x, y) === 1)
            {
                inverse = y;
            }
        }
        let s = inverse;
        for (let shift = 1; shift <= 4; shift++)
        {
            s ^= ((inverse << shift) | (inverse >> (8 - shift))) & 0xff;
        }
        SBOX[x] = s ^ 0x63;
        INVERSE_SBOX[SBOX[x]] = x;
    }
}
fillBoxes();

/** @param {number} length  The AES key in bytes. */
export function aesScheduleBytes(length){
    if (length !== 16 && length !== 24 && length !== 32)
    {
        throw new RangeError(`an AES key is 16, 24 or 32 bytes, not ${length}`);
    }
    return (length / 4 + 7) * 16;
}

/**
 * Expand in place. The first words of the schedule are the original key.
 * @param {Uint8Array} w @param {number} words  The input length in words.
 */
function expandKey(w, words){
    const total = w.length / 4;
    let rcon = 1;
    for (let i = words; i < total; i++)
    {
        const rotate = i % words === 0;
        const substitute = rotate || (words > 6 && i % words === 4);
        const previous = (i - 1) * 4;
        for (let j = 0; j < 4; j++)
        {
            const byte = w[previous + (rotate ? (j + 1) & 3 : j)];
            const value = substitute ? SBOX[byte] : byte;
            w[i * 4 + j] = w[(i - words) * 4 + j] ^ value ^ (rotate && j === 0 ? rcon : 0);
        }
        if (rotate)
        {
            rcon = xtime(rcon);
        }
    }
}

/**
 * A cipher of one key: each call takes and gives one 16-byte block.
 *
 * @param {Uint8Array} key  16, 24 or 32 bytes
 * @param {Uint8Array} [storage]  Owned until the last use of the cipher.
 * @returns {{ encrypt: (block: Uint8Array, into?: Uint8Array) => Uint8Array,
 *     decrypt: (block: Uint8Array, into?: Uint8Array) => Uint8Array }}
 */
export function createAes(key, storage){
    const size = aesScheduleBytes(key.length);
    const w = storage ?? new Uint8Array(size);
    if (w.length !== size)
    {
        throw new RangeError('Wrong AES schedule length');
    }
    if (key.buffer !== w.buffer || key.byteOffset !== w.byteOffset)
    {
        w.set(key);
    }
    expandKey(w, key.length / 4);
    const rounds = key.length / 4 + 6;
    /** @param {Uint8Array} s @param {number} round @param {Uint8Array} [block] */
    const addRoundKey = (s, round, block = s)=>{
        const offset = round * 16;
        if (block === s)
        {
            for (let i = 0; i < 16; i++)
            {
                s[i] ^= w[offset + i];
            }
            return;
        }
        // Fuse the first round with reading the input. Walk backwards
        // when the output begins inside it, including shared buffers.
        const count = Math.min(16, block.length);
        if (count > s.length)
        {
            throw new RangeError('AES output is too short');
        }
        const backward = s.byteOffset > block.byteOffset
            && s.byteOffset < block.byteOffset + count;
        for (let step = 0; step < 16; step++)
        {
            const i = backward ? 15 - step : step;
            s[i] = (i < count ? block[i] : s[i]) ^ w[offset + i];
        }
    };
    // The state is column-major, as the input is laid into it (3.4): byte r + 4c.
    /** @param {Uint8Array} s @param {1 | -1} direction */
    const shiftRows = (s, direction)=>{
        // Read a row before rotating it, without a second state array.
        for (let r = 1; r < 4; r++)
        {
            const step = direction * r;
            const a = s[r + 4 * (step & 3)];
            const b = s[r + 4 * ((step + 1) & 3)];
            const c = s[r + 4 * ((step + 2) & 3)];
            const d = s[r + 4 * ((step + 3) & 3)];
            s[r] = a;
            s[r + 4] = b;
            s[r + 8] = c;
            s[r + 12] = d;
        }
    };
    /** @param {Uint8Array} s @param {number[]} m */
    const mixColumns = (s, m)=>{
        for (let at = 0; at < 16; at += 4)
        {
            let a = s[at];
            let b = s[at + 1];
            let d = s[at + 2];
            let e = s[at + 3];
            for (let r = 0; r < 4; r++)
            {
                s[at + r] = multiply(m[0], a) ^ multiply(m[1], b)
                    ^ multiply(m[2], d) ^ multiply(m[3], e);
                const first = a;
                a = b;
                b = d;
                d = e;
                e = first;
            }
        }
    };
    return {
        encrypt: (block, s = new Uint8Array(16))=>{
            addRoundKey(s, 0, block);
            for (let round = 1; round <= rounds; round++)
            {
                for (let i = 0; i < 16; i++)
                {
                    s[i] = SBOX[s[i]];
                }
                shiftRows(s, 1);
                if (round !== rounds)
                {
                    mixColumns(s, FORWARD);
                }
                addRoundKey(s, round);
            }
            return s;
        },
        decrypt: (block, s = new Uint8Array(16))=>{
            addRoundKey(s, rounds, block);
            for (let round = rounds - 1; round >= 0; round--)
            {
                shiftRows(s, -1);
                for (let i = 0; i < 16; i++)
                {
                    s[i] = INVERSE_SBOX[s[i]];
                }
                addRoundKey(s, round);
                if (round !== 0)
                {
                    mixColumns(s, INVERSE);
                }
            }
            return s;
        },
    };
}
