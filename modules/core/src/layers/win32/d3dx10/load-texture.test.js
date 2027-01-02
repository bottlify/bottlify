/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * D3DX10LoadTextureFromTexture and D3DX 11's over a stand-in device whose textures hold their
 * texels: what comes to lie in the target, which of it the device copies itself, and that
 * nothing made on the way is kept.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deviceRig } from '../d3dx9/device.fixture.js';
import { createD3dx10Functions } from './functions.js';
import { createD3dx11Functions } from '../d3dx11/functions.js';

const D3DERR_INVALIDCALL = 0x8876086c;
const RGBA8 = 28;
const BGRA8 = 87;
const DEFAULT = 0xffffffff;
const NONE = 1;
const POINT = 2;
const INFO = ['SrcFirstMip', 'DstFirstMip', 'NumMips', 'SrcFirstElement', 'DstFirstElement',
    'NumElements', 'Filter', 'MipFilter'];

/**
 * A device of either Direct3D with textures of four-byte texels, one word each.
 *
 * @param {4 | 8} pointerSize @param {10 | 11} version
 */
function machine(pointerSize, version){
    const rig = deviceRig({ pointerSize });
    const { guest } = rig.host;
    const { heap } = rig;
    /** @type {Map<number, any>} */
    const held = new Map();
    /** @type {string[]} */
    const calls = [];
    const methods = (/** @type {Record<number, (args: number[]) => number>} */ table)=>{
        const at = heap.allocate(64 * pointerSize);
        for (const [slot, fn] of Object.entries(table))
        {
            guest.setPtr(at + Number(slot) * pointerSize, rig.guestFunction(fn));
        }
        return at;
    };
    const sizeOf = (/** @type {any} */ t, /** @type {number} */ level)=>
        [t.width, t.height, t.depth].map(n=>Math.max(1, n >> level));
    const map = (/** @type {number} */ at, /** @type {number} */ index, /** @type {number} */ out)=>{
        const t = held.get(at);
        const [width, height] = sizeOf(t, index);
        // Rows apart, as a device lays them.
        const pitch = width * 4 + 32;
        const data = heap.allocate(pitch * height * t.depth);
        t.levels[index].forEach((/** @type {number} */ word, /** @type {number} */ i)=>
            guest.set32(data + Math.floor(i / width) * pitch + i % width * 4, word));
        guest.setPtr(out, data);
        guest.set32s(out + pointerSize, [pitch, pitch * height]);
        t.mapped = data;
        return 0;
    };
    const unmap = (/** @type {number} */ at)=>{
        heap.free(held.get(at).mapped);
        return 0;
    };
    const copy = (/** @type {number[]} */ [, to, index, x, y, z, from, fromIndex, boxAt])=>{
        const [target, source] = [held.get(to), held.get(from)];
        const [left, top, front, right, bottom, back] = Array.from({ length: 6 }, (_, i)=>
            guest.u32(boxAt + i * 4));
        const [tw, th] = sizeOf(target, index % target.mips);
        const [sw, sh] = sizeOf(source, fromIndex % source.mips);
        assert.equal(target.format, source.format, 'a device copies between like formats');
        for (let k = front; k < back; k++)
        {
            for (let j = top; j < bottom; j++)
            {
                for (let i = left; i < right; i++)
                {
                    target.levels[index][((z + k - front) * th + y + j - top) * tw + x + i - left]
                        = source.levels[fromIndex][(k * sh + j) * sw + i];
                }
            }
        }
        calls.push(source.own || target.own ? 'between' : 'copy');
        return 0;
    };
    const describe = (/** @type {number[]} */ [at, out])=>{
        const t = held.get(at);
        guest.set32s(out, t.depth > 1 ? [t.width, t.height, t.depth, t.mips, t.format, t.usage]
            : [t.width, t.height, t.mips, t.elements, t.format, t.samples, 0, t.usage]);
        return 0;
    };
    const table = methods({
        2: ([at])=>{
            held.delete(at);
            heap.free(at);
            return 0;
        },
        3: ([, out])=>{
            device.refs++;
            guest.setPtr(out, device.at);
            return 0;
        },
        7: ([at, out])=>{
            guest.set32(out, held.get(at).depth > 1 ? 4 : 3);
            return 0;
        },
        ...version === 10 ? { 10: ([at, index, , , out])=>map(at, index, out),
            11: ([at])=>unmap(at), 12: describe } : { 10: describe } });
    /**
     * @param {{ width: number, height: number, depth?: number, mips?: number, elements?: number,
     *     format?: number, usage?: number, samples?: number,
     *     fill?: (i: number, index: number) => number, own?: boolean }} options
     *     `fill`: a texel's word; `own`: made by the library, not the program
     */
    const texture = ({ width, height, depth = 1, mips = 1, elements = 1, format = RGBA8, usage = 0,
        samples = 1, fill = i=>i, own = false })=>{
        const at = heap.allocate(pointerSize);
        guest.setPtr(at, table);
        const t = { width, height, depth, mips, elements, format, usage, samples, own,
            levels: /** @type {number[][]} */ ([]) };
        for (let index = 0; index < mips * elements; index++)
        {
            const [w, h, d] = sizeOf(t, index % mips);
            t.levels.push(Array.from({ length: w * h * d }, (_, i)=>fill(i, index) >>> 0));
        }
        held.set(at, t);
        return at;
    };
    /** The device's creates, which copy the initial data. */
    const made = (/** @type {boolean} */ volume)=>(/** @type {number[]} */ [, desc, initial, out])=>{
        const words = Array.from({ length: 11 }, (_, i)=>guest.u32(desc + i * 4));
        const [width, height] = words;
        const [depth, format, usage] = volume ? [words[2], words[4], words[5]]
            : [1, words[4], words[7]];
        const data = initial === 0 ? 0 : guest.ptr(initial);
        const pitch = initial === 0 ? 0 : guest.u32(initial + pointerSize);
        guest.setPtr(out, texture({ width, height, depth, format, usage, own: true,
            fill: (/** @type {number} */ i)=>(data === 0 ? 0
                : guest.u32(data + Math.floor(i / width) * pitch + i % width * 4)) }));
        return 0;
    };
    const device = { at: heap.allocate(pointerSize), refs: 1 };
    const release = ()=>--device.refs;
    guest.setPtr(device.at, methods(version === 10
        ? { 2: release, 32: copy, 73: made(false), 74: made(true) }
        : { 2: release, 5: made(false), 6: made(true) }));
    const context = heap.allocate(pointerSize);
    guest.setPtr(context, methods({ 46: copy, 15: ([, at])=>unmap(at),
        14: ([, at, index, , , out])=>map(at, index, out) }));
    const fns = /** @type {any} */ (version === 10 ? createD3dx10Functions(
        /** @type {any} */ (rig.host), 43) : createD3dx11Functions(/** @type {any} */ (rig.host),
        43));

    /**
     * @param {number} source @param {number} target
     * @param {Record<string, number | number[]> | null} [info]
     */
    const load = async(source, target, info = null)=>{
        calls.length = 0;
        const textures = held.size;
        let at = 0;
        if (info)
        {
            at = heap.allocate(2 * pointerSize + INFO.length * 4);
            for (const [i, name] of ['pSrcBox', 'pDstBox'].entries())
            {
                const box = info[name] ? heap.allocate(24) : 0;
                box && guest.set32s(box, /** @type {number[]} */ (info[name]));
                guest.setPtr(at + i * pointerSize, box);
            }
            guest.set32s(at + 2 * pointerSize, INFO.map(name=>/** @type {number} */ (info[name]
                ?? (/^(Num|.*Filter)/.test(name) ? DEFAULT : 0))));
        }
        const live = rig.live.size;
        const answer = await rig.call(fns[`D3DX${version}LoadTextureFromTexture`],
            [...version === 11 ? [context] : [], source, at, target]) >>> 0;
        assert.equal(held.size, textures, 'no texture made on the way is kept');
        assert.equal(device.refs, 1, 'the device is released');
        assert.equal(rig.live.size, live, 'nor any memory');
        return answer;
    };
    /** @param {number} at @returns {number[][]} */
    const levels = at=>held.get(at).levels;
    return { texture, load, calls, levels };
}

