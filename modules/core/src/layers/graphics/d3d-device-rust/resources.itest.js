/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deviceRooms } from '../device-rooms.fixture.js';
import { portOver } from '../../memory/pointers.fixture.js';
import { D3DFMT_INDEX, D3DLOCK } from '../d3d8/constants.js';
import { createDirect3D8 } from '../d3d8/device.js';
import {
    D3DERR_INVALIDCALL as INVALID, D3DFMT as F, D3DOK_NOAUTOGEN, D3DPOOL as P,
    D3DSWAPEFFECT, D3DUSAGE as U, FORMAT_INFO, surfaceBytes,
} from '../d3d9/constants.js';
import { createDirect3D9 } from '../d3d9/device.js';
import { writeFrontBuffer, writePixels } from '../d3d9/resources.js';
import { world } from './memory.fixture.js';

/** @typedef {Awaited<ReturnType<typeof world>>} World */
/** @typedef {Parameters<ReturnType<typeof createDirect3D9>['CreateDevice']>[1]} DeviceOut */
/** @typedef {Parameters<ReturnType<typeof createDirect3D8>['CreateDevice']>[1]} Out8 */
/** @typedef {import('../d3d8/device-buffer.js').DeviceBuffer} BufferObject */
/** @typedef {import('../d3d9/resources.js').Surface} Surface */
/** @typedef {ReturnType<typeof import('../d3d9/resources.js').createTexture>} Flat */
/** @typedef {ReturnType<typeof import('../d3d9/resources.js').createVolumeTexture>} Volume */
/** @typedef {NonNullable<Parameters<Volume['GetVolumeLevel']>[1]['volume']>} Slice */
/** @typedef {{ ref: Flat | Volume, number: number, start: number, length: number }} Texture */
/** @typedef {{ left: number, top: number, right: number, bottom: number,
 *     front: number, back: number }} Box */

const HIGH = 2 ** 32;
const GUARD = 0xa5;
const OUT = 5;
const RECT = 53;
const POINT = 85;
const FIRST = 4099;
const FLAGS = [0, D3DLOCK.READONLY, D3DLOCK.DISCARD, D3DLOCK.NOOVERWRITE, 0x8000, 0x8010];
// cold: one presentation setup per reference device.
const parameters = ()=>({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferWidth: 8,
    backBufferHeight: 8, backBufferFormat: F.X8R8G8B8 });

/** @param {number} seed */
function dice(seed){
    return (limit = HIGH)=>{
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return Math.floor(seed / HIGH * limit);
    };
}

/** @param {Uint8Array} frame @param {number} at @param {number[]} words */
function put(frame, at, words){
    const view = new DataView(frame.buffer, frame.byteOffset);
    words.forEach((value, i)=>view.setUint32(at + i * 4, value, true));
}

/** @param {Box} area */
function edges(area){
    return [area.left, area.top, area.right, area.bottom, area.front, area.back];
}

/** @param {World} env @param {number | RegExp} want @param {() => number} call */
function unchanged({ arena, frame }, want, call){
    const before = arena.slice();
    const bytes = frame.slice();
    for (let time = 0; time < 2; time++)
    {
        if (typeof want === 'number')
        {
            assert.equal(call(), want);
        }
        else
        {
            assert.throws(call, want);
        }
        assert.deepEqual(frame, bytes);
        assert.deepEqual(arena, before);
    }
}

// The reference allocator uses the same offsets in its port. Compare addresses after
// adding the Cellar base, including carries into the high word.
class Pair {
    /** @param {World} env */
    constructor(env){
        this.env = env;
        this.engine = env.engine;
        this.frame = env.frame;
        this.memory = new Uint8Array(env.frame.length);
        this.guest = portOver(this.memory);
        this.at = env.frame.byteOffset;
        this.pointer = env.hi ? 8 : 4;
        this.next = 512;
        const root = createDirect3D9({ ...deviceRooms(), guest: this.guest,
            allocate: bytes=>{
                const at = this.next;
                this.next += bytes;
                assert.ok(this.next < this.memory.length);
                this.memory.fill(0, at, this.next);
                return at;
            } });
        /** @type {DeviceOut} */
        const made = {};
        assert.equal(root.CreateDevice(parameters(), made), 0);
        assert.ok(made.device);
        this.device = made.device;
        this.next = FIRST;
        assert.equal(this.engine.create(9, 0, 64, env.lo, env.hi, 8, 8), 0);
        this.id = env.out.getUint32(OUT, true);
        this.memory.fill(GUARD, FIRST);
        this.frame.fill(GUARD, FIRST);
    }

    /** @param {number} at */
    low(at){
        return (this.at + at) >>> 0;
    }

    /** @param {number} at */
    high(at){
        return Math.floor((this.at + at) / HIGH);
    }

    /** @param {number} count */
    words(count){
        const view = new DataView(this.frame.buffer, this.at);
        return Array.from({ length: count }, (_, i)=>view.getUint32(OUT + 4 * i, true));
    }

    /** @param {number} number @param {number} face @param {number} level @param {number} what */
    info(number, face, level, what, words = 6){
        const { lo, hi } = this.env;
        this.frame.fill(GUARD, 0, 48);
        assert.equal(this.engine.resourceInfo(this.id, number, face, level, what, lo, hi), 0);
        assert.equal(this.frame[OUT + 4 * words], GUARD);
        return this.words(words);
    }

    compare(){
        assert.deepEqual(this.frame.subarray(FIRST), this.memory.subarray(FIRST));
    }

    /** @param {number} slot @param {number} w @param {number} h @param {number} d
     * @param {number} levels @param {number} usage @param {number} format @param {number} pool
     * @param {number} options @param {number} start @param {number} hr */
    make(slot, w, h, d, levels, usage, format, pool, options, start, hr){
        const { lo, hi } = this.env;
        this.frame.fill(GUARD, 0, 48);
        const answer = this.engine.makeResource(this.id, slot, w, h, d, levels, usage, format,
            pool, options, this.low(start), this.high(start), this.frame.length - start, lo, hi);
        assert.equal(answer, hr, 'create ' + [slot, w, h, d, levels, usage, format, pool]);
        if (hr !== 0)
        {
            assert.ok(this.frame.subarray(0, 48).every(value=>value === GUARD));
            return 0;
        }
        const number = this.words(1)[0];
        assert.ok(number >= 0x80000000);
        const info = this.info(number, 0, 0, 0);
        assert.deepEqual(info.slice(0, 2), [this.low(start), this.high(start)]);
        assert.equal(info[5], this.next - start);
        this.compare();
        this.next += 17;
        return number;
    }

    /** @param {number} slot @param {number} w @param {number} h @param {number} d
     * @param {number} format @param {number} pool @param {number} usage @returns {Texture} */
    texture(slot, w, h, d, format, pool, usage, levels = 0){
        const start = this.next;
        /** @type {{ texture?: Flat | Volume }} */
        const made = {};
        const hr = slot === 24
            ? this.device.CreateVolumeTexture(w, h, d, levels, usage, format, pool, made)
            : slot === 25 ? this.device.CreateCubeTexture(w, levels, usage, format, pool, made)
                : this.device.CreateTexture(w, h, levels, usage, format, pool, made);
        const number = this.make(slot, w, h, d, levels, usage, format, pool, 0, start, hr);
        const ref = made.texture;
        assert.ok(ref);
        assert.equal(this.engine.payload(this.id, number, 13), ref.levels);
        // cold: one pairing when the two devices create a texture.
        return { ref, number, start, length: this.next - start - 17 };
    }

