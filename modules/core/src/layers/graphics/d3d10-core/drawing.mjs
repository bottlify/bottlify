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
import { KIND, createPlayer } from '../gpu-core/player.mjs';
import { WRITTEN_SPANS, pageMarksOf, writtenSpans } from '../webgpu/internal/changed.js';

/** What can be made, by `objects.rs`. */
export const OBJECT = Object.freeze({ SHADER: 1, LAYOUT: 2, BLEND: 3, DEPTH: 4, RASTER: 5,
    SAMPLER: 6, BUFFER: 7, BUFFER_VIEW: 10,
    TEXTURE: 11, TEXTURE_VIEW: 12, TEXTURE_TARGET: 13, STAGED: 14 });

/** What the core says of a draw: otherwise than asked, lost, or that it cannot and stops. */
export const SAID = Object.freeze({ DIVERGED: 0, LOST: 1, CANNOT: 2 });

/** What the GPU can do, a bit each, as `begin` takes them. @type {readonly string[]} */
const FEATURES = ['dual-source-blending', 'clip-distances', 'float32-blendable',
    'texture-compression-bc', 'depth32float-stencil8', 'texture-formats-tier1',
    'rg11b10ufloat-renderable', 'float32-filterable'];
const UNCLIPS = 8, FLOORS = 9;
/** @typedef {{ left: number, top: number, front: number, right: number, bottom: number,
 *     back: number }} Box */
/** Whether there is a box, and its words. @param {Box | null} box */
const boxWords = box=>(box ? [1, box.left, box.top, box.front, box.right, box.bottom, box.back]
    : [0]);
/** The words ahead of a texture's bytes. */
const WHERE = 9;

/**
 * @param {WebAssembly.Module} module @param {any} device  a GPUDevice
 * @param {{ say: (detail: string, what: number) => void, show?: (texture: any) => void,
 *     guest?: import('../d3d10/render.js').GuestStorage, unclips?: boolean,
 *     floors?: boolean }} host  `guest`: where the buffers a program maps lie; `unclips`: the
 *     device has depth-clip-control;
 *     `floors`: a viewport begins at a whole pixel past the edge, as at feature level 11
 */
