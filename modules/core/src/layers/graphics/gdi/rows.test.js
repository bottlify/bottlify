/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A surface whose memory lies apart draws as one that lies in one piece: random blits, pens
 * and fills down both, in every depth, the memory compared byte for byte after each.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGdiDrawing, letGo } from './drawing.fixture.js';
import { surfaceAt } from './rows.js';
import { viewOf } from './surface.js';

const [WIDTH, HEIGHT] = [37, 19];
/** Past 4 GiB, as a 64-bit program's sections may be. */
const BASE = 0x1_8000_0040;
const FRAME = 256;
const [HDC, SOURCE, BRUSH] = [0x1000, 0x2000, 8];
const [BS_SOLID, BS_HATCHED] = [0, 2];
const PALETTE = Array.from({ length: 256 }, (_, index)=>(index * 0x9e3779) & 0xffffff);
const KINDS = [
    { bitCount: 32 }, { bitCount: 32, compression: 3, bitfields: [0xff, 0xff00, 0xff0000] },
    { bitCount: 24 }, { bitCount: 16 },
    { bitCount: 16, compression: 3, bitfields: [0xf800, 0x7e0, 0x1f] },
    { bitCount: 8, palette: PALETTE }, { bitCount: 4, palette: PALETTE.slice(0, 16) },
    { bitCount: 1, palette: [0, 0xffffff] },
];

/** @param {number} seed */
const dice = seed=>{
    let state = seed >>> 0;
    return (/** @type {number} */ most)=>{
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return Math.floor(state / 0x1_0000_0000 * most);
    };
};

/**
 * Memory in one piece, or in frames the last first, which nothing gives a view of.
 *
 * @param {number} size @param {boolean} apart
 */
function memoryOf(size, apart){
    const count = Math.ceil(size / FRAME) + 1;
    const ram = new Uint8Array(count * FRAME);
    const lies = (/** @type {number} */ at)=>(apart
        ? (count - 1 - Math.floor(at / FRAME)) * FRAME + at % FRAME : at);
    /** @param {number} at @param {number} length @param {(at: number, from: number, size: number) => void} each */
    const pieces = (at, length, each)=>{
        for (let done = 0; done < length;)
        {
            const here = at - BASE + done;
            const part = Math.min(length - done, FRAME - here % FRAME);
            each(lies(here), done, part);
            done += part;
        }
    };
    return {
        contiguous: (/** @type {number} */ at, /** @type {number} */ length)=>(apart ? null
            : ram.subarray(at - BASE, at - BASE + length)),
        /**
         * @param {number} at @param {number} length
         * @param {Uint8Array} into @param {number} [to]
         */
        readInto: (at, length, into, to = 0)=>pieces(at, length, (from, done, part)=>
            into.set(ram.subarray(from, from + part), to + done)),
        /** @type {import('../../../system/port.js').WriteFrom} */
        writeFrom: (at, bytes, from, length)=>pieces(at, length, (to, done, part)=>
            ram.set(bytes.subarray(from + done, from + done + part), to)),
        /** The bytes by address. */
        all: ()=>Uint8Array.from({ length: size }, (_, at)=>ram[lies(at)]),
        set: (/** @type {number} */ at, /** @type {number} */ value)=>{
            ram[lies(at)] = value;
        },
    };
}

test('a surface in frames apart draws as one in one piece, byte for byte', ()=>{
    let blits = 0;
    for (let seed = 0; seed < 96; seed++)
    {
        const kind = KINDS[seed % KINDS.length];
        const pitch = ((WIDTH * kind.bitCount + 31) >>> 5) * 4 + (seed % 3) * 4;
        const attributes = { ...kind, width: WIDTH, height: HEIGHT, pitch,
            topDown: seed % 2 === 0 };
        const size = pitch * HEIGHT;
        const [plain, apart] = [false, true].map(way=>{
            const roll = dice(seed + 1);
            const memory = memoryOf(size + 64, way);
            for (let at = 0; at < size + 64; at++)
            {
                memory.set(at, roll(256));
            }
            const surface = /** @type {any} */ (surfaceAt(memory, BASE + 24, attributes));
            assert.equal(surface.words === null, way || kind.bitCount !== 32
                || kind.bitfields !== undefined, 'only one that lies whole has words');
            /** @type {Uint8Array[]} */
            const seen = [];
            /** @type {any} */
            let brush = {};
            const drawing = createGdiDrawing({ objects: { get: (/** @type {number} */ handle)=>
                (handle === BRUSH ? { type: 'brush', attributes: brush } : null) } });
            drawing.bind(SOURCE, surface);
            for (let turn = 0; turn < 40; turn++)
            {
                const [x, y, width, height] = [roll(WIDTH) - 4, roll(HEIGHT) - 4, roll(30),
                    roll(16)];
                const on = roll(3) > 0 ? surface : viewOf(surface, { left: 3, top: 2,
                    right: WIDTH + 2, bottom: HEIGHT + 1 });
                brush = { style: roll(2) === 0 ? BS_SOLID : BS_HATCHED, hatch: roll(6),
                    color: roll(0x1000000) };
                const [srcX, srcY, rop] = [roll(12) - 2, roll(8) - 2, roll(256) * 0x10000];
                const context = /** @type {any} */ (drawing.bind(HDC, on));
                Object.assign(context.state, { brush: BRUSH, rop2: 1 + roll(16) });
                const what = roll(5);
                if (what === 0)
                {
                    drawing.fillRect(HDC, { left: x, top: y, right: x + width,
                        bottom: y + height }, BRUSH);
                }
                else if (what === 1)
                {
                    drawing.setPixel(HDC, x, y, roll(0x1000000));
                }
                else if (what === 2)
                {
                    drawing.setStretchBltMode(HDC, 1 + roll(4));
                    blits += Number(drawing.stretchBlt(HDC, x, y, width, height, SOURCE, srcX, srcY,
                        1 + roll(20), 1 + roll(12), rop));
                }
                else
                {
                    blits += Number(drawing.bitBlt(HDC, x, y, width, height, HDC, srcX, srcY,
                        rop));
                }
                seen.push(memory.all());
            }
            letGo(drawing);
            return seen;
        });
        plain.forEach((bytes, turn)=>assert.deepEqual(apart[turn], bytes,
            `seed ${seed}, turn ${turn}: ${JSON.stringify(kind.bitCount)}`));
        assert.notDeepEqual(plain[0], plain[plain.length - 1], 'something was drawn');
    }
    assert.ok(blits > 4000, `${blits} blits were drawn`);
});

test('a surface by rows gives way to a view once its memory lies together', ()=>{
    const memory = memoryOf(4096, true);
    const bytes = new Uint8Array(4096);
    let [epoch, looks, together] = [2, 0, false];
    const asked = { ...memory, layoutEpoch: ()=>epoch, contiguous: ()=>{
        looks++;
        return together ? bytes : null;
    } };
    const surface = /** @type {any} */ (surfaceAt(asked, BASE,
        { bitCount: 32, width: 8, height: 4, pitch: 32 }));
    looks = 0;
    assert.equal([1, 2, 3].every(()=>surface.stands()), true);
    assert.equal(looks, 0, 'nothing moved');
    epoch = 4;
    assert.equal(surface.stands(), true, 'something moved, not this');
    assert.equal(surface.stands(), true);
    assert.equal(looks, 1);
    epoch = 6;
    together = true;
    assert.deepEqual([surface.stands(), surface.stands()], [false, false], 'whoever asks');
});