    /** @param {number} slot @param {number} w @param {number} h @param {number} format
     * @param {number} pool */
    surface(slot, w, h, format, pool, options = 0){
        const start = this.next;
        /** @type {{ surface?: Surface }} */
        const made = {};
        const hr = slot === 28 ? this.device.CreateRenderTarget(w, h, format, !!options, made)
            : slot === 29 ? this.device.CreateDepthStencilSurface(w, h, format, made)
                : this.device.CreateOffscreenPlainSurface(w, h, format, pool, made);
        const number = this.make(slot, w, h, 1, 1, 0, format, pool, options, start, hr);
        assert.ok(made.surface);
        // cold: keep the reference and ID together for the lifetime of this test surface.
        return { number, ref: made.surface, start };
    }

    /** @param {Texture} texture @param {number} face @param {number} level */
    level({ ref, number }, face, level){
        /** @type {{ volume?: Slice, surface?: Surface }} */
        const made = {};
        const hr = 'volume' in ref ? ref.GetVolumeLevel(level, made)
            : ref.cube ? ref.GetCubeMapSurface(face, level, made)
                : ref.GetSurfaceLevel(level, made);
        const { lo, hi } = this.env;
        assert.equal(this.engine.payload(this.id, number, 18, face, level, 0, lo, hi), hr);
        const view = made.volume ?? made.surface;
        assert.ok(view);
        assert.equal(this.words(1)[0], number);
        assert.equal(view.container, ref);
        if (level === 0)
        {
            const container = 'rowPitch' in view ? 7 : 11;
            assert.equal(this.engine.payload(this.id, number, container, face, level,
                0, lo, hi, 4, 0, 0, 0, 0, 1), 0);
            assert.equal(this.words(1)[0], number);
            assert.equal(this.engine.object(this.id, number, 2), ref.refCount);
        }
        const info = this.info(number, face, level, 0);
        assert.deepEqual(info.slice(0, 2), [this.low(view.base), this.high(view.base)]);
        assert.equal(info[2], 'rowPitch' in view ? view.rowPitch : view.pitch);
        /** @type {Parameters<Surface['GetDesc']>[0]} */
        const flat = {};
        /** @type {Parameters<Slice['GetDesc']>[0]} */
        const box = {};
        assert.equal('rowPitch' in view ? view.GetDesc(box) : view.GetDesc(flat), 0);
        const desc = box.desc ?? flat.desc;
        assert.ok(desc);
        const values = [desc.Format, desc.Type, desc.Usage, desc.Pool,
            ...'Depth' in desc ? [desc.Width, desc.Height, desc.Depth]
                : [desc.MultiSampleType, desc.MultiSampleQuality, desc.Width, desc.Height]];
        assert.equal(info[4], desc.Size);
        for (const slot of [17, 'Depth' in desc ? 8 : 12])
        {
            this.frame.fill(GUARD, 0, 48);
            assert.equal(this.engine.payload(this.id, number, slot, face, level, 0,
                lo, hi, 32, 0, 0, 0, 0, +(slot !== 17)), 0);
            assert.deepEqual(this.words(values.length), values);
            assert.equal(this.frame[OUT + 4 * values.length], GUARD);
        }
        return view;
    }

    /** @param {Texture} texture @param {number} face @param {number} level
     * @param {Box | null} area @param {number} flags @param {boolean} via */
    lock(texture, face, level, area, flags, via){
        const { number, ref } = texture;
        const { lo, hi } = this.env;
        const view = via ? this.level(texture, face, level) : null;
        const volume = 'volume' in ref;
        const slot = via ? volume ? 9 : 13 : 19;
        const out = { Pitch: 0, RowPitch: 0, SlicePitch: 0, pBits: 0 };
        const hr = view ? 'LockBox' in view ? view.LockBox(out, area, flags)
            : view.LockRect(out, area, flags)
            : 'volume' in ref ? ref.LockBox(level, out, area, flags)
                : ref.cube ? ref.LockCubeRect(face, level, out, area, flags)
                    : ref.LockRect(level, out, area, flags);
        if (area)
        {
            put(this.frame, RECT, edges(area));
        }
        this.frame.fill(GUARD, 0, 48);
        const wanted = this.frame.slice(0, 48);
        const skip = volume ? 8 : this.pointer;
        if (hr === 0)
        {
            assert.ok(out.pBits);
            put(wanted, OUT, [volume ? out.RowPitch : out.Pitch]);
            if (volume)
            {
                put(wanted, OUT + 4, [out.SlicePitch]);
            }
            put(wanted, OUT + skip, [this.low(out.pBits)]);
            if (this.pointer === 8)
            {
                put(wanted, OUT + skip + 4, [this.high(out.pBits)]);
            }
        }
        else if (volume)
        {
            wanted.fill(0, OUT + skip, OUT + skip + this.pointer);
        }
        const answer = this.engine.payload(this.id, number, slot, face, level, flags, lo, hi,
            16, area ? this.low(RECT) : 0, area ? this.high(RECT) : 0, 24, texture.length, +via);
        assert.equal(answer, hr);
        assert.deepEqual(this.frame.subarray(0, 48), wanted);
        if (hr === 0)
        {
            const state = this.info(number, face, level, 2, 8);
            assert.equal(state[1], flags);
            if (area && area.left < area.right)
            {
                assert.equal(state[0], 2);
                assert.deepEqual(state.slice(2), volume ? edges(area)
                    : [area.left, area.top, area.right, area.bottom, 0, 1]);
            }
            else
            {
                assert.equal(state[0], 1);
            }
        }
        if (out.pBits && !(flags & D3DLOCK.READONLY))
        {
            this.frame[out.pBits] = this.memory[out.pBits] = flags + level + face + 17;
        }
        if (view)
        {
            assert.equal(this.engine.object(this.id, number, 2), view.release());
        }
        return hr;
    }

    /** @param {Texture} texture @param {number} face @param {number} level @param {boolean} via */
    unlock(texture, face, level, via){
        const { ref, number } = texture;
        const view = via ? this.level(texture, face, level) : null;
        const hr = view ? 'UnlockBox' in view ? view.UnlockBox() : view.UnlockRect()
            : 'volume' in ref ? ref.UnlockBox(level)
                : ref.cube ? ref.UnlockCubeRect(face, level) : ref.UnlockRect(level);
        const slot = via ? 'volume' in ref ? 10 : 14 : 20;
        assert.equal(this.engine.payload(this.id, number, slot, face, level,
            0, 0, 0, 0, 0, 0, 0, 0, +via), hr);
        if (view)
        {
            assert.equal(this.engine.object(this.id, number, 2), view.release());
        }
        return hr;
    }

    /** @param {Texture} texture @param {number} face */
    take({ ref, number }, face){
        let want = [0, 0, 0, 0, 0, 0];
        if ('volume' in ref)
        {
            const box = ref.takeDirtyRegion();
            if (box)
            {
                want = edges(box);
            }
        }
        else
        {
            const rect = ref.takeDirtyRegion(face);
            if (rect)
            {
                want = [rect.left, rect.top, rect.right, rect.bottom, 0, 1];
            }
        }
        assert.deepEqual(this.info(number, face, 0, 1), want);
    }
}

