/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of GDI's drawing in Rust: seeded programs down it and down the JavaScript it replaced,
 * over surfaces of every kind a context is bound to. Every answer, every byte of every surface, the
 * accumulated bounds and the current position are the same.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMemory } from '@bottlify/cellar';
import { bandsOf, rectsOf } from '../../win32/gdi32/regions.js';
import { createGdiDrawing as inJavaScript } from './reference/context.js';
import { createGdiDrawing as inRust } from './drawing.js';
import { surfaceByRows } from './rows.js';
import { createSurface, intersectRect, isEmptyRect, surfaceForDdb, viewOf } from './surface.js';

const SEEDS = 2000;
const CALLS = 40;
/** Where scattered memory begins. */
const BASE = 0x1000;
const run = await createMemory({ memory: { hot: 32 << 20 } });

/** @param {number} seed */
function dice(seed){
    let state = seed * 0x9e3779b1 >>> 0;
    const next = ()=>{
        state = state + 0x6d2b79f5 >>> 0;
        let t = Math.imul(state ^ state >>> 15, 1 | state);
        t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
        return (t ^ t >>> 14) >>> 0;
    };
    const upTo = (/** @type {number} */ n)=>next() % n;
    const from = (/** @type {number} */ low, /** @type {number} */ high)=>low + upTo(high - low + 1);
    return { next, upTo, from, one: (/** @type {any[]} */ list)=>list[upTo(list.length)],
        maybe: (/** @type {number} */ n)=>upTo(n) === 0 };
}

const KINDS = ['mono', '1', '4', '8', '555', '565', '24', '32', '32 opaque', '32 masked',
    'view', 'view over the edge', 'by rows', 'view by rows'];

/** The JavaScript drew nothing for a PatBlt of an extent below zero, which Windows draws.
 * @param {import('./contract.js').Rect} rect */
const ordered = ({ left, top, right, bottom })=>({ left, top, right: Math.max(left, right),
    bottom: Math.max(top, bottom) });

/** Whether a surface is drawn on through a copy or from the corner of what it is a view of. */
const apart = (/** @type {string} */ kind)=>/edge|rows/.test(kind);
/** The calls a program may hand one context as both sides of, its picture stretched. */
const OVERLAPS = new Set(['stretchBlt', 'plgBlt']);
/** Those of sloped edges: one that goes through the very middle of a pixel falls either way once
 * it is moved from a view's corner to the whole's. */
const SLOPED = new Set(['polygon', 'polyPolygon', 'strokeTo', 'plgBlt', 'gradientFill', 'ellipse',
    'rectangle']);
const MIDDLES = 4;

/** Memory whose pages are apart, as `rows.js` takes it. @param {Uint8Array} bytes */
const scattered = bytes=>({ contiguous: ()=>null,
    /** @param {number} at @param {number} length @param {Uint8Array} into */
    readInto(at, length, into, to = 0){
        into.set(bytes.subarray(at - BASE, at - BASE + length), to);
        return true;
    },
    /** @param {number} at @param {Uint8Array} from @param {number} start @param {number} length */
    writeFrom(at, from, start, length){
        bytes.set(from.subarray(start, start + length), at - BASE);
        return true;
    } });

/** A surface of a kind over bytes of an arm's own. @param {string} kind @param {any} shape
 * @param {(length: number) => Uint8Array} place */
function surfaceOf(kind, { width, height, topDown, palette, edge }, place){
    const bits = { mono: 1, 555: 16, 565: 16 }[kind] ?? (parseInt(kind, 10) || 32);
    if (kind === 'mono')
    {
        const bytes = place((width + 15 >> 4) * 2 * height);
        return { bytes, surface: surfaceForDdb({ width, height, bitCount: 1, pixels: bytes }) };
    }
    const pitch = (width * bits + 31 >> 5) * 4;
    const view = kind.startsWith('view');
    const whole = view ? { width: width + 9, height: height + 7 } : { width, height };
    const stride = view ? whole.width * 4 : pitch;
    const bytes = place(stride * whole.height);
    const options = { ...whole, pitch: stride, bitCount: bits, topDown: view || topDown };
    const over = kind.endsWith('by rows') ? surfaceByRows(scattered(bytes), BASE,
        options) : createSurface({ ...options, bytes,
        palette: bits <= 8 ? palette.slice(0, 1 << bits) : undefined,
        format: kind === '565' ? '565' : '555', alpha: kind !== '32 opaque',
        masks: kind === '32 masked' ? [0xff, 0xff00, 0xff0000] : undefined });
    const at = kind === 'view over the edge' ? edge : { x: 3, y: 2 };
    return { bytes, surface: view ? viewOf(/** @type {any} */ (over), { left: at.x, top: at.y,
        right: at.x + width, bottom: at.y + height }) : over };
}

