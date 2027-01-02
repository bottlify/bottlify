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

import { wholeView } from '../../../system/buffer-now.js';
import { utf8 } from '../../../system/text.js';
import { putBytes } from '../internal/guest-span.js';
import { KIND, createPlayer } from '../gpu-core/player.mjs';
import { WRITTEN_SPANS, unsentOf, writtenSpans } from '../webgpu/internal/changed.js';

/** What can be made, by `objects.rs`. */
export const OBJECT = Object.freeze({ SHADER: 1, LAYOUT: 2, BLEND: 3, DEPTH: 4, RASTER: 5,
    SAMPLER: 6, BUFFER: 7, BUFFER_VIEW: 10,
    TEXTURE: 11, TEXTURE_VIEW: 12, TEXTURE_TARGET: 13, STAGED: 14, WRITTEN: 15,
    GIVEN: 16 });
/** Of a texture's flags, beside those: another device may open it. */
export const SHARED = 1 << 31;
/** Of a buffer's flags, beside D3D10_BIND_FLAG's: draws may have their counts in it. */
export const HOLDS_COUNTS = 1 << 31;
/** The stages, those past the third in no record, and what one is bound, as `setStage` names them. */
export const STAGE = Object.freeze({ VS: 0, PS: 1, GS: 2, CS: 3, HS: 4, DS: 5 });
export const BINDS = Object.freeze({ SHADER: 0, CONSTANTS: 1, VIEWS: 2, SAMPLERS: 3, WINDOWS: 4 });

/** What the core says: done otherwise than asked, lost, a mistake of its own, which stops it, or
 * what it has no part for. */
export const SAID = Object.freeze({ DIVERGED: 0, LOST: 1, CANNOT: 2, LACKS: 3 });

/** What the core holds, in the order of `held.rs`, and what of its memory is free. */
const HELD = ['programs', 'constants', 'objects', 'commands', 'uniforms', 'read back', 'taken',
    'resting on the GPU', 'free'];

const BLOCKS = 'texture-compression-bc';
/** What the GPU can do, a bit each, as `begin` takes them, before what the device is asked to do.
 * @type {readonly string[]} */
const FEATURES = ['dual-source-blending', 'clip-distances', 'float32-blendable', BLOCKS,
    'depth32float-stencil8', 'texture-formats-tier1', 'rg11b10ufloat-renderable',
    'float32-filterable', 'primitive-index', 'texture-compression-bc-sliced-3d'];
/** @typedef {{ left: number, top: number, front: number, right: number, bottom: number,
 *     back: number }} Box */
/** Whether there is a box, and its words. @param {Box | null} box */
const boxWords = box=>(box ? [1, box.left, box.top, box.front, box.right, box.bottom, box.back]
    : [0, 0, 0, 0, 0, 0, 0]);
const NO_BYTES = new Uint8Array(0);
/** What the streams are counted by: two words a stream, what was written and what there was. */
const STREAMED = 8;

/* `guest`: where what a program maps lies; `floors`: a viewport begins at a whole pixel past the
 * edge, as at feature level 11; `keeps`: what is bound is kept by that alone; `blocks`: compressed
 * ones are kept where the GPU has them; `leaves`: whether a texture let go of is another device's
 * too; `submitting`, `answered`: told before a submit, and after the GPU's answer. */
/**
 * Who a device is drawn for.
 *
 * @typedef {{ say: (detail: string, what: number) => void, show?: (texture: any) => void,
 *     guest?: import('../d3d10/render.js').GuestStorage, unclips?: boolean, floors?: boolean,
 *     keeps?: boolean, blocks?: boolean, leaves?: (texture: any) => any,
 *     submitting?: () => void, answered?: () => void }} Host
 */