/** @param {Pair} pair */
function images(pair){
    const roll = dice(0x731a42);
    const { engine, id, env } = pair;
    for (const [slot, w, h, d, format, pool, usage] of [
        [23, 9, 7, 1, F.R5G6B5, P.MANAGED, 0],
        [23, 8, 8, 1, F.DXT1, P.DEFAULT, U.DYNAMIC],
        [23, 16, 8, 1, F.DXT5, P.SYSTEMMEM, 0],
        [23, 8, 8, 1, F.ATI1, P.DEFAULT, 0],
        [23, 8, 8, 1, F.ATI2, P.DEFAULT, 0],
        [23, 7, 5, 1, F.L8, P.DEFAULT, U.AUTOGENMIPMAP],
        [25, 7, 7, 1, F.A8, P.SYSTEMMEM, 0],
        [25, 8, 8, 1, F.DXT3, P.DEFAULT, U.DYNAMIC],
        [25, 4, 4, 1, F.A8R8G8B8, P.DEFAULT, 0],
        [24, 9, 5, 6, F.A8L8, P.DEFAULT, U.DYNAMIC],
        [24, 8, 8, 5, F.DXT1, P.SCRATCH, 0],
        [24, 8, 4, 3, F.A8, P.DEFAULT, 0],
        [24, 5, 6, 4, F.A8, P.MANAGED, 0],
    ])
    {
        const texture = pair.texture(slot, w, h, d, format, pool, usage);
        const { number, ref } = texture;
        const faces = slot === 25 ? 6 : 1;
        for (const next of [0xffffffff, 0x80004001, 0, 3])
        {
            assert.equal(engine.payload(id, number, 7, next), ref.SetPriority(next));
            assert.equal(engine.payload(id, number, 8), ref.GetPriority());
            assert.equal(engine.payload(id, number, 11, next), ref.SetLOD(next));
            assert.equal(engine.payload(id, number, 12), ref.GetLOD());
            assert.equal(engine.payload(id, number, 14, next), ref.SetAutoGenFilterType(next));
            assert.equal(engine.payload(id, number, 15), ref.GetAutoGenFilterType());
        }
        for (let face = 0; face < faces; face++)
        {
            pair.take(texture, face);
            for (let level = 0; level < ref.levels; level++)
            {
                pair.lock(texture, face, level, null, 0, false);
                pair.lock(texture, face, level, null, 0, true);
                pair.unlock(texture, face, level, true);
                pair.unlock(texture, face, level, true);
                pair.unlock(texture, face, level, false);
            }
            pair.take(texture, face);
        }
        for (let turn = 0; turn < 160; turn++)
        {
            const face = roll(faces);
            const level = roll(ref.levels);
            const width = Math.max(1, w >>> level);
            const height = Math.max(1, h >>> level);
            const depth = Math.max(1, d >>> level);
            const area = { left: roll(width), top: roll(height), right: width, bottom: height,
                front: roll(depth), back: depth };
            if (roll(5) === 0)
            {
                area.right = 0;
            }
            if (roll(7) === 0)
            {
                area.back++;
            }
            const part = roll(4) ? area : null;
            const via = !!roll(2);
            const op = roll(8);
            if (op < 3)
            {
                pair.lock(texture, face, level, part, FLAGS[roll(FLAGS.length)], via);
            }
            else if (op < 6)
            {
                pair.unlock(texture, face, level, via);
            }
            else if (op === 6)
            {
                pair.take(texture, face);
            }
            else
            {
                const rect = part && { left: part.left, top: part.top, right: part.right,
                    bottom: part.bottom };
                const hr = 'volume' in ref ? ref.AddDirtyBox(part) : ref.AddDirtyRect(rect, face);
                put(pair.frame, RECT, edges(area));
                assert.equal(engine.payload(id, number, 21, face, 0, 0, 0, 0, 0,
                    part ? pair.low(RECT) : 0, part ? pair.high(RECT) : 0), hr);
            }
            assert.equal(engine.counts(id, number, env.lo, env.hi), 0);
            assert.equal(pair.words(1)[0], ref.refCount);
            pair.compare();
        }
        assert.equal(engine.object(id, number, 2), ref.release());
    }
}

/** @param {Pair} pair */
function buffers(pair){
    const { engine, env, id, frame } = pair;
    const { lo, hi } = env;
    const roll = dice(0xb83f);
    let next = 512;
    const eight = createDirect3D8({ ...deviceRooms(), allocate: length=>{
        const at = next;
        next += length;
        pair.memory.fill(0, at, next);
        return at;
    } });
    /** @type {Out8} */
    const made = {};
    assert.equal(eight.CreateDevice(parameters(), made), 0);
    assert.ok(made.device);
    for (const legacy of [false, true])
    {
        for (const index of [true, false])
        {
            const device = legacy ? made.device : pair.device;
            const start = pair.next;
            next = start;
            const format = index ? D3DFMT_INDEX.INDEX32 : 0x142;
            const usage = U.DYNAMIC | U.WRITEONLY;
            // Only the card's memory is traded for another storage at a DISCARD.
            const pool = P.DEFAULT;
            /** @type {{ buffer?: BufferObject }} */
            const result = {};
            const hr = index ? device.CreateIndexBuffer(97, usage, format, pool, result)
                : device.CreateVertexBuffer(97, usage, format, pool, result);
            const ref = result.buffer;
            assert.ok(ref);
            assert.equal(ref.AddStorage(), start + 97);
            assert.equal(ref.AddStorage(), start + 194);
            if (legacy)
            {
                pair.next = next;
            }
            const number = pair.make(index ? 27 : 26, 97, 1, 1, 1, usage, format, pool,
                32 + (legacy ? 4 : 0), start, hr);
            assert.equal(engine.payload(id, number, 7, 42), ref.SetPriority(42));
            assert.equal(engine.payload(id, number, 8), ref.GetPriority());
            /** @type {{ desc?: Record<string, number> }} */
            const described = {};
            assert.equal(ref.GetDesc(described), 0);
            assert.ok(described.desc);
            const desc = described.desc;
            frame.fill(GUARD, 0, 48);
            assert.equal(engine.payload(id, number, 13, 0, 0, 0, lo, hi), 0);
            assert.deepEqual(pair.words(index ? 5 : 6), [desc.Format, desc.Type, desc.Usage,
                desc.Pool, desc.Size, ...index ? [] : [desc.FVF]]);
            assert.equal(frame[OUT + (index ? 20 : 24)], GUARD);
            const unlock = ()=>{
                assert.equal(engine.payload(id, number, 12), ref.Unlock());
            };
            /** @param {number} offset @param {number} size @param {number} flags */
            const lock = (offset, size, flags, rename = 0)=>{
                if (rename)
                {
                    assert.equal(ref.Rename(start + 97 * (rename - 1)), 0);
                }
                const out = { pBits: 0 };
                const answer = ref.Lock(offset, size, out, flags);
                frame.fill(GUARD, 0, 48);
                const wanted = frame.slice(0, 48);
                if (answer === 0)
                {
                    put(wanted, OUT, [pair.low(out.pBits)]);
                    if (pair.pointer === 8)
                    {
                        put(wanted, OUT + 4, [pair.high(out.pBits)]);
                    }
                }
                else if (!legacy)
                {
                    wanted.fill(0, OUT, OUT + pair.pointer);
                }
                assert.equal(engine.payload(id, number, 11, offset, size, flags, lo, hi,
                    pair.pointer, 0, 0, 0, 291, 0, rename), answer);
                assert.deepEqual(frame.subarray(0, 48), wanted);
                if (answer === 0 && !(flags & D3DLOCK.READONLY))
                {
                    frame[out.pBits] = pair.memory[out.pBits] = roll(256);
                }
            };
            unlock();
            lock(0, 0, D3DLOCK.READONLY);
            lock(33, 2, D3DLOCK.DISCARD);
            lock(4, 7, 0);
            unlock();
            unlock();
            assert.deepEqual(pair.info(number, 0, 0, 2),
                [1, 4, 35, D3DLOCK.NOOVERWRITE, 4, 35]);
            unlock();
            const discard = (ready = 291, rename = 3)=>engine.payload(id, number, 11, 2, 0,
                D3DLOCK.DISCARD, lo, hi, pair.pointer, 0, 0, 0, ready, 0, rename);
            unchanged(env, engine.needBytes + 291, ()=>discard(290));
            const previous = pair.info(number, 0, 0, 0);
            assert.equal(discard(291, 4), INVALID);
            assert.deepEqual(pair.info(number, 0, 0, 0), previous);
            assert.equal(pair.info(number, 0, 0, 2)[0], 0);
            lock(2, 0, D3DLOCK.DISCARD, 3);
            unlock();
            lock(97, 0, 0);
            lock(96, 0xffffffff, D3DLOCK.DISCARD);
            for (let i = 0; i < 250; i++)
            {
                if (roll(5) < 2)
                {
                    unlock();
                }
                else
                {
                    lock(roll(101), roll(3) ? roll(48) : 0, FLAGS[roll(FLAGS.length)]);
                }
                const state = pair.info(number, 0, 0, 2);
                assert.equal(state[0], ref.lockCount);
                assert.deepEqual(state.slice(4, 6), [ref.locks.writtenFrom, ref.locks.writtenTo]);
                pair.compare();
            }
            for (let count = ref.lockCount; count > 0; count--)
            {
                unlock();
            }
            assert.equal(engine.object(id, number, 2), ref.release());
        }
    }
}

