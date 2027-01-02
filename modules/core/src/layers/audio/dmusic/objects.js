/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * DirectMusic's objects: the loader, a segment, a play state, an audio path
 * and the performance that drives them.
 *
 * The engine answers the part of DirectMusic a game of this era actually
 * uses: loading a segment and playing its wave tracks. A segment whose music
 * is written as notes -- a MIDI port, a DLS instrument -- is a different
 * machine and is not built here; the methods that would reach it refuse with
 * E_NOTIMPL, which is an answer a program handles by taking another path.
 *
 * The pieces talk to each other through the context below, and to the outside
 * world through what the assembling caller hands in: guest memory, the mixer
 * the music plays through, a way to read a file, and a way to decode it. That
 * division is what makes a segment's parsing, its schedule and the loader's
 * search testable with no guest at all.
 */

import { createComObject } from '../../win32/ole32/objects.js';
import { readToEnd } from '../../win32/common/stream-read.js';
import { pointerWidth } from '../../win32/common/pointers.js';
import { NO_ROOM } from '../../win32/kernel32/vfs.js';
import { GUID_NULL } from '../../../system/guid.js';
import { GuestSpan } from '../../../system/byte-source.js';
import { verifyGuestRange } from '../../../system/port.js';
import { partsOf } from '../../../system/signature.js';
import { WaveStore } from './waves.js';
import { parseSegment, musicToMs, PPQ } from './riff.js';
import { createPlayer, volumeToGain } from './player.js';
import {
    WAVEFORMATEX, writeWaveFormat, IID_IDirectSoundBuffer, IID_IDirectSoundBuffer8,
    IID_IKsPropertySet,
} from '../dsound/seam.js';
import * as ids from './ids.js';

const S_OK = 0;
const PATH_FORMAT = { channels: 2, sampleRate: 44100, blockAlign: 4, bitsPerSample: 16 };
/** InitAudio's and Init's answer where the DirectSound device they make is none. */
const DSERR_NODRIVER = 0x88780078 | 0;
const S_FALSE = 1;
const E_NOTIMPL = 0x80004001 | 0;
const E_POINTER = 0x80004003 | 0;
const E_NOINTERFACE = 0x80004002 | 0;
const E_INVALIDARG = 0x80070057 | 0;
const E_FAIL = 0x80004005 | 0;
const E_OUTOFMEMORY = 0x8007000e | 0;
const CLASS_E_NOAGGREGATION = 0x80040110 | 0;
/** No port of the class a program asked for (dmerror.h). */
const DMUS_E_DRIVER_FAILED = 0x88781101 | 0;

/** IStream's Read and Seek, and the two origins this uses. */
const SLOT_STREAM_READ = 3;
const SLOT_STREAM_SEEK = 5;
const STREAM_SEEK_SET = 0;
const STREAM_SEEK_END = 2;

/**
 * One vtable slot as a table declares it: its signature, and the handler that answers it.
 *
 * @typedef {[string, ((object: any, args: number[]) => any)?]} ComMethodEntry
 */

/**
 * @typedef {Object} DmusicHost
 * @property {import('../../win32/ole32/objects.js').ComRegistry} registry
 * @property {import('../../win32/common/guest.js').Guest} guest  the guest's memory and text
 * @property {(object: any, iid: string) => number} [publishInterface]
 * @property {(pointer: number) => any} [objectAt]  The bridge's pointer lookup.
 * @property {() => any} [output]        The mixer the music plays through.
 * @property {() => boolean} [device]    The sound device made where it is not yet:
 *     false where there is none (DSERR_NODRIVER); absent, there is one.
 * @property {() => number} [now]        The guest's clock, in milliseconds.
 * @property {(bytes: number) => number} [allocate]  Guest memory.
 * @property {(address: number) => void} [free]      Gives it back.
 * @property {(entry: number, args: (number | bigint)[], thread?: any)
 *     => Promise<number>} [callGuest]
 * @property {() => any} [callerThread]
 * @property {<T>(path: string, use: (bytes: Uint8Array) => T)
 *     => T | typeof NO_ROOM | null | Promise<T | typeof NO_ROOM | null>} [withFile]
 *     A contiguous file in place, or pieces gathered in the guest for this call.
 * @property {import('@bottlify/cellar').MemoryHandle} [run]
 * @property {import('../asi/layer3.js').DecodeLayer3} decode
 * @property {(handle: number) => void} [signal]  Sets a guest event.
 * @property {(api: string, detail: string) => void} [divergence]
 */

/**
 * @param {string} id
 * @param {ComMethodEntry[]} methods
 * @returns {import('../../win32/ole32/objects.js').ComInterfaceDescriptor}
 */
function describe(id, methods){
    return {
        id,
        methods: methods.map(([sig, invoke])=>({ sig, name: partsOf(sig).name, invoke })),
    };
}

