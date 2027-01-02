/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of buffers whose bytes are the GPU's alone, as
 * `unkept-textures.itest.js` is of textures: seeded programs that make, update, copy, map and let
 * go of buffers, at any byte, every read held to a model that keeps all bytes and does each call
 * as it is made. Recorded, and played on another device.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createScratches } from '../../cache/scratch.js';
import { devicesRun, testCache } from '../../cache/testing.fixture.js';
import {
    D3D10_BIND, D3D10_CPU_ACCESS, D3D10_MAP, D3D10_SDK_VERSION, D3D10_USAGE, S_OK,
} from '../d3d10/constants.js';
import { createDirect3D10 } from '../d3d10/root.js';
import { GuestSpan } from '../internal/guest-span.js';
import { watchDraws } from '../d3d10-core/drawn.fixture.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { playedAtOnce } from './direct3d.js';
import { recordedDirect3D10 } from './d3d10.js';
import { PLAY } from './plays-d3d10.js';
import { guestMemory, random } from './played-fixtures.js';

/** @typedef {{ resource: any, usage: number, blind: boolean, into: boolean, bind: number,
 *     bytes: Uint8Array, id: number }} One */

/**
 * @param {number} seed @param {boolean} eleven
 * @param {32 | 64} bits  the program's width
 */
