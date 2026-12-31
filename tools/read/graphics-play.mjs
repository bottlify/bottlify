/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { CAPTURE } from '../../modules/core/src/layers/graphics/remote/capture.js';
import { FNV_OFFSET, FNV_PRIME } from '../../modules/core/src/system/hash.js';
import { createMemory } from '@bottlify/cellar';
import { openRunCache } from '../../modules/core/src/process/run-cache.js';
import { cacheSpace } from '../../modules/core/src/layers/cache/module.js';
import { createCaptureBorrower } from '../lib/capture-borrower.mjs';
import { differencesText, watchDraws } from '../lib/draw-differences.mjs';
import { indicesLine, watchIndices } from '../lib/indices-past.mjs';
import { submitsLine, watchSubmits } from '../lib/submit-bytes.mjs';

/**
 * A running digest of what the device is asked: two FNV-1a lanes over every
 * call's operation and arguments, a device object by its id (the order it
 * was made in), bytes by their content, a dictionary by its keys in order.
 */
const createDigest = ()=>{
    let a = FNV_OFFSET;
    let b = 0x2f6b1a77;
    let count = 0;
    const scratch = new Float64Array(1);
    const words = new Int32Array(scratch.buffer);
    /** @param {number} word */
    const mix = word=>{
        a = Math.imul(a ^ word, FNV_PRIME);
        b = Math.imul(b ^ word, 0x5bd1e995);
    };
    /** @param {string} text */
    const mixText = text=>{
        mix(text.length);
        for (let index = 0; index < text.length; index++)
        {
            mix(text.charCodeAt(index));
        }
    };
    /** @param {Uint8Array} bytes */
    const mixBytes = bytes=>{
        mix(bytes.length);
        for (let index = 0; index < bytes.length; index++)
        {
            mix(bytes[index]);
        }
    };
    /** @param {any} value @param {number} depth */
    const visit = (value, depth)=>{
        if (value === null || value === undefined)
        {
            mixText(String(value));
            return;
        }
        if (typeof value === 'number')
        {
            scratch[0] = value;
            mix(words[0]);
            mix(words[1]);
            return;
        }
        if (typeof value === 'string' || typeof value === 'boolean' || typeof value === 'bigint')
        {
            mixText(String(value));
            return;
        }
        if (typeof value !== 'object')
        {
            return;
        }
        if (typeof value.kind === 'string' && typeof value.id === 'string')
        {
            mixText(value.id);
            return;
        }
        if (ArrayBuffer.isView(value))
        {
            mixBytes(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
            return;
        }
        if (value instanceof ArrayBuffer || value instanceof SharedArrayBuffer)
        {
            mixBytes(new Uint8Array(value));
            return;
        }
        if (depth > 8)
        {
            mixText('deeper');
            return;
        }
        if (Array.isArray(value))
        {
            mix(value.length);
            for (const item of value)
            {
                visit(item, depth + 1);
            }
            return;
        }
        for (const key of Object.keys(value).sort())
        {
            mixText(key);
            visit(value[key], depth + 1);
        }
    };
    return {
        /** @param {any} call */
        add: call=>{
            count++;
            visit(call, 0);
            return 0;
        },
        /** The digest of the calls since the last take, and how many they were. */
        take: ()=>{
            const line = `${(a >>> 0).toString(16).padStart(8, '0')}`
                + `${(b >>> 0).toString(16).padStart(8, '0')} ${count}`;
            a = FNV_OFFSET;
            b = 0x2f6b1a77;
            count = 0;
            return line;
        },
    };
};

/**
 * One replay for both the command-line reader (which may load another checkout)
 * and the OpenGL stand in a browser. Hooks run outside the batch clock.
 * @param {any} engine
 * @param {ReturnType<typeof import('../../modules/core/src/layers/graphics/remote/capture.js').capturedBatches>} input
 * @param {{ args?: string[], checked?: boolean, all?: boolean, digestOut?: string,
 *     settle: (turns?: number)=>Promise<void>, fail: (message: string)=>void,
 *     begin?: ()=>Promise<void>, end?: ()=>Promise<void>, strict?: boolean,
 *     measuredDigest?: boolean }} options
 */
export async function playCapture(engine, input, { args = [], checked = false, all = false,
    digestOut = '', settle, fail, begin, end, strict = false, measuredDigest = false })
{
    const { serveGraphics, createFakeDevice, createWriteStamps, KIND, openRingIn, openRingOut,
        placeRings, createReader } = engine;
    const gpu = createFakeDevice({ quiet: digestOut === '' });
    const pastVertices = checked && args.includes('--indices') ? watchIndices(gpu) : null;
    const handed = checked && args.includes('--submits') ? watchSubmits(gpu) : null;
    const compared = checked && args.includes('--differences') ? watchDraws(gpu) : null;
    const digest = digestOut === '' ? null : createDigest();
    const payload = measuredDigest && digest ? createDigest() : null;
    const uploads = /** @type {string[]} */ ([]);
    if (digest)
    {
        gpu.device.calls.push = !measuredDigest ? digest.add : (/** @type {any} */ call)=>{
            if (!measuring)
            {
                return 0;
            }
            if (call.op === 'writeBuffer' || call.op === 'writeTexture')
            {
                payload?.add({ op: call.op, bytes: call.bytes });
            }
            return digest.add(call);
        };
    }
    /** One line a batch that presented: its place, its presents, the digest. @type {string[]} */
    const digests = [];
    let batches = 0;
    /** What the device can do: what the captured run's could, its textures' formats among it. */
    const features = new Set();
    Object.assign(gpu.device, { queue: gpu.queue, features,
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }) });
    /** @type {any} */
    const scope = { postMessage: ()=>{}, onmessage: null };
    // Driven: each batch is played here, when it is put in, and timed so.
    // A run's cache of this thread's, where the roots and the backend hold
    // their memory as a run's graphics worker holds it in the run's.
    // One memory for both, as a run's: with the rings in another, every copy out of them past
    // 64 bytes made a view, which no run does.
    const machine = await createMemory({ memory: { hot: 1 << 30 } });
    const run = await openRunCache({ memory: machine.arena, pages: machine.pages });
    /** What the capture says of itself. */
    let about = /** @type {any} */ ({});
    /** The memory of the root made last, borrowed as it opens. */
    let borrower = /** @type {ReturnType<typeof createCaptureBorrower>} */ (
        /** @type {unknown} */ (null));
    /** @type {ReturnType<typeof createCaptureBorrower>[]} */
    const borrowers = [];
    /** The reads with no bytes so far, over every root. */
    const missed = ()=>borrowers.reduce((sum, one)=>sum + (one.missing()?.reads ?? 0), 0);
    let missedBefore = 0;
    const borrow = ()=>{
        borrower = createCaptureBorrower(createWriteStamps(machine), detail=>{
            fail(`not in the capture: ${detail}`);
        }, checked);
        borrowers.push(borrower);
        return borrower;
    };
    /**
     * Each root's rings: its calls, which the capture's batches are put in, and
     * what its played side says, read after each.
     *
     * @type {Map<number, { calls: any, replies: any, places: number[],
     *     borrower: ReturnType<typeof createCaptureBorrower> }>}
     */
    const roots = new Map();
    const served = serveGraphics(scope, {
        run: Promise.resolve(machine),
        driven: { borrow, drain(){
            for (const ends of roots.values())
            {
                ends.replies.drain();
            }
        } },
        hold: cacheSpace(run.reader, 'rooms').hold,
        gpu: { requestAdapter: async()=>({ features, info: { vendor: 'fake' },
            requestDevice: async()=>gpu.device }) },
        canvas: (/** @type {number} */ width, /** @type {number} */ height)=>
            Object.assign(gpu.canvas, { width, height,
                transferToImageBitmap: ()=>({ width, height, close: ()=>{} }) }),
    });
    if (served.open)
    {
        await served.open({ frames: 'count' });
        scope.onmessage = (/** @type {any} */ { data })=>served.root(data);
    }
    else
    {
        // A checkout selected with --root can predate the link protocol.
        scope.onmessage({ data: { type: 'open', frames: 'count' } });
    }
    await settle();
    let measuring = all;
    let expected = 0;
    /**
     * The device's diagnostics the run asked for while measuring: the first
     * and the last answer.
     *
     * @type {any[]}
     */
    const told = [];
    /** @type {{ ms: number, draws: number, bindGroups: number, written: number, writes: number,
     *     texels: number }[]} */
    const frames = [];
    let frame = { ms: 0, draws: 0, bindGroups: 0, written: 0, writes: 0, texels: 0 };
    let before = { ...gpu.stats };
    for await (const record of input)
    {
        if (record.kind === CAPTURE.OPEN)
        {
            about = record.json;
            (about.features ?? []).forEach((/** @type {string} */ one)=>features.add(one));
        }
        else if (record.cut)
        {
            if (strict)
            {
                throw new Error('incomplete batch at end of capture');
            }
            console.error(`the capture ends inside a batch: its last ${record.cut} records are`
                + ' not played');
        }
        else if (record.kind === CAPTURE.ROOT)
        {
            const { places, ...rings } = placeRings(machine);
            // Both sides run on this thread. A full ring serves its peer synchronously.
            rings.replies.roomBell = rings.replies.bell;
            const said = createReader({ ref: ()=>undefined, service: ()=>undefined, owned: true });
            // What the played side answers goes nowhere: the capture is what
            // the program did with the answers it had. Its diagnostics are
            // kept, for `--uploads`.
            /**
             * @param {number} kind @param {ArrayBufferLike} buffer @param {number} start
             * @param {number} length
             */
            const hear = (kind, buffer, start, length)=>{
                const message = kind === KIND.VALUE ? said.value(buffer, length, start) : null;
                // A call the played side could not play stops its root: said,
                // and the run fails, rather than measuring frames it never drew.
                if (message?.type === 'failed')
                {
                    fail(`root ${record.root} stopped at batch ${batches}:`
                        + ` ${message.message}`);
                }
                if (measuring && message?.type === 'diagnostics')
                {
                    told[told.length === 0 ? 0 : 1] = { diagnostics: message.diagnostics,
                        frames: frames.length };
                }
            };
            const replies = openRingIn(rings.replies, hear, machine);
            const made = record.json;
            if (strict && made.api !== 'opengl')
            {
                throw new Error(`expected OpenGL, got ${made.api}`);
            }
            const open = served.roots();
            scope.onmessage({ data: { type: 'root', id: record.root, api: made.api,
                options: made.options ?? {}, rings, source: made.source } });
            while (served.roots() === open)
            {
                await settle(1);
                replies.drain();
                if (replies.closed())
                {
                    throw new Error(`capture root ${record.root} failed to open`);
                }
            }
            const calls = openRingOut(rings.calls, { identity: machine.identity,
                whileFull: ()=>served.take() });
            roots.set(record.root, { calls, replies, places, borrower });
        }
        else if (record.kind === CAPTURE.CALLS)
        {
            const ends = /** @type {NonNullable<ReturnType<typeof roots.get>>} */ (
                roots.get(record.root));
            ends.borrower.prepare(record.reads ?? []);
            const began = performance.now();
            const batch = new Uint8Array(/** @type {ArrayBuffer} */ (record.buffer));
            ends.calls.put(KIND.BATCH, batch, 0);
            served.take();
            const pending = served.pending();
            if (pending)
            {
                await pending;
            }
            ends.replies.drain();
            batches++;
            if ((record.presents ?? 0) > 0)
            {
                await settle();
                if (digest && (!measuredDigest || measuring))
                {
                    if (payload)
                    {
                        uploads.push(payload.take());
                    }
                    digests.push(`${batches} ${record.presents} ${digest.take()}`);
                }
            }
            if (measuring)
            {
                frame.ms += performance.now() - began;
                for (let left = record.presents ?? 0; left > 0; left--)
                {
                    const now = gpu.stats;
                    frame.draws = now.draws - before.draws;
                    frame.bindGroups = now.bindGroups - before.bindGroups;
                    frame.written = now.written - before.written;
                    frame.writes = now.writes - before.writes;
                    frame.texels = now.texels - before.texels;
                    before = { ...now };
                    frames.push(frame);
                    frame = { ms: 0, draws: 0, bindGroups: 0, written: 0, writes: 0, texels: 0 };
                }
            }
        }
        else if (record.kind === CAPTURE.CLOSE)
        {
            const ends = roots.get(record.root);
            if (ends)
            {
                ends.replies.drain();
                ends.replies.close();
                ends.calls.close();
                served.take();
                ends.places.forEach(at=>machine.give(at));
                roots.delete(record.root);
            }
        }
        else if (record.kind === CAPTURE.MARK)
        {
            expected = record.json.frames;
            measuring = true;
            missedBefore = missed();
            compared?.begin();
            before = { ...gpu.stats };
            await begin?.();
        }
    }
    if (strict && (!expected || frames.length !== expected || !frames.some(one=>one.draws)))
    {
        throw new Error(`incomplete or empty window: ${frames.length} of ${expected} frames`);
    }
    await end?.();
    // Answers said in the last batches are read before the rings close.
    await settle(4);
    served.take();
    for (const ends of roots.values())
    {
        ends.replies.drain();
        ends.replies.close();
        ends.calls.close();
    }
    served.take();
    served.close();
    // The rings and the backend give their places back in a turn of their own.
    await settle();
    run.close();
    machine.close();
    const looked = borrowers.length > 0 && borrowers.every(one=>one.missing() !== null);
    const missing = looked ? { reads: missed(), measured: missed() - missedBefore,
        first: borrowers.map(one=>one.missing()?.first).find(Boolean) ?? '' } : null;
    return { about, missing, frames, told, digests, uploads,
        indices: pastVertices && indicesLine(pastVertices),
        submits: handed && submitsLine(handed.submits),
        differences: compared && differencesText(compared.found) };
}