/** @param {DmusicHost} host */
export function createDirectMusic(host){
    const guest = host.guest;
    const { quadword } = pointerWidth(guest.pointerSize);
    const OBJECTDESC = ids.DMUS_OBJECTDESC.at(guest.pointerSize);
    const NOTIFICATION = ids.DMUS_NOTIFICATION_PMSG.at(guest.pointerSize);
    /** @typedef {import('../../../system/byte-source.js').ByteSource} Source */
    /** @param {number} at @param {number} length */
    const fromGuest = (at, length)=>{
        verifyGuestRange(guest, at, length);
        return new GuestSpan(guest, at, length);
    };
    const store = new WaveStore(host.run, host.decode);
    /** @param {string} detail */
    const reportWave = detail=>host.divergence?.('IDirectMusicSegment::Download', detail);
    /** @param {Source} bytes */
    const take = bytes=>store.read(bytes, reportWave);
    /**
     * A GUID's sixteen bytes into guest memory; a string that is none is a
     * bug here, every one written is an id of ours.
     *
     * @param {number} address @param {string} id
     */
    const putGuid = (address, id)=>{
        if (!guest.setGuid(address, id))
        {
            throw new Error(`DirectMusic wrote ${id}, which is not a GUID`);
        }
    };
    /**
     * A dword into an out parameter the program may have left null: a null
     * one is not written.
     *
     * @param {number} address @param {number} value
     */
    const answer32 = (address, value)=>{
        if (address !== 0)
        {
            guest.set32(address, value);
        }
    };
    /** An interface or a message handed out. @param {number} address @param {number} pointer */
    const answerPtr = (address, pointer)=>{
        if (address !== 0)
        {
            guest.setPtr(address, pointer);
        }
    };
    /** @param {number} address @param {number} value  A REFERENCE_TIME. */
    const answer64 = (address, value)=>{
        if (address !== 0)
        {
            guest.set64(address, value);
        }
    };
    /** @param {number} address @returns {string | null} */
    const guidAt = address=>address === 0 ? null : guest.guid(address);

    const now = host.now ?? (()=>Date.now());
    const player = createPlayer({ now, output: ()=>host.output?.() ?? null });

    /**
     * Interface pointers this engine handed out, back to the object each one
     * names. A performance is handed a segment as a pointer and has to find
     * the object behind it; the bridge keeps the guest's map, this one is
     * ours.
     *
     * @type {Map<number, any>}
     */
    const objects = new Map();
    /** @param {any} object @param {string} iid @returns {number} */
    const publish = (object, iid)=>{
        const pointer = host.publishInterface?.(object, iid) ?? 0;
        if (pointer !== 0 && !host.objectAt)
        {
            objects.set(pointer, object);
        }
        return pointer;
    };
    /** @param {number} pointer @returns {any} */
    const objectAt = pointer=>{
        if (pointer === 0)
        {
            return null;
        }
        // The bridge's map is the live one: a pointer released to zero is
        // handed out again for another object, and this module's own map
        // would go on naming the first. It is only the answer where there is
        // no bridge to ask.
        if (host.objectAt)
        {
            return host.objectAt(pointer) ?? null;
        }
        return objects.get(pointer) ?? null;
    };
    /**
     * Whether a published object is a segment, rather than a wave or one of
     * the other DirectMusic objects. A segment's parsed state carries the
     * wave items a wave file does not, and that is what tells them apart
     * without either class having to name the other.
     *
     * @param {any} object
     */
    const isSegmentObject = object=>Array.isArray(object?.state?.parsed?.waves);

    /**
     * The implementation behind an interface pointer. A published COM object
     * carries the piece that knows how to play it as `dmusic`, so a method
     * handed a pointer resolves it to what it can actually ask.
     *
     * @param {number} pointer @returns {any}
     */
    const apiOf = pointer=>{
        const object = objectAt(pointer);
        if (!object)
        {
            return null;
        }
        if (object.dmusic)
        {
            return object.dmusic;
        }
        if (isSegmentObject(object))
        {
            return segmentApiFor(object);
        }
        // A DirectSoundWave a program loaded itself is playable through
        // PlaySegmentEx, so it answers the same calls a segment does.
        if (object.state && 'wave' in object.state)
        {
            return waveApiFor(object);
        }
        return object;
    };

    /**
     * What a pointer handed to `PlaySegment` actually names, for a divergence
     * a program's refusal has to be understood from: a performance is given
     * the wrong interface often enough (a segment state, an audio path, a
     * pointer whose object this engine never published) that "not a segment"
     * alone does not say which.
     *
     * @param {number} pointer
     */
    const describeSource = pointer=>{
        const object = objectAt(pointer);
        if (!object)
        {
            return 'no object is behind the pointer';
        }
        if (isSegmentObject(object))
        {
            return 'a segment';
        }
        if (object.state && 'bytes' in object.state)
        {
            return 'a wave';
        }
        const api = object.dmusic;
        if (api && 'segment' in api && 'voice' in api)
        {
            return 'a segment state';
        }
        if (api && 'gain' in api)
        {
            return 'an audio path';
        }
        return 'an object with no playable face';
    };

    /** The directory a program named with SetSearchDirectory. */
    let searchDirectory = '';

    /** @param {string} directory @param {string} file */
    const joinPath = (directory, file)=>{
        if (directory === '')
        {
            return file;
        }
        const trimmed = /[\\/]$/.test(directory) ? directory.slice(0, -1) : directory;
        return `${trimmed}\\${file}`;
    };

    /**
     * `use` on the file behind a reference - beside the segment, then in the search
     * directory, then where the name points - read as the loader's file stream reads
     * one. Null where no file is there or the heap has no room (said).
     *
     * @template T
     * @param {string} file @param {string} beside
     * @param {(bytes: Uint8Array) => T} use
     * @returns {Promise<T | null>}
     */
    const withLoadedFile = async(file, beside, use)=>{
        if (!file)
        {
            return null;
        }
        const candidates = /^[a-zA-Z]:[\\/]|^\\\\/.test(file)
            ? [file]
            : [...(beside ? [joinPath(beside, file)] : []),
                ...(searchDirectory ? [joinPath(searchDirectory, file)] : []), file];
        for (const candidate of candidates)
        {
            const answer = await host.withFile?.(candidate, use) ?? null;
            if (answer === NO_ROOM)
            {
                host.divergence?.('IDirectMusicLoader', `no room in the heap to read ${candidate}`);
                return null;
            }
            if (answer !== null)
            {
                return answer;
            }
        }
        return null;
    };

    /** @param {import('./player.js').WaveProgram} program */
    const dropProgram = program=>{
        for (const item of program.items)
        {
            item.wave?.release();
        }
    };
    /** @param {import('./player.js').WaveProgram} program */
    const forVoice = program=>{
        for (const item of program.items)
        {
            item.wave?.keep();
        }
        return program;
    };
    /** @param {ReturnType<typeof segmentState>} state */
    const unload = state=>{
        // An in-flight play took its hold on the same promise first.
        void state.program?.then(dropProgram, ()=>{});
        state.program = null;
    };

    /**
     * A segment's waves decoded into what the mixer plays.
     *
     * @param {import('./riff.js').Segment} parsed @param {string} beside
     * @param {any} state @param {any} [thread]
     * @returns {Promise<import('./player.js').WaveProgram>}
     */
    const resolveProgram = async(parsed, beside, state, thread)=>{
        /** @type {import('./player.js').WaveProgramItem[]} */
        const items = [];
        try
        {
            for (const wave of parsed.waves)
            {
                const loaded = state.loader ? await waveFromLoader(state, wave.file, thread) : null;
                // A custom loader chooses its own object on every call. Ordinary
                // references to one file share its samples within this download.
                let decoded = loaded;
                if (!decoded)
                {
                    for (let i = items.length - 1; i >= 0; i--)
                    {
                        if (items[i].file === wave.file)
                        {
                            decoded = items[i].wave?.keep() ?? null;
                            break;
                        }
                    }
                    decoded ??= (await withLoadedFile(wave.file, beside, take))?.wave ?? null;
                }
                if (decoded)
                {
                    items.push({
                        timeMs: Math.max(0, musicToMs(parsed.tempo, wave.start)),
                        wave: decoded,
                        file: loaded ? undefined : wave.file,
                        samples: decoded.samples,
                        sampleRate: decoded.sampleRate,
                        channels: decoded.channels,
                        gain: volumeToGain(wave.volume),
                    });
                }
            }
        }
        catch (e){
            dropProgram({ items, lengthMs: 0 });
            throw e;
        }
        let lengthMs = parsed.header.length > 0
            ? musicToMs(parsed.tempo, parsed.header.length)
            : 0;
        if (!lengthMs)
        {
            for (const item of items)
            {
                const seconds = item.samples.length / (item.channels * 2) / item.sampleRate;
                lengthMs = Math.max(lengthMs, item.timeMs + seconds * 1000);
            }
        }
        return { items, lengthMs };
    };

    /**
     * Every byte a guest IStream has to give, read through the stream's own
     * `Read` and `Seek`.
     *
     * A program that loaded a segment's file itself hands the segment an
     * IStream and expects it parsed; the bytes are only reachable by calling
     * the stream, which is guest code, so the bridge runs it and this reads
     * what it wrote.
     *
     * The stream's size is asked for first, and every read asks for exactly
     * what is left. A DirectMusic file stream refuses a read longer than the
     * bytes remaining -- its `Read` answers E_FAIL rather than a short count --
     * so a reader that assumes a stream tolerates an over-long request gets an
     * empty segment and no music. A stream that will not seek is read in chunks
     * and expected to answer a short read at the end, as IStream promises.
     *
     * @param {number} stream @param {any} thread
     * @param {(bytes: Source) => number} use  Parse before giving the guest range back.
     * @returns {Promise<number>}
     */
    const readStream = async(stream, thread, use)=>{
        if (stream === 0 || !host.callGuest)
        {
            host.divergence?.('IPersistStream::Load',
                `stream=0x${stream.toString(16)} no callGuest=${!host.callGuest}`);
            return E_FAIL;
        }
        if (guest.ptr(stream) === 0)
        {
            host.divergence?.('IPersistStream::Load', `stream 0x${stream.toString(16)}`
                + ' has no vtable');
            return E_FAIL;
        }
        const readFn = guest.method(stream, SLOT_STREAM_READ);
        const seekFn = guest.method(stream, SLOT_STREAM_SEEK);
        const start = quadword(0);
        const chunk = 1 << 16;
        // The count Read writes and the 64-bit position Seek writes.
        const countAt = 0;
        const positionAt = 8;
        const { allocate, free } = host;
        const scratch = free ? allocate?.(16) ?? 0 : 0;
        if (scratch === 0 || !allocate || !free)
        {
            host.divergence?.('IPersistStream::Load', 'no room for a read buffer');
            return E_FAIL;
        }
        try
        {
            // What the stream holds, from where it stands now; -1 when it will not
            // seek and the length has to be found by reading.
            let remaining = -1;
            if (seekFn !== 0)
            {
                const hr = (await host.callGuest(seekFn,
                    [stream, ...start, STREAM_SEEK_END, scratch + positionAt], thread)) | 0;
                if (hr >= 0)
                {
                    const size = guest.u32(scratch + positionAt)
                        + guest.u32(scratch + positionAt + 4) * 0x100000000;
                    // A nonsense size is no size: read until the stream says stop.
                    if (size >= 0 && size < 0x40000000)
                    {
                        remaining = size;
                        await host.callGuest(seekFn,
                            [stream, ...start, STREAM_SEEK_SET, scratch + positionAt], thread);
                    }
                }
            }
            const { callGuest } = host;
            /** @param {number} at @param {number} want */
            const read = async(at, want)=>{
                answer32(scratch + countAt, 0);
                let hr;
                try
                {
                    hr = (await callGuest(readFn, [stream, at, want, scratch + countAt],
                        thread)) | 0;
                }
                catch {
                    return -1;
                }
                const got = Math.min(guest.u32(scratch + countAt), want);
                if (hr < 0 || got < want)
                {
                    host.divergence?.('IPersistStream::Load',
                        `read hr=0x${(hr >>> 0).toString(16)} bytes=${got} of ${want}`);
                }
                return hr < 0 ? -1 : got;
            };
            const block = await readToEnd({ allocate, free, guest }, read,
                { chunk, size: remaining, shortEnds: true });
            if (!block || block.length === 0)
            {
                if (block)
                {
                    free(block.at);
                }
                return E_FAIL;
            }
            try
            {
                return use(fromGuest(block.at, block.length));
            }
            finally
            {
                free(block.at);
            }
        }
        catch (e){
            return e instanceof RangeError ? E_OUTOFMEMORY : E_FAIL;
        }
        finally
        {
            free(scratch);
        }
    };

    /**
     * A segment's per-object state, shared by every interface it answers to.
     * A segment made by the loader has bytes; one a program makes by class id
     * has none but the same state, and can still be fed through its stream.
     *
     * @param {Source | null} data @param {string} dir
     */
    const segmentState = (data, dir)=>{
        const parsed = data ? parseSegment(data) : emptySegment();
        return {
            parsed,
            dir,
            repeats: parsed.header.repeats,
            startPoint: 0,
            loopStart: parsed.header.loopStart | 0,
            loopEnd: parsed.header.loopEnd | 0,
            resolution: parsed.header.resolution || PPQ,
            lengthOverride: 0,
            /** @type {Promise<import('./player.js').WaveProgram> | null} */
            program: null,
        };
    };

    /** @type {WeakMap<any, any>} */
    const segmentApis = new WeakMap();
    /** @param {any} object @returns {any} */
    const segmentApiFor = object=>{
        let api = segmentApis.get(object);
        if (api)
        {
            return api;
        }
        const state = object.state;
        api = {
            object,
            /** @param {Source | null} data @param {string} dir */
            load(data, dir){
                state.parsed = data ? parseSegment(data) : emptySegment();
                state.dir = dir;
                state.repeats = state.parsed.header.repeats;
                state.startPoint = 0;
                state.loopStart = state.parsed.header.loopStart | 0;
                state.loopEnd = state.parsed.header.loopEnd | 0;
                state.resolution = state.parsed.header.resolution || PPQ;
                unload(state);
            },
            /** @param {number} loader */
            attachLoader(loader){
                state.loader = loader;
            },
            /** @param {any} [thread] @param {boolean} [playing] */
            resolve(thread, playing = false){
                if (!state.program)
                {
                    const pending = resolveProgram(state.parsed, state.dir, state, thread);
                    state.program = pending;
                    pending.catch(()=>{
                        if (state.program === pending)
                        {
                            state.program = null;
                        }
                    });
                }
                return playing ? state.program.then(forVoice) : state.program;
            },
            plays: ()=>state.repeats === 0xffffffff ? Infinity : (state.repeats | 0) + 1,
            repeats: ()=>state.repeats,
            startPoint: ()=>state.startPoint,
            loop: ()=>({ start: state.loopStart, end: state.loopEnd }),
            resolution: ()=>state.resolution,
        };
        segmentApis.set(object, api);
        (/** @type {any} */ (object)).dmusic = api;
        return api;
    };

    /** @type {WeakMap<any, any>} */
    const waveApis = new WeakMap();

    /**
     * A wave a program plays directly, as a one-item program.
     *
     * DX8 lets a program hand `PlaySegmentEx` an `IDirectSoundWave` -- a wave
     * it loaded itself -- and the engine plays its samples as though they were
     * a segment holding one wave at time zero. The bytes are what the loader's
     * `CLSID_DirectSoundWave` object holds, and nothing else about it is
     * observable, so a wave with no bytes is refused and a wave with them
     * plays.
     *
     * @param {any} object
     * @returns {Promise<import('./player.js').WaveProgram | null>}
     */
    const resolveWaveObject = async object=>{
        const decoded = object.state?.wave;
        if (!decoded)
        {
            return null;
        }
        const seconds = decoded.samples.length / (decoded.channels * 2) / decoded.sampleRate;
        return {
            items: [{
                timeMs: 0,
                wave: decoded.keep(),
                samples: decoded.samples,
                sampleRate: decoded.sampleRate,
                channels: decoded.channels,
                gain: 1,
            }],
            lengthMs: seconds * 1000,
        };
    };

    /**
     * The playable face of a wave object, shaped like a segment's API so
     * `PlaySegment` treats the two the same.
     *
     * @param {any} object @returns {any}
     */
    const waveApiFor = object=>{
        let api = waveApis.get(object);
        if (api)
        {
            return api;
        }
        api = {
            object,
            load(){},
            resolve: ()=>resolveWaveObject(object),
            plays: ()=>1,
            repeats: ()=>0,
            startPoint: ()=>0,
            loop: ()=>({ start: 0, end: 0 }),
            resolution: ()=>PPQ,
        };
        waveApis.set(object, api);
        (/** @type {any} */ (object)).dmusic = api;
        return api;
    };

    /**
     * The loader a segment's stream names through `IDirectMusicGetLoader`.
     *
     * A program that loads a segment from its own stream answers that stream
     * for the loader that reads the files the segment references, so the wave
     * track can reach a wave by name without knowing where the program keeps
     * its archives. Zero when the stream does not answer it.
     *
     * @param {number} stream @param {any} thread
     * @returns {Promise<number>}
     */
    const streamLoader = async(stream, thread)=>{
        if (!host.callGuest || stream === 0)
        {
            return 0;
        }
        const block = host.allocate?.(32) ?? 0;
        if (block === 0)
        {
            return 0;
        }
        try
        {
            putGuid(block, ids.IID_DIRECTMUSIC_GETLOADER);
            answerPtr(block + 16, 0);
            const hr = (await host.callGuest(guest.method(stream, 0),
                [stream, block, block + 16], thread)) | 0;
            const getLoader = guest.ptr(block + 16);
            if (hr < 0 || getLoader === 0)
            {
                return 0;
            }
            answerPtr(block + 24, 0);
            const loaded = (await host.callGuest(guest.method(getLoader, 3),
                [getLoader, block + 24], thread)) | 0;
            // The interface was taken for this one call and goes back now.
            await host.callGuest(guest.method(getLoader, 2), [getLoader], thread);
            return loaded >= 0 ? guest.ptr(block + 24) : 0;
        }
        finally
        {
            host.free?.(block);
        }
    };

    /**
     * A wave's bytes, asked of the loader the segment's stream named.
     *
     * The loader is a program's own object: it resolves the file name against
     * whatever the program mounted -- a game's archive -- and hands back a
     * `CLSID_DirectSoundWave` object, which is this module's, so the bytes it
     * was fed with are read straight out of its state. Null when there is no
     * loader, or it cannot find the wave.
     *
     * @param {any} state @param {string} file @param {any} thread
     * @returns {Promise<import('./waves.js').Wave | null>}
     */
    const waveFromLoader = async(state, file, thread)=>{
        if (!state.loader || !host.callGuest || !file)
        {
            return null;
        }
        const block = host.allocate?.(OBJECTDESC.SIZE + 24) ?? 0;
        if (block === 0)
        {
            return null;
        }
        try
        {
            guest.fill(block, 0, OBJECTDESC.SIZE);
            answer32(block + OBJECTDESC.dwSize, OBJECTDESC.SIZE);
            answer32(block + OBJECTDESC.dwValidData,
                ids.DMUS_OBJ.CLASS | ids.DMUS_OBJ.NAME | ids.DMUS_OBJ.FILENAME);
            putGuid(block + OBJECTDESC.guidClass,
                ids.CLSID_DIRECTSOUND_WAVE);
            guest.writeWide(block + OBJECTDESC.wszFileName, file, ids.MAX_FILE);
            guest.writeWide(block + OBJECTDESC.wszName, file.replace(/\.[^.]*$/, ''),
                ids.MAX_NAME);
            const riidAt = block + OBJECTDESC.SIZE;
            const outAt = riidAt + 16;
            putGuid(riidAt, ids.IID_DIRECTMUSIC_OBJECT);
            answerPtr(outAt, 0);
            const hr = (await host.callGuest(guest.method(state.loader, 3),
                [state.loader, block, riidAt, outAt], thread)) | 0;
            const object = guest.ptr(outAt);
            if (hr < 0 || object === 0)
            {
                return null;
            }
            const loaded = objectAt(object);
            try
            {
                return loaded?.state?.wave?.keep() ?? null;
            }
            finally
            {
                // GetObject handed this caller a reference to our wave.
                loaded?.release?.();
            }
        }
        finally
        {
            host.free?.(block);
        }
    };

    /**
     * A DirectMusic wave: the bytes a program's loader fed it.
     *
     * A segment names its waves; the loader the segment's stream names makes
     * one of these for each and loads the file into it, so this is where a
     * wave's bytes arrive and where the wave track reads them from. Nothing
     * else about the object is observable to a program -- it is made by class
     * id and never asked anything but to hold its samples.
     *
     * @returns {import('../../win32/ole32/objects.js').ComClassDefinition}
     */
    const waveDefinition = ()=>({
        interfaces: [
            describe(ids.IID_DIRECTMUSIC_OBJECT, [
                ['HRESULT GetDescriptor(LPDMUS_OBJECTDESC pDesc)', (object, [out])=>{
                    if (out === 0)
                    {
                        return E_POINTER;
                    }
                    const state = object.state;
                    answer32(out + OBJECTDESC.dwSize, OBJECTDESC.SIZE);
                    answer32(out + OBJECTDESC.dwValidData,
                        ids.DMUS_OBJ.CLASS | (state.file ? ids.DMUS_OBJ.FILENAME : 0)
                        | (state.name ? ids.DMUS_OBJ.NAME : 0));
                    putGuid(out + OBJECTDESC.guidClass,
                        ids.CLSID_DIRECTSOUND_WAVE);
                    guest.writeWide(out + OBJECTDESC.wszFileName, state.file, ids.MAX_FILE);
                    guest.writeWide(out + OBJECTDESC.wszName, state.name, ids.MAX_NAME);
                    return S_OK;
                }],
                ['HRESULT SetDescriptor(LPDMUS_OBJECTDESC pDesc)', (object, [desc])=>{
                    if (desc === 0)
                    {
                        return E_POINTER;
                    }
                    const valid = guest.u32(desc + OBJECTDESC.dwValidData);
                    if ((valid & ids.DMUS_OBJ.FILENAME) !== 0)
                    {
                        object.state.file = guest.wstr(desc + OBJECTDESC.wszFileName,
                            ids.MAX_FILE * 2);
                    }
                    if ((valid & ids.DMUS_OBJ.NAME) !== 0)
                    {
                        object.state.name = guest.wstr(desc + OBJECTDESC.wszName, ids.MAX_NAME * 2);
                    }
                    return S_OK;
                }],
                ['HRESULT ParseDescriptor(LPSTREAM pStream, LPDMUS_OBJECTDESC pDesc)',
                    ()=>E_NOTIMPL],
            ]),
            describe(ids.IID_IPERSIST_STREAM, [
                ['HRESULT GetClassID(CLSID *pClassID)', (_, [out])=>{
                    if (out === 0)
                    {
                        return E_POINTER;
                    }
                    putGuid(out, ids.CLSID_DIRECTSOUND_WAVE);
                    return S_OK;
                }],
                ['HRESULT IsDirty(void)', ()=>S_FALSE],
                ['HRESULT Load(IStream *pStm)', (object, [stream])=>{
                    const thread = host.callerThread?.();
                    return readStream(stream, thread, bytes=>{
                        const got = take(bytes);
                        if (!got)
                        {
                            return E_FAIL;
                        }
                        object.state.wave?.release();
                        object.state.wave = got.wave;
                        return S_OK;
                    });
                }],
                ['HRESULT Save(IStream *pStm, BOOL fClearDirty)', ()=>E_NOTIMPL],
                ['HRESULT GetSizeMax(ULARGE_INTEGER *pcbSize)', ()=>E_NOTIMPL],
            ]),
        ],
        state: { wave: null, name: '', file: '' },
        destroy(){
            this.state.wave?.release();
            this.state.wave = null;
        },
    });

    /**
     * @param {Source | null} data @param {string} dir
     * @returns {import('../../win32/ole32/objects.js').ComClassDefinition}
     */
    const segmentDefinition = (data, dir = '')=>({
        interfaces: [
            describe(ids.IID_DIRECTMUSIC_SEGMENT8, segmentMethods(true)),
            describe(ids.IID_DIRECTMUSIC_SEGMENT, segmentMethods(false)),
            describe(ids.IID_DIRECTMUSIC_OBJECT, [
                ['HRESULT GetDescriptor(LPDMUS_OBJECTDESC pDesc)', (_, [out])=>{
                    if (out === 0)
                    {
                        return E_POINTER;
                    }
                    answer32(out + OBJECTDESC.dwSize, OBJECTDESC.SIZE);
                    answer32(out + OBJECTDESC.dwValidData, ids.DMUS_OBJ.CLASS);
                    putGuid(out + OBJECTDESC.guidClass,
                        ids.CLSID_DIRECTMUSIC_SEGMENT);
                    return S_OK;
                }],
                // A descriptor is how a program hands a segment the bytes it
                // loaded itself: a stream is not read here, but the in-memory
                // form is, because that is the bytes already in guest memory.
                ['HRESULT SetDescriptor(LPDMUS_OBJECTDESC pDesc)', (object, [desc])=>{
                    if (desc === 0)
                    {
                        return E_POINTER;
                    }
                    const valid = guest.u32(desc + OBJECTDESC.dwValidData);
                    if ((valid & ids.DMUS_OBJ.MEMORY) !== 0)
                    {
                        const length = guest.u32(desc + OBJECTDESC.llMemLength)
                            + guest.u32(desc + OBJECTDESC.llMemLength + 4) * 0x100000000;
                        const dataAt = guest.ptr(desc + OBJECTDESC.pbMemData);
                        if (dataAt !== 0 && length > 0)
                        {
                            segmentApiFor(object).load(fromGuest(dataAt, length), '');
                            return S_OK;
                        }
                    }
                    host.divergence?.('IDirectMusicObject::SetDescriptor',
                        'only an in-memory descriptor is read');
                    return E_NOTIMPL;
                }],
                ['HRESULT ParseDescriptor(LPSTREAM pStream, LPDMUS_OBJECTDESC pDesc)',
                    (_, [stream, out])=>
                        stream === 0 || out === 0 ? E_POINTER : S_OK],
            ]),
            describe(ids.IID_IPERSIST_STREAM, [
                ['HRESULT GetClassID(CLSID *pClassID)', (_, [out])=>{
                    if (out === 0)
                    {
                        return E_POINTER;
                    }
                    putGuid(out, ids.CLSID_DIRECTMUSIC_SEGMENT);
                    return S_OK;
                }],
                ['HRESULT IsDirty(void)', ()=>S_FALSE],
                ['HRESULT Load(IStream *pStm)', (object, [stream])=>{
                    const thread = host.callerThread?.();
                    return streamLoader(stream, thread).then(loader=>{
                        if (loader !== 0)
                        {
                            segmentApiFor(object).attachLoader(loader);
                        }
                        return readStream(stream, thread, bytes=>{
                            segmentApiFor(object).load(bytes, '');
                            return S_OK;
                        });
                    });
                }],
                ['HRESULT Save(IStream *pStm, BOOL fClearDirty)', ()=>E_NOTIMPL],
                ['HRESULT GetSizeMax(ULARGE_INTEGER *pcbSize)', ()=>E_NOTIMPL],
            ]),
        ],
        state: segmentState(data, dir),
        destroy(){
            unload(this.state);
        },
    });

    /**
     * @param {Source | null} data @param {string} [dir]
     * @returns {any}
     */
    const createSegmentObject = (data, dir = '')=>{
        const object = createComObject(ids.CLSID_DIRECTMUSIC_SEGMENT,
            segmentDefinition(data, dir));
        return segmentApiFor(object);
    };

    /** @param {boolean} eight */
    function segmentMethods(eight){
        const methods = /** @type {ComMethodEntry[]} */ ([
            ['HRESULT GetLength(MUSIC_TIME *pmtLength)', (object, [out])=>{
                if (out === 0)
                {
                    return E_POINTER;
                }
                const state = object.state;
                answer32(out, state.lengthOverride || state.parsed.header.length | 0);
                return S_OK;
            }],
            ['HRESULT SetLength(MUSIC_TIME mtLength)', (object, [value])=>{
                object.state.lengthOverride = value | 0;
                return S_OK;
            }],
            ['HRESULT GetRepeats(DWORD *pdwRepeats)', (object, [out])=>{
                if (out === 0)
                {
                    return E_POINTER;
                }
                answer32(out, object.state.repeats);
                return S_OK;
            }],
            ['HRESULT SetRepeats(DWORD dwRepeats)', (object, [value])=>{
                object.state.repeats = value >>> 0;
                return S_OK;
            }],
            ['HRESULT GetDefaultResolution(DWORD *pdwResolution)', (object, [out])=>{
                if (out === 0)
                {
                    return E_POINTER;
                }
                answer32(out, object.state.resolution);
                return S_OK;
            }],
            ['HRESULT SetDefaultResolution(DWORD dwResolution)', ()=>S_OK],
            ['HRESULT GetTrack(REFGUID rguidType, DWORD dwGroupBits, DWORD dwIndex, '
                + 'IDirectMusicTrack **ppTrack)', ()=>E_NOTIMPL],
            ['HRESULT GetTrackGroup(IDirectMusicTrack *pTrack, DWORD *pdwGroupBits)',
                ()=>E_NOTIMPL],
            ['HRESULT InsertTrack(IDirectMusicTrack *pTrack, DWORD dwGroupBits)', ()=>E_NOTIMPL],
            ['HRESULT RemoveTrack(IDirectMusicTrack *pTrack)', ()=>S_OK],
            ['HRESULT InitPlay(IDirectMusicSegmentState **ppSegState, IDirectMusicPerformance '
                + '*pPerformance, DWORD dwFlags)', (object, [out])=>{
                if (out === 0)
                {
                    return E_POINTER;
                }
                const state = createSegmentState(object, ()=>object.state.startPoint,
                    { voice: null });
                answerPtr(out, publish(state.object, ids.IID_DIRECTMUSIC_SEGMENTSTATE8));
                return S_OK;
            }],
            ['HRESULT GetGraph(IDirectMusicGraph **ppGraph)', ()=>E_NOTIMPL],
            ['HRESULT SetGraph(IDirectMusicGraph *pGraph)', ()=>E_NOTIMPL],
            ['HRESULT AddNotificationType(REFGUID rguidNotificationType)', ()=>S_OK],
            ['HRESULT RemoveNotificationType(REFGUID rguidNotificationType)', ()=>S_OK],
            ['HRESULT GetParam(REFGUID rguidType, DWORD dwGroupBits, DWORD dwIndex, MUSIC_TIME '
                + 'mtTime, MUSIC_TIME *pmtNext, void *pParam)', ()=>E_NOTIMPL],
            ['HRESULT SetParam(REFGUID rguidType, DWORD dwGroupBits, DWORD dwIndex, MUSIC_TIME '
                + 'mtTime, void *pParam)', ()=>E_NOTIMPL],
            // A program clones a segment to keep one playing while it changes
            // the other -- a level that swaps a wave track, a manager that
            // holds a spare. DirectMusic answers with a real segment, so a
            // source this engine has no other way to make would otherwise be
            // played as the pointer a refusing call left behind.
            ['HRESULT Clone(MUSIC_TIME mtStart, MUSIC_TIME mtEnd, IDirectMusicSegment '
                + '**ppSegment)', (object, [, , out])=>{
                if (out === 0)
                {
                    return E_POINTER;
                }
                const copy = createSegmentObject(null, object.state.dir);
                const state = copy.object.state;
                state.parsed = object.state.parsed;
                state.repeats = object.state.repeats;
                state.startPoint = object.state.startPoint;
                state.loopStart = object.state.loopStart;
                state.loopEnd = object.state.loopEnd;
                state.resolution = object.state.resolution;
                state.lengthOverride = object.state.lengthOverride;
                if (object.state.loader)
                {
                    copy.attachLoader(object.state.loader);
                }
                answerPtr(out, publish(copy.object, ids.IID_DIRECTMUSIC_SEGMENT8));
                return S_OK;
            }],
            ['HRESULT SetStartPoint(MUSIC_TIME mtStart)', (object, [value])=>{
                object.state.startPoint = value | 0;
                return S_OK;
            }],
            ['HRESULT GetStartPoint(MUSIC_TIME *pmtStart)', (object, [out])=>{
                if (out === 0)
                {
                    return E_POINTER;
                }
                answer32(out, object.state.startPoint);
                return S_OK;
            }],
            ['HRESULT SetLoopPoints(MUSIC_TIME mtStart, MUSIC_TIME mtEnd)',
                (object, [start, end])=>{
                    object.state.loopStart = start | 0;
                    object.state.loopEnd = end | 0;
                    return S_OK;
                }],
            ['HRESULT GetLoopPoints(MUSIC_TIME *pmtStart, MUSIC_TIME *pmtEnd)',
                (object, [start, end])=>{
                    answer32(start, object.state.loopStart);
                    answer32(end, object.state.loopEnd);
                    return S_OK;
                }],
            ['HRESULT SetPChannelsUsed(DWORD dwNumPChannels, DWORD *paPChannels)', ()=>S_OK],
        ]);
        if (eight)
        {
            methods.push(
                ['HRESULT SetTrackConfig(REFGUID rguidTrackClassID, DWORD dwGroupBits, DWORD '
                    + 'dwIndex, DWORD dwFlagsOn, DWORD dwFlagsOff)', ()=>E_NOTIMPL],
                ['HRESULT GetAudioPathConfig(IUnknown **ppAudioPathConfig)', ()=>E_NOTIMPL],
                ['HRESULT Compose(MUSIC_TIME mtTime, IDirectMusicSegment *pFromSegment, '
                    + 'IDirectMusicSegment *pToSegment, IDirectMusicSegment '
                    + '**ppComposedSegment)', ()=>E_NOTIMPL],
                ['HRESULT Download(IUnknown *pAudioPath)', object=>segmentApiFor(object)
                    .resolve(host.callerThread?.()).then(()=>S_OK,
                        (/** @type {unknown} */ e)=>e instanceof RangeError ? E_OUTOFMEMORY : E_FAIL)],
                ['HRESULT Unload(IUnknown *pAudioPath)', object=>{
                    unload(object.state);
                    return S_OK;
                }],
            );
        }
        return methods;
    }

    /**
     * @param {any} segmentObject @param {() => number} startPoint
     * @param {{ voice: any }} voiceRef
     */
    const createSegmentState = (segmentObject, startPoint, voiceRef)=>{
        const object = createComObject(ids.CLSID_DIRECTMUSIC_SEGMENTSTATE, {
            interfaces: [
                describe(ids.IID_DIRECTMUSIC_SEGMENTSTATE8,
                    stateMethods(segmentObject, startPoint, voiceRef, true)),
                describe(ids.IID_DIRECTMUSIC_SEGMENTSTATE,
                    stateMethods(segmentObject, startPoint, voiceRef, false)),
            ],
        });
        const state = { object, voice: voiceRef?.voice ?? null, segment: segmentObject };
        (/** @type {any} */ (object)).dmusic = state;
        return state;
    };

    /**
     * @param {any} segmentObject @param {() => number} startPoint
     * @param {{ voice: any }} voiceRef @param {boolean} eight
     */
    function stateMethods(segmentObject, startPoint, voiceRef, eight){
        const getSegment = /** @type {ComMethodEntry} */ (['HRESULT '
            + 'GetSegment(IDirectMusicSegment **ppSegment)', (_, [out])=>{
            if (out === 0)
            {
                return E_POINTER;
            }
            answerPtr(out, publish(segmentObject, ids.IID_DIRECTMUSIC_SEGMENT8));
            return S_OK;
        }]);
        const methods = /** @type {ComMethodEntry[]} */ ([
            ['HRESULT GetRepeats(DWORD *pdwRepeats)', (_, [out])=>{
                answer32(out, voiceRef.voice ? 1 : 0);
                return S_OK;
            }],
            getSegment,
            ['HRESULT GetStartTime(MUSIC_TIME *pmtStart)', (_, [out])=>{
                answer32(out, 0);
                return S_OK;
            }],
            ['HRESULT GetSeek(MUSIC_TIME *pmtSeek)', (_, [out])=>{
                answer32(out, 0);
                return S_OK;
            }],
            ['HRESULT GetStartPoint(MUSIC_TIME *pmtStart)', (_, [out])=>{
                answer32(out, startPoint());
                return S_OK;
            }],
        ]);
        if (eight)
        {
            methods.push(
                ['HRESULT SetTrackConfig(REFGUID rguidTrackClassID, DWORD dwGroupBits, DWORD '
                    + 'dwIndex, DWORD dwFlagsOn, DWORD dwFlagsOff)', ()=>E_NOTIMPL],
                ['HRESULT GetObjectInPath(DWORD dwPChannel, DWORD dwStage, DWORD dwBuffer, '
                    + 'REFGUID guidObject, DWORD dwIndex, REFGUID iidInterface, void '
                    + '**ppObject)', ()=>E_NOTIMPL],
            );
        }
        return methods;
    }

    /**
     * The buffer a program reaches the audio path's own output through.
     *
     * A program of this era asks the path for an IDirectSoundBuffer8 and sets
     * its volume, which is how it makes the music quieter or louder from the
     * same code that would control any buffer. The path has no DirectSound
     * buffer of its own -- the mixer's tracks are where its sound leaves --
     * so what is handed back is a buffer-shaped object: the volume it is told
     * becomes the gain of every wave the path plays, and the calls that move
     * samples around answer the way a buffer that is playing does.
     *
     * @param {any} path
     */
    const createPathBuffer = path=>{
        const methods = /** @type {ComMethodEntry[]} */ ([
            ['HRESULT GetCaps(LPDSBCAPS pDSBufferCaps)', ()=>S_OK],
            ['HRESULT GetCurrentPosition(LPDWORD pdwCurrentPlayCursor, LPDWORD '
                + 'pdwCurrentWriteCursor)', (_, [play, write])=>{
                answer32(play, 0);
                answer32(write, 0);
                return S_OK;
            }],
            ['HRESULT GetFormat(LPWAVEFORMATEX pwfxFormat, DWORD dwSizeAllocated, LPDWORD '
                + 'pdwSizeWritten)', (_, [format, size, written])=>{
                if (format !== 0 && (size >>> 0) >= WAVEFORMATEX.SIZE)
                {
                    writeWaveFormat(guest, format, PATH_FORMAT);
                }
                answer32(written, WAVEFORMATEX.SIZE);
                return S_OK;
            }],
            ['HRESULT GetVolume(LPLONG plVolume)', (_, [out])=>{
                answer32(out, path.volume);
                return S_OK;
            }],
            ['HRESULT GetPan(LPLONG plPan)', (_, [out])=>{
                answer32(out, path.pan);
                return S_OK;
            }],
            ['HRESULT GetFrequency(LPDWORD pdwFrequency)', (_, [out])=>{
                answer32(out, path.frequency);
                return S_OK;
            }],
            ['HRESULT GetStatus(LPDWORD pdwStatus)', (_, [out])=>{
                answer32(out, 1); // DSBSTATUS_PLAYING
                return S_OK;
            }],
            ['HRESULT Initialize(LPDIRECTSOUND pDirectSound, LPCDSBUFFERDESC pcDSBufferDesc)',
                ()=>S_OK],
            // Nothing locks the path's buffer: its samples are mixed, not
            // written by the program, and a lock is answered as the call a
            // program must not make rather than by handing it memory.
            ['HRESULT Lock(DWORD dwOffset, DWORD dwBytes, LPVOID *ppvAudioPtr1, LPDWORD '
                + 'pdwAudioBytes1, LPVOID *ppvAudioPtr2, LPDWORD pdwAudioBytes2, DWORD '
                + 'dwFlags)', ()=>E_NOTIMPL],
            ['HRESULT Play(DWORD dwReserved1, DWORD dwPriority, DWORD dwFlags)', ()=>S_OK],
            ['HRESULT SetCurrentPosition(DWORD dwNewPosition)', ()=>S_OK],
            ['HRESULT SetFormat(LPCWAVEFORMATEX pcfxFormat)', ()=>S_OK],
            ['HRESULT SetVolume(LONG lVolume)', (_, [value])=>{
                path.volume = value | 0;
                path.gain = volumeToGain(path.volume);
                return S_OK;
            }],
            ['HRESULT SetPan(LONG lPan)', (_, [value])=>{
                path.pan = value | 0;
                return S_OK;
            }],
            ['HRESULT SetFrequency(DWORD dwFrequency)', (_, [value])=>{
                path.frequency = value >>> 0;
                return S_OK;
            }],
            ['HRESULT Stop(void)', ()=>S_OK],
            ['HRESULT Unlock(LPVOID pvAudioPtr1, DWORD dwAudioBytes1, LPVOID pvAudioPtr2, DWORD '
                + 'dwAudioBytes2)', ()=>S_OK],
            ['HRESULT Restore(void)', ()=>S_OK],
        ]);
        const eightMethods = /** @type {ComMethodEntry[]} */ ([
            ['HRESULT SetFX(DWORD dwEffectsCount, LPDSEFFECTDESC pDSFXDesc, LPDWORD '
                + 'pdwResultCodes)', ()=>E_NOTIMPL],
            ['HRESULT AcquireResources(DWORD dwFlags, DWORD dwEffectsCount, LPDWORD '
                + 'pdwResultCodes)', ()=>S_OK],
            ['HRESULT GetObjectInPath(REFGUID rguidObject, DWORD dwIndex, REFGUID '
                + 'rguidInterface, LPVOID *ppObject)', ()=>E_NOINTERFACE],
        ]);
        return createComObject(IID_IDirectSoundBuffer, {
            interfaces: [
                describe(IID_IDirectSoundBuffer8, [...methods, ...eightMethods]),
                describe(IID_IDirectSoundBuffer, methods),
                describe(IID_IKsPropertySet, [
                    ['HRESULT Get(REFGUID rguidPropSet, ULONG ulId, LPVOID pInstanceData, ULONG '
                        + 'ulInstanceLength, LPVOID pPropertyData, ULONG ulDataLength, '
                        + 'PULONG pulBytesReturned)', ()=>0x80070490], // E_PROP_ID_UNSUPPORTED
                    ['HRESULT Set(REFGUID rguidPropSet, ULONG ulId, LPVOID pInstanceData, ULONG '
                        + 'ulInstanceLength, LPVOID pPropertyData, ULONG ulDataLength)', ()=>S_OK],
                    ['HRESULT QuerySupport(REFGUID rguidPropSet, ULONG ulId, PULONG '
                        + 'pulTypeSupport)', (_, [, , out])=>{
                        answer32(out, 0);
                        return S_OK;
                    }],
                ]),
            ],
        });
    };

    /**
     * The path a performance's music plays through. It names the mixer's
     * default output, which is where a segment's tracks already go, so this is
     * an object a program can hold and ask questions of.
     *
     * @param {number} type @param {number} channels
     */
    const createAudioPath = (type, channels)=>{
        const path = {
            /** @type {any} */
            object: null,
            /** @type {any} */
            buffer: null,
            /** Master volume in hundredths of a decibel, 0 = full. */
            volume: 0,
            pan: 0,
            frequency: 44100,
            gain: 1,
        };
        path.object = createComObject(ids.IID_DIRECTMUSIC_AUDIOPATH, {
            interfaces: [describe(ids.IID_DIRECTMUSIC_AUDIOPATH, [
                // The buffer a stage names is where a program sets the music's
                // volume; anything else is a part of the graph this engine
                // does not build, and is refused by name so the program can
                // tell the two apart.
                ['HRESULT GetObjectInPath(DWORD dwPChannel, DWORD dwStage, DWORD dwBuffer, '
                    + 'REFGUID guidObject, DWORD dwIndex, REFGUID iidInterface, void '
                    + '**ppObject)', (_, [, stage, , , , iid, out])=>{
                    const wanted = guidAt(iid);
                    if (wanted === IID_IDirectSoundBuffer8 || wanted === IID_IDirectSoundBuffer)
                    {
                        path.buffer ??= createPathBuffer(path);
                        answerPtr(out, publish(path.buffer, wanted));
                        return S_OK;
                    }
                    if (wanted === ids.IID_DIRECTMUSIC_AUDIOPATH || wanted === GUID_NULL)
                    {
                        answerPtr(out, publish(path.object, ids.IID_DIRECTMUSIC_AUDIOPATH));
                        return S_OK;
                    }
                    answerPtr(out, 0);
                    host.divergence?.('IDirectMusicAudioPath::GetObjectInPath',
                        `stage=0x${(stage >>> 0).toString(16)} iid=${wanted ?? '-'}`);
                    return E_NOINTERFACE;
                }],
                ['HRESULT Activate(BOOL fActivate)', ()=>S_OK],
                ['HRESULT SetVolume(long lVolume, DWORD dwDuration)', (_, [value])=>{
                    path.volume = value | 0;
                    path.gain = volumeToGain(path.volume);
                    return S_OK;
                }],
                ['HRESULT ConvertPChannel(DWORD dwPChannelIn, DWORD *pdwPChannelOut)',
                    (_, [, out])=>{
                        answer32(out, 0);
                        return S_OK;
                    }],
            ])],
            state: { type, channels },
        });
        (/** @type {any} */ (path.object)).dmusic = path;
        return path;
    };

    /**
     * The one port there is: the software synthesizer every Windows with
     * DirectMusic has, as dmusic.h's DMUS_PORTCAPS describes it. A program
     * asks for the default port, creates it, adds it to its performance and
     * activates it without checking each answer, so a system with no port
     * would leave it calling through a null pointer. What it plays still goes
     * through the performance, so the port itself only answers.
     *
     * @param {number} at
     */
    const writePortCaps = at=>{
        if (at === 0 || guest.u32(at) < ids.DMUS_PORTCAPS.SIZE)
        {
            return E_POINTER;
        }
        guest.fill(at + 4, 0, ids.DMUS_PORTCAPS.SIZE - 4);
        answer32(at + ids.DMUS_PORTCAPS.dwFlags, ids.DMUS_PC_SOFTWARESYNTH
            | ids.DMUS_PC_DLS | ids.DMUS_PC_DIRECTSOUND);
        putGuid(at + ids.DMUS_PORTCAPS.guidPort, ids.CLSID_DIRECTMUSIC_SYNTH);
        answer32(at + ids.DMUS_PORTCAPS.dwClass, ids.DMUS_PC_OUTPUTCLASS);
        answer32(at + ids.DMUS_PORTCAPS.dwType, ids.DMUS_PORT_USER_MODE_SYNTH);
        answer32(at + ids.DMUS_PORTCAPS.dwMemorySize, ids.DMUS_PC_SYSTEMMEMORY);
        answer32(at + ids.DMUS_PORTCAPS.dwMaxChannelGroups, 1000);
        answer32(at + ids.DMUS_PORTCAPS.dwMaxVoices, 1000);
        answer32(at + ids.DMUS_PORTCAPS.dwMaxAudioChannels, 2);
        guest.writeWide(at + ids.DMUS_PORTCAPS.wszDescription, 'Microsoft Synthesizer');
        return S_OK;
    };

    const createPort = ()=>{
        const port = { active: false, channelGroups: 1 };
        const object = createComObject(ids.IID_DIRECTMUSIC_PORT, {
            interfaces: [describe(ids.IID_DIRECTMUSIC_PORT, [
                ['HRESULT PlayBuffer(LPDIRECTMUSICBUFFER pBuffer)', ()=>S_OK],
                ['HRESULT SetReadNotificationHandle(HANDLE hEvent)', ()=>E_NOTIMPL],
                ['HRESULT Read(LPDIRECTMUSICBUFFER pBuffer)', ()=>E_NOTIMPL],
                ['HRESULT DownloadInstrument(IDirectMusicInstrument *pInstrument, '
                    + 'IDirectMusicDownloadedInstrument **ppDownloadedInstrument, '
                    + 'DMUS_NOTERANGE *pNoteRanges, DWORD dwNumNoteRanges)', ()=>E_NOTIMPL],
                ['HRESULT UnloadInstrument(IDirectMusicDownloadedInstrument '
                    + '*pDownloadedInstrument)', ()=>E_NOTIMPL],
                ['HRESULT GetLatencyClock(IReferenceClock **ppClock)', ()=>E_NOTIMPL],
                ['HRESULT GetRunningStats(LPDMUS_SYNTHSTATS pStats)', ()=>E_NOTIMPL],
                ['HRESULT Compact(void)', ()=>S_OK],
                ['HRESULT GetCaps(LPDMUS_PORTCAPS pPortCaps)', (_, [at])=>writePortCaps(at)],
                ['HRESULT DeviceIoControl(DWORD dwIoControlCode, LPVOID lpInBuffer, DWORD '
                    + 'nInBufferSize, LPVOID lpOutBuffer, DWORD nOutBufferSize, LPDWORD '
                    + 'lpBytesReturned, LPOVERLAPPED lpOverlapped)', ()=>E_NOTIMPL],
                ['HRESULT SetNumChannelGroups(DWORD dwChannelGroups)', (_, [count])=>{
                    port.channelGroups = count >>> 0;
                    return S_OK;
                }],
                ['HRESULT GetNumChannelGroups(LPDWORD pdwChannelGroups)', (_, [out])=>{
                    if (out === 0)
                    {
                        return E_POINTER;
                    }
                    answer32(out, port.channelGroups);
                    return S_OK;
                }],
                ['HRESULT Activate(BOOL fActivate)', (_, [active])=>{
                    port.active = active !== 0;
                    return S_OK;
                }],
                ['HRESULT SetChannelPriority(DWORD dwChannelGroup, DWORD dwChannel, DWORD '
                    + 'dwPriority)', ()=>S_OK],
                ['HRESULT GetChannelPriority(DWORD dwChannelGroup, DWORD dwChannel, LPDWORD '
                    + 'pdwPriority)', (_, [, , out])=>{
                    if (out === 0)
                    {
                        return E_POINTER;
                    }
                    answer32(out, ids.DAUD_STANDARD_VOICE_PRIORITY);
                    return S_OK;
                }],
                ['HRESULT SetDirectSound(LPDIRECTSOUND pDirectSound, LPDIRECTSOUNDBUFFER '
                    + 'pDirectSoundBuffer)', ()=>S_OK],
                ['HRESULT GetFormat(LPWAVEFORMATEX pWaveFormatEx, LPDWORD pdwWaveFormatExSize, '
                    + 'LPDWORD pdwBufferSize)', ()=>E_NOTIMPL],
            ])],
            state: port,
        });
        return object;
    };

    /** The DirectMusic object itself, for a program that asks for one. */
    const directMusicDefinition = ()=>{
        const methods = /** @type {ComMethodEntry[]} */ ([
            ['HRESULT EnumPort(DWORD dwIndex, LPDMUS_PORTCAPS pPortCaps)', (_, [index, caps])=>
                (index >>> 0) === 0 ? writePortCaps(caps) : S_FALSE],
            ['HRESULT CreateMusicBuffer(LPDMUS_BUFFERDESC pBufferDesc, LPDIRECTMUSICBUFFER '
                + '*ppBuffer, LPUNKNOWN pUnkOuter)', ()=>E_NOTIMPL],
            ['HRESULT CreatePort(REFCLSID rclsidPort, LPDMUS_PORTPARAMS pPortParams, '
                + 'LPDIRECTMUSICPORT *ppPort, LPUNKNOWN pUnkOuter)', (_, [clsid, , out, outer])=>{
                if (out === 0)
                {
                    return E_POINTER;
                }
                answerPtr(out, 0);
                if (outer !== 0)
                {
                    return CLASS_E_NOAGGREGATION;
                }
                const wanted = guidAt(clsid);
                if (wanted !== GUID_NULL && wanted !== ids.CLSID_DIRECTMUSIC_SYNTH)
                {
                    return DMUS_E_DRIVER_FAILED;
                }
                answerPtr(out, publish(createPort(), ids.IID_DIRECTMUSIC_PORT));
                return S_OK;
            }],
            ['HRESULT EnumMasterClock(DWORD dwIndex, LPDMUS_CLOCKINFO lpClockInfo)', ()=>S_FALSE],
            ['HRESULT GetMasterClock(LPGUID pguidClock, IReferenceClock **ppReferenceClock)',
                ()=>E_NOTIMPL],
            ['HRESULT SetMasterClock(REFGUID rguidClock)', ()=>E_NOTIMPL],
            ['HRESULT Activate(BOOL fActivate)', ()=>S_OK],
            ['HRESULT GetDefaultPort(LPGUID pguidPort)', (_, [out])=>{
                if (out === 0)
                {
                    return E_POINTER;
                }
                putGuid(out, ids.CLSID_DIRECTMUSIC_SYNTH);
                return S_OK;
            }],
            ['HRESULT SetDirectSound(LPDIRECTSOUND pDirectSound, HWND hWnd)', ()=>S_OK],
        ]);
        const eight = [...methods, /** @type {ComMethodEntry} */ (
            ['HRESULT SetExternalMasterClock(IReferenceClock *pClock)', ()=>E_NOTIMPL])];
        return {
            interfaces: [
                describe(ids.IID_DIRECTMUSIC8, eight),
                describe(ids.IID_DIRECTMUSIC, methods),
            ],
        };
    };

    /**
     * The performance: what a program plays segments through. One definition
     * per create, so each holds its own default path and volume.
     */
    const performanceDefinition = ()=>{
        /** @type {any} */
        let defaultPath = null;
        /** Master volume in hundredths of a decibel, 0 = full. */
        let masterVolume = 0;
        const masterGain = ()=>volumeToGain(masterVolume);

        /** @param {number} lo @param {number} hi */
        const join64 = (lo, hi)=>(lo >>> 0) + (hi >>> 0) * 0x100000000;

        /**
         * DMUS_SEGF_*: whether a segment joins what plays or replaces it, and
         * whether the replacement waits for the current one to end.
         *
         * A program of this era changes its music by naming the segment that
         * should play and when; the flags are how it says whether the new
         * piece is secondary (plays alongside), the next default boundary, or
         * queued behind the piece already playing.
         */
        const SEG_SECONDARY = 0x80;
        const SEG_QUEUE = 0x100;
        const SEG_DEFAULT = 0x4000;
        const SEG_MEASURE = 0x2000;
        const SEG_BEAT = 0x1000;
        const SEG_GRID = 0x800;
        const SEG_SEGMENTEND = 0x800000;

        /**
         * The performance's notification state.
         *
         * DirectMusic tells a program that a segment started, looped, is
         * nearly over or has ended by queueing a DMUS_NOTIFICATION_PMSG and
         * setting the event the program gave `SetNotificationHandle`; the
         * program wakes, reads the messages with `GetNotificationPMsg`, and
         * frees each with `FreePMsg`. A music manager of this era chains its
         * pieces exactly this way, so none of these is a stub.
         */
        const notifications = {
            /** The guest event to set when a message is queued. */
            handle: 0,
            /** @type {Set<string>} */
            types: new Set(),
            /** @type {{ guid: string, option: number, voice: any }[]} */
            queue: [],
            /** @type {Set<number>} */
            allocated: new Set(),
        };

        /** How long before a segment's end it is reported as nearly over. */
        let prepareTime = 1000;

        /** The primary voice, replaced rather than added to by name. */
        /** @type {any} */
        let primary = null;

        /**
         * A segment reached a point worth reporting. Queued and the program's
         * event set on the audio tick; a program waiting on the handle cannot
         * be the one to poll for it.
         *
         * @param {string} kind @param {any} voice
         */
        const onEvent = (kind, voice)=>{
            if (!notifications.handle
                || !notifications.types.has(ids.GUID_NOTIFICATION_SEGMENT))
            {
                return;
            }
            const option = kind === 'start' ? ids.DMUS_NOTIFICATION_SEGSTART
                : kind === 'end' ? ids.DMUS_NOTIFICATION_SEGEND
                    : kind === 'almostEnd' ? ids.DMUS_NOTIFICATION_SEGALMOSTEND
                        : ids.DMUS_NOTIFICATION_SEGLOOP;
            notifications.queue.push({ guid: ids.GUID_NOTIFICATION_SEGMENT, option, voice });
            host.signal?.(notifications.handle);
        };

        /**
         * How much of a voice is left to play, for a segment queued behind it.
         *
         * @param {any} voice
         */
        const remainingMs = voice=>{
            const length = voice?.program?.lengthMs ?? 0;
            if (!(length > 0))
            {
                return 0;
            }
            const elapsed = now() - voice.startedAt - voice.delayMs;
            const total = voice.plays === Infinity ? length : length * voice.plays;
            return Math.max(0, total - elapsed);
        };

        /**
         * Plays a segment, or a wave a program loaded itself, now or behind
         * the primary one.
         *
         * Never throws: a source that is not a segment or a wave is answered
         * with the error DirectMusic answers, because the program's next line
         * must run rather than the call ending the session.
         *
         * @param {number} source @param {any} segment @param {number} flags
         * @param {number} start @param {number} out @param {any} [thread]
         */
        const playSegment = async(source, segment, flags, start, out, thread)=>{
            // The state a program asks for is written before anything can
            // fail, so a play that is refused leaves null rather than whatever
            // the program's local held. DirectMusic's own manager reads this
            // output whatever the result, and a stale pointer there is followed
            // as though it named a segment state.
            answerPtr(out, 0);
            if (!segment || typeof segment.resolve !== 'function')
            {
                host.divergence?.('IDirectMusicPerformance::PlaySegment',
                    `the source is neither a segment nor a wave that can be played`
                    + ` (0x${source.toString(16)} is ${describeSource(source)})`);
                return E_INVALIDARG;
            }
            /** @type {import('./player.js').WaveProgram | null} */
            let program;
            try
            {
                program = await segment.resolve(thread, true);
            }
            catch (e){
                host.divergence?.('IDirectMusicPerformance::PlaySegment',
                    `the source could not be resolved: ${e instanceof Error ? e.message : e}`);
                return E_FAIL;
            }
            if (!program)
            {
                host.divergence?.('IDirectMusicPerformance::PlaySegment',
                    'the source has no samples to play');
                return E_INVALIDARG;
            }
            const secondary = (flags & SEG_SECONDARY) !== 0;
            const queued = (flags & (SEG_SEGMENTEND | SEG_QUEUE)) !== 0;
            let delayMs = start > 0 ? start : 0;
            // A piece queued behind the primary one begins where the primary
            // ends. Without measures to align to, its end is the boundary a
            // program of this era queues against.
            if (!secondary && queued && primary)
            {
                delayMs = Math.max(delayMs, remainingMs(primary));
            }
            if (!secondary && !queued && primary)
            {
                player.stop(primary);
            }
            const frame = { voice: null };
            const state = createSegmentState(segment.object, ()=>segment.startPoint(), frame);
            const voice = player.start(program, {
                delayMs,
                plays: segment.plays(),
                volume: masterGain() * (defaultPath?.gain ?? 1),
                segment,
                state,
                prepareMs: prepareTime,
                onEvent,
            });
            frame.voice = voice;
            state.voice = voice;
            voice.state = state;
            if (!secondary)
            {
                primary = voice;
            }
            void (flags & (SEG_DEFAULT | SEG_MEASURE | SEG_BEAT | SEG_GRID));
            answerPtr(out, publish(state.object, ids.IID_DIRECTMUSIC_SEGMENTSTATE8));
            return S_OK;
        };

        /**
         * The DirectMusic object a performance starts with: one the program has is kept, and one
         * is made where its pointer is null (Wine's dmime.c test_performance_InitAudio).
         *
         * @param {number} music  an IDirectMusic**, or null
         */
        const musicFor = music=>{
            if (music !== 0 && guest.ptr(music) === 0)
            {
                const made = createComObject(ids.CLSID_DIRECTMUSIC, directMusicDefinition());
                answerPtr(music, publish(made, ids.IID_DIRECTMUSIC));
            }
        };

        /**
         * Allocates one guest DMUS_NOTIFICATION_PMSG for the next queued
         * event, or 0 when nothing is waiting.
         */
        const nextNotification = ()=>{
            const event = notifications.queue.shift();
            if (!event)
            {
                return 0;
            }
            const size = NOTIFICATION.SIZE;
            const address = host.allocate?.(size) ?? 0;
            if (address === 0)
            {
                return 0;
            }
            notifications.allocated.add(address);
            guest.fill(address, 0, size);
            answer32(address + NOTIFICATION.dwSize, size);
            const ms = now();
            answer64(address + NOTIFICATION.rtTime, Math.round(ms * 10000));
            answer32(address + NOTIFICATION.mtTime, Math.round(ms * PPQ * 2 / 1000));
            answer32(address + NOTIFICATION.dwFlags,
                ids.DMUS_PMSGF_REFTIME | ids.DMUS_PMSGF_MUSICTIME);
            answer32(address + NOTIFICATION.dwType, ids.DMUS_PMSGT_NOTIFICATION);
            const state = event.voice?.state;
            answerPtr(address + NOTIFICATION.punkUser,
                state ? publish(state.object, ids.IID_DIRECTMUSIC_SEGMENTSTATE8) : 0);
            putGuid(address + NOTIFICATION.guidNotificationType,
                event.guid);
            answer32(address + NOTIFICATION.dwNotificationOption, event.option);
            return address;
        };

        const methods = /** @type {ComMethodEntry[]} */ ([
            ['HRESULT Init(IDirectMusic **ppDirectMusic, LPDIRECTSOUND pDirectSound, HWND hWnd)',
                (_, [music])=>{
                    if (!(host.device?.() ?? true))
                    {
                        return DSERR_NODRIVER;
                    }
                    musicFor(music);
                    return S_OK;
                }],
            ['HRESULT PlaySegment(IDirectMusicSegment *pSegment, DWORD dwFlags, __int64 '
                + 'i64StartTime, IDirectMusicSegmentState **ppSegmentState)',
            (_, [source, flags, lo, hi, out])=>playSegment(
                source, apiOf(source), flags >>> 0, join64(lo, hi), out,
                host.callerThread?.())],
            ['HRESULT Stop(IDirectMusicSegment *pSegment, IDirectMusicSegmentState '
                + '*pSegmentState, MUSIC_TIME mtTime, DWORD dwFlags)', (_, [source, state])=>{
                if (state !== 0)
                {
                    return stopVoice(apiOf(state));
                }
                if (source !== 0)
                {
                    return stopVoice(apiOf(source));
                }
                // Neither named: the primary segment is the one meant.
                const stopped = player.playing((/** @type {any} */ v)=>v === primary);
                player.stopWhere((/** @type {any} */ v)=>v === primary);
                primary = null;
                return stopped ? S_OK : S_FALSE;
            }],
            ['HRESULT GetSegmentState(IDirectMusicSegmentState **ppSegmentState, MUSIC_TIME '
                + 'mtTime)', (_, [out])=>{
                const voice = player.voices()[0];
                if (!voice || out === 0)
                {
                    return E_FAIL;
                }
                answerPtr(out, publish(voice.state.object, ids.IID_DIRECTMUSIC_SEGMENTSTATE8));
                return S_OK;
            }],
            ['HRESULT SetPrepareTime(DWORD dwMilliSeconds)', (_, [value])=>{
                prepareTime = value >>> 0;
                return S_OK;
            }],
            ['HRESULT GetPrepareTime(DWORD *pdwMilliSeconds)', (_, [out])=>{
                answer32(out, prepareTime);
                return S_OK;
            }],
            ['HRESULT SetBumperLength(DWORD dwMilliSeconds)', ()=>S_OK],
            ['HRESULT GetBumperLength(DWORD *pdwMilliSeconds)', (_, [out])=>{
                answer32(out, 0);
                return S_OK;
            }],
            ['HRESULT SendPMsg(DMUS_PMSG *pPMSG)', ()=>S_OK],
            ['HRESULT MusicToReferenceTime(MUSIC_TIME mtTime, REFERENCE_TIME *prtTime)',
                (_, [mt, out])=>{
                    if (out === 0)
                    {
                        return E_POINTER;
                    }
                    answer64(out, mt * 10000);
                    return S_OK;
                }],
            ['HRESULT ReferenceToMusicTime(REFERENCE_TIME rtTime, MUSIC_TIME *pmtTime)',
                (_, [lo, hi, out])=>{
                    if (out === 0)
                    {
                        return E_POINTER;
                    }
                    answer32(out, Math.floor(join64(lo, hi) / 10000));
                    return S_OK;
                }],
            ['HRESULT IsPlaying(IDirectMusicSegment *pSegment, IDirectMusicSegmentState '
                + '*pSegState)', (_, [segment, state])=>{
                const a = state !== 0 ? apiOf(state) : null;
                const b = segment !== 0 ? apiOf(segment) : null;
                if (!a && !b)
                {
                    return player.voices().length > 0 ? S_OK : S_FALSE;
                }
                const hit = player.playing((/** @type {any} */ v)=>
                    v.state === a || v.segment === a || v.state === b || v.segment === b);
                return hit ? S_OK : S_FALSE;
            }],
            ['HRESULT GetTime(REFERENCE_TIME *prtNow, MUSIC_TIME *pmtNow)',
                (_, [reference, music])=>{
                    const ms = now();
                    if (reference !== 0)
                    {
                        answer64(reference, Math.round(ms * 10000));
                    }
                    if (music !== 0)
                    {
                        answer32(music, Math.round(ms * PPQ * 2 / 1000));
                    }
                    return S_OK;
                }],
            ['HRESULT AllocPMsg(ULONG cb, DMUS_PMSG **ppPMSG)', (_, [size, out])=>{
                if (out === 0)
                {
                    return E_POINTER;
                }
                const bytes = (size >>> 0) || NOTIFICATION.SIZE;
                const address = host.allocate?.(bytes) ?? 0;
                if (address === 0)
                {
                    return E_OUTOFMEMORY;
                }
                guest.fill(address, 0, bytes);
                answer32(address + NOTIFICATION.dwSize, bytes);
                notifications.allocated.add(address);
                answerPtr(out, address);
                return S_OK;
            }],
            ['HRESULT FreePMsg(DMUS_PMSG *pPMSG)', (_, [message])=>{
                if (message === 0)
                {
                    return E_POINTER;
                }
                if (notifications.allocated.delete(message))
                {
                    host.free?.(message);
                }
                return S_OK;
            }],
            ['HRESULT GetGraph(IDirectMusicGraph **ppGraph)', ()=>E_FAIL],
            ['HRESULT SetGraph(IDirectMusicGraph *pGraph)', ()=>E_NOTIMPL],
            ['HRESULT SetNotificationHandle(HANDLE hNotification, REFERENCE_TIME rtMinimum)',
                (_, [handle])=>{
                    notifications.handle = handle >>> 0;
                    return S_OK;
                }],
            ['HRESULT GetNotificationPMsg(DMUS_NOTIFICATION_PMSG **ppNotificationPMsg)',
                (_, [out])=>{
                    if (out === 0)
                    {
                        return E_POINTER;
                    }
                    const address = nextNotification();
                    answerPtr(out, address);
                    return address !== 0 ? S_OK : S_FALSE;
                }],
            ['HRESULT AddNotificationType(REFGUID rguidNotificationType)', (_, [guid])=>{
                const type = guidAt(guid);
                if (type)
                {
                    notifications.types.add(type);
                }
                return S_OK;
            }],
            ['HRESULT RemoveNotificationType(REFGUID rguidNotificationType)', (_, [guid])=>{
                const type = guidAt(guid);
                if (type)
                {
                    notifications.types.delete(type);
                }
                return S_OK;
            }],
            ['HRESULT AddPort(IDirectMusicPort *pPort)', ()=>S_OK],
            ['HRESULT RemovePort(IDirectMusicPort *pPort)', ()=>S_OK],
            ['HRESULT AssignPChannelBlock(DWORD dwBlockNum, IDirectMusicPort *pPort, DWORD '
                + 'dwGroup)', ()=>S_OK],
            ['HRESULT AssignPChannel(DWORD dwPChannel, IDirectMusicPort *pPort, DWORD dwGroup, '
                + 'DWORD dwMChannel)', ()=>S_OK],
            ['HRESULT PChannelInfo(DWORD dwPChannel, IDirectMusicPort **ppPort, DWORD '
                + '*pdwGroup, DWORD *pdwMChannel)', ()=>E_INVALIDARG],
            ['HRESULT DownloadInstrument(IDirectMusicInstrument *pInst, DWORD dwPChannel, '
                + 'IDirectMusicDownloadedInstrument **ppDownInst, DMUS_NOTERANGE '
                + '*pNoteRanges, DWORD dwNumNoteRanges, IDirectMusicPort **ppPort, DWORD '
                + '*pdwGroup, DWORD *pdwMChannel)', ()=>E_NOTIMPL],
            ['HRESULT Invalidate(MUSIC_TIME mtTime, DWORD dwFlags)', ()=>S_OK],
            ['HRESULT GetParam(REFGUID rguidType, DWORD dwGroupBits, DWORD dwIndex, MUSIC_TIME '
                + 'mtTime, MUSIC_TIME *pmtNext, void *pParam)', ()=>E_NOTIMPL],
            ['HRESULT SetParam(REFGUID rguidType, DWORD dwGroupBits, DWORD dwIndex, MUSIC_TIME '
                + 'mtTime, void *pParam)', ()=>E_NOTIMPL],
            ['HRESULT GetGlobalParam(REFGUID rguidType, void *pParam, DWORD dwSize)',
                (_, [guid, out])=>{
                    if (guidAt(guid) === ids.GUID_PERF_MASTER_VOLUME && out !== 0)
                    {
                        answer32(out, masterVolume);
                    }
                    return S_OK;
                }],
            ['HRESULT SetGlobalParam(REFGUID rguidType, void *pParam, DWORD dwSize)',
                (_, [guid, param])=>{
                    if (guidAt(guid) === ids.GUID_PERF_MASTER_VOLUME && param !== 0)
                    {
                        masterVolume = guest.u32(param) | 0;
                    }
                    return S_OK;
                }],
            ['HRESULT GetLatencyTime(REFERENCE_TIME *prtTime)', (_, [out])=>{
                answer64(out, 0);
                return S_OK;
            }],
            ['HRESULT GetQueueTime(REFERENCE_TIME *prtTime)', (_, [out])=>{
                answer64(out, 0);
                return S_OK;
            }],
            ['HRESULT AdjustTime(REFERENCE_TIME rtAmount)', (_, [lo, hi, out])=>{
                answer64(out, join64(lo, hi));
                return S_OK;
            }],
            ['HRESULT CloseDown(void)', ()=>{
                player.stopAll();
                primary = null;
                return S_OK;
            }],
            ['HRESULT GetResolvedTime(REFERENCE_TIME rtTime, REFERENCE_TIME *prtResolved, DWORD '
                + 'dwTimeResolveFlags)', (_, [lo, hi, out])=>{
                if (out === 0)
                {
                    return E_POINTER;
                }
                answer64(out, join64(lo, hi));
                return S_OK;
            }],
            ['HRESULT MIDIToMusic(BYTE bMIDIValue, DMUS_CHORD_KEY *pChord, BYTE bPlayMode, BYTE '
                + 'bChordLevel, WORD *pwMusicValue)', ()=>E_NOTIMPL],
            ['HRESULT MusicToMIDI(WORD wMusicValue, DMUS_CHORD_KEY *pChord, BYTE bPlayMode, '
                + 'BYTE bChordLevel, BYTE *pbMIDIValue)', ()=>E_NOTIMPL],
            ['HRESULT TimeToRhythm(MUSIC_TIME mtTime, DMUS_TIMESIGNATURE *pTimeSig, WORD '
                + '*pwMeasure, BYTE *pbBeat, BYTE *pbGrid, short *pnOffset)', ()=>E_NOTIMPL],
            ['HRESULT RhythmToTime(WORD wMeasure, BYTE bBeat, BYTE bGrid, short nOffset, '
                + 'DMUS_TIMESIGNATURE *pTimeSig, MUSIC_TIME *pmtTime)', ()=>E_NOTIMPL],
        ]);

        const eightMethods = /** @type {ComMethodEntry[]} */ ([
            ['HRESULT InitAudio(IDirectMusic **ppDirectMusic, IDirectSound **ppDirectSound, '
                + 'HWND hWnd, DWORD dwDefaultPathType, DWORD dwPChannelCount, DWORD '
                + 'dwFlags, DMUS_AUDIOPARAMS *pParams)', (_, [music, sound, , type, channels])=>{
                if (!(host.device?.() ?? true))
                {
                    return DSERR_NODRIVER;
                }
                defaultPath = createAudioPath(type >>> 0, channels >>> 0);
                musicFor(music);
                if (sound !== 0 && guest.ptr(sound) === 0)
                {
                    host.divergence?.('IDirectMusicPerformance8::InitAudio',
                        'the DirectSound object asked for is not made: its pointer stays null');
                }
                return S_OK;
            }],
            ['HRESULT PlaySegmentEx(IUnknown *pSource, WCHAR *pwzSegmentName, IUnknown '
                + '*pTransition, DWORD dwFlags, __int64 i64StartTime, '
                + 'IDirectMusicSegmentState **ppSegmentState, IUnknown *pFrom, IUnknown '
                + '*pAudioPath)', (_, [source, , , flags, lo, hi, out])=>playSegment(
                source, apiOf(source), flags >>> 0, join64(lo, hi), out,
                host.callerThread?.())],
            ['HRESULT StopEx(IUnknown *pObjectToStop, __int64 i64StopTime, DWORD dwFlags)',
                (_, [item])=>{
                    if (item === 0)
                    {
                        player.stopAll();
                        primary = null;
                        return S_OK;
                    }
                    return stopVoice(apiOf(item));
                }],
            ['HRESULT ClonePMsg(DMUS_PMSG *pSourcePMSG, DMUS_PMSG **ppCopyPMSG)', ()=>E_NOTIMPL],
            ['HRESULT CreateAudioPath(IUnknown *pSourceConfig, BOOL fActivate, '
                + 'IDirectMusicAudioPath **ppNewPath)', (_, [, , out])=>{
                if (out === 0)
                {
                    return E_POINTER;
                }
                const path = createAudioPath(0, 0);
                answerPtr(out, publish(path.object, ids.IID_DIRECTMUSIC_AUDIOPATH));
                return S_OK;
            }],
            ['HRESULT CreateStandardAudioPath(DWORD dwType, DWORD dwPChannelCount, BOOL '
                + 'fActivate, IDirectMusicAudioPath **ppNewPath)', (_, [type, channels, , out])=>{
                if (out === 0)
                {
                    return E_POINTER;
                }
                const path = createAudioPath(type >>> 0, channels >>> 0);
                answerPtr(out, publish(path.object, ids.IID_DIRECTMUSIC_AUDIOPATH));
                return S_OK;
            }],
            ['HRESULT SetDefaultAudioPath(IDirectMusicAudioPath *pAudioPath)', (_, [path])=>{
                defaultPath = apiOf(path);
                return S_OK;
            }],
            ['HRESULT GetDefaultAudioPath(IDirectMusicAudioPath **ppAudioPath)', (_, [out])=>{
                if (out === 0)
                {
                    return E_POINTER;
                }
                answer32(out, defaultPath
                    ? publish(defaultPath.object, ids.IID_DIRECTMUSIC_AUDIOPATH) : 0);
                return S_OK;
            }],
            ['HRESULT GetParamEx(REFGUID rguidType, DWORD dwTrackID, DWORD dwGroupBits, DWORD '
                + 'dwIndex, MUSIC_TIME mtTime, MUSIC_TIME *pmtNext, void *pParam)', ()=>E_NOTIMPL],
        ]);

        /** @param {any} target */
        const stopVoice = target=>{
            if (!target)
            {
                return S_FALSE;
            }
            let stopped = false;
            let stoppedPrimary = false;
            player.stopWhere((/** @type {any} */ voice)=>{
                const hit = voice.segment === target || voice.state === target;
                stopped ||= hit;
                stoppedPrimary ||= hit && voice === primary;
                return hit;
            });
            if (stoppedPrimary)
            {
                primary = null;
            }
            return stopped ? S_OK : S_FALSE;
        };

        return {
            interfaces: [
                describe(ids.IID_DIRECTMUSIC_PERFORMANCE8, [...methods, ...eightMethods]),
                describe(ids.IID_DIRECTMUSIC_PERFORMANCE, methods),
            ],
        };
    };

    /** The loader a program asks for objects by name or descriptor. */
    const loaderDefinition = ()=>{
        /** @param {string} path */
        const dirOf = path=>{
            const at = Math.max(path.lastIndexOf('\\'), path.lastIndexOf('/'));
            return at <= 0 ? '' : path.slice(0, at);
        };
        /**
         * A descriptor's fields, each only when dwValidData says it was filled
         * in: a program sets the flags for what it wrote and leaves the rest
         * of the structure as its stack had it, so a field read without its
         * flag is a stale length or pointer, not a request.
         *
         * @param {number} address
         */
        const readDescriptor = address=>{
            const valid = guest.u32(address + OBJECTDESC.dwValidData);
            const inMemory = (valid & ids.DMUS_OBJ.MEMORY) !== 0;
            return {
                name: (valid & ids.DMUS_OBJ.NAME) !== 0
                    ? guest.wstr(address + OBJECTDESC.wszName, ids.MAX_NAME * 2) : '',
                filename: (valid & ids.DMUS_OBJ.FILENAME) !== 0
                    ? guest.wstr(address + OBJECTDESC.wszFileName, ids.MAX_FILE * 2) : '',
                memLength: inMemory ? guest.u32(address + OBJECTDESC.llMemLength)
                    + guest.u32(address + OBJECTDESC.llMemLength + 4) * 0x100000000 : 0,
                memData: inMemory ? guest.ptr(address + OBJECTDESC.pbMemData) : 0,
                stream: (valid & ids.DMUS_OBJ.STREAM) !== 0
                    ? guest.ptr(address + OBJECTDESC.pStream) : 0,
            };
        };

        /**
         * @param {number} iid @param {Source} bytes @param {string} dir
         * @param {number} out
         */
        const finishLoad = (iid, bytes, dir, out)=>{
            const wanted = iid === 0 ? ids.IID_DIRECTMUSIC_SEGMENT8 : guidAt(iid);
            const allowed = [ids.IID_DIRECTMUSIC_SEGMENT, ids.IID_DIRECTMUSIC_SEGMENT8,
                ids.IID_DIRECTMUSIC_OBJECT, ids.IID_IPERSIST_STREAM, GUID_NULL];
            if (!allowed.includes(/** @type {string} */ (wanted)))
            {
                return E_NOINTERFACE;
            }
            const segment = createSegmentObject(bytes, dir);
            const chosen = wanted === GUID_NULL ? ids.IID_DIRECTMUSIC_SEGMENT8
                : /** @type {string} */ (wanted);
            const pointer = publish(segment.object, chosen);
            if (pointer === 0)
            {
                return E_OUTOFMEMORY;
            }
            answerPtr(out, pointer);
            return S_OK;
        };

        const methods = /** @type {ComMethodEntry[]} */ ([
            ['HRESULT GetObject(LPDMUS_OBJECTDESC pDesc, REFIID riid, LPVOID *ppv)',
                (_, [descriptor, iid, out])=>{
                    if (descriptor === 0 || out === 0)
                    {
                        return E_POINTER;
                    }
                    answerPtr(out, 0);
                    const desc = readDescriptor(descriptor);
                    if (desc.memData !== 0 && desc.memLength > 0)
                    {
                        return finishLoad(iid, fromGuest(desc.memData, desc.memLength),
                            '', out);
                    }
                    // A segment is parsed while its file is read; it keeps what it parsed.
                    if (desc.filename !== '')
                    {
                        return withLoadedFile(desc.filename, '',
                            bytes=>finishLoad(iid, bytes, dirOf(desc.filename), out))
                            .then(code=>code ?? E_FAIL);
                    }
                    if (desc.name !== '')
                    {
                        return withLoadedFile(desc.name, '', bytes=>finishLoad(iid, bytes, '', out))
                            .then(code=>code ?? E_FAIL);
                    }
                    if (desc.stream !== 0)
                    {
                        host.divergence?.('IDirectMusicLoader::GetObject',
                            'loading from an IStream is not implemented');
                        return E_NOTIMPL;
                    }
                    return E_INVALIDARG;
                }],
            ['HRESULT SetObject(LPDMUS_OBJECTDESC pDesc)', ()=>S_OK],
            ['HRESULT SetSearchDirectory(REFGUID rguidClass, WCHAR *pwzPath, BOOL fClear)',
                (_, [guid, path])=>{
                    void guid;
                    if (path === 0)
                    {
                        return E_POINTER;
                    }
                    const wanted = guest.wstr(path, ids.MAX_FILE * 2);
                    const changed = wanted !== searchDirectory;
                    searchDirectory = wanted;
                    return changed ? S_OK : S_FALSE;
                }],
            ['HRESULT ScanDirectory(REFGUID rguidClass, WCHAR *pwzFileExtension, WCHAR '
                + '*pwzScanFileName)', ()=>S_FALSE],
            ['HRESULT CacheObject(IDirectMusicObject *pObject)', ()=>S_OK],
            ['HRESULT ReleaseObject(IDirectMusicObject *pObject)', ()=>S_OK],
            // Nothing is cached: an object is loaded again each time it is asked for.
            ['HRESULT ClearCache(REFGUID rguidClass)', ()=>S_OK],
            ['HRESULT EnableCache(REFGUID rguidClass, BOOL fEnable)', ()=>S_FALSE],
            ['HRESULT EnumObject(REFGUID rguidClass, DWORD dwIndex, LPDMUS_OBJECTDESC pDesc)',
                ()=>S_FALSE],
        ]);
        const eightMethods = /** @type {ComMethodEntry[]} */ ([
            ['void CollectGarbage(void)', ()=>S_OK],
            ['HRESULT ReleaseObjectByUnknown(IUnknown *pObject)', ()=>S_OK],
            ['HRESULT LoadObjectFromFile(REFGUID rguidClassID, REFIID iidInterfaceID, WCHAR '
                + '*pwzFilePath, void **ppObject)', (_, [, iid, path, out])=>{
                if (out === 0)
                {
                    return E_POINTER;
                }
                answerPtr(out, 0);
                if (path === 0)
                {
                    return E_INVALIDARG;
                }
                const name = guest.wstr(path, ids.MAX_FILE * 2);
                return withLoadedFile(name, '', bytes=>finishLoad(iid, bytes, dirOf(name), out))
                    .then(code=>code ?? E_FAIL);
            }],
        ]);
        return {
            interfaces: [
                describe(ids.IID_DIRECTMUSIC_LOADER8, [...methods, ...eightMethods]),
                describe(ids.IID_DIRECTMUSIC_LOADER, methods),
            ],
        };
    };

    return {
        performance: performanceDefinition,
        loader: loaderDefinition,
        directMusic: directMusicDefinition,
        /** A wave the loader makes for a segment's reference. */
        wave: waveDefinition,
        /** An empty segment, for a program that makes one by class id. */
        segment: ()=>segmentDefinition(null, ''),
        /** One turn of the clock for every performance's voices. */
        tick: ()=>player.tick(),
        dispose(){
            // The mixer's close/letGo distinguishes a child from a replaced
            // process. Closing a replaced track here could close its successor.
            player.discard();
            store.dispose();
        },
        diagnostics: ()=>({ ...player.diagnostics(), waveBytes: store.bytes }),
        /** A segment made by the loader, kept for tests and for the report. */
        createSegment: createSegmentObject,
    };
}

/** A segment with nothing in it, for a segment made by class id alone. */
function emptySegment(){
    return {
        header: { repeats: 0, length: 0, playStart: 0, loopStart: 0, loopEnd: 0,
            resolution: PPQ, refLength: 0 },
        waves: [],
        tempo: [],
        trackCount: 0,
    };
}