/** @param {Pair} pair */
function transfers(pair){
    const { env, engine, id, frame, memory, device } = pair;
    const roll = dice(0x9e112);
    for (const [slot, format, target, depth] of [
        [23, F.A8, F.A8, 1], [23, F.DXT1, F.DXT1, 1], [25, F.DXT5, F.DXT5, 1],
        [25, F.R5G6B5, F.R5G6B5, 1], [24, F.A8L8, F.A8L8, 5],
        [23, F.A8R8G8B8, F.X8R8G8B8, 1], [23, F.A8, F.R5G6B5, 1],
    ])
    {
        const src = pair.texture(slot, 16, 16, depth, format, P.SYSTEMMEM, 0);
        const dst = pair.texture(slot, 8, 8, Math.max(1, depth >> 1), target, P.DEFAULT, 0);
        const move = (read = src.length, write = dst.length)=>
            engine.updateTexture(id, src.number, dst.number, read, write);
        for (let turn = 0; turn < 12; turn++)
        {
            for (let i = src.start; i < src.start + src.length; i++)
            {
                frame[i] = memory[i] = roll(256);
            }
            if (turn > 1)
            {
                const face = slot === 25 ? roll(6) : 0;
                const area = { left: roll(7), top: roll(6), right: 7, bottom: 6,
                    front: 0, back: depth === 1 ? 1 : 2 };
                pair.lock(src, face, 1, area, FLAGS[turn % FLAGS.length], true);
                pair.unlock(src, face, 1, false);
            }
            if (turn === 0)
            {
                unchanged(env, engine.needBytes + src.length, ()=>move(src.length - 1));
                unchanged(env, engine.needBytes + dst.length, ()=>move(src.length, 0));
            }
            assert.equal(move(), device.UpdateTexture(src.ref, dst.ref));
            pair.compare();
        }
        pair.take(src, 0);
    }
    const source = pair.surface(36, 7, 5, F.R5G6B5, P.SYSTEMMEM);
    const cube = pair.texture(25, 16, 16, 1, F.R5G6B5, 0, U.DYNAMIC);
    const face = pair.level(cube, 4, 1);
    const rect = { left: 1, top: 2, right: 6, bottom: 5 };
    const point = { x: 2, y: 1 };
    put(frame, RECT, Object.values(rect));
    put(frame, POINT, Object.values(point));
    const length = surfaceBytes(F.R5G6B5, 7, 5);
    for (let i = 0; i < length; i++)
    {
        frame[source.start + i] = memory[source.start + i] = i + 1;
    }
    const carry = (ready = 24, read = length, write = cube.length)=>
        engine.updateSurface(id, source.number, 0, 0, cube.number, 4, 1,
            pair.low(RECT), pair.high(RECT), pair.low(POINT), pair.high(POINT), ready, read, write);
    assert.equal(engine.payload(id, source.number, 13, 0, 0, 0, env.lo, env.hi),
        source.ref.LockRect({ pBits: 0, Pitch: 0 }));
    unchanged(env, device.UpdateSurface(source.ref, rect, face, point), carry);
    assert.equal(engine.payload(id, source.number, 14), source.ref.UnlockRect());
    unchanged(env, engine.needBytes + 24, ()=>carry(23));
    unchanged(env, engine.needBytes + length, ()=>carry(24, 0));
    unchanged(env, engine.needBytes + cube.length, ()=>carry(24, length, cube.length - 1));
    assert.equal(carry(), device.UpdateSurface(source.ref, rect, face, point));
    pair.compare();
    put(frame, POINT, [4, 1]);
    unchanged(env, device.UpdateSurface(source.ref, rect, face, { x: 4, y: 1 }), carry);
    const block = pair.texture(23, 8, 8, 1, F.DXT1, P.SYSTEMMEM, 0);
    const into = pair.texture(23, 8, 8, 1, F.DXT1, P.DEFAULT, 0);
    frame.fill(0x33, block.start, block.start + block.length);
    memory.fill(0x33, block.start, block.start + block.length);
    const small = pair.level(block, 0, 2);
    for (const level of [1, 2])
    {
        const dest = pair.level(into, 0, level);
        assert.equal(engine.updateSurface(id, block.number, 0, 2, into.number, 0, level),
            device.UpdateSurface(small, null, dest, null));
        pair.compare();
    }
}