async function run(seed, eleven, bits){
    const pick = random(seed);
    const gpu = createFakeDevice();
    // The core copies bytes that are no whole words by a shader, which a fake GPU has to be taught.
    watchDraws(gpu, ()=>undefined);
    const guest = await guestMemory(bits);
    const programAt = (bits === 64 ? 2 ** 32 : 0) + 0x800;
    /** @type {string[]} */
    const said = [];
    const rooms = createScratches((await testCache()).space('scratch').hold);
    const own = createScratches((await testCache()).space('scratch').hold);
    const shadows = createScratches((await testCache()).space('scratch').hold);
    /** @param {typeof rooms} from */
    const holding = from=>({ holds: (/** @type {string} */ name, /** @type {number} */ length,
        /** @type {boolean | undefined} */ whole)=>from.hold(name, length, whole) });
    const drawing = { ...holding(rooms),
        backend: createBackend({ scratches: name=>shadows.scratch(name), device: gpu.device,
            queue: gpu.queue, presentTo: ()=>{}, now: ()=>0 }),
        divergence: (/** @type {string} */ api, /** @type {string} */ detail)=>
            said.push(`${api}: ${detail}`) };
    const root = recordedDirect3D10(createDirect3D10, { ...holding(own), guest: guest.storage,
        run: devicesRun, holdPages: guest.shared.holdPages },
    playedAtOnce(PLAY.d3d10({ ...drawing, gpuDevice: gpu.device,
        borrower: guest.shared.borrower, writeBack: guest.shared.raw.setBytes }), guest.shared));
    const made = /** @type {any} */ ({ wantDevice: true, wantContext: true });
    assert.equal(eleven ? root.CreateDevice11(null, 1, null, 0, null, made)
        : root.CreateDevice(null, 0, null, 0, D3D10_SDK_VERSION, made), S_OK);
    const { device } = made;
    const context = made.context ?? device;

    /** @param {number} length */
    const bytes = length=>Uint8Array.from({ length }, ()=>pick.below(256));
    /** A call given the program's bytes, which it overwrites after. @param {Uint8Array} given
     * @param {(span: GuestSpan) => void} call */
    const handing = (given, call)=>{
        guest.store(programAt, given);
        call(new GuestSpan(/** @type {any} */ (guest.storage.memory), programAt, given.length));
        guest.store(programAt, new Uint8Array(given.length).fill(0xee));
    };
    /** @type {string[]} */
    const trace = [];
    let ids = 0;
    /** @type {One[]} */
    const live = [];
    /** @param {number} usage @param {number} bind @param {number} size
     * @param {boolean} [readable] */
    const make = (usage, bind, size, readable = false)=>{
        const given = usage === D3D10_USAGE.IMMUTABLE || pick.below(2) === 0;
        const content = given ? bytes(size) : new Uint8Array(size);
        const staging = usage === D3D10_USAGE.STAGING;
        // Staging the program only writes: where it writes it is where a copy takes it from.
        const blind = staging && !readable && ids % 2 === 0;
        const access = blind ? D3D10_CPU_ACCESS.WRITE
            : staging ? D3D10_CPU_ACCESS.READ | D3D10_CPU_ACCESS.WRITE
                : usage === D3D10_USAGE.DYNAMIC ? D3D10_CPU_ACCESS.WRITE : 0;
        const out = /** @type {any} */ ({});
        handing(content, span=>assert.equal(device.CreateBuffer({ ByteWidth: size, Usage: usage,
            BindFlags: staging ? 0 : bind, MiscFlags: 0,
            CPUAccessFlags: access },
        given ? { pSysMem: span, SysMemPitch: 0, SysMemSlicePitch: 0 } : null, out), S_OK));
        const one = { resource: out.resource, usage, blind, into: false, bind, bytes: content,
            id: ids++ };
        live.push(one);
        trace.push(`make b${one.id} usage ${usage} bind ${bind} of ${size}`);
        return one;
    };
    /** @param {One} one @param {boolean} write */
    const map = async(one, write)=>{
        trace.push(`map b${one.id}`);
        const out = /** @type {any} */ ({});
        assert.equal(await one.resource.Map(0, (write && pick.below(2) === 0) || one.blind
            ? D3D10_MAP.WRITE : D3D10_MAP.READ_WRITE, 0, out), S_OK);
        assert.deepEqual([...guest.load(out.pData, one.bytes.length)], [...one.bytes],
            `seed ${seed}, b${one.id}\n${trace.join('\n')}`);
        if (write)
        {
            const at = pick.below(one.bytes.length);
            const fresh = bytes(1 + pick.below(one.bytes.length - at));
            guest.store(out.pData + at, fresh);
            one.bytes.set(fresh, at);
        }
        one.resource.Unmap(0);
    };
    /**
     * A dynamic buffer written in part, after a DISCARD or under NO_OVERWRITE where nothing drawn
     * reads yet: what was not written is what it was. Now and then nothing at all is written, or a
     * frame goes while it is mapped.
     *
     * @param {One} one
     */
    const rewrite = async one=>{
        if (pick.below(4) === 0)
        {
            // Mapped on a deferred context, and put where its command list plays.
            trace.push(`deferred rewrite b${one.id}`);
            const whole = bytes(one.bytes.length);
            handing(whole, span=>context.WriteMapped(one.resource, span));
            one.bytes.set(whole);
            deferred.add(one);
            return;
        }
        // NO_OVERWRITE promises that nothing the GPU may still read is written: a copy does.
        const discard = pick.below(2) === 0 || !written.has(one) || copied.has(one);
        written.add(one);
        copied.delete(one);
        const out = /** @type {any} */ ({});
        assert.equal(await one.resource.Map(0, discard ? D3D10_MAP.WRITE_DISCARD
            : D3D10_MAP.WRITE_NO_OVERWRITE, 0, out), S_OK);
        const times = pick.below(3);
        trace.push(`rewrite b${one.id} ${discard ? 'DISCARD' : 'NO_OVERWRITE'} ${times} times`);
        if (discard && deferred.delete(one))
        {
            // What a DISCARD leaves unwritten is undefined, and another context wrote it last.
            const whole = bytes(one.bytes.length);
            guest.store(out.pData, whole);
            one.bytes.set(whole);
        }
        for (let time = 0; time < times; time++)
        {
            const at = pick.below(one.bytes.length);
            const fresh = bytes(1 + pick.below(one.bytes.length - at));
            guest.store(out.pData + at, fresh);
            one.bytes.set(fresh, at);
            if (pick.below(4) === 0)
            {
                trace.push('flush while it is mapped');
                context.Flush();
            }
        }
        one.resource.Unmap(0);
    };
    /** Those copied out of since they were mapped for a DISCARD. @type {Set<One>} */
    const copied = new Set();
    /** Those a deferred context wrote last. @type {Set<One>} */
    const deferred = new Set();
    /** Those mapped once: the first map of a dynamic buffer is a DISCARD. @type {Set<One>} */
    const written = new Set();
    /** Anywhere, or whole words. @param {number} below */
    const place = below=>(pick.below(3) === 0 ? pick.below(below) : pick.below(below) & ~3);

    for (let step = 0; step < 90; step++)
    {
        const choice = pick.below(12);
        const one = live.length > 0 ? pick.pick(live) : null;
        if (!one || choice < 2 || live.length < 3)
        {
            const bind = pick.pick([D3D10_BIND.VERTEX_BUFFER, D3D10_BIND.INDEX_BUFFER,
                D3D10_BIND.STREAM_OUTPUT, D3D10_BIND.CONSTANT_BUFFER]);
            make(pick.pick([D3D10_USAGE.DEFAULT, D3D10_USAGE.DEFAULT, D3D10_USAGE.IMMUTABLE,
                D3D10_USAGE.DYNAMIC, D3D10_USAGE.DYNAMIC, D3D10_USAGE.STAGING].filter(usage=>
                bind !== D3D10_BIND.STREAM_OUTPUT || usage === D3D10_USAGE.DEFAULT
                    || usage === D3D10_USAGE.STAGING)), bind,
            bind === D3D10_BIND.CONSTANT_BUFFER ? 16 * (1 + pick.below(6))
                // Now and then one over several pages, which the write watch tells apart.
                : 1 + pick.below(pick.below(4) === 0 ? 20_000 : 90));
        }
        else if (choice < 5 && one.usage === D3D10_USAGE.DEFAULT)
        {
            const whole = one.bind === D3D10_BIND.CONSTANT_BUFFER || pick.below(3) === 0;
            const left = whole ? 0 : place(one.bytes.length);
            const fresh = bytes(whole ? one.bytes.length
                : 1 + pick.below(one.bytes.length - left));
            trace.push(`update b${one.id} ${left} ${fresh.length}`);
            handing(fresh, span=>context.UpdateSubresource(one.resource, 0, whole ? null
                : { left, right: left + fresh.length, top: 0, bottom: 1, front: 0, back: 1 },
            span, 0, 0));
            one.bytes.set(fresh, left);
        }
        else if (choice < 7 && one.usage === D3D10_USAGE.DYNAMIC)
        {
            await rewrite(one);
        }
        else if (choice < 7 && one.usage === D3D10_USAGE.STAGING)
        {
            await map(one, true);
        }
        else if (choice < 10)
        {
            const others = live.filter(other=>other !== one
                && other.usage !== D3D10_USAGE.IMMUTABLE && other.usage !== D3D10_USAGE.DYNAMIC);
            if (others.length === 0)
            {
                continue;
            }
            const to = pick.pick(others);
            const left = place(one.bytes.length);
            const at = place(to.bytes.length);
            const size = 1 + pick.below(Math.min(one.bytes.length - left, to.bytes.length - at));
            trace.push(`copy b${to.id}:${at} from b${one.id}:${left} ${size}`);
            context.CopySubresourceRegion(to.resource, 0, at, 0, 0, one.resource, 0,
                { left, right: left + size, top: 0, bottom: 1, front: 0, back: 1 });
            to.bytes.set(one.bytes.slice(left, left + size), at);
            to.into = true;
            copied.add(one);
        }
        else if (choice < 11)
        {
            trace.push(`release b${one.id}`);
            live.splice(live.indexOf(one), 1);
            one.resource.release();
        }
        else
        {
            trace.push('flush');
            context.Flush();
        }
    }
    for (const one of [...live])
    {
        const staging = one.usage === D3D10_USAGE.STAGING && !one.blind ? one
            : make(D3D10_USAGE.STAGING, 0, one.bytes.length, true);
        if (staging !== one)
        {
            trace.push(`copy b${staging.id} from b${one.id}`);
            context.CopyResource(staging.resource, one.resource);
            staging.bytes = one.bytes;
        }
        await map(staging, false);
    }
    assert.deepEqual(said, [], `seed ${seed}`);
    assert.deepEqual(gpu.errors, []);
    // What a copy into one let go of since passes through goes with its frame, which nobody waits
    // for.
    for (let turn = 0; turn < 100 && rooms.figures().byName['d3d10/passing']; turn++)
    {
        await new Promise(resolve=>setTimeout(resolve, 0));
    }
    // No copy stays of a buffer the program cannot map, but a constant one's.
    const constants = live.some(one=>one.bind === D3D10_BIND.CONSTANT_BUFFER
        && one.usage !== D3D10_USAGE.STAGING);
    const kept = Object.keys(rooms.figures().byName).filter(name=>!/mapped-buffer$/.test(name));
    assert.deepEqual(Object.keys(own.figures().byName).filter(name=>
        !/buffer-(given|later)$/.test(name)), [], 'what is mapped the recording side keeps not');
    assert.ok(constants || own.figures().held === 0, `seed ${seed}: the recording side's`);
    assert.ok(constants || kept.length === 0, `seed ${seed}: ${kept}`);
    // Where it is drawn no byte of theirs is kept beside the GPU's.
    assert.deepEqual([shadows.figures().held, rooms.figures().held], [0, 0], `seed ${seed}`);
}

/** Forty, and those that found a copy landing over newer bytes, or beside older ones. */
const SEEDS = [...Array.from({ length: 40 }, (_, at)=>at + 1), 138, 190, 565, 866, 868];

test('buffers the GPU alone keeps read back as if all were kept', async()=>{
    for (const seed of SEEDS)
    {
        await run(seed, seed % 2 === 0, seed % 3 === 0 ? 64 : 32);
    }
});