/** The objects a program has made: pens, brushes, a palette. @param {ReturnType<typeof dice>} r */
function objectsOf(r){
    /** @type {Map<number, any>} */
    const table = new Map();
    const color = ()=>r.one([0, 0xffffff, 0xff, 0xff00, 0xff0000, 0x808080, r.next() & 0xffffff,
        0x01000000 | r.upTo(24), 0x02000000 | r.next() & 0xffffff]);
    const pattern = ()=>{
        const [width, height, bitCount] = [r.from(1, 11), r.from(1, 9), r.one([1, 1, 4, 8, 16, 24,
            32])];
        const pixels = Uint8Array.from({ length: (width * bitCount + 15 >> 4) * 2 * height },
            ()=>r.next());
        return bitCount === 1 && r.maybe(2) ? { width, height, bitCount, pixels }
            : { width, height, bitCount, pixels, dib: true, ...bitCount <= 8 && (r.maybe(2)
                ? { palette: Array.from({ length: 1 << bitCount }, ()=>r.next()) }
                : { indices: Array.from({ length: 1 << bitCount }, ()=>r.upTo(40)) }) };
    };
    const brush = ()=>{
        const style = r.one([0, 0, 0, 1, 2, 3]);
        return { style, color: color(), hatch: r.upTo(6),
            ...style === 3 && { pattern: pattern() } };
    };
    for (let k = 1; k <= 6; k++)
    {
        table.set(k, { type: 'brush', attributes: brush() });
        const style = r.one([0, 0, 1, 2, 3, 4, 5, 6]);
        const ink = 20 + k;
        table.set(ink, { type: 'brush', attributes: brush() });
        const extended = r.maybe(2) ? undefined : (r.maybe(3) ? 0 : 0x10000) | r.one([0, 1, 2, 3, 4,
            5, 7]) | r.one([0, 0x100, 0x200]) | r.one([0, 0x1000, 0x2000]);
        const geometric = extended !== undefined && (extended & 0x10000) !== 0;
        table.set(10 + k, { type: 'pen', attributes: extended === undefined
            ? { style, width: r.one([0, 1, 1, 1, 2, 3, 5]), color: color() }
            : { style: extended & 15, extended, width: geometric ? r.from(1, 6) : 1, color: color(),
                brushStyle: geometric ? table.get(ink).attributes.style : 0, ink,
                hatch: table.get(ink).attributes.hatch,
                entries: (extended & 15) === 7
                    ? Array.from({ length: r.from(1, 5) }, ()=>r.from(1, 7)) : [] } });
    }
    table.set(30, { type: 'palette', attributes: { entries: Array.from({ length: 20 },
        ()=>r.next() & 0xffffff) } });
    return { table, color };
}

/** One call of a program: the method and what it is handed, a context by its number.
 * @param {ReturnType<typeof dice>} r @param {() => number} color @param {any} size */
