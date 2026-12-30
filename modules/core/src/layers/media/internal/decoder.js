/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { turning } from '@bottlify/cellar/advanced';
import { utf8 } from '../../../system/text.js';
import { createReading, isMiss, patience } from './film-reading.js';

/**
 * @typedef {import('./film-reading.js').FilmFile} FilmFile
 * @typedef {ReturnType<typeof createReading>} Reading
 * @typedef {Set<{ close: () => void }>} Clips
 */

/**
 * The JavaScript half of the video decoder: the C surface of the wasm module
 * built out of FFmpeg by scripts/video-decoder, wrapped so that nothing above this file handles
 * a raw pointer or an integer status.
 *
 * The module is a standalone wasm binary with no JavaScript glue of its own, so
 * every import it declares has to be answered here.
 */

/** Fields media_info() writes, in the order decoder.c writes them. */
const Info = {
    WIDTH: 0,
    HEIGHT: 1,
    PIXEL_FORMAT: 2,
    CODEC_ID: 3,
    FOURCC: 4,
    FRAME_COUNT: 5,
    FPS_NUM: 6,
    FPS_DEN: 7,
    SAMPLE_RATE: 8,
    CHANNELS: 9,
    HAS_VIDEO: 10,
    HAS_AUDIO: 11,
};
const INFO_FIELDS = 12;

/** Which of a container's streams a clip keeps (media_open in decoder.c). */
const Keep = { VIDEO: 1, AUDIO: 2 };
/** media_open's refusal of a file with no stream of the kind asked for. */
const NO_STREAM = -5;
/** Frames a second that are a millisecond clock, not a film's. */
const CLOCK_RATE = 1000;

/** How long one call decodes again what was shown before (`reopen`). */
const CATCH_UP_MS = 8;

/** What media_decode() answers with, by its status code. */
const Status = /** @type {const} */ (['frame', 'end', 'audio']);

/** Why media_open() refused. Named, because "it did not open" is the question
 * a bring-up spends the most time on. */
const Failure = new Map([
    [-1, 'invalid clip'],
    [-2, 'out of memory'],
    [-3, 'too many clips are open'],
    [-4, 'the container was not recognised'],
    [-5, 'the file carries neither video nor audio'],
    [-6, 'no decoder for this stream'],
    [-7, 'the stream description is unusable'],
    [-8, 'the decoded audio was not taken away'],
]);

/**
 * @typedef {Object} DecoderExports
 * @property {WebAssembly.Memory} memory
 * @property {(bytes: number) => number} media_alloc
 * @property {(block: number) => void} media_free
 * @property {(source: number, size: number, keep: number) => number} media_open
 * @property {(id: number, out: number) => number} media_info
 * @property {(id: number) => number} media_codec_name
 * @property {(id: number) => number} media_decode
 * @property {(id: number) => number} media_frame
 * @property {(id: number) => number} media_audio_pending
 * @property {(id: number, out: number, max: number) => number} media_audio_read
 * @property {(id: number) => void} media_close
 */

/**
 * @typedef {Object} ClipInfo
 * @property {number} width
 * @property {number} height
 * @property {number} fps
 * @property {number} frameCount   Zero when the container does not say.
 * @property {string} codec        The decoder's own short name.
 * @property {string} fourcc       The container's tag, as its four characters.
 * @property {number} pixelFormat  The source format, before conversion to BGRA.
 * @property {number} sampleRate
 * @property {number} channels
 * @property {boolean} hasVideo
 * @property {boolean} hasAudio
 */

/**
 * One import namespace: what it declares, with anything else answered by a
 * function that returns zero.
 *
 * @param {Record<string, Function>} real
 * @returns {any}
 */
function namespace(real){
    return new Proxy(real, {
        get: (target, name)=>target[/** @type {string} */ (name)] ?? (()=>0),
    });
}