/** @param {Pair} pair */
function conversions(pair){
    const { env, engine, id, frame, device, guest } = pair;
    const roll = dice(0x7aff);
    const rect = { left: 1, top: 1, right: 4, bottom: 3 };
    put(frame, RECT, Object.values(rect));
    for (const format of [F.A8R8G8B8, F.X8R8G8B8, F.A2R10G10B10, F.R5G6B5, F.X1R5G5B5,
        F.A1R5G5B5, F.A4R4G4B4, F.X4R4G4B4, F.A8, F.L8, F.A8L8, F.A4L4, F.L16,
        F.R16F, F.R32F, F.G16R16, F.G16R16F, F.G32R32F, F.A16B16G16R16,
        F.A16B16G16R16F, F.A32B32G32R32F, F.DXT1, F.DXT2, F.DXT3, F.DXT4, F.DXT5])
    {
        const info = FORMAT_INFO[format];
        const w = info.blockSize ? 8 : 5;
        const h = info.blockSize ? 8 : 3;
        const { number, ref } = pair.surface(36, w, h, format, 0);
        for (const area of [null, rect])
        {
            const colour = roll();
            const fill = (ready = 16, resident = 0xffffffff)=>
                engine.colorFill(id, number, 0, 0, colour, area ? pair.low(RECT) : 0,
                    area ? pair.high(RECT) : 0, ready, resident);
            if (format === F.A8 && area)
            {
                unchanged(env, engine.needBytes + 16, ()=>fill(15));
                unchanged(env, engine.needBytes + 24, ()=>fill(16, 23));
            }
            assert.equal(fill(), device.ColorFill(ref, area, colour));
            pair.compare();
        }
        if (info.blockSize)
        {
            continue;
        }
        const wide = info.wide;
        const step = !wide ? 4 : wide.luminance ? 8 : 2 * wide.channels;
        for (const stride of wide?.stored === 'float' ? [step, step * 2] : [step])
        {
            const length = w * h * stride;
            const pixels = Uint8Array.from({ length }, ()=>roll(256));
            frame.set(pixels, 129);
            const convert = (ready = length, resident = 0xffffffff)=>
                engine.writePixels(id, number, 0, 0, pair.low(129), pair.high(129),
                    length, ready, resident);
            if (format === F.L16)
            {
                unchanged(env, engine.needBytes + length, ()=>convert(length - 1));
                unchanged(env, engine.needBytes + 36, ()=>convert(length, 0));
                unchanged(env, INVALID, ()=>engine.writePixels(id, number, 0, 0,
                    pair.low(129), pair.high(129), length + 1));
                unchanged(env, INVALID, ()=>engine.writePixels(id, number, 0, 0,
                    pair.low(ref.base - 1), pair.high(ref.base - 1), length));
            }
            assert.equal(convert(), 0);
            assert.deepEqual(frame.subarray(129, 129 + length), pixels);
            writePixels(ref, pixels, guest);
            pair.compare();
        }
    }
}

/** @param {Pair} pair */
function lifetime(pair){
    const { env, engine, id, device, frame } = pair;
    const { lo, hi } = env;
    const texture = pair.texture(23, 8, 8, 1, F.A8R8G8B8, 0, U.DYNAMIC);
    const { ref, number, start, length } = texture;
    const view = pair.level(texture, 0, 2);
    assert.equal(engine.device(id, 4), device.GetAvailableTextureMem());
    assert.equal(engine.device(id, 65, 0, number), device.SetTexture(0, ref));
    /** @type {{ block?: import('../d3d9/stateblock.js').StateBlock }} */
    const made = {};
    assert.equal(engine.device(id, 59, 1, 0, 0, lo, hi), device.CreateStateBlock(1, made));
    const saved = pair.words(1)[0];
    assert.ok(made.block);
    assert.equal(engine.object(id, number, 2), ref.release());
    assert.equal(engine.object(id, number, 2), view.release());
    assert.equal(engine.device(id, 65, 0, 0), device.SetTexture(0, null));
    assert.equal(engine.counts(id, number, lo, hi), 0);
    assert.deepEqual(pair.words(2), [0, 1]);
    const replace = ()=>engine.makeResource(id, 26, length, 1, 1, 1, 0, 0, 0, 0,
        pair.low(start), pair.high(start), length, lo, hi);
    unchanged(env, INVALID, replace);
    assert.equal(engine.block(id, saved, 5), made.block.Apply());
    /** @type {{ texture?: Flat | Volume | null }} */
    const held = {};
    assert.equal(engine.device(id, 64, 0, 0, 0, lo, hi), device.GetTexture(0, held));
    assert.equal(pair.words(1)[0], number);
    assert.equal(held.texture, ref);
    pair.lock(texture, 0, 2, null, 0, false);
    pair.unlock(texture, 0, 2, true);
    assert.equal(engine.object(id, number, 2), ref.release());
    assert.equal(engine.block(id, saved, 2), made.block.release());
    unchanged(env, INVALID, replace);
    assert.equal(engine.device(id, 65, 0, 0), device.SetTexture(0, null));
    assert.ok(ref.destroyed);
    assert.equal(engine.device(id, 4), device.GetAvailableTextureMem());
    assert.equal(replace(), 0);
    const buffer = pair.words(1)[0];
    assert.notEqual(buffer, number);
    assert.ok(frame.subarray(start, start + length).every(byte=>byte === 0));
    unchanged(env, INVALID, ()=>engine.payload(id, number, 19, 0, 0, 0, lo, hi));
    unchanged(env, INVALID, ()=>engine.device(id, 65, 0, buffer));
    unchanged(env, INVALID, ()=>engine.device(id, 58, 7, 0, 0,
        pair.low(start - 2), pair.high(start - 2)));
    unchanged(env, engine.needBytes + pair.pointer,
        ()=>engine.payload(id, buffer, 11, 3, 0, 0, lo, hi, pair.pointer - 1));
    unchanged(env, engine.needBytes + length, ()=>engine.payload(id, buffer, 11, 3, 0, 0,
        lo, hi, pair.pointer, 0, 0, 0, length - 1));
    assert.equal(engine.payload(id, buffer, 11, 3, 0, 0, lo, hi), 0);
    assert.equal(pair.words(1)[0], pair.low(start + 3));
    assert.equal(engine.payload(id, buffer, 12), 0);
}

