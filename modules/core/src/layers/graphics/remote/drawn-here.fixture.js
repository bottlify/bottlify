/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Direct3D for a test as the product has it where there is no graphics thread (`direct3d-here.js`,
 * `direct3d10-here.js`): a device that records, each call played as it is made by the core in Rust
 * on the test's GPU. Its factories take what `createDirect3D9` and the others take; the program's
 * memory is `machineHere`'s, as both sides read it in a run's. What a machine has is given back as
 * the test that made it ends.
 */

import { afterEach, beforeEach } from 'node:test';
import { FRAME_CHECK, createMemory } from '@bottlify/cellar';
import { deviceCaches } from '../device-caches.fixture.js';
import { portOver } from '../../memory/pointers.fixture.js';
import { createPageHolds } from '../../memory/internal/page-holds.js';
import { createPort, observed } from '../../../system/port.js';
import { createDirect3D8 } from '../d3d8/device.js';
import { createDirect3D9 } from '../d3d9/device.js';
import { createDirect3D10 } from '../d3d10/root.js';
import { bringPlayer as bringDirect3D, direct3dHere } from './direct3d-here.js';
import { bringPlayer as bringDirect3D10, direct3d10Here } from './direct3d10-here.js';
import { createShares } from '../internal/sharing.js';
import { LOW_FRAMES } from './lending.js';
import { createWriteStamps } from './write-stamps.js';

await Promise.all([bringDirect3D(), bringDirect3D10()]);

const FRAME = 0x10000;
/** Room for the largest machine, its rings and the lendings of a few roots. */
const RUN_BYTES = 160 << 20;
const run = await createMemory({ memory: { hot: RUN_BYTES, reserve: RUN_BYTES } });

/** What is given back as a test ends, the last made first. @type {(() => void)[]} */
let made = [];
let inTest = false;
beforeEach(()=>{
    inTest = true;
});
afterEach(()=>{
    inTest = false;
    made.splice(0).reverse().forEach(close=>close());
});
/** One made outside any test is the file's, to its end. @param {() => void} close */
const closing = close=>void (inTest && made.push(close));

/**
 * A program's memory in a run, and the devices that draw from it.
 *
 * @param {Object} options
 * @param {{ device: any, queue: any }} options.gpu  the test's (`createFakeDevice`)
 * @param {number} [options.ramBytes] @param {number} [options.base]  the address of its first byte
 * @param {4 | 8} [options.pointerSize]
 * @param {(api: string, detail: string, kind?: string) => void} [options.divergence]  told what
 *     could not be lent or read, which fails the test where there is none
 */
export function machineHere({ gpu, ramBytes = 4 << 20, base = FRAME, pointerSize = 4,
    divergence = (api, detail, kind)=>{
        if (kind === 'loss')
        {
            throw new Error(`${api}: ${detail}`);
        }
    } })
{
    const bytes = Math.ceil(ramBytes / FRAME) * FRAME;
    // A frame's delta is in whole frames, so the memory begins at one.
    const at = run.place(bytes + FRAME);
    const from = Math.ceil(at / FRAME) * FRAME;
    const ram = new Uint8Array(run.memory.buffer, from, bytes).fill(0);
    const frames = run.place(LOW_FRAMES * 4);
    new Int32Array(run.memory.buffer, frames, LOW_FRAMES).fill(FRAME_CHECK)
        .fill((from - base) / FRAME << 16, base / FRAME, (base + bytes) / FRAME);
    closing(()=>[at, frames].forEach(place=>run.give(place)));
    const holds = createPageHolds(/** @type {any} */ ({ close: ()=>true, open(){},
        pin: ()=>true, unpin(){}, lost: (/** @type {string} */ detail)=>
            divergence('the test\'s memory', detail, 'loss') }));
    const stamps = createWriteStamps(run);
    /** A store: after the holds over it, and seen by the watch. @param {number} address
     * @param {number} length */
    const writing = (address, length)=>{
        holds.writing(address, length);
        stamps.mark(address, length);
    };
    const guest = createPort(observed(portOver(ram, {}, pointerSize, base), { writing }),
        pointerSize);
    Object.assign(gpu.device, { queue: gpu.queue });
    gpu.device.features ??= new Set();
    gpu.device.createSampler ??= (/** @type {any} */ descriptor)=>({ kind: 'sampler',
        id: `sampler ${JSON.stringify(descriptor)}`, descriptor });
    const process = { run, device: gpu.device, ram, pointerSize,
        table: { frames, frameCount: LOW_FRAMES, base: from, entryBytes: 4 },
        holdPages: /** @type {any} */ (holds.hold) };
    // From the top down, as a test's own allocator goes up from the base.
    let top = base + bytes;
    /** @param {number} size */
    const allocate = size=>{
        top = Math.floor((top - size - 16) / 16) * 16;
        return top;
    };
    /** What a root is given beside the test's own. @param {any} services */
    const given = services=>{
        return { ...deviceCaches(), divergence, allocate, ...services, guest,
            watchWrites: stamps.watch,
            // One that would be drawn by the old code says that it has none.
            direct3dRenderer: undefined, direct3d10Renderer: undefined,
            direct3d10Bindings: undefined };
    };
    /** @param {{ root: any, close: () => void }} here */
    const rootOf = ({ root, close })=>{
        closing(close);
        return root;
    };
    // As `module.js` has them: what each root shares where it is played, and where it is recorded.
    const shares = createShares(), sharesRecorded = createShares();
    let sharers = 0;
    /** @param {(play: any, services: any) => any} play @param {any} factory @param {any} services */
    const sharer = (play, factory, services)=>{
        const sharing = sharesRecorded.of(++sharers);
        return rootOf(play((/** @type {any} */ recorded)=>factory({ ...recorded, sharing }),
            { ...services, sharing: shares.of(sharers, services.backend) }));
    };
    return {
        guest, ram, writing,
        watchWrites: stamps.watch,
        /** What a copy between surfaces of the program's memory leaves its caller to make (`moves`
         * of its last argument), made as the seam makes them. @param {{ moves?: any[] }} out */
        applyMoves({ moves = [] }){
            for (const { from: source, to, rowBytes, rows, fromPitch, toPitch } of moves)
            {
                for (let row = 0; row < rows; row++)
                {
                    guest.setBytes(to + row * toPitch,
                        guest.snapshot(source + row * fromPitch, rowBytes));
                }
            }
        },
        /** @param {any} services */
        createDirect3D8: services=>rootOf(
            direct3dHere('d3d8', createDirect3D8, given(services), process)),
        /** @param {any} services */
        createDirect3D9: services=>sharer((factory, own)=>
            direct3dHere('d3d9', factory, own, process), createDirect3D9, given(services)),
        /** @param {any} ddraw @param {any} services */
        createDirect3D7: (ddraw, services)=>rootOf(
            direct3dHere('d3d7', ()=>null, { ...given(services), ddraw }, process)),
        /** @param {any} options */
        createDirect3D10: options=>{
            const { allocate: take, ...rest } = given(options);
            return sharer((factory, own)=>direct3d10Here(factory, own, process), createDirect3D10,
                { ...rest, guest: { memory: guest, allocate: take, free(){},
                    watchWrites: stamps.watch, ...options.guest } });
        },
    };
}