/**
 * Everything the module imports.
 *
 * It reaches the browser through nothing but the film's file (`media_read`):
 * there is no clock, no argv and no filesystem behind it. But a curated
 * FFmpeg still *references* a handful of host entry points it never calls, and
 * which ones they are changes whenever the codec set does. Answering the whole
 * namespace with a function that returns zero keeps a rebuild from turning into
 * a link error here, and leaves the ones that need real behaviour explicit.
 *
 * @param {() => WebAssembly.Memory} memory
 * @param {(source: number, offset: number, into: number, count: number) => number} read
 * @returns {WebAssembly.Imports}
 */
function hostImports(memory, read){
    return {
        wasi_snapshot_preview1: namespace({
            // A decoder that decides to exit has nothing left to say through a
            // return code, so it says it by failing the call it was inside.
            proc_exit: (/** @type {number} */ code)=>{
                throw new Error(`media: the decoder aborted (exit ${code})`);
            },
            // What FFmpeg says of a damaged file. Nobody reads it - the failure
            // comes back as a code - but C writes again what was not taken.
            fd_write(/** @type {number} */ _fd, /** @type {number} */ parts,
                /** @type {number} */ count, /** @type {number} */ taken)
            {
                const view = new DataView(memory().buffer);
                let length = 0;
                for (let at = parts; at < parts + count * 8; at += 8)
                {
                    length += view.getUint32(at + 4, true);
                }
                view.setUint32(taken, length, true);
                return 0;
            },
        }),
        env: namespace({
            media_read: read,
            // Linear memory moves when it grows; every view here is taken from
            // the live buffer at the moment of use, so there is nothing to do.
            emscripten_notify_memory_growth: ()=>{},
        }),
    };
}

/**
 * Compiles the decoder.
 *
 * What is returned is the shared half: the compiled module, the codec set, the
 * counters of everything decoded, and linear memory while a clip is open. It
 * can be built once and used by one machine after another -- see
 * `decoderSession`, which is the half that belongs to a single machine.
 *
 * @param {BufferSource} wasmBytes The video-decoder.wasm binary.
 * @returns {Promise<any>}
 */
export async function createDecoder(wasmBytes){
    return decoderOver(await turning(WebAssembly.compile(wasmBytes)));
}

/**
 * Compile while downloading when the server serves WebAssembly. A generic
 * static server can use application/octet-stream. Use the same response there,
 * with no second download or retry of a broken module.
 * @param {string} url @param {AbortSignal} signal
 */
export async function fetchDecoder(url, signal){
    const response = await fetch(url, { signal });
    signal.throwIfAborted();
    if (!response.ok)
    {
        throw new Error(`media: decoder request returned HTTP ${response.status}`);
    }
    if (typeof WebAssembly.compileStreaming === 'function'
        && response.headers.get('content-type')?.toLowerCase() === 'application/wasm')
    {
        return decoderOver(await turning(WebAssembly.compileStreaming(response)));
    }
    const bytes = await response.arrayBuffer();
    signal.throwIfAborted();
    return createDecoder(bytes);
}

/**
 * The decoder over one compiled module. Linear memory only grows: with no clip
 * open the instance is let go of, and the next film makes a new one. A closed
 * clip a program still holds reaches the memory through `wasm` alone, so it
 * keeps nothing alive.
 *
 * @param {WebAssembly.Module} module
 */