/** @param {Pair} pair */
function refusal(pair){
    const { frame, engine, id, env, device } = pair;
    const { arena, lo, hi } = env;
    for (const [w, h, levels, usage, format, pool] of [
        [0, 8, 1, 0, F.A8, 0], [8, 7, 1, 0, F.DXT1, 2],
        [8, 8, 2, U.AUTOGENMIPMAP, F.A8, 0], [8, 8, 0, U.WRITEONLY, F.L8, 1],
        [8, 8, 1, U.DYNAMIC | U.RENDERTARGET, F.A8R8G8B8, 0],
        [8, 8, 1, 0, F.D16, 2], [8, 8, 1, 0, F.UNKNOWN, 0],
    ])
    {
        const hr = device.CreateTexture(w, h, levels, usage, format, pool, {});
        assert.equal(hr, INVALID);
        unchanged(env, hr, ()=>engine.makeResource(id, 23, w, h, 1, levels, usage,
            format, pool, 0, pair.low(FIRST), pair.high(FIRST), 4096, lo, hi));
    }
    const size = 8 * 4 * 3 * 4;
    const make = (base = pair.at + FIRST, length = size, ready = 4, resident = size)=>
        engine.makeResource(id, 24, 8, 4, 3, 1, 0, F.A8R8G8B8, P.SYSTEMMEM, 0,
            base >>> 0, Math.floor(base / HIGH), length, lo, hi, ready, resident);
    unchanged(env, INVALID, ()=>make(arena.byteOffset));
    unchanged(env, INVALID, ()=>make(pair.at + OUT));
    unchanged(env, INVALID, ()=>make(env.run.memory.buffer.byteLength - size + 1));
    unchanged(env, engine.needBytes + 4, ()=>make(undefined, size, 3));
    unchanged(env, engine.needBytes + size, ()=>make(0, 0));
    unchanged(env, engine.needBytes + size, ()=>make(undefined, size - 1));
    unchanged(env, engine.needBytes + size, ()=>make(undefined, size, 4, size - 1));
    const tex = pair.texture(24, 8, 4, 3, F.A8R8G8B8, P.SYSTEMMEM, 0, 1);
    const { number } = tex;
    const area = { left: 3, top: 2, right: 6, bottom: 4, front: 2, back: 3 };
    put(frame, RECT, edges(area));
    const bytes = 8 + pair.pointer;
    const lock = (ready = bytes, available = 24, resident = size, out = pair.at + OUT,
        at = pair.at + RECT)=>
        engine.payload(id, number, 19, 0, 0, 0, out >>> 0, Math.floor(out / HIGH),
            ready, at >>> 0, Math.floor(at / HIGH), available, resident);
    for (const bad of [0, arena.byteOffset, pair.at + FIRST - 1, pair.at + FIRST + size - 1,
        pair.at + RECT - bytes + 1, env.run.memory.buffer.byteLength - bytes + 1])
    {
        unchanged(env, INVALID, ()=>lock(bytes, 24, size, bad));
    }
    unchanged(env, INVALID, ()=>lock(bytes, 24, size, undefined, pair.at + FIRST));
    unchanged(env, INVALID, ()=>lock(0, 0, 0, undefined, pair.at + OUT));
    unchanged(env, engine.needBytes + bytes, ()=>lock(bytes - 1));
    unchanged(env, engine.needBytes + 24, ()=>lock(bytes, 23));
    unchanged(env, engine.needBytes + size, ()=>lock(bytes, 24, size - 1));
    unchanged(env, engine.needBytes + 4, ()=>engine.payload(id, number, 18, 0, 0, 0, lo, hi, 3));
    unchanged(env, engine.needBytes + 28, ()=>engine.payload(id, number, 17, 0, 0, 0, lo, hi, 27));
    unchanged(env, engine.needBytes + 24, ()=>engine.resourceInfo(id, number, 0, 0, 1, lo, hi, 23));
    pair.take(tex, 0);
    const words = new Uint32Array(arena.buffer, arena.byteOffset, arena.length / 4);
    const initial = words.slice();
    pair.lock(tex, 0, 0, area, 0, false);
    const cell = words.findIndex((value, i)=>value === 6 && initial[i] !== value);
    assert.ok(cell >= 0);
    words[cell] = 9;
    unchanged(env, INVALID, ()=>engine.payload(id, number, 20));
    unchanged(env, INVALID, ()=>engine.device(id, 65, 0, number));
    words[cell] = 6;
    const state = pair.info(number, 0, 0, 2, 8);
    const held = words.findIndex((value, i)=>value === 2 && initial[i] === 0
        && state.every((word, k)=>words[i + k] === word));
    assert.ok(held >= 0);
    words[held] = 1;
    unchanged(env, INVALID, ()=>engine.payload(id, number, 20));
    words[held] = 2;
    pair.unlock(tex, 0, 0, true);
    pair.take(tex, 0);
    const add = (ready = 24)=>engine.payload(id, number, 21, 0, 0, 0, 0, 0, 0,
        pair.low(RECT), pair.high(RECT), ready);
    unchanged(env, engine.needBytes + 24, ()=>add(23));
    assert.ok('volume' in tex.ref);
    assert.equal(add(), tex.ref.AddDirtyBox(area));
    pair.take(tex, 0);
    const top = pair.texture(23, 12, 8, 1, F.DXT1, 0, U.DYNAMIC);
    const rect = { left: 4, top: 0, right: 6, bottom: 4, front: 0, back: 1 };
    put(frame, RECT, edges(rect));
    const take = (ready = pair.pointer * 2, available = 16, resident = top.length)=>
        engine.payload(id, top.number, 19, 0, 1, 0, lo, hi, ready,
            pair.low(RECT), pair.high(RECT), available, resident);
    unchanged(env, engine.needBytes + pair.pointer * 2, ()=>take(pair.pointer * 2 - 1));
    unchanged(env, engine.needBytes + 16, ()=>take(undefined, 15));
    unchanged(env, engine.needBytes + top.length, ()=>take(undefined, 16, 0));
    pair.lock(top, 0, 1, rect, 0, false);
    pair.unlock(top, 0, 1, true);
    unchanged(env, INVALID, ()=>engine.payload(id, top.number, 19, 0, 99, 0, lo, hi));
    unchanged(env, INVALID, ()=>engine.payload(id, top.number, 19, 1, 0, 0, lo, hi));
    assert.throws(()=>engine.payload(id, number, 19, 0, 0, 0, lo, hi + HIGH), RangeError);
}

/** @param {Pair} pair */
function locks(pair){
    const { env, engine, id, frame } = pair;
    const { lo, hi } = env;
    const cube = pair.texture(25, 8, 8, 1, F.DXT3, P.DEFAULT, U.DYNAMIC);
    const face = 4;
    pair.take(cube, face);
    const rect = { left: 4, top: 0, right: 8, bottom: 4, front: 0, back: 1 };
    const cut = { ...rect, left: 3 };
    assert.equal(pair.lock(cube, face, 0, cut, 0, true), INVALID);
    put(frame, RECT, edges(cut));
    unchanged(env, INVALID, ()=>engine.payload(id, cube.number, 19, face, 0, 0, lo, hi,
        16, pair.low(RECT), pair.high(RECT), 16, 0));
    assert.equal(pair.lock(cube, face, 0, rect, D3DLOCK.DISCARD, false), 0);
    const held = pair.info(cube.number, face, 0, 2, 8);
    assert.equal(pair.lock(cube, face, 0, null, D3DLOCK.READONLY, true), INVALID);
    unchanged(env, INVALID, ()=>engine.payload(id, cube.number, 19, face, 0,
        D3DLOCK.READONLY, lo, hi));
    assert.deepEqual(pair.info(cube.number, face, 0, 2, 8), held);
    assert.equal(pair.unlock(cube, face, 0, true), 0);
    pair.take(cube, face);
    assert.equal(pair.unlock(cube, face, 0, true), INVALID);
    assert.equal(pair.unlock(cube, face, 0, false), 0);
    unchanged(env, INVALID, ()=>engine.payload(id, cube.number, 14, face, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 1));
    unchanged(env, 0, ()=>engine.payload(id, cube.number, 20, face));
    unchanged(env, INVALID, ()=>engine.payload(id, cube.number, 20, 6));
    pair.take(cube, face);

    // D3D8 sets strictFaces. D3D9 accepts this malformed system-memory face.
    const soft = pair.texture(25, 8, 8, 1, F.A8, P.SYSTEMMEM, 0);
    pair.take(soft, face);
    const reversed = { ...rect, right: 2 };
    assert.equal(pair.lock(soft, face, 0, reversed, 0, true), 0);
    assert.equal(pair.unlock(soft, face, 0, false), 0);
    pair.take(soft, face);
    put(frame, RECT, [-1, 0, 2, 1]);
    unchanged(env, INVALID, ()=>engine.payload(id, soft.number, 19, face, 0, 0,
        lo, hi, 16, pair.low(RECT), pair.high(RECT)));

    const volume = pair.texture(24, 8, 8, 3, F.DXT1, P.SCRATCH, 0);
    pair.take(volume, 0);
    const part = { ...rect, front: 1, back: 3 };
    assert.equal(pair.lock(volume, 0, 0, { ...part, back: 4 }, 0, false), INVALID);
    assert.equal(pair.lock(volume, 0, 0, cut, 0, true), INVALID);
    assert.equal(pair.lock(volume, 0, 0, part, 0, true), 0);
    const state = pair.info(volume.number, 0, 0, 2, 8);
    assert.equal(pair.lock(volume, 0, 0, null, D3DLOCK.READONLY, false), INVALID);
    assert.deepEqual(pair.info(volume.number, 0, 0, 2, 8), state);
    assert.equal(pair.unlock(volume, 0, 0, false), 0);
    pair.take(volume, 0);
    assert.equal(pair.unlock(volume, 0, 0, true), INVALID);
    unchanged(env, INVALID, ()=>engine.payload(id, volume.number, 20));
    pair.compare();
}