function callOf(r, color, { width, height }){
    const x = ()=>r.from(-6, width + 6);
    const y = ()=>r.from(-6, height + 6);
    const across = ()=>r.from(1, width + 4);
    const down = ()=>r.from(1, height + 4);
    const signed = (/** @type {number} */ n)=>(r.maybe(5) ? -n : n);
    const rect = ()=>{
        const [left, top] = [x(), y()];
        return { left, top, right: left + r.from(-2, width), bottom: top + r.from(-2, height) };
    };
    const other = ()=>r.from(1, 3);
    const brush = ()=>r.from(1, 6);
    const rop = ()=>r.one([0x00cc0020, 0x00cc0020, 0x00f00021, 0x008800c6, 0x00660046, 0x00ee0086,
        0x00330008, 0x00550009, 0x00b8074a, 0x00420000, r.next() & 0xff0000]);
    const points = (/** @type {number} */ n)=>Array.from({ length: n }, ()=>({ x: x(), y: y() }));
    const source = ()=>{
        const [w, h] = [r.from(1, width), r.from(1, height)];
        return [r.from(0, width - w), r.from(0, height - h), w, h];
    };
    const dib = ()=>{
        const bitCount = r.one([1, 4, 8, 16, 24, 32]);
        const masked = (bitCount === 16 || bitCount === 32) && r.maybe(3);
        const [w, h] = [r.from(1, 20), r.from(1, 14)];
        const stride = (w * bitCount + 31 >> 5) * 4;
        return { header: { width: w, height: r.maybe(2) ? -h : h, bitCount,
            compression: masked ? 3 : 0, planes: 1 },
        bits: Uint8Array.from({ length: stride * h }, ()=>r.next()),
        ...bitCount <= 8 && { colors: Array.from({ length: 1 << bitCount },
            ()=>r.next() & 0xffffff) },
        ...masked && { masks: bitCount === 16 ? [0xf800, 0x7e0, 0x1f]
            : [0xff, 0xff00, 0xff0000] } };
    };
    const text = ()=>String.fromCharCode(...Array.from({ length: r.from(0, 7) },
        ()=>r.from(0x20, 0x85)));
    return r.one([
        ()=>['setPixel', x(), y(), color()],
        ()=>['getPixel', r.from(0, width), r.from(0, height)],
        ()=>['nearestColor', color()],
        ()=>['bitBlt', x(), y(), signed(across()), signed(down()), r.maybe(6) ? 0 : other(), x(),
            y(), rop()],
        ()=>['bitBlt', x(), y(), across(), down(), other(), x(), y(), 0x00cc0020],
        ()=>['stretchBlt', x(), y(), signed(across()), signed(down()), other(), x(), y(),
            signed(across()), signed(down()), rop()],
        ()=>['maskBlt', x(), y(), across(), down(), other(), x(), y(), 4, r.from(0, 4),
            r.from(0, 4), (rop() | rop() << 8) >>> 0],
        ()=>['alphaBlend', x(), y(), signed(across()), signed(down()), 2, ...source(),
            { constantAlpha: r.one([255, 128, r.upTo(256)]), perPixel: false }],
        ()=>['transparentBlt', x(), y(), across(), down(), 2, ...source(), color() & 0xffffff],
        ()=>['plgBlt', points(3), other(), { x: 0, y: 0, width: across(), height: down() },
            ...r.maybe(2) ? [4, { x: r.upTo(3), y: r.upTo(3) }] : []],
        ()=>{
            const triangles = r.maybe(2);
            return ['gradientFill', points(triangles ? 3 : 2).map(one=>({ ...one,
                red: r.upTo(0x10000), green: r.upTo(0x10000), blue: r.upTo(0x10000), alpha: 0 })),
            triangles ? [[0, 1, 2]] : [[0, 1]], triangles ? 2 : r.upTo(2)];
        },
        ()=>['floodFill', x(), y(), color(), r.upTo(2)],
        ()=>['patBlt', x(), y(), across(), down(), r.one([0x00f00021, 0x005a0049,
            0x00550009, 0x00000042, 0x00ff0062])],
        ()=>['fillRect', rect(), brush()],
        ()=>['frameRect', rect(), brush()],
        ()=>['invertRect', ordered(rect()), r.maybe(2)],
        ()=>['rectangle', x(), y(), x(), y()],
        ()=>['ellipse', x(), y(), x(), y()],
        ()=>['polygon', points(r.from(2, 7)), r.from(1, 2)],
        ()=>['polyPolygon', [points(r.from(1, 5)), points(r.from(2, 5)), points(3)], r.from(1, 2),
            { fill: !r.maybe(4), stroke: !r.maybe(4) }],
        ()=>['moveToEx', x(), y()],
        ()=>['strokeTo', points(r.from(1, 5))],
        ()=>['extTextOutA', x(), y(), r.one([0, 2, 4, 6]), r.maybe(2) ? rect() : null, text(),
            ...r.maybe(2) ? [Array.from({ length: 7 }, ()=>r.from(0, 12))] : []],
        ()=>{
            const image = dib();
            const high = Math.abs(image.header.height);
            const firstScan = r.upTo(high);
            return ['setDIBitsToDevice', { xDest: x(), yDest: y(), width: across(), height: down(),
                xSrc: r.from(0, 6), ySrc: r.from(0, 6), image, firstScan,
                scans: r.from(1, high - firstScan) }];
        },
        ()=>['stretchDIBits', { xDest: x(), yDest: y(), destWidth: signed(across()),
            destHeight: signed(down()), xSrc: r.from(0, 3), ySrc: r.from(0, 3),
            srcWidth: r.from(1, 18), srcHeight: r.from(1, 12), image: dib(), rop: rop() }],
        ()=>['drawPicture', x(), y(), { width: 5, height: 4,
            bgra: Uint8Array.from({ length: 80 }, ()=>r.next()) },
        ...r.maybe(2) ? [across(), down()] : []],
        ()=>['getDIBits', { ...dib(), out: true }],
        ()=>['setClipRect', rect()],
        ()=>{
            const at = r.from(-2, 8);
            return ['setClipRegion', Array.from({ length: r.from(0, 4) }, (_, k)=>({
                left: at + 7 * k, top: r.from(-2, 8), right: at + 7 * k + r.from(1, 9),
                bottom: r.from(9, height + 3) }))];
        },
        ()=>['setStretchBltMode', r.from(0, 5)],
        ()=>['setTextAlign', r.one([0, 1, 2, 6, 8, 24, 25, 30])],
        ()=>['setBrushOrgEx', r.from(-9, 9), r.from(-9, 9)],
    ])();
}