function decoderOver(module){
    if (!WebAssembly.Module.imports(module).some(({ name })=>name === 'media_read'))
    {
        throw new Error('media: the decoder binary is of an older build, which reads no file');
    }
    /** @type {DecoderExports} */
    let wasm;
    let infoBuffer = 0;
    let live = false;
    /** The readings open, by the number the decoder names each by. @type {Map<number, Reading>} */
    const readings = new Map();
    let nextReading = 1;

    const counters = { opened: 0, frames: 0, audioBytes: 0, reopened: 0 };
    /** @type {Set<{ close: () => void }>} */
    const open = new Set();
    /** Where the last open that failed on its file did. */
    let missedAt = 0;
    /** Opens under way, which hold the instance as an open clip does. */
    let opening = 0;
    /** The instance on its way, one for every open that waits. @type {Promise<void> | null} */
    let coming = null;
    /**
     * Made without holding the thread: the engine may run on a page's own (`?host=thread`),
     * where a browser refuses to make one of a large module at once.
     */
    const make = async()=>{
        const instance = await turning(WebAssembly.instantiate(module, hostImports(()=>wasm.memory,
            (source, offset, into, count)=>/** @type {Reading} */ (readings.get(source))
                .read(offset, view(into, count)))));
        wasm = /** @type {DecoderExports} */ (/** @type {unknown} */ (instance.exports));
        infoBuffer = wasm.media_alloc(INFO_FIELDS * 4);
        if (!infoBuffer)
        {
            throw new Error('media: the decoder would not give up its first allocation');
        }
        live = true;
    };
    /** Holds the instance until `leave`, whether this is there by then or throws. */
    const enter = async()=>{
        opening++;
        if (!live)
        {
            coming ??= make().finally(()=>{ coming = null; });
            await coming;
        }
    };
    const rest = ()=>{
        if (live && opening === 0 && open.size === 0)
        {
            live = false;
            wasm = /** @type {any} */ (null);
        }
    };
    const leave = ()=>{
        opening--;
        rest();
    };

    /** @param {number} pointer @param {number} length @returns {Uint8Array} */
    const view = (pointer, length)=>new Uint8Array(wasm.memory.buffer, pointer, length);

    /** @param {number} pointer @returns {string} */
    const wasmText = pointer=>{
        if (!pointer)
        {
            return '';
        }
        const memory = new Uint8Array(wasm.memory.buffer);
        let end = pointer;
        while (end < memory.byteLength && memory[end] !== 0)
        {
            end++;
        }
        return utf8.decode(memory.subarray(pointer, end));
    };

    /** @param {number} id @returns {ClipInfo} */
    const infoOf = id=>{
        if (wasm.media_info(id, infoBuffer) < 0)
        {
            throw new Error('media: the clip is closed');
        }
        const fields = new Int32Array(wasm.memory.buffer, infoBuffer, INFO_FIELDS);
        const tag = fields[Info.FOURCC] >>> 0;
        return {
            width: fields[Info.WIDTH],
            height: fields[Info.HEIGHT],
            fps: fields[Info.FPS_DEN] > 0 ? fields[Info.FPS_NUM] / fields[Info.FPS_DEN] : 0,
            frameCount: fields[Info.FRAME_COUNT],
            codec: wasmText(wasm.media_codec_name(id)),
            fourcc: tag === 0 ? '' : String.fromCharCode(
                tag & 0xff, (tag >>> 8) & 0xff, (tag >>> 16) & 0xff, (tag >>> 24) & 0xff),
            pixelFormat: fields[Info.PIXEL_FORMAT],
            sampleRate: fields[Info.SAMPLE_RATE],
            channels: fields[Info.CHANNELS],
            hasVideo: fields[Info.HAS_VIDEO] !== 0,
            hasAudio: fields[Info.HAS_AUDIO] !== 0,
        };
    };

    /**
     * A clip of the decoder's over one reading. What the reading failed on, a
     * miss above all, is thrown in place of what the decoder made of it.
     *
     * @param {number} source @param {number} keep  a `Keep`
     * @returns {number} the clip's id, or null when the file has none of that kind
     */
    const openId = (source, keep)=>{
        const reading = /** @type {Reading} */ (readings.get(source));
        const id = wasm.media_open(source, reading.file.size, keep);
        const error = reading.failure();
        if (error)
        {
            missedAt = reading.failedAt;
            if (id >= 0)
            {
                wasm.media_close(id);
            }
            throw error;
        }
        return id;
    };

    /** Why media_open refused, by its code. @param {number} code */
    const refusal = code=>new Error(`media: ${Failure.get(code) ?? `unknown failure ${code}`}`);

    /**
     * One of a file's two readings: its picture or its sound, the other kind
     * discarded by the demuxer. Null when the file has none of that kind.
     *
     * @param {FilmFile} file @param {number} keep  a `Keep`
     * @returns {any}
     */
    const openKept = (file, keep)=>{
        const source = nextReading++;
        const reading = createReading(file);
        readings.set(source, reading);
        let id = NO_STREAM;
        let info;
        try
        {
            id = openId(source, keep);
            if (id < 0 && id !== NO_STREAM)
            {
                throw refusal(id);
            }
            info = id < 0 ? null : infoOf(id);
        }
        finally
        {
            if (!info)
            {
                readings.delete(source);
                if (id >= 0)
                {
                    wasm.media_close(id);
                }
            }
        }
        if (!info)
        {
            return null;
        }
        let closed = false;
        /** Set while the reading is opened again. */
        let waiting = false;
        /** The file could not be read on: the reading is over, which was said. */
        let over = false;
        /** What was taken of this reading: frames, or bytes of sound. */
        let taken = 0;
        /** How much of that a reading opened again has yet to decode. */
        let behind = 0;
        /** Since the film last went on. @type {ReturnType<typeof patience> | null} */
        let again = null;
        /** @param {string} what */
        const alive = what=>{
            if (closed)
            {
                throw new Error(`media: ${what} on a closed clip`);
            }
        };

        /** Bytes of sound decoded and not wanted again, `most` at most. @param {number} most */
        const dropAudio = most=>{
            const pending = Math.min(most, wasm.media_audio_pending(id));
            const scratch = pending > 0 ? wasm.media_alloc(pending) : 0;
            if (!scratch)
            {
                return 0;
            }
            wasm.media_audio_read(id, scratch, pending);
            wasm.media_free(scratch);
            return pending;
        };

        /** @param {unknown} error */
        const stop = error=>{
            if (!closed && !over)
            {
                over = true;
                file.lost?.(error);
            }
        };

        /**
         * FFmpeg does not go on from a read that failed inside a packet: a
         * reading that met a miss is opened again once its blocks are here, and
         * decoded up to where it was. Fetching ahead (`film-reading.js`) leaves
         * this to a jump nobody could foresee.
         *
         * @param {any} miss @param {number} at  where in the file it was
         */
        const reopen = async(miss, at)=>{
            waiting = true;
            again ??= patience();
            try
            {
                for (let error = miss; error;)
                {
                    again(at);
                    await file.fetch?.(error.blocks);
                    error = null;
                    if (closed)
                    {
                        return;
                    }
                    try
                    {
                        counters.reopened++;
                        behind = taken;
                        wasm.media_close(id);
                        id = NO_STREAM;
                        id = openId(source, keep);
                        // Opened once and no more: the film ends here, as at any failed read.
                        if (id < 0)
                        {
                            throw refusal(id);
                        }
                    }
                    catch (e){
                        if (!isMiss(e))
                        {
                            throw e;
                        }
                        error = e;
                        at = missedAt;
                    }
                }
            }
            catch (e){
                stop(e);
            }
            finally
            {
                waiting = false;
            }
        };

        /**
         * One step of the decoder: 'wait' while bytes are on their way.
         * @returns {'frame' | 'audio' | 'wait' | 'end'}
         */
        const step = ()=>{
            if (over)
            {
                return 'end';
            }
            if (waiting || reading.short())
            {
                return 'wait';
            }
            // Caught up a slice a call: the whole of it would stop the program
            // for a second and more, far into a film.
            const until = behind > 0 ? performance.now() + CATCH_UP_MS : 0;
            let status = wasm.media_decode(id);
            let error = reading.failure();
            while (behind > 0 && !error)
            {
                behind -= keep === Keep.VIDEO ? 1 : dropAudio(behind);
                if (behind <= 0 || status < 0 || Status[status] === 'end'
                    || performance.now() >= until)
                {
                    break;
                }
                status = wasm.media_decode(id);
                error = reading.failure();
            }
            if (isMiss(error) && file.fetch)
            {
                void reopen(error, reading.failedAt);
                return 'wait';
            }
            if (error)
            {
                stop(error);
                return 'end';
            }
            if (status < 0)
            {
                throw new Error(`media: decode failed (${status})`);
            }
            if (until > 0)
            {
                return Status[status] === 'end' ? 'end' : 'wait';
            }
            again = null;
            return Status[status];
        };

        const clip = {
            ...info,

            /**
             * Advances the clip by one video frame, or until the audio it
             * is holding has to be taken away from it.
             */
            decode(){
                alive('decode');
                const status = step();
                if (status === 'frame')
                {
                    counters.frames++;
                    taken++;
                    // A stream that only settles its size once a frame
                    // exists is the reason this is read back rather than
                    // trusted from the header.
                    const now = infoOf(id);
                    clip.width = now.width;
                    clip.height = now.height;
                }
                return status;
            },

            /**
             * The current frame as BGRA, which is the byte order a Windows
             * 32-bit surface is in, so a caller blits rather than converts.
             *
             * A view into the decoder's memory, valid until the next call
             * into it. Copy anything that has to outlive that.
             *
             * @returns {Uint8Array | null}
             */
            frame(){
                alive('frame');
                const pointer = wasm.media_frame(id);
                if (!pointer || clip.width <= 0 || clip.height <= 0)
                {
                    return null;
                }
                return view(pointer, clip.width * clip.height * 4);
            },

            /** Bytes of interleaved 16-bit PCM waiting to be read. */
            audioPending(){
                alive('audioPending');
                return wasm.media_audio_pending(id);
            },

            /**
             * Consume PCM synchronously before releasing the decoder block.
             * The standalone API still returns owned samples to a caller
             * that needs to keep them across further decoder calls.
             * @param {(samples: Int16Array) => void} [consume]
             * @returns {Int16Array | null}
             */
            readAudio(consume){
                alive('readAudio');
                const pending = wasm.media_audio_pending(id);
                if (pending <= 0)
                {
                    return null;
                }
                const scratch = wasm.media_alloc(pending);
                if (!scratch)
                {
                    return null;
                }
                try
                {
                    const count = wasm.media_audio_read(id, scratch, pending);
                    const pcm = new Int16Array(wasm.memory.buffer, scratch, count >> 1);
                    counters.audioBytes += count;
                    taken += count;
                    if (consume)
                    {
                        consume(pcm);
                        return null;
                    }
                    return pcm.slice();
                }
                finally
                {
                    wasm.media_free(scratch);
                }
            },

            close(){
                if (closed)
                {
                    return;
                }
                closed = true;
                open.delete(clip);
                readings.delete(source);
                wasm.media_close(id);
                rest();
            },
        };
        open.add(clip);
        return clip;
    };

    /**
     * A film over the live instance, its file read twice over: once for its picture and
     * once for its sound, each with the other discarded.
     *
     * A file lays its sound out wherever its muxer chose, and an MPEG
     * intro was measured with it up to 5 s behind the picture it belongs
     * to. Read once, in the file's order, the sound could only be reached
     * by decoding the picture that far ahead; read on its own it is taken
     * as far ahead as the device needs (`decodeAudio`) while the picture is
     * decoded only as it is due.
     *
     * @param {FilmFile} file @param {Clips} [owner]
     * @returns {any} the clip
     */
    const openLive = (file, owner)=>{
        if (!Number.isSafeInteger(file.size) || file.size <= 0)
        {
            throw new RangeError('media: invalid container size');
        }
        let picture = null;
        let sound = null;
        try
        {
            picture = openKept(file, Keep.VIDEO);
            sound = openKept(file, Keep.AUDIO);
        }
        catch (e){
            picture?.close();
            throw e;
        }
        if (!picture && !sound)
        {
            throw refusal(NO_STREAM);
        }
        counters.opened++;
        const shape = picture ?? sound;
        let closed = false;
        /** @param {string} what */
        const alive = what=>{
            if (closed)
            {
                throw new Error(`media: ${what} on a closed clip`);
            }
        };
        const clip = {
            ...shape,
            sampleRate: sound?.sampleRate ?? 0,
            channels: sound?.channels ?? 0,
            hasVideo: Boolean(picture),
            hasAudio: Boolean(sound),
            /**
             * Advances the picture by one frame.
             * @returns {"frame" | "wait" | "end"}
             */
            decode(){
                alive('decode');
                if (!picture)
                {
                    return 'end';
                }
                const status = picture.decode();
                clip.width = picture.width;
                clip.height = picture.height;
                return status;
            },
            /**
             * Advances the sound alone, by as much as the decoder holds:
             * take it with `readAudio`.
             * @returns {"audio" | "wait" | "end"}
             */
            decodeAudio(){
                alive('decodeAudio');
                return sound ? sound.decode() : 'end';
            },
            frame: ()=>picture?.frame() ?? null,
            audioPending: ()=>sound?.audioPending() ?? 0,
            /** @param {(samples: Int16Array) => void} [consume] */
            readAudio: consume=>sound?.readAudio(consume) ?? null,
            close(){
                if (closed)
                {
                    return;
                }
                closed = true;
                owner?.delete(clip);
                picture?.close();
                sound?.close();
                file.close();
            },
        };
        return clip;
    };

    /**
     * The rate of a film whose demuxer told its millisecond clock for one, as an ASF's does, and
     * its frames counted by it; left as told where the file's start does not say.
     *
     * @param {any} clip @param {FilmFile} file
     */
    const rateOwn = async(clip, file)=>{
        const { asfRate } = await import('./asf-rate.js');
        try
        {
            const fps = asfRate(file);
            if (fps > 0)
            {
                clip.frameCount = Math.round(clip.frameCount * fps / clip.fps);
                clip.fps = fps;
            }
        }
        catch (e){
            // A block not here yet leaves the film as it opened.
            if (!isMiss(e))
            {
                throw e;
            }
        }
    };

    const decoder = {
        /**
         * Opens a film (`openLive`), its file's missing blocks fetched and
         * the open begun again: nothing of it was shown yet. The file is the
         * decoder's from here, closed with the clip or where none is made.
         *
         * @param {FilmFile} file @param {Clips} [owner]
         * @param {() => void} [check]  throws where nobody waits for the clip any more
         * @returns {Promise<any>}
         */
        async openFile(file, owner, check){
            const again = patience();
            try
            {
                await enter();
                check?.();
                for (;;)
                {
                    try
                    {
                        const clip = openLive(file, owner);
                        if (clip.hasVideo && clip.fps === CLOCK_RATE)
                        {
                            await rateOwn(clip, file);
                        }
                        return clip;
                    }
                    catch (e){
                        if (!isMiss(e) || !file.fetch)
                        {
                            throw e;
                        }
                        again(missedAt);
                        await file.fetch(/** @type {any} */ (e).blocks);
                        check?.();
                    }
                }
            }
            catch (e){
                file.close();
                throw e;
            }
            finally
            {
                leave();
            }
        },

        /** Closes every clip still open. */
        closeAll(){
            for (const clip of [...open])
            {
                clip.close();
            }
        },

        diagnostics(){
            return {
                ...counters,
                clips: open.size,
                heapBytes: live ? wasm.memory.buffer.byteLength : 0,
            };
        },
    };
    return decoder;
}