/** @param {Pair} pair */
function generation(pair){
    const { env, engine, id } = pair;
    const root = createDirect3D9(deviceRooms());
    for (const [slot, side, format, pool, usage, hidden] of [
        [23, 8, F.A8R8G8B8, P.DEFAULT, U.AUTOGENMIPMAP, 1],
        [25, 8, F.A8R8G8B8, P.MANAGED, U.AUTOGENMIPMAP, 1],
        [23, 1, F.A8, P.DEFAULT, U.AUTOGENMIPMAP, 0],
        [23, 8, F.DXT1, P.DEFAULT, U.AUTOGENMIPMAP, 0],
        [23, 8, F.V8U8, P.DEFAULT, U.AUTOGENMIPMAP, 0],
        [23, 8, F.L8, P.SYSTEMMEM, 0, 0],
    ])
    {
        const texture = pair.texture(slot, side, side, 1, format, pool, usage);
        const { number, ref } = texture;
        assert.ok(!('volume' in ref));
        if (usage && side > 1)
        {
            assert.equal(root.CheckDeviceFormat(usage, ref.type, format),
                hidden ? 0 : D3DOK_NOAUTOGEN);
        }
        assert.equal(engine.payload(id, number, 14, 1), ref.SetAutoGenFilterType(1));
        ref.GenerateMipSubLevels();
        ref.PreLoad();
        unchanged(env, hidden ? /Unsupported Direct3D call .*slot 16/ : 0,
            ()=>engine.payload(id, number, 16));
        unchanged(env, pool === P.SYSTEMMEM ? 0 : /Unsupported Direct3D call .*slot 9/,
            ()=>engine.payload(id, number, 9));
        unchanged(env, /Unsupported Direct3D call .*slot 1\)/,
            ()=>engine.payload(id, number, 1));
        assert.equal(engine.payload(id, number, 15), ref.GetAutoGenFilterType());
        pair.take(texture, 0);
        pair.compare();
        assert.equal(engine.object(id, number, 2), ref.release());
    }
}

/** @param {Pair} pair */
function aliases(pair){
    const { env, engine, id, device, frame } = pair;
    const { lo, hi } = env;
    assert.equal(engine.create(9, 0, 64, lo, hi, 8, 8, 6, 4, 0, 1), 0);
    const other = pair.words(1)[0];
    assert.notEqual(other, id);
    const size = 15;
    const start = FIRST + 200;
    /** @param {number} owner @param {number} at */
    const tight = (owner, at, out = OUT, slot = 23, ready = 4, resident = size)=>
        engine.makeResource(owner, slot, 5, 3, 1, 1, 0, F.L8, P.SYSTEMMEM, 1,
            pair.low(at), pair.high(at), size, pair.low(out), pair.high(out), ready, resident);
    for (const [owner, kind, pool] of [
        [id, 3, 4], [id, 4, 0xffffffff], [id, 5, 0x80000000], [id, 6, P.SCRATCH],
        [id, 7, P.SCRATCH], [other, 3, P.MANAGED], [other, 6, P.MANAGED],
    ])
    {
        unchanged(env, INVALID, ()=>engine.resource(owner, kind, pool, lo, hi));
        unchanged(env, INVALID, ()=>engine.makeResource(owner, 20 + kind, 1, 1, 1, 1, 0,
            F.L8, pool, 0, pair.low(start), pair.high(start), size, lo, hi));
    }
    assert.equal(device.CreateVertexBuffer(1, 0, 0, P.SCRATCH, {}), INVALID);
    for (const [slot, pool, levels] of [
        [23, P.SYSTEMMEM, 0], [23, P.SYSTEMMEM, 2], [23, P.MANAGED, 1],
        [36, P.DEFAULT, 1], [36, P.SCRATCH, 1],
    ])
    {
        const hr = slot === 23 ? device.CreateTexture(5, 3, levels, 0, F.L8, pool, {}, start)
            : device.CreateOffscreenPlainSurface(5, 3, F.L8, pool, {}, 0, start);
        assert.equal(hr, INVALID);
        unchanged(env, hr, ()=>engine.makeResource(id, slot, 5, 3, 1, levels, 0, F.L8,
            pool, 1, pair.low(start), pair.high(start), size, lo, hi));
    }
    for (const out of [start - 3, start + size - 1])
    {
        unchanged(env, INVALID, ()=>tight(id, start, out));
        unchanged(env, INVALID, ()=>tight(id, start, out, 36, 0, 0));
    }
    unchanged(env, engine.needBytes + size, ()=>tight(id, start, OUT, 23, 4, size - 1));
    /** @type {{ texture?: Flat }} */
    const made = {};
    assert.equal(device.CreateTexture(5, 3, 1, 0, F.L8, P.SYSTEMMEM, made, start), 0);
    assert.ok(made.texture);
    assert.equal(tight(id, start), 0);
    const number = pair.words(1)[0];
    const texture = { number, ref: made.texture, start, length: size };
    assert.deepEqual(pair.info(number, 0, 0, 0), [
        pair.low(start), pair.high(start), 5, size, size, size,
    ]);
    pair.compare();
    unchanged(env, INVALID, ()=>engine.payload(other, number, 19, 0, 0, 0, lo, hi));
    unchanged(env, INVALID, ()=>engine.device(other, 65, 0, number));
    assert.equal(engine.makeResource(other, 23, 5, 3, 1, 1, 0, F.L8, P.DEFAULT, 0,
        pair.low(512), pair.high(512), 24, lo, hi), 0);
    const dest = pair.words(1)[0];
    for (const owner of [id, other])
    {
        unchanged(env, INVALID, ()=>engine.updateTexture(owner, number, dest));
        unchanged(env, INVALID, ()=>engine.updateSurface(owner, number, 0, 0, dest, 0, 0));
    }
    assert.equal(engine.object(other, dest, 2), 0);
    for (const at of [start - size + 1, start, start + size - 1])
    {
        unchanged(env, INVALID, ()=>tight(id, at));
        unchanged(env, INVALID, ()=>tight(other, at, OUT, 36));
    }
    for (const out of [start - 3, start + size - 1])
    {
        unchanged(env, INVALID, ()=>engine.device(other, 58, 7, 0, 0,
            pair.low(out), pair.high(out)));
        unchanged(env, INVALID, ()=>tight(other, start + size, out));
    }
    for (const at of [start - 15, start + size - 1])
    {
        unchanged(env, INVALID, ()=>engine.payload(id, number, 19, 0, 0, 0, lo, hi, 16,
            pair.low(at), pair.high(at), 0, 0));
    }
    const left = start - size;
    const right = start + size;
    assert.equal(tight(other, right, OUT, 36), 0);
    const surface = pair.words(1)[0];
    assert.equal(tight(other, left), 0);
    const before = pair.words(1)[0];
    const rect = { left: 4, top: 2, right: 5, bottom: 3, front: 0, back: 1 };
    pair.lock(texture, 0, 0, rect, 0, false);
    pair.unlock(texture, 0, 0, false);
    assert.equal(frame[right - 1], 17);
    assert.equal(engine.object(id, number, 2), made.texture.release());
    assert.equal(tight(other, start), 0);
    const reused = pair.words(1)[0];
    assert.notEqual(reused, number);
    unchanged(env, INVALID, ()=>engine.payload(id, number, 19, 0, 0, 0, lo, hi));
    for (const key of [before, surface, reused])
    {
        assert.equal(engine.object(other, key, 2), 0);
    }

    // The tight ATI2 pitch is 16. The last lockable row starts beyond the first block.
    const ati = (bytes = 64)=>engine.makeResource(id, 23, 4, 4, 1, 1, 0, F.ATI2,
        P.SYSTEMMEM, 1, pair.low(start), pair.high(start), bytes, lo, hi);
    unchanged(env, engine.needBytes + 64, ()=>ati(63));
    /** @type {{ texture?: Flat }} */
    const user = {};
    assert.equal(device.CreateTexture(4, 4, 1, 0, F.ATI2, P.SYSTEMMEM, user, start), 0);
    assert.ok(user.texture);
    assert.equal(ati(), 0);
    const image = { number: pair.words(1)[0], ref: user.texture, start, length: 64 };
    unchanged(env, INVALID, ()=>tight(other, start + 63));
    assert.equal(tight(other, start + 64), 0);
    const last = { left: 3, top: 3, right: 4, bottom: 4, front: 0, back: 1 };
    assert.equal(pair.lock(image, 0, 0, last, 0, false), 0);
    assert.equal(frame[start + 51], 17);
    assert.equal(pair.unlock(image, 0, 0, false), 0);
    assert.equal(engine.object(id, image.number, 2), user.texture.release());
    pair.compare();
}

