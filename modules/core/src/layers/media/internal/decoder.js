/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { ByteRange } from '../../../system/byte-range.js';
import { writeRange } from '../../../system/port.js';
import { utf8 } from '../../../system/text.js';

/**
 * @typedef {(chunk: Uint8Array, at: number, size: number) => void} PutPiece
 * @typedef {(put: PutPiece) => Promise<number | null>} ReadContainer
 * @typedef {{ block: number, byteLength: number }} Container
 * @typedef {Set<{ close: () => void }>} Clips
 */

/**
 * Each piece is borrowed, at an offset within the file. A cache miss can
 * replay a prefix. Never expose a gap or let a retry change the file size.
 * @param {ReadContainer} read
 * @param {(size: number) => Uint8Array} destination  renewed after every wait
 */
async function fillContainer(read, destination){
    let filled = 0;
    let length = 0;
    const count = await read((bytes, at, size)=>{
        const end = at + bytes.length;
        if (!Number.isSafeInteger(size) || size <= 0 || size > 0x7fffffff
            || (length && size !== length) || !Number.isSafeInteger(at)
            || at < 0 || at > filled || end > size)
        {
            throw new RangeError('media: invalid container range');
        }
        length = size;
        if (end > filled)
        {
            writeRange(destination(size), at, bytes);
            filled = end;
        }
    });
    if (!length || count !== filled || filled !== length)
    {
        throw new Error('media: incomplete container');
    }
}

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

/** Which of a container's streams a clip keeps (media_open_streams in decoder.c). */
const Keep = { VIDEO: 1, AUDIO: 2 };
/** media_open's refusal of a file with no stream of the kind asked for. */
const NO_STREAM = -5;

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
 * @property {(data: number, size: number) => number} media_open
 * @property {(data: number, size: number, keep: number) => number} media_open_streams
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
 * It reaches the browser through nothing at all: the container comes from
 * memory, there is no clock, no argv and no filesystem behind it. But a curated
 * FFmpeg still *references* a handful of host entry points it never calls, and
 * which ones they are changes whenever the codec set does. Answering the whole
 * namespace with a function that returns zero keeps a rebuild from turning into
 * a link error here, and leaves the ones that need real behaviour explicit.
 *
 * @param {() => WebAssembly.Memory} memory
 * @returns {WebAssembly.Imports}
 */
function hostImports(memory){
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
    return decoderOver(await WebAssembly.compile(wasmBytes));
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
        return decoderOver(await WebAssembly.compileStreaming(response));
    }
    const bytes = await response.arrayBuffer();
    signal.throwIfAborted();
    return createDecoder(bytes);
}

/**
 * The decoder over one compiled module. Linear memory only grows, and a film is
 * read into it whole: with no clip open the instance is let go of, and the next
 * film makes a new one. A closed clip a program still holds reaches the memory
 * through `wasm` alone, so it keeps nothing alive.
 *
 * @param {WebAssembly.Module} module
 */
