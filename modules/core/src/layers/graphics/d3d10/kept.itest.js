/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of what a device that draws nothing keeps (`kept.js`): seeded random programs of maps,
 * updates and copies over every kind of resource, made by it and by the renderer in JavaScript with
 * no GPU, on the program's side of a device drawn elsewhere and in a run with none. What a map
 * hands out, what lies there, what is read of the program's memory for the other side, and what is
 * said, is alike.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPort, observed } from '../../../system/port.js';
import { testSpanSets } from '../../../system/byte-spans.fixture.js';
import { portOver } from '../../memory/pointers.fixture.js';
import { diceOf } from '../d3d10-core/random-shaders.fixture.js';
import { deviceRooms } from '../device-rooms.fixture.js';
import { GuestSpan } from '../internal/guest-span.js';
import { D3D10_RESOURCE_DIMENSION, D3D11_RESOURCE_MISC, DXGI_FORMAT as F } from './constants.js';
import { createKept } from './kept.js';
import { createRenderer } from './render.js';

const ROUNDS = 400;
const { BUFFER, TEXTURE2D, TEXTURE3D } = D3D10_RESOURCE_DIMENSION;
/** D3D10_USAGE and D3D10_CPU_ACCESS_FLAG. */
const DEFAULT = 0, DYNAMIC = 2, STAGING = 3, WRITE = 0x10000, READ = 0x20000;
/** Each way a resource is used, and who of the program and the GPU may touch it. */
const USES = [[DEFAULT, 0], [DYNAMIC, WRITE], [STAGING, WRITE], [STAGING, READ],
    [STAGING, READ | WRITE]];
/** Formats with the bytes of a texel, or of a block and its edge. */
const TEXELS = [[F.R8G8B8A8_UNORM, 4, 1], [F.R16G16B16A16_FLOAT, 8, 1], [F.BC1_UNORM, 8, 4],
    [F.R8_UNORM, 1, 1], [F.R32_UINT, 4, 1]];
const BYTES = 12000;

/** One of the two, with the program's memory and resources of its own.
 * @param {(services: any) => any} make @param {any} options  `side`, `guest` */
function sideOf(make, { side, mapped, watches }){
    const memory = new Uint8Array(1 << 22);
    /** @type {string[]} */
    const said = [];
    /** What was read and written there by the device since the last look. @type {string[]} */
    let touched = [];
    /** @type {Set<number>} */
    const written = new Set();
    let next = 0x10000;
    const plain = /** @type {any} */ (portOver(memory));
    /** @param {string} how */
    const note = how=>(/** @type {number} */ at, /** @type {number} */ bytes)=>
        void touched.push(`${how} ${at} ${bytes}`);
    /** A watch sees whoever writes. @param {number} at @param {number} bytes */
    const mark = (at, bytes)=>{
        for (let page = at >>> 12; page <= at + bytes - 1 >>> 12; page++)
        {
            written.add(page);
        }
    };
    /** @param {string} how */
    const wrote = how=>(/** @type {number} */ at, /** @type {number} */ bytes)=>{
        mark(at, bytes);
        note(how)(at, bytes);
    };
    // As a recording has them (`remote/d3d10.js`).
    const port = createPort(observed(plain, { read: note('read'), wrote: wrote('wrote') }));
    const guest = mapped ? {
        memory: port, unseen: createPort(observed(plain, { wrote: wrote('put') })),
        allocate: (/** @type {number} */ bytes)=>{
            const at = next;
            next += bytes + 4095 & ~4095;
            return at;
        },
        free: note('free'),
        // A copy not made yet reads where the address says.
        reading: (/** @type {number} */ at)=>(at >>> 12) % 2 === 0,
        playedFirst: ()=>void touched.push('waited'),
        keeps: (/** @type {number} */ at)=>void touched.push(`keeps ${at}`),
        ...watches ? { watchWrites: ()=>({ sets: testSpanSets,
            take: (/** @type {number} */ at, /** @type {number} */ bytes)=>[...written].filter(
                page=>page >= at >>> 12 && page <= at + bytes - 1 >>> 12 && written.delete(page))
                .sort((a, b)=>a - b) }) } : {},
    } : undefined;
    const kept = make({ ...deviceRooms(), backend: null, side, guest, createSampler: ()=>null,
        divergence: (/** @type {string} */ _, /** @type {string} */ detail)=>void said.push(detail) });
    /** @type {any[]} */
    const resources = [];
    return { kept, said, resources, port,
        /** The program's store. @param {number} at @param {Uint8Array} bytes */
        store(at, bytes){
            memory.set(bytes, at);
            mark(at, bytes.length);
        },
        held: (/** @type {number} */ at, /** @type {number} */ bytes)=>
            Buffer.from(memory.subarray(at, at + bytes)).toString('base64'),
        /** What was touched since the last look: runs of one way joined. */
        touched(){
            const all = touched;
            touched = [];
            /** @type {any[]} */
            const runs = [];
            for (const one of all.map(line=>line.split(' ')))
            {
                const last = runs.at(-1);
                last && one.length === 3 && last[0] === one[0] && last[1] + last[2] === +one[1]
                    ? last[2] += +one[2] : runs.push([one[0], ...one.slice(1).map(Number)]);
            }
            return runs;
        } };
}

