/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Direct3D 10 and 11's ordinary drawing by the core in Rust (`drawing.rs`): a program's
 * descriptions, bytes and records are put where the core reads them, and its calls of the GPU's
 * table are played. Nothing of the program's state is kept here.
 */

import { utf8 } from '../../../system/text.js';
import { createPlayer } from '../gpu-core/player.mjs';

/** What can be made, by `objects.rs`. */
export const OBJECT = Object.freeze({ SHADER: 1, LAYOUT: 2, BLEND: 3, DEPTH: 4, RASTER: 5,
    SAMPLER: 6, BUFFER: 7, VIEW: 8, TARGET: 9 });

/** What the core says of a draw: otherwise than asked, lost, or that it cannot and stops. */
export const SAID = Object.freeze({ DIVERGED: 0, LOST: 1, CANNOT: 2 });

/** What the GPU can do, a bit each, as `begin` takes them. @type {readonly string[]} */
const FEATURES = ['dual-source-blending', 'clip-distances', 'float32-blendable'];
const UNCLIPS = 3, FLOORS = 4;

/**
 * @param {WebAssembly.Module} module @param {any} device  a GPUDevice
 * @param {{ say: (detail: string, what: number) => void, show?: (image: any) => void,
 *     unclips?: boolean, floors?: boolean }} host  `unclips`: the device has depth-clip-control;
 *     `floors`: a viewport begins at a whole pixel past the edge, as at feature level 11
 */
export function createDrawing(module, device, { say, show, unclips = false, floors = false }){
    const player = createPlayer(device, show);
    /** @type {any} */
    let core = null;
    /** What to do once the frame has gone. @type {(() => void) | null} */
    let gone = null;
    core = new WebAssembly.Instance(module, { gpu: player.table, host: {
        /** @param {number} what @param {number} at @param {number} bytes */
        say(what, at, bytes){
            const detail = utf8.decode(new Uint8Array(core.memory.buffer, at >>> 0, bytes));
            if (what === SAID.CANNOT)
            {
                throw new Error(`the Direct3D 10 core cannot draw this yet: ${detail}`);
            }
            say(detail, what);
        } } }).exports;
    player.connect({ memory: core.memory, done(kind, number, whether, why){
        // Said here, in the GPU's words; the core leaves out what would be drawn by it.
        if (!whether)
        {
            say(`a draw was skipped: ${why}`, SAID.LOST);
        }
        core.done(kind, number, whether);
        if (gone && !core.waits())
        {
            gone();
            gone = null;
        }
    } });
    core.begin(FEATURES.reduce((bits, name, at)=>bits | Number(device.features.has(name)) << at,
        Number(unclips) << UNCLIPS | Number(floors) << FLOORS),
    device.limits.maxSampledTexturesPerShaderStage ?? 16);

    /** Bytes where the core is to read them. @param {Uint8Array} bytes */
    const put = bytes=>{
        const at = core.room(Math.ceil(bytes.length / 4)) >>> 0;
        new Uint8Array(core.memory.buffer, at, bytes.length).set(bytes);
    };
    return {
        /**
         * An object by the program's number, of its description: words, and a text or a program
         * as its bytes.
         *
         * @param {number} kind  of `OBJECT` @param {number} number
         * @param {...(number | Uint8Array)} parts
         */
        make(kind, number, ...parts){
            const words = parts.reduce((/** @type {number} */ size, part)=>size
                + (typeof part === 'number' ? 1 : 1 + Math.ceil(part.length / 4)), 0);
            const at = core.room(words) >>> 2;
            const room = new Uint32Array(core.memory.buffer);
            let place = at;
            for (const part of parts)
            {
                if (typeof part === 'number')
                {
                    room[place++] = part;
                    continue;
                }
                room[place++] = part.length;
                new Uint8Array(room.buffer, place * 4, part.length).set(part);
                place += Math.ceil(part.length / 4);
            }
            if (!core.make(kind, number, words))
            {
                throw new Error(`object ${number} of kind ${kind} is of no description`);
            }
        },
        /** The bytes of the core's memory, which grows and never shrinks. */
        memory: ()=>core.memory.buffer.byteLength,
        /** @param {number} number */
        letGo: number=>core.let_go(number),
        /** A view made outside, by a number the core names it by. */
        adopt: player.adopt,
        /** @param {number} number @param {number} offset @param {Uint8Array} bytes */
        update(number, offset, bytes){
            put(bytes);
            core.update(number, offset, bytes.length);
        },
        /** Records of the command ring, the objects in them by number. @param {Uint32Array} records */
        play(records){
            put(new Uint8Array(records.buffer, records.byteOffset, records.byteLength));
            if (!core.play(records.length))
            {
                throw new Error('a command ring held a record its routines could not have written');
            }
        },
        /**
         * The frame is whole, and `image`, one adopted, is to be seen of it; 0 is none. Nothing
         * is played before it has gone, which a pipeline still being made delays.
         *
         * @param {number} image @returns {Promise<void> | undefined}
         */
        finish: image=>(core.finish(image) ? new Promise(done=>{
            gone = done;
        }) : undefined),
    };
}