/** @param {Pair} pair */
function targets(pair){
    const { id, env, engine, device } = pair;
    const { lo, hi } = env;
    const target = pair.surface(28, 8, 4, F.A8R8G8B8, 0, 2);
    for (const surface of [target, pair.surface(28, 8, 4, F.A8R8G8B8, 0),
        pair.surface(29, 8, 4, F.D24S8, 0)])
    {
        const { number, ref } = surface;
        const out = { Pitch: 0, pBits: 0 };
        assert.equal(engine.payload(id, number, 13, 0, 0, 0, lo, hi), ref.LockRect(out));
        if (out.pBits)
        {
            assert.equal(pair.words(1)[0], out.Pitch);
            assert.equal(pair.words(pair.pointer / 4 + 1).at(-1), pair.low(out.pBits));
        }
        assert.equal(engine.payload(id, number, 14), ref.UnlockRect());
    }
    const into = pair.surface(36, 8, 4, F.A8R8G8B8, P.SYSTEMMEM);
    assert.equal(engine.colorFill(id, target.number, 0, 0, 0xff81a273),
        device.ColorFill(target.ref, null, 0xff81a273));
    const read = (ready = 128, written = 128)=>
        engine.targetData(id, target.number, 0, 0, into.number, 0, 0, ready, written);
    unchanged(env, engine.needBytes + 128, ()=>read(127));
    unchanged(env, engine.needBytes + 128, ()=>read(128, 0));
    assert.equal(read(), device.GetRenderTargetData(target.ref, into.ref));
    pair.compare();
    const data = Uint8Array.from({ length: 60 }, (_, i)=>i + 1);
    pair.frame.set(data, 301);
    const front = (ready = 60, resident = 128)=>engine.frontPixels(id, into.number,
        0, 0, pair.low(301), pair.high(301), 3, 5, ready, resident);
    unchanged(env, engine.needBytes + 60, ()=>front(59));
    unchanged(env, engine.needBytes + 128, ()=>front(60, 127));
    assert.equal(front(), 0);
    writeFrontBuffer(into.ref, { width: 3, height: 5, data }, pair.guest);
    pair.compare();
    assert.equal(engine.frontPixels(id, into.number, 0, 0), 0);
    writeFrontBuffer(into.ref, null, pair.guest);
    pair.compare();
    const root = createDirect3D9(deviceRooms());
    for (const from of Object.values(F))
    {
        for (const to of Object.values(F))
        {
            assert.equal(engine.formatConversion(from, to), root.CheckDeviceFormatConversion(
                from, to));
        }
    }
}

for (const wide of [false, true])
{
    const width = wide ? 'memory64' : 'memory32';
    for (const program of [images, buffers, transfers, conversions, lifetime, refusal, targets,
        aliases, locks, generation])
    {
        test(`${width} D3D resource ${program.name} against JS`, async t=>{
            const env = await world(wide, { devices: 2, blocks: 2 }, 65536);
            t.after(env.close);
            program(new Pair(env));
        });
    }
}

test('memory64 a tight user texture crosses 4 GiB and keeps the caller bytes', async t=>{
    const env = await world(true);
    t.after(env.close);
    const { engine, lo, hi, place, run, out, frame } = env;
    const base = HIGH - 17;
    run.reach(place, base - place - 1, base - place + 100);
    const pixels = new Uint8Array(run.memory.buffer, base - 1, 101);
    pixels.fill(0x75);
    assert.equal(engine.create(9, 0, 64, lo, hi, 8, 8, 6, 4, 0, 1), 0);
    const id = out.getUint32(OUT, true);
    unchanged(env, INVALID, ()=>engine.makeResource(id, 23, 33, 3, 1, 1, 0, F.L8,
        P.MANAGED, 0, base, 0, 99, lo, hi));
    assert.equal(engine.makeResource(id, 23, 33, 3, 1, 1, 0, F.L8,
        P.SYSTEMMEM, 1, base, 0, 99, lo, hi), 0);
    const number = out.getUint32(OUT, true);
    /** @param {number} address */
    const single = address=>engine.makeResource(id, 36, 1, 1, 1, 1, 0, F.L8,
        P.SYSTEMMEM, 1, address >>> 0, Math.floor(address / HIGH), 1, lo, hi);
    for (const address of [base, HIGH - 1, HIGH, base + 98])
    {
        unchanged(env, INVALID, ()=>single(address));
        assert.ok(pixels.every(byte=>byte === 0x75));
    }
    assert.equal(single(base - 1), 0);
    assert.equal(single(base + 99), 0);
    put(frame, RECT, [2, 1, 33, 3]);
    const at = frame.byteOffset + RECT;
    assert.equal(engine.payload(id, number, 19, 0, 0, 0, lo, hi, 16,
        at >>> 0, Math.floor(at / HIGH), 16, 99), 0);
    const data = new DataView(frame.buffer, frame.byteOffset + OUT, 16);
    assert.equal(data.getUint32(0, true), 33);
    assert.equal(data.getUint32(8, true), 18);
    assert.equal(data.getUint32(12, true), 1);
    assert.equal(engine.payload(id, number, 20), 0);
    assert.ok(pixels.every(byte=>byte === 0x75));
});