/** Every surface and context of a program, for one arm. @param {any} world
 * @param {(options: any) => any} create @param {(length: number) => Uint8Array} place */
function armOf({ table, kinds, shapes, states }, create, place){
    /** @type {string[]} */
    const said = [];
    const drawing = create({ objects: { get: (/** @type {number} */ h)=>table.get(h) ?? null },
        /** @param {string} api @param {string} detail @param {string} [kind] */
        divergence(api, detail, kind)
        {
            assert.notEqual(kind, 'loss', `${api}: ${detail}`);
            said.push(api);
        } });
    const made = kinds.map((/** @type {string} */ kind, /** @type {number} */ k)=>{
        const one = surfaceOf(kind, shapes[k], place);
        one.bytes.set(shapes[k].content.subarray(0, one.bytes.length));
        drawing.bind(k + 1, one.surface, structuredClone(states[k]));
        drawing.setClipRect(k + 1, shapes[k].seen);
        return one;
    });
    return { drawing, said, bytes: ()=>made.map((/** @type {any} */ one)=>one.bytes) };
}

/** @param {number} seed */
function worldOf(seed){
    const r = dice(seed);
    const { table, color } = objectsOf(r);
    const size = { width: r.from(9, 33), height: r.from(7, 23) };
    /** What of a surface is there: gdi32 hands no clip that reaches past it. */
    const seenOf = (/** @type {string} */ kind, /** @type {any} */ edge)=>{
        const at = kind === 'view over the edge' ? edge : { x: 0, y: 0 };
        return { left: Math.max(0, -at.x), top: Math.max(0, -at.y), right: Math.min(size.width,
            size.width + 9 - at.x), bottom: Math.min(size.height, size.height + 7 - at.y) };
    };
    const kinds = [KINDS[seed % KINDS.length], r.one(KINDS), r.one(KINDS), 'mono'];
    const shapes = kinds.map(()=>({ ...size, topDown: r.maybe(2), edge: { x: r.from(-7, 14),
        y: r.from(-6, 11) }, palette: Array.from({ length: 256 }, ()=>r.next() & 0xffffff),
    seen: { left: 0, top: 0, right: 0, bottom: 0 },
    content: Uint8Array.from({ length: 12_000 }, ()=>r.next()) }));
    shapes.forEach((one, k)=>{
        one.seen = seenOf(kinds[k], one.edge);
    });
    const states = kinds.map(()=>({ pen: r.from(11, 16), brush: r.from(1, 6), font: 0,
        textColor: color(), bkColor: color(), bkMode: r.from(1, 2), rop2: r.maybe(2)
            ? r.from(1, 16) : 13, textAlign: 0, position: { x: 3, y: 4 },
        boundsState: r.maybe(2) ? 4 : 0, boundingRect: null, palette: r.maybe(2) ? 30 : 0 }));
    const calls = Array.from({ length: CALLS }, ()=>{
        const [name, ...args] = callOf(r, color, size);
        const hdc = r.maybe(4) ? r.from(2, 3) : 1;
        const { seen } = shapes[hdc - 1];
        // A pixel that is not on the screen has no colour (MSDN), where the JavaScript said black;
        // and it read what an overlapping stretch of a view had just written.
        if (name === 'getPixel' && isEmptyRect(intersectRect(seen, { left: args[0], top: args[1],
            right: args[0] + 1, bottom: args[1] + 1 })) || OVERLAPS.has(name)
            && apart(kinds[hdc - 1]) && args.includes(hdc))
        {
            return { name: 'getStretchBltMode', hdc, args: [] };
        }
        return { name, hdc, args: name === 'setClipRect' ? [intersectRect(args[0], seen)]
            : name === 'setClipRegion' ? [rectsOf(bandsOf(args[0].map((/** @type {any} */ one)=>
                intersectRect(one, seen)).filter((/** @type {any} */ one)=>!isEmptyRect(one))))]
                : args };
    });
    return { table, kinds, shapes, states, calls };
}