/** @param {ReturnType<typeof diceOf>} dice
 * @returns {{ dimension: number, unit: number, desc: any }} */
function described({ roll, once, pick }){
    const [Usage, CPUAccessFlags] = pick(USES);
    const both = { Usage, CPUAccessFlags, MiscFlags: 0 };
    if (once(2))
    {
        return { dimension: BUFFER, unit: 1, desc: { ...both, MipLevels: 1,
            ByteWidth: pick([64, 5000, BYTES]),
            BindFlags: Usage === STAGING ? 0 : pick([1, 2, 4, 8]),
            MiscFlags11: Usage === DEFAULT && once(3) ? D3D11_RESOURCE_MISC.DRAWINDIRECT_ARGS
                : 0 } };
    }
    const [Format, unit, edge] = pick(TEXELS);
    const volume = edge === 1 && once(4);
    return { dimension: volume ? TEXTURE3D : TEXTURE2D, unit, desc: { ...both, Format,
        Width: 40, Height: 24, MipLevels: Usage === DYNAMIC ? 1 : 1 + roll(3),
        SampleDesc: { Count: 1, Quality: 0 }, BindFlags: Usage === STAGING ? 0 : 8,
        ...volume ? { Depth: 4 } : { ArraySize: Usage === DYNAMIC ? 1 : 1 + roll(2) } } };
}

const came = { maps: 0, copies: 0, updates: 0, read: 0, mips: 0 };

