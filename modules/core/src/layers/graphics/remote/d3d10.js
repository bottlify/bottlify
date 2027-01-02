/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The two halves of a Direct3D 10 root whose devices draw somewhere else:
 * the recorded root the program's factories and devices come from, whose
 * renderer keeps state and draws nothing, and the played root that draws.
 *
 * The bytes a program maps live in its own memory (`d3d10/render.js`,
 * `GuestStorage`): a map hands out their address, and what the recorded
 * device reads of them -- the pages the program wrote, at an unmap or a run
 * of the command ring -- is sent ahead of the call that read them, so the
 * played device reads the same. Every other byte a call carries -- initial
 * data, an update, a shader -- is an argument of the call, and goes with it.
 *
 * What only the renderer can answer is asked of the played device: what an
 * occlusion query counted, what a read map of a staging resource holds when
 * the GPU copied into it, the pixels a DC is opened over, and what the
 * renderer itself says it did.
 */

import { createRecording, playedInPlace } from './replay.js';
import { D3D10_COUNTS } from './counted.js';
import { createPort, observed } from '../../../system/port.js';

/** D3D10_USAGE_STAGING, and D3D10_MAP_READ and _READ_WRITE. */
const USAGE_STAGING = 3;
const MAP_READ = 1;
const MAP_READ_WRITE = 3;

/** First bytes and updates from here on are lent where the program has them, a frame of its
 * memory: fewer cost less to copy than to hold their pages. */
const PLACED_BYTES = 0x10000;

/** Every method `answered` may say yes to. */
const ANSWERS = new Set(['diagnostics', 'idle', 'GetData', 'Map', 'OpenDC']);

/**
 * Whether a call's answer is the played device's.
 *
 * @param {any} target @param {string} name @param {any[]} args
 */
export function answeredByRenderer10(target, name, args){
    switch (name)
    {
        case 'diagnostics':
        case 'idle':
            return true;
        case 'GetData':
            return D3D10_COUNTS.counts(target);
        case 'Map':
            // A staging resource read back: what the GPU copied into it is
            // the played device's to say, to a program that writes a part of it too.
            return target?.desc?.Usage === USAGE_STAGING
                && (args[1] === MAP_READ || args[1] === MAP_READ_WRITE
                    || target.playedHolds === true);
        case 'OpenDC':
            // Unless the program discards them, the pixels are what the GPU drew.
            return args[0] !== true;
        default:
            return false;
    }
}

/**
 * The root the program is given: every call on it and on what it hands out
 * made with no renderer behind it, and sent.
 *
 * @param {(options: import('../d3d10/device.js').DeviceOptions) => any} factory
 *     `createDirect3D10`
 * @param {import('../d3d10/device.js').DeviceOptions & {
 *     holdPages?: import('./fence.js').PageHold['hold'] }} options  what the factory would
 *     be given; its backend is not used. `holdPages`, where the transport lends
 *     (`createRecording`)
 * @param {import('./replay.js').Transport} transport
 * @returns {any}
 */
export function recordedDirect3D10(factory, options, transport){
    /** @type {ReturnType<typeof createRecording> | null} */
    let recording = null;
    const guest = options.guest;
    const { holdPages, ...given } = options;
    const root = factory({
        ...given,
        side: 'recorded',
        backend: undefined,
        createSampler: undefined,
        // The played side's renderer paces the frames, through the channel.
        frames: undefined,
        // What the played device has to say about the program is the whole
        // of it; this one would add what only lacking a renderer makes it say.
        divergence: undefined,
        guest: guest && {
            ...guest,
            allocate: (/** @type {number} */ bytes)=>{
                // A refusal too: the played device is given the same answer.
                const address = guest.allocate(bytes);
                recording?.allocated(address, bytes);
                return address;
            },
            free: (/** @type {number} */ address)=>{
                /** @type {NonNullable<typeof recording>} */ (recording).freed(address,
                    ()=>guest.free?.(address));
            },
            // First bytes the played side reads later, by the copy that takes them.
            unseen: createPort(observed(guest.memory, {
                writing: (address, length)=>recording?.writing(address, length),
            }), guest.memory.pointerSize),
            reading: (/** @type {number} */ address, /** @type {number} */ length)=>
                (transport.lender?.reader.reads(address, length) ?? -1) >= 0,
            promised: (/** @type {object} */ of, /** @type {number} */ address,
                /** @type {number} */ length, /** @type {boolean} */ noOverwrite)=>
                recording?.readPromised(of, address, length, noOverwrite),
            playedFirst: ()=>recording?.playedFirst(),
            keeps: (/** @type {number} */ address)=>recording?.unplaced(address),
            // What the device reads and writes there the played side is told of.
            memory: createPort(observed(guest.memory, {
                read: (address, length)=>recording?.read(address, length),
                writing: (address, length)=>recording?.writing(address, length),
                wrote: (address, length)=>recording?.wrote(address, length),
            }), guest.memory.pointerSize),
        },
    });
    recording = createRecording({
        root,
        // A device given no guest memory maps nothing there and reads none.
        guest: /** @type {import('../../../system/port.js').Port} */ (guest?.memory),
        watchWrites: guest?.watchWrites,
        holdPages,
        transport,
        answered: answeredByRenderer10,
        counting: D3D10_COUNTS,
        answers: ANSWERS,
        placesFrom: PLACED_BYTES,
    });
    return recording.root;
}

/**
 * The root that draws, over the program's memory read where it lies.
 *
 * @param {(options: import('../d3d10/device.js').DeviceOptions) => any} factory
 * @param {import('../d3d10/device.js').DeviceOptions & { writeBack: (address: number,
 *     bytes: Uint8Array) => void, pointerSize?: 4 | 8,
 *     borrower?: import('./lending.js').Borrower }} options  what the factory is given
 *     but for guest memory: `writeBack` is where what the played device writes outside a
 *     call goes - a staging resource read back, which the program waits for; `borrower`,
 *     the lending's reading side; `pointerSize`, the process's (`connect.js`)
 * @returns {{ root: any, play: (call: import('./wire.js').ReadCall) => any,
 *     counts: () => import('./replay.js').OcclusionCount[],
 *     read: (buffer: ArrayBufferLike, each: (call: import('./wire.js').ReadCall) => boolean | void,
 *         length?: number)
 *         => number | undefined,
 *     spent: (buffer: ArrayBufferLike, give: () => void) => void }}
 */
export function playedDirect3D10(factory, options){
    return playedInPlace(memory=>factory({
        ...options,
        side: 'played',
        guest: {
            // The address the recorded device got; none where it got none, and
            // the resource keeps its bytes on the host on both sides.
            allocate: bytes=>{
                try
                {
                    return memory.allocate(bytes);
                }
                catch {
                    return 0;
                }
            },
            free: memory.free,
            memory: memory.guest,
            watchWrites: memory.watch,
        },
    }), { write: options.writeBack, pointerSize: options.pointerSize,
        borrower: options.borrower, counting: D3D10_COUNTS,
        lose: detail=>{
            if (!options.divergence)
            {
                throw new Error(`remote: ${detail}`);
            }
            options.divergence('Direct3D 10', detail, 'loss');
        } });
}