/** @param {WebAssembly.Module} module @param {any} device  a GPUDevice @param {Host} host */
export function createDrawing(module, device, { say, show, guest, unclips = false,
    floors = false, keeps = false, blocks = true, submitting, answered: hears,
    leaves = ()=>false })
{
    /** The numbers of other devices' textures, those free again first. @type {number[]} */
    const spare = [];
    let given = 0;
    const player = createPlayer(device, show, (texture, number)=>{
        const shared = Boolean(leaves(texture));
        shared && number >>> 31 && spare.push(number & 0x7fffffff);
        return shared;
    });
    const table = { ...player.table, run(/** @type {number} */ at, /** @type {number} */ count){
        submitting?.();
        player.table.run(at, count);
    } };
    let closed = false;
    /** The watch over each place a mapped buffer's bytes lie. @type {Map<number, any>} */
    const watched = new Map();
    /** What the program wrote at a place, into `WRITTEN_SPANS`: how many numbers. All of it with no
     * watch. @param {number} place @param {number} length */
    const spansOf = (place, length)=>{
        const tracked = watched.get(place);
        if (tracked)
        {
            return writtenSpans(tracked, 0, length);
        }
        WRITTEN_SPANS[0] = 0;
        WRITTEN_SPANS[1] = length;
        return 2;
    };
    /** The spans the last look found. */
    let found = 0;
    /** @type {any} */
    let core = null;
    const bytesIn = wholeView(Uint8Array, ()=>core.memory);
    const wordsIn = wholeView(Int32Array, ()=>core.memory);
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
    /** What the core is given by a call, which it takes a piece at a time.
     * @type {import('../internal/guest-span.js').ByteSource} */
    let lent = NO_BYTES;
    /** What is to be put into the program's memory once the call being made is over: what a device
     * played elsewhere writes within one goes nowhere.
     * @type {{ place: number, bytes: Uint8Array }[]} */
    const stores = [];
    const stored = ()=>{
        stores.splice(0).forEach(({ place, bytes })=>memoryOf().setBytes(place, bytes));
        wake();
    };
    const wake = ()=>{
        const all = waiting;
        waiting = [];
        all.forEach(tell=>tell());
    };
    core = new WebAssembly.Instance(module, { gpu: table, host: {
        /** @param {number} what @param {number} at @param {number} bytes */
        say(what, at, bytes){
            const detail = utf8.decode(new Uint8Array(core.memory.buffer, at >>> 0, bytes));
            if (what === SAID.CANNOT)
            {
                throw new Error(`the Direct3D 10 core: ${detail}`);
            }
            say(detail, what);
        },
        /** @param {number} from @param {number} into @param {number} bytes */
        given_read: (from, into, bytes)=>putBytes(bytesIn(), into >>> 0, lent, from, bytes),
        /** @param {number} place @param {number} bytes @param {number} first
         * @param {number} spans @param {number} most @param {number} grain */
        guest_writes(place, bytes, first, spans, most, grain){
            found = first ? found : spansOf(place, bytes) / 2;
            const room = spans >>> 2, words = wordsIn((room + most * 2) * 4);
            const told = Math.min(found - first, most);
            for (let span = 0; span < told; span++)
            {
                const at = (first + span) * 2;
                const from = Math.floor(WRITTEN_SPANS[at] / grain) * grain;
                const to = Math.min(Math.ceil(WRITTEN_SPANS[at + 1] / grain) * grain, bytes);
                words[room + span * 2] = from;
                words[room + span * 2 + 1] = to;
            }
            return told;
        },
        /** @param {number} place @param {number} into @param {number} bytes */
        guest_read(place, into, bytes){
            const at = into >>> 0, held = bytesIn(at + bytes);
            memoryOf().snapshot(place, bytes, held, at);
            for (let k = 0, one; (one = stores[k]) !== undefined; k++)
            {
                const from = Math.max(one.place, place);
                const to = Math.min(one.place + one.bytes.length, place + bytes);
                from < to && held.set(one.bytes.subarray(from - one.place, to - one.place),
                    at + from - place);
            }
        },
        /** @param {number} place @param {number} from @param {number} bytes */
        guest_store(place, from, bytes){
            stores.length === 0 && queueMicrotask(stored);
            stores.push({ place,
                bytes: new Uint8Array(core.memory.buffer, from >>> 0, bytes).slice() });
        } } }).exports;
    player.connect({ memory: core.memory, done(kind, number, whether, why){
        if (closed)
        {
            return;
        }
        // Said here, in the GPU's words; the core leaves out what would be drawn by it.
        if (!whether)
        {
            say(`${kind === KIND.PIPELINE ? 'a draw was skipped'
                : 'what the GPU was to send back is lost'}: ${why}`, SAID.LOST);
        }
        core.done(kind, number, whether);
        hears?.();
        wake();
    } });
    core.begin([...FEATURES.map(name=>device.features.has(name) && (blocks || name !== BLOCKS)),
        unclips, floors, keeps].reduce((bits, can, at)=>bits | Number(can) << at, 0),
    device.limits.maxSampledTexturesPerShaderStage ?? 16, device.limits.maxTextureDimension2D,
    device.limits.maxTextureDimension3D, device.limits.maxTextureArrayLayers);

    /** Bytes where the core is to read them, and those words of it.
     * @param {import('../internal/guest-span.js').ByteSource} bytes @param {number} [from]
     * @param {number} [length] @param {number} [more]  words there is to be room for after them */
    const put = (bytes, from = 0, length = bytes.length, more = 0)=>{
        const at = core.room(Math.ceil(length / 4) + more) >>> 0;
        putBytes(bytesIn(at + length + more * 4), at, bytes, from, length);
        return new Uint32Array(core.memory.buffer, at, (length >>> 2) + more);
    };
    /** Words where the core is to read them: room first, which may grow the memory.
     * @param {number[]} words */
    const listed = (words, at = core.room(words.length) >>> 2)=>wordsIn().set(words, at);
    /** A description where the core is to read it, and how many words it is.
     * @param {(number | Uint8Array)[]} parts */
    const described = parts=>{
        const words = parts.reduce((/** @type {number} */ size, part)=>size
            + (typeof part === 'number' ? 1 : 1 + Math.ceil(part.length / 4)), 0);
        let place = core.room(words) >>> 2;
        const room = wordsIn();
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
        return words;
    };
    /** @param {number} words */
    const play = words=>{
        if (!core.play(words))
        {
            throw new Error('a command ring held a record its routines could not have written');
        }
    };
    /** Once the GPU has answered what there is to wait for. @param {() => boolean} waits */
    const until = async waits=>{
        while (waits())
        {
            await answered();
        }
    };
    /** @param {number} number */
    const lands = number=>core.lands(number, stores.length > 0);
    return {
        /**
         * An object by the program's number, of its description: words, and a text or a program
         * as its bytes.
         *
         * @param {number} kind  of `OBJECT` @param {number} number
         * @param {...(number | Uint8Array)} parts
         */
        make(kind, number, ...parts){
            if (!core.make(kind, number, described(parts)))
            {
                // cold: it stops here.
                const name = Object.entries(OBJECT).find(([, one])=>one === kind)?.[0];
                throw new Error(`object ${number}, a ${name}, is of nothing the core has: [${
                    parts.map(part=>(typeof part === 'number' ? part
                        : `${part.length} bytes`)).join()}]`);
            }
        },
        /** The bytes of the core's memory, which grows and never shrinks. */
        memory: ()=>core.memory.buffer.byteLength,
        /** All of it, and by kind; and the GPU's buffers that rest. */
        held: ()=>Object.fromEntries([['memory', core.memory.buffer.byteLength],
            ...HELD.map((kind, at)=>[kind, core.held(at)])]),
        name: ()=>core.name(),
        /** @param {number} next */
        exchange: next=>core.exchange(next),
        /** @param {number} kept */
        forget: kept=>core.forget(kept),
        /** @param {number} number */
        letGo: number=>core.let_go(number),
        /** One let go of that is there yet is the program's again. @param {number} number */
        takeBack: number=>core.take_back(number),
        /** A place in the program's memory where a buffer it maps lies from now on, zeros as yet.
         * @param {number} place @param {number} length */
        watch(place, length){
            const watch = guest?.watchWrites?.(place, length);
            watch && watched.set(place, { watch, dirty: unsentOf(watch, place, length) });
        },
        /** @param {number} place */
        watches: place=>watched.has(place),
        /** @param {number} place */
        unwatch: place=>watched.delete(place),
        /** @param {number} number @param {number} offset
         * @param {import('../internal/guest-span.js').ByteSource} bytes @param {number} [length] */
        update(number, offset, bytes, length = bytes.length){
            lent = bytes;
            core.update(number, offset, length);
            lent = NO_BYTES;
        },
        /**
         * Bytes into a subresource of a texture, or a box of it, `row` of them from a row to the
         * next and `slice` from a slice.
         *
         * @param {number} number @param {number} subresource
         * @param {Box | null} box
         * @param {import('../internal/guest-span.js').ByteSource} bytes @param {number} row
         * @param {number} slice @param {number} [length]
         */
        updateTexture(number, subresource, box, bytes, row, slice, length = bytes.length){
            const at = core.room(9) >>> 2;
            wordsIn().set([...boxWords(box), row, slice], at);
            lent = bytes;
            core.update_texture(number, subresource, length);
            lent = NO_BYTES;
        },
        /** A subresource of a texture the program maps, as its unmap leaves it at a place.
         * @param {number} number @param {number} subresource @param {number} place */
        unmapTexture: (number, subresource, place)=>
            core.unmap_texture(number, subresource, place),
        /** The bytes on their way into a resource the program maps are there: what a map waits for,
         * if for anything. @param {number} number */
        landed: number=>(lands(number) ? until(()=>lands(number)) : null),
        /** A part of a subresource into another. @param {number} to @param {number} into
         * @param {readonly number[]} at @param {number} from @param {number} of
         * @param {Box | null} box */
        copy(to, into, at, from, of, box){
            const room = core.room(10) >>> 2;
            wordsIn().set([...at, ...boxWords(box)], room);
            core.copy(to, into, from, of);
        },
        /** @param {number} to @param {number} from */
        copyAll: (to, from)=>core.copy_all(to, from),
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
        /** What a geometry shader streams out, words and names.
         * @param {number} number @param {...(number | Uint8Array)} parts */
        streamsOut(number, ...parts){
            if (!core.stream_out(number, described(parts)))
            {
                throw new Error(`shader ${number} streams out by no declaration`);
            }
        },
        /** The buffers vertices are streamed into, and where in each: -1 after what it has.
         * @param {readonly number[]} buffers @param {readonly number[]} offsets */
        streamTo(buffers, offsets){
            listed([...buffers, ...offsets]);
            core.stream_to(buffers.length);
        },
        /** What a stage that no record names is bound from a slot on, by the kind.
         * @param {number} stage  of `STAGE` @param {number} what  of `BINDS`
         * @param {number} start @param {readonly number[]} objects */
        setStage(stage, what, start, objects){
            listed([start, objects.length, ...objects]);
            core.set_stage(stage, what, objects.length);
        },
        /** What a stage, 1 the pixels' and 3 the compute one, writes through from a slot on, and
         * the count each append view goes on from, ~0 its own. @param {number} stage
         * @param {number} start @param {readonly number[]} views
         * @param {readonly number[]} counts */
        setWritten(stage, start, views, counts){
            listed([...views, ...counts]);
            core.set_written(stage, start, views.length);
        },
        /** @param {number} x @param {number} y @param {number} z */
        dispatch: (x, y, z)=>core.dispatch(x, y, z),
        /** @param {number} buffer @param {number} offset */
        dispatchIndirect: (buffer, offset)=>core.dispatch_indirect(buffer, offset),
        /** @param {boolean} indexed @param {number} buffer @param {number} offset */
        drawIndirect: (indexed, buffer, offset)=>core.draw_indirect(indexed, buffer, offset),
        /** All a view written through reaches, to four values. @param {number} view
         * @param {ArrayLike<number>} values @param {boolean} float */
        clearWritten(view, values, float){
            const at = core.room(4) >>> 2;
            new (float ? Float32Array : Uint32Array)(core.memory.buffer).set(values, at);
            core.clear_written(view, float);
        },
        /** An append view's count into a buffer. @param {number} to @param {number} offset
         * @param {number} view */
        copyCount: (to, offset, view)=>core.copy_count(to, offset, view),
        drawAuto: ()=>core.draw_auto(),
        /** What the streams have counted until here, asked for under a number. @param {number} of */
        countStreams: of=>core.stream_counts(of),
        /** Those words, null while they are on their way, and NaN where they are lost.
         * @param {number} of @returns {number[] | null} */
        streamed(of){
            const words = Array.from({ length: STREAMED }, (_, at)=>core.stream_count(of, at));
            if (words[0] === -1)
            {
                return null;
            }
            core.forget_streams(of);
            return words.map(word=>(word < 0 ? NaN : word));
        },
        /** Records of the command ring, the objects in them by number. @param {Uint32Array} records */
        play(records){
            put(new Uint8Array(records.buffer, records.byteOffset, records.byteLength));
            play(records.length);
        },
        /** Records of a program's own ring.
         * @param {import('../internal/guest-span.js').ByteSource} records @param {number} from
         * @param {number} to @param {readonly any[]} objects  those they name, in order
         * @param {(object: any) => number} numberOf
         * @returns {number}  how many calls they are */
        ring(records, from, to, objects, numberOf){
            const words = to - from >>> 2, room = put(records, from, words * 4, objects.length);
            for (let k = 0; k < objects.length; k++)
            {
                room[words + k] = numberOf(objects[k]);
            }
            const calls = core.name_objects(words, objects.length);
            play(words);
            return calls;
        },
        /** The calls of a slot of the ring so far. @type {(slot: number) => number} */
        callsOf: core.calls_of,
        /** A buffer as its unmap leaves it at a place, or of zero where it was last.
         * @param {number} number @param {number} place @param {number} how */
        unmap: (number, place, how)=>core.unmap(number, place, how),
        /**
         * The frame is whole: what is called from here on is of the next. Until all that are have
         * gone, which a pipeline still being made delays.
         *
         * @returns {Promise<void> | undefined}
         */
        finish: ()=>(core.finish() ? until(()=>core.waits()) : undefined),
        /** The same, and `show` is given the texture a back buffer is seen as. @param {number} number */
        /** The number of the frame being made, and of the last that has gone. */
        frame: ()=>core.frame(),
        frameGone: ()=>core.frame_gone(),
        /** Once every frame has gone. */
        gone: ()=>until(()=>core.waits()),
        /** What the GPU has of it all is let go of, and nothing that comes is heard any more. */
        close(){
            closed = true;
            player.close();
        },
        /** A texture as the GPU has it, for another device to take. @param {number} number */
        share: number=>player.named(core.texture_of(number)),
        /** The number of one another device made, as `OBJECT.GIVEN` takes it. @param {any} texture */
        take: texture=>player.adopt(spare.pop() ?? ++given, texture),
        present: (/** @type {number} */ number)=>(core.present(number) ? until(()=>core.waits()) : undefined),
    };
}