test('what is kept is what the renderer with no GPU keeps', ()=>{
    for (let seed = 1; seed <= ROUNDS; seed++)
    {
        const dice = diceOf(seed);
        const { roll, once, pick } = dice;
        const options = { side: once(2) ? 'recorded' : undefined, mapped: !once(4),
            watches: !once(4) };
        const sides = [createRenderer, createKept].map(make=>sideOf(make, options));
        const bytesOf = (/** @type {number} */ length)=>Uint8Array.from({ length }, ()=>roll(256));
        /** What the program gives lies in its memory, or comes with the call.
         * @param {Uint8Array} bytes @param {boolean} inMemory */
        const given = (bytes, inMemory)=>(/** @type {ReturnType<typeof sideOf>} */ side)=>{
            if (!inMemory)
            {
                return bytes;
            }
            side.store(0x1000, bytes);
            return new GuestSpan(side.port, 0x1000, bytes.length);
        };
        /** @param {(side: ReturnType<typeof sideOf>) => any} run @param {string} what */
        const alike = (run, what)=>{
            const [asked, own] = sides.map(side=>{
                const answer = run(side);
                return { answer, touched: side.touched(), said: [...side.said] };
            });
            assert.deepEqual(own, asked, `seed ${seed}: ${what}`);
        };
        /** @type {ReturnType<typeof described>[]} */
        const kinds = [];
        const levelsOf = (/** @type {any} */ { desc })=>(desc.MipLevels ?? 1)
            * (desc.ArraySize ?? 1);
        const make = ()=>{
            const kind = described(dice);
            const first = once(2) ? Array.from({ length: levelsOf(kind) }, ()=>({ bytes: bytesOf(
                kind.desc.ByteWidth ?? 40 * kind.unit * 24 * 4), pitch: 40 * kind.unit })) : null;
            const inMemory = options.mapped && once(2);
            alike(side=>{
                const resource = { ...kind, desc: { ...kind.desc }, refCount: 1 };
                side.resources.push(resource);
                side.kept.resourceCreated(resource, first && first.map(({ bytes, pitch })=>({
                    pSysMem: given(bytes, inMemory)(side),
                    SysMemPitch: kind.desc.ByteWidth ? 0 : pitch,
                    SysMemSlicePitch: kind.desc.ByteWidth ? 0 : pitch * 24 })));
                return side.kept.guestOf(resource)?.base;
            }, `made ${JSON.stringify(kind)}`);
            kinds.push(kind);
        };
        const mapped = (/** @type {number} */ at)=>{
            const sub = roll(levelsOf(kinds[at]));
            const [from, bytes] = [4 * roll(200), bytesOf(once(3) ? 4500 : 40)];
            const how = [once(2), once(2)];
            came.maps++;
            alike(side=>{
                const resource = side.resources[at];
                const map = side.kept.map(resource, sub);
                if (!map)
                {
                    return null;
                }
                const { address, rowPitch, depthPitch, bytes: length } = map;
                const was = address ? side.held(address, length)
                    : Buffer.from(map.data).toString('base64');
                came.read += /[^A=]/.test(was) ? 1 : 0;
                if (resource.desc.CPUAccessFlags & WRITE && from < length)
                {
                    const some = bytes.subarray(0, length - from);
                    address ? side.store(address + from, some) : map.data.set(some, from);
                }
                const waits = side.kept.stillRead(resource, sub);
                side.kept.unmap(resource, sub, ...how);
                return { waits, address, rowPitch, depthPitch, length, was };
            }, `mapped ${JSON.stringify(kinds[at])} ${sub}`);
        };
        /** A box of blocks. @param {number} at */
        const boxOf = at=>{
            const { dimension, desc } = kinds[at];
            if (dimension === BUFFER)
            {
                const left = roll(desc.ByteWidth ?? 1);
                return { left, right: left + 1 + roll(90), top: 0, bottom: 1, front: 0, back: 1 };
            }
            const edge = desc.Format === F.BC1_UNORM ? 4 : 1;
            const [left, top] = [edge * roll(3), edge * roll(2)];
            return { left, top, right: left + edge * (1 + roll(3)), bottom: top + edge
                * (1 + roll(2)), front: 0, back: 1 };
        };
        const calls = [
            make,
            ...[0, 1, 2].map(()=>()=>mapped(roll(kinds.length))),
            ()=>{
                // Of default usage alone, as the device lets through.
                const at = roll(kinds.length);
                if (kinds[at].desc.Usage !== DEFAULT)
                {
                    return;
                }
                const sub = roll(levelsOf(kinds[at]));
                const box = once(2) ? boxOf(at) : null;
                const wide = kinds[at].desc.ByteWidth ?? 40 * kinds[at].unit;
                const bytes = bytesOf(kinds[at].desc.ByteWidth ? wide + 100 : wide * 24 * 4);
                const inMemory = options.mapped && once(2);
                came.updates++;
                alike(side=>side.kept.updateSubresource(side.resources[at], sub, box,
                    given(bytes, inMemory)(side), wide, wide * 24), `updated ${at}`);
            },
            ...[0, 1].map(()=>()=>{
                const [to, from] = [roll(kinds.length), roll(kinds.length)];
                const alikeKinds = kinds[to].dimension === kinds[from].dimension
                    && kinds[to].desc.Format === kinds[from].desc.Format;
                // A dynamic resource is copied out of, and never into.
                if (to === from || !alikeKinds || kinds[to].desc.Usage === DYNAMIC)
                {
                    return;
                }
                came.copies++;
                if (once(3) && JSON.stringify([kinds[to].desc.ByteWidth, levelsOf(kinds[to])])
                    === JSON.stringify([kinds[from].desc.ByteWidth, levelsOf(kinds[from])])
                    && kinds[to].desc.MipLevels === kinds[from].desc.MipLevels)
                {
                    alike(side=>side.kept.copyResource(side.resources[to], side.resources[from]),
                        `all of ${from} into ${to}`);
                    return;
                }
                const [into, sub] = [roll(levelsOf(kinds[to])), roll(levelsOf(kinds[from]))];
                const box = once(3) ? null : boxOf(from);
                const at = kinds[to].dimension === BUFFER ? { x: roll(60), y: 0, z: 0 }
                    : { x: 4 * roll(2), y: 4 * roll(2), z: 0 };
                alike(side=>side.kept.copySubresourceRegion(side.resources[to], into, at,
                    side.resources[from], sub, box), `a part of ${from} into ${to}`);
            }),
            ()=>{
                // Where the bytes are the other side's alone nothing is filtered here.
                const at = roll(kinds.length);
                if (kinds[at].dimension !== BUFFER && options.side !== 'recorded')
                {
                    came.mips++;
                    alike(side=>void side.kept.generateMips(side.resources[at], null),
                        `levels of ${at}`);
                }
            },
            ()=>{
                // The guest's map moves a buffer to another of its storages.
                const at = roll(kinds.length);
                const { dimension, desc } = kinds[at];
                if (dimension === BUFFER && desc.Usage === DYNAMIC)
                {
                    const bytes = bytesOf(50);
                    // A block of them, and the buffer on one, then on another or the same again.
                    const count = 1 + roll(3);
                    const stride = Math.ceil(desc.ByteWidth / 16) * 16;
                    const onto = [roll(count), roll(count)];
                    alike(side=>{
                        const block = side.kept.addStorages(side.resources[at], count, stride);
                        for (const one of block ? onto : [])
                        {
                            side.store(block + one * stride, bytes);
                            side.kept.unmapStorage(side.resources[at], block + one * stride, true,
                                false);
                        }
                        return block;
                    }, `more storages of ${at}`);
                }
            },
            ()=>{
                const at = roll(kinds.length);
                alike(side=>{
                    const held = side.kept.bufferBytes(side.resources[at]);
                    return held && Buffer.from(held).toString('base64');
                }, `the bytes of ${at}`);
            },
            ()=>{
                // The program's last reference, where a view keeps the resource.
                const at = roll(kinds.length);
                once(4) && alike(side=>void side.kept.resourceReleased(side.resources[at]),
                    `let go of ${at}`);
            },
        ];
        make();
        for (let call = 0; call < 40; call++)
        {
            pick(calls)();
        }
        kinds.forEach((_, at)=>mapped(at));
        alike(side=>side.resources.map(one=>!!one.playedHolds), 'what the other side holds');
    }
});

test('the programs read what was written, in every way there is', ()=>{
    for (const [what, times] of Object.entries(came))
    {
        assert.ok(times > ROUNDS / 2, `${what}: ${times}`);
    }
});
