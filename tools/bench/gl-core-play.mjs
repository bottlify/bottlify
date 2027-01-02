/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The same graphics worker and capture reader in Node and in a browser worker. */
import { playCapture } from '../read/graphics-play.mjs';
import { captureRecords, capturedBatches } from '../../modules/core/src/layers/graphics/remote/capture.js';
import { serveGraphics } from '../../modules/core/src/layers/graphics/remote/worker.js';
import { createWriteStamps } from '../../modules/core/src/layers/graphics/remote/write-stamps.js';
import * as ring from '../../modules/core/src/layers/graphics/remote/ring.js';
import { createReader, OP } from '../../modules/core/src/layers/graphics/remote/wire.js';
import { RUST_APIS } from '../../modules/core/src/layers/graphics/remote/apis.js';
import { playedOpengl } from '../../modules/core/src/layers/graphics/remote/opengl.js';
import { createOpenglRoot } from '../../modules/core/src/layers/graphics/opengl/root.js';
import { GL_COMMANDS, RING_KEPT } from '../../modules/core/src/layers/graphics/opengl/commands.js';
import { createGpuRenderer } from '../../modules/core/src/layers/graphics/opengl/gpu.js';
import { createFakeDevice } from '../../modules/core/src/layers/graphics/webgpu/internal/fake-device.fixture.js';

/** @type {Record<string, (services: any) => any>} */
const PLAY = { opengl: services=>playedOpengl(createOpenglRoot,
    { ...services, createRenderer: createGpuRenderer }) };
/** The renderer measured is the one in JavaScript: what is hooked into below is its own. */
const engine = { createWriteStamps, ...ring, createReader, createFakeDevice,
    /** @param {any} scope @param {any} deps */
    serveGraphics(scope, deps){
        const handlers = /** @type {any} */ ({});
        return serveGraphics(scope, { ...deps, handlers,
            rustParts: { ...RUST_APIS, opengl: async()=>({ PLAY }) } });
    } };
const names = new Map(Object.keys(GL_COMMANDS.COMMANDS).map(name=>
    [GL_COMMANDS.commandSlot(name), name]));

/**
 * A kept draw has its original length in the header, but the indices aren't on the wire.
 * @param {any} pieces @param {(name: string)=>void} add
 * @param {(name: string, view: DataView, at: number, length: number)=>void} [observe]
 */
export function countRing(pieces, add, observe){
    const { records, base, cuts, cutsAt, marks, marksAt, count } = pieces;
    const words = new DataView(records.buffer, records.byteOffset, records.byteLength);
    for (let piece = 0; piece < count; piece++)
    {
        const first = cutsAt + piece * 2;
        const end = base + cuts[first + 1];
        for (let at = base + cuts[first]; at < end;)
        {
            const slot = words.getUint32(at, true);
            const name = names.get(slot);
            const length = marks[marksAt + piece] === RING_KEPT ? end - at
                : words.getUint32(at + 4, true);
            if (!name || length < 8 || length % 4 || at + length > end)
            {
                throw new Error(`unrecognised GL record: slot ${slot}, length ${length}`);
            }
            add(name);
            observe?.(name, words, at, length);
            at += length;
        }
    }
}

/**
 * Inspect the wire only on a verification run. Time synchronous renderer entry points
 * separately from the remaining worker cost on a split run. Never patch a product file.
 * @param {AsyncIterable<Uint8Array>} chunks
 * @param {{ mode: string, settle: (turns?: number)=>Promise<void>,
 *     observe?: Parameters<typeof countRing>[2],
 *     begin?: ()=>Promise<void>, end?: ()=>Promise<void> }} options
 */
export async function playGL(chunks, { mode, settle, begin, end, observe }){
    const check = mode === 'verify';
    const original = PLAY.opengl;
    let active = false;
    let renderMs = 0;
    /** @type {Record<string,number>} */
    const calls = {};
    /** @param {string} name */
    const add = name=>{
        calls[name] = (calls[name] ?? 0) + 1;
    };
    if (check)
    {
        PLAY.opengl = services=>{
            const played = original(services);
            const play = played.play;
            played.play = (/** @type {any} */ call)=>{
                if (active && call.op === OP.CALL)
                {
                    if (call.m === 'commands')
                    {
                        countRing(call.a[0], add, observe);
                    }
                    else if (/^gl[A-Z]/.test(call.m))
                    {
                        add(call.m);
                    }
                }
                return play(call);
            };
            return played;
        };
    }
    else if (mode === 'split')
    {
        PLAY.opengl = services=>playedOpengl(createOpenglRoot, { ...services,
            createRenderer: (/** @type {any} */ options)=>{
                const gpu = /** @type {any} */ (createGpuRenderer(options));
                const timed = ['draw', 'drawImmediate', 'drawArrays', 'present', 'clear', 'blit'];
                for (const name of timed)
                {
                    const work = gpu[name];
                    gpu[name] = (/** @type {any[]} */ ...args)=>{
                        const start = performance.now();
                        const out = work.apply(gpu, args);
                        if (active)
                        {
                            renderMs += performance.now() - start;
                        }
                        return out;
                    };
                }
                return gpu;
            } });
    }
    try
    {
        const result = await playCapture(engine, capturedBatches(captureRecords(chunks)), {
            strict: true, checked: check, measuredDigest: true, digestOut: check ? 'window' : '',
            settle, begin: async()=>{
                await begin?.();
                active = true;
            }, end, fail: message=>{
                throw new Error(message);
            },
        });
        if (check && (result.missing?.reads !== 0 || !result.digests.length
            || !Object.keys(calls).length))
        {
            throw new Error(`incomplete GL replay: ${JSON.stringify(result.missing)}`);
        }
        const { frames, digests, about } = result;
        const ms = frames.reduce((sum, frame)=>sum + frame.ms, 0);
        const counts = frames.map(({ draws, bindGroups, written, writes, texels })=>
            ({ draws, bindGroups, written, writes, texels }));
        return { commit: about.commit, counts, calls, digests, ms, renderMs,
            uploads: result.uploads };
    }
    finally
    {
        PLAY.opengl = original;
    }
}