function decoderOver(module){
    /** @type {DecoderExports} */
    let wasm;
    let infoBuffer = 0;
    let live = false;

    const counters = { opened: 0, frames: 0, audioBytes: 0 };
    /** @type {Set<{ close: () => void }>} */
    const open = new Set();
    /** Opens under way, which hold the instance as an open clip does. */
    let opening = 0;
    const enter = ()=>{
        if (!live)
        {
            const instance = new WebAssembly.Instance(module, hostImports(()=>wasm.memory));
            wasm = /** @type {DecoderExports} */ (/** @type {unknown} */ (instance.exports));
            infoBuffer = wasm.media_alloc(INFO_FIELDS * 4);
            if (!infoBuffer)
            {
                throw new Error('media: the decoder would not give up its first allocation');
            }
            live = true;
        }
        opening++;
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

    /** @param {number} size */
    const allocate = size=>{
        if (!Number.isSafeInteger(size) || size <= 0 || size > 0x7fffffff)
        {
            throw new RangeError('media: invalid container size');
        }
        const block = wasm.media_alloc(size);
        if (!block)
        {
            throw new Error(`media: no room for ${size} bytes in the decoder`);
        }
        return block;
    };

    /**
     * One of a file's two readings: its picture or its sound, the other kind
     * discarded by the demuxer. Null when the file has none of that kind.
     *
     * @param {Uint8Array | Container} bytes @param {number} keep  a `Keep`
     * @returns {any}
     */
    const openKept = (bytes, keep)=>{
        const size = bytes.byteLength;
        let block;
        if ('block' in bytes && keep === Keep.AUDIO)
        {
            // The final reader takes the block the volume filled.
            block = bytes.block;
            bytes.block = 0;
        }
        else
        {
            block = allocate(size);
            try
            {
                // Allocation can grow memory. Only take views after it returned.
                const source = 'block' in bytes ? view(bytes.block, size) : bytes;
                writeRange(view(block, size), 0, source);
            }
            catch (e){
                wasm.media_free(block);
                throw e;
            }
        }
        // The decoder owns the block from here, whether or not it succeeds.
        const id = wasm.media_open_streams(block, size, keep);
        if (id === NO_STREAM)
        {
            return null;
        }
        if (id < 0)
        {
            throw new Error(`media: ${Failure.get(id) ?? `unknown failure ${id}`}`);
        }

        let info;
        try
        {
            info = infoOf(id);
        }
        catch (e){
            wasm.media_close(id);
            throw e;
        }
        let closed = false;
        /** @param {string} what */
        const alive = what=>{
            if (closed)
            {
                throw new Error(`media: ${what} on a closed clip`);
            }
        };

        const clip = {
            ...info,

            /**
             * Advances the clip by one video frame, or until the audio it
             * is holding has to be taken away from it.
             *
             * @returns {"frame" | "audio" | "end"}
             */
            decode(){
                alive('decode');
                const status = wasm.media_decode(id);
                if (status < 0)
                {
                    throw new Error(`media: decode failed (${status})`);
                }
                if (status === 0)
                {
                    counters.frames++;
                    // A stream that only settles its size once a frame
                    // exists is the reason this is read back rather than
                    // trusted from the header.
                    const now = infoOf(id);
                    clip.width = now.width;
                    clip.height = now.height;
                }
                return Status[status];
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
                wasm.media_close(id);
                rest();
            },
        };
        open.add(clip);
        return clip;
    };

    const decoder = {
        /**
         * Fill a decoder allocation as the volume lends each piece. A miss may
         * replay a prefix. Never give an unfilled range to a reader or keep a
         * view across a wait, when another clip can grow the decoder memory.
         * @param {ReadContainer} read @param {Clips} [owner]
         * @returns {Promise<any>}
         */
        async openFrom(read, owner){
            const source = { block: 0, byteLength: 0 };
            enter();
            try
            {
                await fillContainer(read, size=>{
                    source.block ||= allocate(size);
                    source.byteLength = size;
                    return view(source.block, size);
                });
                return decoder.open(source, owner);
            }
            finally
            {
                if (source.block)
                {
                    wasm.media_free(source.block);
                }
                leave();
            }
        },

        /**
         * Opens a container held in memory, read twice over: once for its
         * picture and once for its sound, each with the other discarded.
         *
         * A file lays its sound out wherever its muxer chose, and an MPEG
         * intro was measured with it up to 5 s behind the picture it belongs
         * to. Read once, in the file's order, the sound could only be reached
         * by decoding the picture that far ahead; read on its own it is taken
         * as far ahead as the device needs (`decodeAudio`) while the picture is
         * decoded only as it is due.
         *
         * ponytail: the file is copied into the decoder once per reading, a
         * second copy while a film plays; one shared block needs the C side
         * to stop owning what it is given.
         *
         * @param {Uint8Array | Container} bytes The whole file.
         * @param {Clips} [owner]
         * @returns {any} the clip
         */
        open(bytes, owner){
            let picture = null;
            let sound = null;
            enter();
            try
            {
                picture = openKept(bytes, Keep.VIDEO);
                sound = openKept(bytes, Keep.AUDIO);
            }
            catch (e){
                picture?.close();
                throw e;
            }
            finally
            {
                leave();
            }
            if (!picture && !sound)
            {
                throw new Error(`media: ${Failure.get(NO_STREAM)}`);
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
                 * @returns {"frame" | "end"}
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
                    return status === 'frame' ? 'frame' : 'end';
                },
                /**
                 * Advances the sound alone, by as much as the decoder holds:
                 * take it with `readAudio`.
                 * @returns {"audio" | "end"}
                 */
                decodeAudio(){
                    alive('decodeAudio');
                    return sound && sound.decode() === 'audio' ? 'audio' : 'end';
                },
                frame: ()=>picture?.frame() ?? null,
                audioPending: ()=>sound?.audioPending() ?? 0,
                /** @param {(samples: Int16Array) => void} [consume] */
                readAudio: consume=>sound?.readAudio(consume) ?? null,
                close(){
                    closed = true;
                    owner?.delete(clip);
                    picture?.close();
                    sound?.close();
                },
            };
            return clip;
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
 * An older decoder may have only open(bytes) and may borrow its argument
 * for the whole clip. Lend it a run range until close, including when a
 * pending open outlives its process. Never give it a private host buffer.
 * @param {any} instance @param {ReadContainer} read @param {Clips} owner
 * @param {() => void} check @param {import('../../../system/byte-range.js').ByteRun} [run]
 */
async function openLegacy(instance, read, owner, check, run){
    const source = new ByteRange(run);
    try
    {
        await fillContainer(read, size=>{
            source.reserveInRun(size);
            return source.bytes;
        });
        check();
        const clip = await instance.open(source.bytes);
        let closed = false;
        const lent = Object.create(clip, {
            close: { value(){
                if (!closed)
                {
                    closed = true;
                    owner.delete(lent);
                    try
                    {
                        clip.close();
                    }
                    finally
                    {
                        source.dispose();
                    }
                }
            } },
        });
        return lent;
    }
    catch (e){
        source.dispose();
        throw e;
    }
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
 * @param {import('../../../system/byte-range.js').ByteRun} [run]
 * @returns {any}
 */
export function decoderSession(instance, run = undefined){
    /** @type {Set<{ close: () => void }>} */
    const mine = new Set();
    let generation = 0;
    return {
        /** @param {Uint8Array} bytes @returns {any} */
        open(bytes){
            const clip = instance.open(bytes, mine);
            mine.add(clip);
            return clip;
        },
        /** @param {ReadContainer} read @returns {Promise<any>} */
        async openFrom(read){
            const started = generation;
            const check = ()=>{
                if (started !== generation)
                {
                    throw new Error('media: closed during open');
                }
            };
            /** @type {ReadContainer} */
            const receive = async put=>{
                const count = await read((bytes, at, size)=>{
                    check();
                    put(bytes, at, size);
                });
                check();
                return count;
            };
            const clip = instance.openFrom ? await instance.openFrom(receive, mine)
                : await openLegacy(instance, receive, mine, check, run);
            if (started !== generation)
            {
                clip.close();
                throw new Error('media: closed during open');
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