/**
 * A view of one decoder instance for one owner.
 *
 * A machine is a process, and the decoder is not: the compiled module outlives
 * the machine that first needed it, so the process that replaces it -- or the
 * next game in the same session -- opens clips over the same decoder instead of
 * paying for another compilation. What does belong
 * to the machine is the clips it opened: closing this view closes exactly those
 * and leaves the instance ready for whoever holds it next.
 *
 * The counters and the open-clip count this reports are the instance's, so a
 * reader watching them sees one decoder's life across however many machines
 * used it.
 *
 * @param {any} instance  A decoder built by `createDecoder`.
 * @returns {any}
 */
export function decoderSession(instance){
    /** @type {Set<{ close: () => void }>} */
    const mine = new Set();
    let generation = 0;
    return {
        /** @param {FilmFile} file @returns {Promise<any>} */
        async openFile(file){
            const started = generation;
            const check = ()=>{
                if (started !== generation)
                {
                    throw new Error('media: closed during open');
                }
            };
            const clip = await instance.openFile(file, mine, check);
            if (started !== generation)
            {
                clip.close();
                check();
            }
            mine.add(clip);
            return clip;
        },
        /** Closes the clips this view opened; the instance stays. */
        closeAll(){
            generation++;
            for (const clip of mine)
            {
                clip.close();
            }
            mine.clear();
        },
        diagnostics: ()=>instance.diagnostics(),
        /** The shared instance, for handing to the machine that replaces this one. */
        instance: ()=>instance,
    };
}