/** @param {number} seed */
function compared(seed){
    const world = worldOf(seed);
    /** @type {number[]} */
    const places = [];
    const js = armOf(world, inJavaScript, length=>new Uint8Array(length));
    const placed = (/** @type {number} */ length)=>{
        const at = run.place(length + 8, { name: 'raster' });
        places.push(at);
        return new Uint8Array(run.memory.buffer, at, length);
    };
    const rust = armOf(world, options=>inRust({ ...options, run }), placed);
    for (const [k, { name, hdc, args }] of world.calls.entries())
    {
        const [was, is] = [js, rust].map(({ drawing })=>{
            const own = structuredClone(args);
            const image = own[0]?.image;
            if (image && drawing === rust.drawing && k % 2 === 0)
            {
                // A DIB in the program's own memory is drawn from where it lies.
                const there = placed(image.bits.length);
                there.set(image.bits);
                image.inPlace = ()=>there;
            }
            const answer = drawing[name](hdc, ...own);
            const { state } = drawing.contextOf(hdc);
            return { answer, out: own[0]?.out ? own[0].bits : null, at: state.position,
                bounds: state.boundingRect };
        });
        if (name === 'stretchBlt' && is.answer === true && was.answer === false
            && args[2] === args[7] && args[3] === args[8] 
            && (apart(world.kinds[args[4] - 1]) || apart(world.kinds[hdc - 1])))
        {
            // At its own size between such surfaces the JavaScript looked at the source first, and
            // said no to a picture the clip hides whole; between any others it said yes.
            was.answer = true;
        }
        const where = `seed ${seed}, call ${k}: ${name} on ${world.kinds.join(' / ')} by ${hdc}: ${
            JSON.stringify(args, (_, value)=>(value instanceof Uint8Array ? '..' : value))} ${
            JSON.stringify(world.states[hdc - 1])}`;
        assert.deepEqual(is, was, where);
        const wrote = rust.bytes();
        js.bytes().forEach((/** @type {Uint8Array} */ bytes, /** @type {number} */ one)=>{
            const differs = bytes.findIndex((value, at)=>value !== wrote[one][at]);
            if (differs >= 0 && SLOPED.has(name) && apart(world.kinds[hdc - 1]))
            {
                const pixels = new Set(Array.from(bytes, (value, at)=>
                    (value === wrote[one][at] ? -1 : at >> 2)).filter(at=>at >= 0));
                assert.ok(pixels.size <= MIDDLES, `${pixels.size} pixels of surface ${one + 1}, ${
                    where}`);
                bytes.set(wrote[one]);
                return;
            }
            assert.equal(differs, -1, `surface ${one + 1}, ${where}: ${bytes.subarray(differs,
                differs + 8)} there, ${wrote[one].subarray(differs, differs + 8)} here`);
        });
    }
    assert.deepEqual(rust.said, js.said, `what was said, seed ${seed}`);
    rust.drawing.dispose();
    places.forEach(at=>run.give(at));
    return world.calls.map(({ name })=>name);
}

test('what Rust draws is what the JavaScript drew, whatever it is drawn on', ()=>{
    const met = new Set();
    for (let seed = 1; seed <= SEEDS; seed++)
    {
        compared(seed).forEach(name=>met.add(name));
    }
    // A method with no case here is one nobody compared.
    const methods = Object.keys(inRust({ run })).filter(name=>!['bind', 'release', 'contextOf',
        'count', 'getStretchBltMode', 'getTextAlign', 'textOutA', 'dispose'].includes(name));
    assert.deepEqual(methods.filter(name=>!met.has(name)), []);
});