export function createDrawing(module, device, { say, show, guest, unclips = false,
    floors = false })
{
    const player = createPlayer(device, show);
    /** The watch over each place a mapped buffer's bytes lie. @type {Map<number, any>} */
    const watched = new Map();
    /** What the program wrote at a place, into `WRITTEN_SPANS`: how many numbers. All of it with no
     * watch. @param {number} place @param {number} length */
    const spansOf = (place, length)=>{
        const tracked = watched.get(place);
        if (tracked)
        {
            return writtenSpans(tracked, length, 0, length);
        }
        WRITTEN_SPANS[0] = 0;
        WRITTEN_SPANS[1] = length;
        return 2;
    };
    /** @type {any} */
    let core = null;
    /** Who waits for what the GPU answers next. @type {((value?: any) => void)[]} */
    let waiting = [];
    const answered = ()=>new Promise(tell=>waiting.push(tell));
    const memoryOf = ()=>{
        if (!guest)
        {
            throw new Error('a resource is mapped in no memory');
        }
        return guest.memory;
    };
    core = new WebAssembly.Instance(module, { gpu: player.table, host: {
        /** @param {number} what @param {number} at @param {number} bytes */
        say(what, at, bytes){
            const detail = utf8.decode(new Uint8Array(core.memory.buffer, at >>> 0, bytes));
            if (what === SAID.CANNOT)
            {
                throw new Error(`the Direct3D 10 core cannot draw this yet: ${detail}`);
            }
            say(detail, what);
        },
        /** @param {number} at @param {number} bytes @param {number} into @param {number} spans
         * @param {number} most @param {number} grain */
        guest_writes(at, bytes, into, spans, most, grain){
            const memory = memoryOf();
            const place = at >>> 0;
            const count = spansOf(place, bytes);
            const words = new Uint32Array(core.memory.buffer, spans >>> 0, most * 2);
            const held = new Uint8Array(core.memory.buffer, into >>> 0, bytes);
            const told = Math.min(count / 2, most);
            for (let span = 0; span < told; span++)
            {
                const last = span === told - 1 ? count - 1 : span * 2 + 1;
                const from = Math.floor(WRITTEN_SPANS[span * 2] / grain) * grain;
                const to = Math.min(Math.ceil(WRITTEN_SPANS[last] / grain) * grain, bytes);
                memory.snapshot(place + from, to - from, held, from);
                words[span * 2] = from;
                words[span * 2 + 1] = to;
            }
            return told;
        },
        /** @param {number} place @param {number} into @param {number} bytes */
        guest_read(place, into, bytes){
            memoryOf().snapshot(place >>> 0, bytes,
                new Uint8Array(core.memory.buffer, into >>> 0, bytes));
        },
        /** @param {number} place @param {number} from @param {number} bytes */
        guest_store(place, from, bytes){
            memoryOf().setBytes(place >>> 0, new Uint8Array(core.memory.buffer, from >>> 0, bytes));
        } } }).exports;
    player.connect({ memory: core.memory, done(kind, number, whether, why){
        // Said here, in the GPU's words; the core leaves out what would be drawn by it.
        if (!whether)
        {
            say(`${kind === KIND.PIPELINE ? 'a draw was skipped'
                : 'what the GPU was to send back is lost'}: ${why}`, SAID.LOST);
        }
        core.done(kind, number, whether);
        const all = waiting;
        waiting = [];
        all.forEach(tell=>tell());
    } });
    core.begin(FEATURES.reduce((bits, name, at)=>bits | Number(device.features.has(name)) << at,
        Number(unclips) << UNCLIPS | Number(floors) << FLOORS),
    device.limits.maxSampledTexturesPerShaderStage ?? 16);

    /** Bytes where the core is to read them. @param {Uint8Array} bytes */
    const put = bytes=>{
        const at = core.room(Math.ceil(bytes.length / 4)) >>> 0;
        new Uint8Array(core.memory.buffer, at, bytes.length).set(bytes);
    };
    /** Once the GPU has answered what there is to wait for. @param {() => boolean} waits */
    const until = async waits=>{
        while (waits())
        {
            await answered();
        }
    };
    /** @param {number} number */
    const landed = number=>until(()=>core.lands(number));
    /** A call the core made, or makes once what it reads has landed: nothing is called till then.
     * @param {number} from @param {() => boolean} call @returns {Promise<void> | undefined} */
    const once = (from, call)=>(call() ? undefined : landed(from).then(()=>void call()));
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
        /** A place in the program's memory where a buffer it maps lies from now on, zeros as yet.
         * @param {number} place @param {number} length */
        watch(place, length){
            const watch = guest?.watchWrites?.(place, length);
            watch && watched.set(place, { watch, dirty: pageMarksOf(place, length) });
        },
        /** @param {number} place */
        unwatch: place=>watched.delete(place),
        /** @param {number} number @param {number} offset @param {Uint8Array} bytes */
        update(number, offset, bytes){
            put(bytes);
            core.update(number, offset, bytes.length);
        },
        /**
         * Bytes into a subresource of a texture, or a box of it, `row` of them from a row to the
         * next and `slice` from a slice.
         *
         * @param {number} number @param {number} subresource
         * @param {Box | null} box
         * @param {Uint8Array} bytes @param {number} row @param {number} slice
         */
        updateTexture(number, subresource, box, bytes, row, slice){
            const at = core.room(WHERE + Math.ceil(bytes.length / 4)) >>> 2;
            const room = new Uint32Array(core.memory.buffer);
            room.set(boxWords(box), at);
            room[at + WHERE - 2] = row;
            room[at + WHERE - 1] = slice;
            new Uint8Array(room.buffer, (at + WHERE) * 4, bytes.length).set(bytes);
            core.update_texture(number, subresource, bytes.length);
        },
        /** A subresource of a texture the program maps, as its unmap leaves it at a place.
         * @param {number} number @param {number} subresource @param {number} place */
        unmapTexture: (number, subresource, place)=>
            core.unmap_texture(number, subresource, place),
        /** The bytes on their way into a resource the program maps are there: what a map waits for.
         * @param {number} number */
        landed,
        /** A part of a subresource into another. @param {number} to @param {number} into
         * @param {readonly number[]} at @param {number} from @param {number} of
         * @param {Box | null} box */
        copy(to, into, at, from, of, box){
            return once(from, ()=>{
                const room = core.room(10) >>> 2;
                new Uint32Array(core.memory.buffer).set([...at, ...boxWords(box)], room);
                return core.copy(to, into, from, of);
            });
        },
        /** @param {number} to @param {number} from */
        copyAll: (to, from)=>once(from, ()=>core.copy_all(to, from)),
        /** @param {number} view */
        mips: view=>core.make_levels(view),
        /** @param {number} to @param {number} into @param {number} from @param {number} of
         * @param {number} format */
        resolve: (to, into, from, of, format)=>core.resolve(to, into, from, of, format),
        /** The samples that pass are counted from here on. @param {number} query */
        countFrom: query=>core.count_from(query),
        /** @param {number} query */
        countTo: query=>core.count_to(query),
        /** How many, null while it is on its way, and NaN where that is lost. @param {number} query */
        counted(query){
            const count = core.counted(query);
            return count === -1 ? null : count < 0 ? NaN : count;
        },
        /** @param {number} query */
        forgetCount: query=>core.forget_count(query),
        /** Records of the command ring, the objects in them by number. @param {Uint32Array} records */
        play(records){
            put(new Uint8Array(records.buffer, records.byteOffset, records.byteLength));
            if (!core.play(records.length))
            {
                throw new Error('a command ring held a record its routines could not have written');
            }
        },
        /**
         * The frame is whole. Nothing is played before it has gone, which a pipeline still being
         * made delays.
         *
         * @returns {Promise<void> | undefined}
         */
        finish: ()=>(core.finish() ? until(core.waits) : undefined),
        /** The same, and `show` is given the texture a back buffer is seen as. @param {number} number */
        present: number=>(core.present(number) ? until(core.waits) : undefined),
    };
}