const opaque = (/** @type {number} */ i, index = 0)=>0xff000000 | (index * 64 + i * 3);

for (const [pointerSize, version] of /** @type {const} */ ([[4, 10], [8, 10], [4, 11], [8, 11]]))
{
    const on = `Direct3D ${version}, ${pointerSize * 8} bits`;

    test(`a level as it is, is the device's own copy, ${on}`, async()=>{
        const m = machine(pointerSize, version);
        const source = m.texture({ width: 4, height: 4, mips: 2, elements: 2, fill: opaque });
        const target = m.texture({ width: 4, height: 4, mips: 2, elements: 2, fill: ()=>0 });
        assert.equal(await m.load(source, target), 0);
        assert.deepEqual(m.levels(target), m.levels(source));
        assert.deepEqual(m.calls, Array(4).fill('copy'));
        // Another format of the same size is made again: red and blue change places.
        const swapped = m.texture({ width: 4, height: 4, mips: 1, format: BGRA8 });
        assert.equal(await m.load(source, swapped), 0);
        assert.deepEqual(m.levels(swapped)[0], m.levels(source)[0].map(word=>
            (word & 0xff00ff00 | (word & 0xff) << 16 | word >> 16 & 0xff) >>> 0));
        assert.deepEqual(m.calls, ['between', 'between']);
    });

    test(`boxes, elements and levels are the ones asked for, ${on}`, async()=>{
        const m = machine(pointerSize, version);
        const source = m.texture({ width: 8, height: 8, mips: 2, elements: 3, fill: opaque });
        const target = m.texture({ width: 8, height: 8, mips: 2, elements: 2, fill: ()=>7 });
        assert.equal(await m.load(source, target, { pSrcBox: [2, 1, 0, 4, 3, 1],
            pDstBox: [5, 6, 0, 7, 8, 1], SrcFirstElement: 2, DstFirstElement: 1, NumMips: 1 }), 0);
        const [first, second, third, fourth] = m.levels(target);
        assert.ok([first, second, fourth].every(level=>level.every(word=>word === 7)));
        const from = m.levels(source)[4];
        assert.deepEqual([53, 54, 61, 62].map(i=>third[i]), [10, 11, 18, 19].map(i=>from[i]));
        assert.equal(third.filter(word=>word !== 7).length, 4);
        // An empty box is of one texel; what FILTER_NONE does not reach is transparent black.
        const small = m.texture({ width: 2, height: 2, fill: ()=>7 });
        assert.equal(await m.load(source, small, { pSrcBox: [0, 0, 0, 0, 0, 0], Filter: NONE }), 0);
        assert.deepEqual(m.levels(small)[0], [from[0] & 0xff000000 | 0, 0, 0, 0].map(n=>n >>> 0));
    });

    test(`levels the source lacks are made of the last one put, ${on}`, async()=>{
        const m = machine(pointerSize, version);
        const source = m.texture({ width: 4, height: 4, mips: 3,
            fill: (_, index)=>[0xff000010, 0xff000020, 0xff000040][index] });
        // Into itself: its last level over its first, then the others of that.
        assert.equal(await m.load(source, source, { SrcFirstMip: 2, Filter: POINT,
            MipFilter: POINT }), 0);
        assert.deepEqual(m.levels(source).map(level=>new Set(level)),
            Array(3).fill(new Set([0xff000040])));
        // Each level reads what the one before it wrote.
        const chain = m.texture({ width: 4, height: 4, mips: 3,
            fill: (_, index)=>0xff000001 + index });
        assert.equal(await m.load(chain, chain, { DstFirstMip: 1, Filter: NONE }), 0);
        assert.deepEqual(m.levels(chain).map(level=>level[0]), Array(3).fill(0xff000001));
    });

    test(`a box lies halved on each level below, ${on}`, async()=>{
        const m = machine(pointerSize, version);
        /** Words of an 8 by 8 level's or its halves' lower right quarter. */
        const quarter = (/** @type {number[]} */ level)=>{
            const width = Math.sqrt(level.length);
            return level.filter((_, i)=>i % width >= width / 2 && i >= level.length / 2);
        };
        const source = m.texture({ width: 8, height: 8, mips: 2, fill: opaque });
        const target = m.texture({ width: 8, height: 8, mips: 2, fill: ()=>7 });
        const corner = [4, 4, 0, 8, 8, 1];
        assert.equal(await m.load(source, target, { pSrcBox: corner, pDstBox: corner }), 0);
        for (const [level, words] of m.levels(target).entries())
        {
            assert.deepEqual(quarter(words), quarter(m.levels(source)[level]), `level ${level}`);
            assert.equal(words.filter(word=>word === 7).length, words.length * 3 / 4);
        }
        // Made below a level the device copied itself: of that level's box, read back.
        const one = m.texture({ width: 4, height: 4, fill: ()=>0xff505050 });
        const deep = m.texture({ width: 8, height: 8, mips: 3, fill: ()=>0xff000000 });
        assert.equal(await m.load(one, deep, { pDstBox: corner, MipFilter: POINT }), 0);
        for (const words of m.levels(deep))
        {
            assert.deepEqual(new Set(quarter(words)), new Set([0xff505050]));
            assert.equal(words.filter(word=>word === 0xff000000).length, words.length * 3 / 4);
        }
    });

    test(`a slice of a volume is loaded into a flat texture, ${on}`, async()=>{
        const m = machine(pointerSize, version);
        const source = m.texture({ width: 2, height: 2, depth: 2, fill: opaque });
        const flat = m.texture({ width: 2, height: 2, fill: ()=>0 });
        assert.equal(await m.load(source, flat, { pSrcBox: [0, 0, 1, 2, 2, 2], Filter: NONE }), 0);
        assert.deepEqual(m.levels(flat)[0], m.levels(source)[0].slice(4));
        const other = m.texture({ width: 2, height: 2, depth: 2, format: BGRA8 });
        assert.equal(await m.load(source, other), 0);
        assert.equal(m.levels(other)[0][7], 0xff000000 + (21 << 16));
    });

    test(`what is refused, and what is nothing to do, ${on}`, async()=>{
        const m = machine(pointerSize, version);
        const make = (/** @type {any} */ more = {})=>m.texture({ width: 4, height: 4, mips: 2,
            elements: 2, ...more });
        const [source, target] = [make(), make({ fill: ()=>7 })];
        for (const [what, from, to, info] of /** @type {[string, number, number, any][]} */ ([
            ['no source', 0, target, null], ['no target', source, 0, null],
            ['a level over itself', source, source, null],
            ['a box inside out', source, target, { pSrcBox: [1, 0, 0, 0, 0, 0] }],
            ['a target box inside out', source, target, { pDstBox: [0, 1, 0, 0, 0, 0] }],
            ['a box past the level', source, target, { pSrcBox: [0, 0, 0, 5, 4, 1] }],
            ['a filter of none', source, target, { Filter: 9, SrcFirstMip: 3 }],
            ['a level filter of none, used', source, make({ mips: 3 }), { MipFilter: 9 }],
            ['an immutable target', source, make({ usage: 1 }), null],
            ['samples', make({ samples: 4 }), target, null]]))
        {
            assert.equal(await m.load(from, to, info), D3DERR_INVALIDCALL, what);
        }
        for (const [what, info] of /** @type {[string, any][]} */ ([
            ['past the target\'s levels', { DstFirstMip: 2, Filter: 9 }],
            ['past the source\'s elements', { SrcFirstElement: 2, Filter: 9 }],
            ['past the target\'s elements', { DstFirstElement: 2, Filter: 9 }],
            ['past the source\'s levels', { SrcFirstMip: 3, Filter: NONE, MipFilter: NONE }]]))
        {
            assert.equal(await m.load(source, target, info), 0, what);
            assert.ok(m.levels(target).every(level=>level.every(word=>word === 7)), what);
        }
        assert.equal(await m.load(source, target, { Filter: NONE, MipFilter: 9 }), 0,
            'a level filter is not looked at where no level is made');
    });
}
