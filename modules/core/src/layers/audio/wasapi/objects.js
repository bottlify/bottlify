/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * WASAPI in shared mode, render only: the device enumerator, the one render
 * endpoint it names, and the audio client a program streams through.
 *
 * A program that plays through WASAPI never links it; it asks for the
 * enumerator by CLSID, walks to the default endpoint, activates an audio client
 * on it and runs a thread that waits on an event, asks how much room is left
 * and writes that much. So the part that has to be right is the timing
 * contract: the event is set once a period while there is room, the padding is
 * what is still queued, and a buffer handed back is queued behind it.
 *
 * What the client plays through is a mixer track, the same one DirectSound's
 * buffers and the wave-out device use, so a program that streams music here and
 * plays effects there is added together by one mixer. The track takes 8 and 16
 * bit PCM; the client converts float and wider integers to 16 bit on
 * `ReleaseBuffer`, which is the one place the samples are touched.
 *
 * The device model is the mixer's: padding is what the track has not yet
 * played. With nothing reading the far end there is no track, and the same
 * contract is kept against the guest's clock instead, so a program that waits
 * on its event does not hang on a build with no sound device.
 */

import { createComObject } from '../../win32/ole32/objects.js';
import { readGuid, writeGuid } from '../../win32/ole32/guid.js';
import * as ids from './ids.js';

/** The endpoint's id, in the form an MMDevice id has. */
const ENDPOINT_ID = '{0.0.0.00000000}.{6A5C1D0E-3B1F-4C73-9B0A-4E2F1D7C8A01}';

/** The period of the shared engine: 10 ms, in 100 ns units. */
const PERIOD_HNS = 100000;
const MINIMUM_PERIOD_HNS = 30000;

/**
 * The longest buffer a client is given, as a share of the mixer's 200 ms
 * backlog: a longer one makes the mixer drop what a program wrote in good
 * faith, so the program is told the size it can actually have.
 */
const BUFFER_SHARE = 0.75;

/**
 * @typedef {Object} WasapiHost
 * @property {{ registerClass: (clsid: string, factory: () => any) => void }} registry
 * @property {{ readBytes: (address: number, length: number) => Uint8Array,
 *              writeBytes: (address: number, bytes: Uint8Array) => void }} memory
 * @property {(object: any, iid: string) => number} [publishInterface]
 * @property {(bytes: number) => number} [allocate]  Guest memory, the task heap.
 * @property {() => number} [now]        The guest's clock, in milliseconds.
 * @property {(handle: number) => void} [signal]  Sets a guest event.
 * @property {() => any} [output]        The mixer, or null when nothing drains it.
 * @property {(api: string, detail: string) => void} [divergence]
 */

/**
 * @typedef {Object} StreamFormat
 * @property {number} channels
 * @property {number} sampleRate
 * @property {number} bits
 * @property {boolean} float
 * @property {number} blockAlign
 */

/** @param {number} value */
function u32(value){
    return new Uint8Array([value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff,
        value >>> 24 & 0xff]);
}

/**
 * @param {string} id
 * @param {[string, number, ((object: any, args: number[]) => any)?][]} methods
 */
function describe(id, methods){
    return {
        id,
        methods: methods.map(([name, argBytes, invoke])=>({ name, argBytes, invoke })),
    };
}

/** @param {WasapiHost} host */
export function createWasapi(host){
    const memory = host.memory;
    const now = host.now ?? (()=>Date.now());
    const guidMemory = {
        readMemory: (/** @type {number} */ a, /** @type {number} */ l)=>memory.readBytes(a >>> 0, l),
        writeMemory: (/** @type {number} */ a, /** @type {Uint8Array} */ b)=>
            memory.writeBytes(a >>> 0, b),
    };
    /** @param {number} address */
    const guidAt = address=>(address >>> 0) === 0 ? null : readGuid(guidMemory, address >>> 0);
    /** @param {number} address @param {number} value */
    const writeU32 = (address, value)=>{
        if ((address >>> 0) !== 0)
        {
            memory.writeBytes(address >>> 0, u32(value));
        }
    };
    /** @param {number} address @param {number} value  A 64-bit integer. */
    const writeU64 = (address, value)=>{
        if ((address >>> 0) !== 0)
        {
            memory.writeBytes(address >>> 0, u32(value % 0x100000000));
            memory.writeBytes((address >>> 0) + 4, u32(Math.floor(value / 0x100000000)));
        }
    };
    /** @param {number} low @param {number} high  Two halves of a signed 64-bit argument. */
    const int64 = (low, high)=>(high | 0) * 0x100000000 + (low >>> 0);
    /** @param {any} object @param {string} iid */
    const publish = (object, iid)=>(host.publishInterface?.(object, iid) ?? 0) >>> 0;
    /** @param {string} text  A wide string in guest memory the caller frees. */
    const wideString = text=>{
        const bytes = new Uint8Array((text.length + 1) * 2);
        for (let i = 0; i < text.length; i++)
        {
            bytes[i * 2] = text.charCodeAt(i) & 0xff;
            bytes[i * 2 + 1] = text.charCodeAt(i) >> 8;
        }
        const address = host.allocate?.(bytes.length) ?? 0;
        if (address !== 0)
        {
            memory.writeBytes(address, bytes);
        }
        return address >>> 0;
    };

    const counters = {
        clients: 0, initialized: 0, starts: 0, events: 0, releasedFrames: 0, silentFrames: 0,
        tooLarge: 0, peakPadding: 0, rejectedFormats: 0, peak: 0, nonZeroSamples: 0,
    };
    /** @type {Set<any>} */
    const clients = new Set();

    /** The shared engine's mix format: what GetMixFormat answers with. */
    const mixFormat = ()=>({
        channels: 2,
        sampleRate: host.output?.()?.sampleRate ?? 48000,
        bits: 32,
        float: true,
        blockAlign: 8,
    });

    /**
     * A WAVEFORMATEXTENSIBLE in guest memory, for a caller to free with
     * CoTaskMemFree.
     *
     * @param {StreamFormat} format
     * @returns {number}
     */
    const writeFormat = format=>{
        const address = host.allocate?.(40) ?? 0;
        if (address === 0)
        {
            return 0;
        }
        const bytes = new Uint8Array(40);
        const view = new DataView(bytes.buffer);
        view.setUint16(0, ids.WAVE_FORMAT_EXTENSIBLE, true);
        view.setUint16(2, format.channels, true);
        view.setUint32(4, format.sampleRate, true);
        view.setUint32(8, format.sampleRate * format.blockAlign, true);
        view.setUint16(12, format.blockAlign, true);
        view.setUint16(14, format.bits, true);
        view.setUint16(16, 22, true);
        view.setUint16(18, format.bits, true);
        view.setUint32(20, format.channels === 1 ? 4 : 3, true);
        memory.writeBytes(address, bytes);
        writeGuid(guidMemory, address + 24, format.float ? ids.SUBTYPE_IEEE_FLOAT
            : ids.SUBTYPE_PCM);
        return address;
    };

    /**
     * What the program describes with a WAVEFORMATEX, or null for one this
     * client cannot play.
     *
     * @param {number} at
     * @returns {StreamFormat | null}
     */
    const readFormat = at=>{
        if ((at >>> 0) === 0)
        {
            return null;
        }
        const head = memory.readBytes(at >>> 0, 18);
        const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
        let tag = view.getUint16(0, true);
        const channels = view.getUint16(2, true);
        const sampleRate = view.getUint32(4, true);
        const blockAlign = view.getUint16(12, true);
        const bits = view.getUint16(14, true);
        if (tag === ids.WAVE_FORMAT_EXTENSIBLE && view.getUint16(16, true) >= 22)
        {
            const sub = guidAt((at >>> 0) + 24);
            tag = sub === ids.SUBTYPE_IEEE_FLOAT ? ids.WAVE_FORMAT_IEEE_FLOAT
                : sub === ids.SUBTYPE_PCM ? ids.WAVE_FORMAT_PCM : 0;
        }
        const float = tag === ids.WAVE_FORMAT_IEEE_FLOAT;
        const integer = tag === ids.WAVE_FORMAT_PCM;
        // The mixer folds one or two channels; more would be a downmix this
        // layer has no rule for, and a program told "unsupported" picks another.
        if (!(float && bits === 32) && !(integer && [8, 16, 24, 32].includes(bits)))
        {
            return null;
        }
        if ((channels !== 1 && channels !== 2) || sampleRate < 1000 || sampleRate > 384000
            || blockAlign !== channels * bits / 8)
        {
            return null;
        }
        return { channels, sampleRate, bits, float, blockAlign };
    };

    /**
     * Interleaved guest frames as the 16-bit PCM the mixer's track takes.
     *
     * @param {Uint8Array} bytes @param {StreamFormat} format
     * @param {number} frames @param {boolean} silent
     * @returns {Uint8Array}
     */
    const toPcm16 = (bytes, format, frames, silent)=>{
        const count = frames * format.channels;
        if (format.bits === 8 && !silent)
        {
            return bytes.subarray(0, count);
        }
        const out = new Uint8Array(count * (format.bits === 8 ? 1 : 2));
        if (silent)
        {
            if (format.bits === 8)
            {
                out.fill(128);
            }
            return out;
        }
        if (format.bits === 16)
        {
            return bytes.subarray(0, count * 2);
        }
        const input = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const output = new DataView(out.buffer);
        for (let i = 0; i < count; i++)
        {
            let value;
            if (format.float)
            {
                value = Math.round(input.getFloat32(i * 4, true) * 32768);
            }
            else if (format.bits === 24)
            {
                value = input.getInt16(i * 3 + 1, true);
            }
            else
            {
                value = input.getInt32(i * 4, true) >> 16;
            }
            // A float beyond full scale, or NaN, must not wrap around to the
            // opposite sign: that is a loud click where clipping is a flat top.
            const clipped = Number.isNaN(value) ? 0 : Math.max(-32768, Math.min(32767, value));
            output.setInt16(i * 2, clipped, true);
        }
        return out;
    };

    /**
     * What a program actually sent: the largest sample and how many were not
     * zero, so a stream that runs and carries silence is told from one that
     * carries sound.
     *
     * @param {Uint8Array} pcm @param {StreamFormat} format
     */
    const measure = (pcm, format)=>{
        if (format.bits === 8)
        {
            for (const byte of pcm)
            {
                counters.nonZeroSamples += byte === 128 ? 0 : 1;
                counters.peak = Math.max(counters.peak, Math.abs(byte - 128) * 256);
            }
            return;
        }
        const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
        for (let at = 0; at + 1 < pcm.length; at += 2)
        {
            const value = view.getInt16(at, true);
            if (value !== 0)
            {
                counters.nonZeroSamples++;
                counters.peak = Math.max(counters.peak, Math.abs(value));
            }
        }
    };

    /** @param {any} device */
    const createDevice = device=>createComObject(ids.IID_IMMDEVICE, {
        interfaces: [describe(ids.IID_IMMDEVICE, [
            ['Activate', 20, (_, [iid, , , out])=>{
                if ((out ?? 0) === 0)
                {
                    return ids.E_POINTER;
                }
                writeU32(out, 0);
                if (guidAt(iid) === ids.IID_IAUDIOCLIENT)
                {
                    const client = createClient();
                    writeU32(out, publish(client.object, ids.IID_IAUDIOCLIENT));
                    return ids.S_OK;
                }
                host.divergence?.('IMMDevice::Activate', `iid=${guidAt(iid) ?? '-'}`);
                return ids.E_NOINTERFACE;
            }],
            ['OpenPropertyStore', 12, (_, [, out])=>{
                writeU32(out, 0);
                host.divergence?.('IMMDevice::OpenPropertyStore', 'no property store');
                return ids.E_NOTIMPL;
            }],
            ['GetId', 8, (_, [out])=>{
                const address = wideString(ENDPOINT_ID);
                writeU32(out, address);
                return address === 0 ? ids.E_OUTOFMEMORY : ids.S_OK;
            }],
            ['GetState', 8, (_, [out])=>{
                writeU32(out, ids.DEVICE_STATE_ACTIVE);
                return ids.S_OK;
            }],
        ])],
        state: device,
    });

    /** @param {number} count */
    const createCollection = count=>createComObject(ids.IID_IMMDEVICECOLLECTION, {
        interfaces: [describe(ids.IID_IMMDEVICECOLLECTION, [
            ['GetCount', 8, (_, [out])=>{
                writeU32(out, count);
                return ids.S_OK;
            }],
            ['Item', 12, (_, [index, out])=>{
                if (index >>> 0 >= count)
                {
                    writeU32(out, 0);
                    return ids.E_INVALIDARG;
                }
                writeU32(out, publish(createDevice({}), ids.IID_IMMDEVICE));
                return ids.S_OK;
            }],
        ])],
    });

    const createEnumerator = ()=>{
        /** @type {Set<number>} */
        const callbacks = new Set();
        // A class hands the registry a definition, not an object: the registry
        // makes the object, with the reference its caller holds.
        return {
            interfaces: [describe(ids.IID_IMMDEVICEENUMERATOR, [
                ['EnumAudioEndpoints', 16, (_, [flow, mask, out])=>{
                    if ((out ?? 0) === 0)
                    {
                        return ids.E_POINTER;
                    }
                    if ((flow >>> 0) > 2)
                    {
                        writeU32(out, 0);
                        return ids.E_INVALIDARG;
                    }
                    const present = (flow === ids.E_RENDER || flow === 2)
                        && (mask & ids.DEVICE_STATE_ACTIVE) !== 0;
                    writeU32(out, publish(createCollection(present ? 1 : 0),
                        ids.IID_IMMDEVICECOLLECTION));
                    return ids.S_OK;
                }],
                ['GetDefaultAudioEndpoint', 16, (_, [flow, role, out])=>{
                    if ((out ?? 0) === 0)
                    {
                        return ids.E_POINTER;
                    }
                    writeU32(out, 0);
                    if ((flow >>> 0) > 1 || (role >>> 0) > 2)
                    {
                        return ids.E_INVALIDARG;
                    }
                    // Playback only: a machine with no microphone answers
                    // "not found", which a program reads as "no capture".
                    if (flow !== ids.E_RENDER)
                    {
                        return ids.E_NOTFOUND;
                    }
                    writeU32(out, publish(createDevice({}), ids.IID_IMMDEVICE));
                    return ids.S_OK;
                }],
                ['GetDevice', 12, (_, [id, out])=>{
                    if ((id >>> 0) === 0 || (out ?? 0) === 0)
                    {
                        return ids.E_POINTER;
                    }
                    writeU32(out, 0);
                    let text = '';
                    for (let at = 0; at < 256; at++)
                    {
                        const unit = memory.readBytes((id >>> 0) + at * 2, 2);
                        const code = unit[0] | unit[1] << 8;
                        if (code === 0)
                        {
                            break;
                        }
                        text += String.fromCharCode(code);
                    }
                    if (text.toLowerCase() !== ENDPOINT_ID.toLowerCase())
                    {
                        return ids.E_NOTFOUND;
                    }
                    writeU32(out, publish(createDevice({}), ids.IID_IMMDEVICE));
                    return ids.S_OK;
                }],
                // Nothing here ever changes, so a notification client is kept
                // and never called: the device is always present and default.
                ['RegisterEndpointNotificationCallback', 8, (_, [client])=>{
                    if ((client >>> 0) === 0)
                    {
                        return ids.E_POINTER;
                    }
                    callbacks.add(client >>> 0);
                    return ids.S_OK;
                }],
                ['UnregisterEndpointNotificationCallback', 8, (_, [client])=>{
                    if ((client >>> 0) === 0)
                    {
                        return ids.E_POINTER;
                    }
                    return callbacks.delete(client >>> 0) ? ids.S_OK : ids.E_NOTFOUND;
                }],
            ])],
        };
    };

    const createClient = ()=>{
        counters.clients++;
        /** @type {any} */
        const client = {
            /** @type {StreamFormat | null} */
            format: null,
            bufferFrames: 0,
            periodFrames: 0,
            eventDriven: false,
            event: 0,
            started: false,
            /** Frames the program has handed over, over the client's life. */
            writtenFrames: 0,
            /** Frames the program holds from GetBuffer, not yet released. */
            held: 0,
            bufferAddress: 0,
            track: null,
            /** Without a track: frames the clock has played of what was queued. */
            modelQueued: 0,
            modelAt: 0,
            lastEvent: 0,
            volume: 1,
            muted: false,
            object: null,
            released: false,
        };

        /** Frames queued and not yet played. */
        const padding = ()=>{
            if (client.track)
            {
                return Math.min(client.bufferFrames, client.track.pending());
            }
            if (client.started && client.modelQueued > 0)
            {
                const elapsed = Math.floor((now() - client.modelAt) * client.format.sampleRate
                    / 1000);
                client.modelQueued = Math.max(0, client.modelQueued - elapsed);
                client.modelAt += elapsed * 1000 / client.format.sampleRate;
            }
            return client.modelQueued;
        };

        const applyGain = ()=>{
            if (client.track)
            {
                client.track.gain = client.muted ? 0 : client.volume;
            }
        };

        const ready = ()=>client.format !== null;

        client.tick = ()=>{
            if (!client.started || !client.eventDriven || client.event === 0)
            {
                return;
            }
            const at = now();
            if (at - client.lastEvent < client.periodFrames * 1000 / client.format.sampleRate)
            {
                return;
            }
            const used = padding();
            counters.peakPadding = Math.max(counters.peakPadding, used);
            // A buffer that is full has nothing to ask the program for; it is
            // woken again once the device has made room, as the real engine's
            // period event does when the program has kept up.
            if (client.bufferFrames - used >= client.periodFrames)
            {
                client.lastEvent = at;
                counters.events++;
                host.signal?.(client.event);
            }
        };

        client.destroy = ()=>{
            client.released = true;
            clients.delete(client);
            client.track?.close?.();
            client.track = null;
        };

        const renderClient = ()=>createComObject(ids.IID_IAUDIORENDERCLIENT, {
            interfaces: [describe(ids.IID_IAUDIORENDERCLIENT, [
                ['GetBuffer', 12, (_, [frames, out])=>{
                    if ((out ?? 0) === 0)
                    {
                        return ids.E_POINTER;
                    }
                    writeU32(out, 0);
                    if (client.held !== 0)
                    {
                        return ids.AUDCLNT_E_OUT_OF_ORDER;
                    }
                    frames >>>= 0;
                    if (frames > client.bufferFrames - padding())
                    {
                        counters.tooLarge++;
                        return ids.AUDCLNT_E_BUFFER_TOO_LARGE;
                    }
                    client.held = frames;
                    writeU32(out, client.bufferAddress);
                    return ids.S_OK;
                }],
                ['ReleaseBuffer', 12, (_, [frames, flags])=>{
                    frames >>>= 0;
                    if (frames > client.held)
                    {
                        return ids.AUDCLNT_E_INVALID_SIZE;
                    }
                    client.held = 0;
                    if (frames === 0)
                    {
                        return ids.S_OK;
                    }
                    const silent = (flags & ids.BUFFERFLAGS_SILENT) !== 0;
                    counters.releasedFrames += frames;
                    if (silent)
                    {
                        counters.silentFrames += frames;
                    }
                    client.writtenFrames += frames;
                    if (client.track)
                    {
                        const bytes = memory.readBytes(client.bufferAddress,
                            frames * client.format.blockAlign);
                        const pcm = toPcm16(bytes, client.format, frames, silent);
                        measure(pcm, client.format);
                        client.track.write(pcm);
                    }
                    else
                    {
                        padding();
                        if (client.modelQueued === 0)
                        {
                            client.modelAt = now();
                        }
                        client.modelQueued += frames;
                    }
                    return ids.S_OK;
                }],
            ])],
        });

        const clock = ()=>createComObject(ids.IID_IAUDIOCLOCK, {
            interfaces: [describe(ids.IID_IAUDIOCLOCK, [
                ['GetFrequency', 8, (_, [out])=>{
                    writeU64(out, client.format.sampleRate);
                    return ids.S_OK;
                }],
                ['GetPosition', 12, (_, [position, qpc])=>{
                    if ((position ?? 0) === 0)
                    {
                        return ids.E_POINTER;
                    }
                    writeU64(position, Math.max(0, client.writtenFrames - padding()));
                    // 100 ns units, the guest clock's milliseconds scaled.
                    writeU64(qpc, Math.round(now() * 10000));
                    return ids.S_OK;
                }],
                ['GetCharacteristics', 8, (_, [out])=>{
                    writeU32(out, 7); // freq, position and QPC are all fixed and exact.
                    return ids.S_OK;
                }],
            ])],
        });

        const volume = ()=>createComObject(ids.IID_ISIMPLEAUDIOVOLUME, {
            interfaces: [describe(ids.IID_ISIMPLEAUDIOVOLUME, [
                ['SetMasterVolume', 12, (_, [bits])=>{
                    const level = new DataView(u32(bits).buffer).getFloat32(0, true);
                    if (!(level >= 0 && level <= 1))
                    {
                        return ids.E_INVALIDARG;
                    }
                    client.volume = level;
                    applyGain();
                    return ids.S_OK;
                }],
                ['GetMasterVolume', 8, (_, [out])=>{
                    const bytes = new Uint8Array(4);
                    new DataView(bytes.buffer).setFloat32(0, client.volume, true);
                    memory.writeBytes(out >>> 0, bytes);
                    return ids.S_OK;
                }],
                ['SetMute', 12, (_, [mute])=>{
                    client.muted = mute !== 0;
                    applyGain();
                    return ids.S_OK;
                }],
                ['GetMute', 8, (_, [out])=>{
                    writeU32(out, client.muted ? 1 : 0);
                    return ids.S_OK;
                }],
            ])],
        });

        client.object = createComObject(ids.IID_IAUDIOCLIENT, {
            destroy: client.destroy,
            interfaces: [describe(ids.IID_IAUDIOCLIENT, [
                ['Initialize', 36, (_, [mode, flags, durLo, durHi, , , format])=>{
                    if (ready())
                    {
                        return ids.AUDCLNT_E_ALREADY_INITIALIZED;
                    }
                    if (mode === ids.SHAREMODE_EXCLUSIVE)
                    {
                        // The device is shared with every other sound here; a
                        // program is expected to fall back to the shared engine.
                        return ids.AUDCLNT_E_EXCLUSIVE_MODE_NOT_ALLOWED;
                    }
                    if (mode !== ids.SHAREMODE_SHARED)
                    {
                        return ids.E_INVALIDARG;
                    }
                    const parsed = readFormat(format);
                    if (!parsed)
                    {
                        counters.rejectedFormats++;
                        return (format >>> 0) === 0 ? ids.E_POINTER
                            : ids.AUDCLNT_E_UNSUPPORTED_FORMAT;
                    }
                    const rate = parsed.sampleRate;
                    const mixer = host.output?.() ?? null;
                    const period = Math.round(PERIOD_HNS * rate / 1e7);
                    const longest = Math.floor(rate / 5 * BUFFER_SHARE);
                    const wanted = Math.ceil(int64(durLo, durHi) * rate / 1e7);
                    client.format = parsed;
                    client.periodFrames = period;
                    client.bufferFrames = Math.min(longest, Math.max(wanted, period * 2));
                    client.eventDriven = (flags & ids.STREAMFLAGS_EVENTCALLBACK) !== 0;
                    client.bufferAddress = host.allocate?.(client.bufferFrames * parsed.blockAlign)
                        ?? 0;
                    if (client.bufferAddress === 0)
                    {
                        client.format = null;
                        return ids.E_OUTOFMEMORY;
                    }
                    if (mixer?.open)
                    {
                        client.track = mixer.open({
                            sampleRate: rate,
                            channels: parsed.channels,
                            bitsPerSample: parsed.bits === 8 ? 8 : 16,
                        });
                        // Not heard before Start; what a program queues first is
                        // kept until then, as a stopped stream keeps it.
                        client.track.paused = true;
                        applyGain();
                    }
                    counters.initialized++;
                    clients.add(client);
                    return ids.S_OK;
                }],
                ['GetBufferSize', 8, (_, [out])=>{
                    if (!ready())
                    {
                        return ids.AUDCLNT_E_NOT_INITIALIZED;
                    }
                    writeU32(out, client.bufferFrames);
                    return ids.S_OK;
                }],
                ['GetStreamLatency', 8, (_, [out])=>{
                    if (!ready())
                    {
                        return ids.AUDCLNT_E_NOT_INITIALIZED;
                    }
                    writeU64(out, PERIOD_HNS);
                    return ids.S_OK;
                }],
                ['GetCurrentPadding', 8, (_, [out])=>{
                    if (!ready())
                    {
                        return ids.AUDCLNT_E_NOT_INITIALIZED;
                    }
                    writeU32(out, padding());
                    return ids.S_OK;
                }],
                ['IsFormatSupported', 16, (_, [mode, format, closest])=>{
                    if ((format ?? 0) === 0)
                    {
                        return ids.E_POINTER;
                    }
                    if (mode === ids.SHAREMODE_SHARED && (closest ?? 0) === 0)
                    {
                        return ids.E_POINTER;
                    }
                    if (mode === ids.SHAREMODE_SHARED)
                    {
                        writeU32(closest, 0);
                    }
                    if (readFormat(format))
                    {
                        return ids.S_OK;
                    }
                    if (mode === ids.SHAREMODE_SHARED)
                    {
                        writeU32(closest, writeFormat(mixFormat()));
                        return ids.S_FALSE;
                    }
                    return ids.AUDCLNT_E_UNSUPPORTED_FORMAT;
                }],
                ['GetMixFormat', 8, (_, [out])=>{
                    if ((out ?? 0) === 0)
                    {
                        return ids.E_POINTER;
                    }
                    const address = writeFormat(mixFormat());
                    writeU32(out, address);
                    return address === 0 ? ids.E_OUTOFMEMORY : ids.S_OK;
                }],
                ['GetDevicePeriod', 12, (_, [defaultPeriod, minimum])=>{
                    if ((defaultPeriod ?? 0) === 0 && (minimum ?? 0) === 0)
                    {
                        return ids.E_POINTER;
                    }
                    writeU64(defaultPeriod, PERIOD_HNS);
                    writeU64(minimum, MINIMUM_PERIOD_HNS);
                    return ids.S_OK;
                }],
                ['Start', 4, ()=>{
                    if (!ready())
                    {
                        return ids.AUDCLNT_E_NOT_INITIALIZED;
                    }
                    if (client.eventDriven && client.event === 0)
                    {
                        return ids.AUDCLNT_E_EVENTHANDLE_NOT_SET;
                    }
                    if (client.started)
                    {
                        return ids.AUDCLNT_E_NOT_STOPPED;
                    }
                    counters.starts++;
                    client.started = true;
                    client.modelAt = now();
                    client.lastEvent = -Infinity;
                    if (client.track)
                    {
                        client.track.paused = false;
                    }
                    return ids.S_OK;
                }],
                ['Stop', 4, ()=>{
                    if (!ready())
                    {
                        return ids.AUDCLNT_E_NOT_INITIALIZED;
                    }
                    if (!client.started)
                    {
                        return ids.S_FALSE;
                    }
                    padding();
                    client.started = false;
                    if (client.track)
                    {
                        client.track.paused = true;
                    }
                    return ids.S_OK;
                }],
                ['Reset', 4, ()=>{
                    if (!ready())
                    {
                        return ids.AUDCLNT_E_NOT_INITIALIZED;
                    }
                    if (client.started)
                    {
                        return ids.AUDCLNT_E_NOT_STOPPED;
                    }
                    if (client.held !== 0)
                    {
                        return ids.AUDCLNT_E_BUFFER_OPERATION_PENDING;
                    }
                    client.track?.reset?.();
                    client.modelQueued = 0;
                    return ids.S_OK;
                }],
                ['SetEventHandle', 8, (_, [handle])=>{
                    if (!ready())
                    {
                        return ids.AUDCLNT_E_NOT_INITIALIZED;
                    }
                    if (!client.eventDriven)
                    {
                        return ids.AUDCLNT_E_EVENTHANDLE_NOT_SET;
                    }
                    if ((handle >>> 0) === 0)
                    {
                        return ids.E_INVALIDARG;
                    }
                    client.event = handle >>> 0;
                    return ids.S_OK;
                }],
                ['GetService', 12, (_, [iid, out])=>{
                    if ((out ?? 0) === 0)
                    {
                        return ids.E_POINTER;
                    }
                    writeU32(out, 0);
                    if (!ready())
                    {
                        return ids.AUDCLNT_E_NOT_INITIALIZED;
                    }
                    const wanted = guidAt(iid);
                    // One object per request, because a program releases what it is
                    // handed and a shared one would be dead the second time.
                    const make = wanted === ids.IID_IAUDIORENDERCLIENT ? renderClient
                        : wanted === ids.IID_IAUDIOCLOCK ? clock
                            : wanted === ids.IID_ISIMPLEAUDIOVOLUME ? volume : null;
                    if (!make || !wanted)
                    {
                        host.divergence?.('IAudioClient::GetService', `iid=${wanted ?? '-'}`);
                        return ids.E_NOINTERFACE;
                    }
                    writeU32(out, publish(make(), wanted));
                    return ids.S_OK;
                }],
            ])],
            state: client,
        });
        return client;
    };

    host.registry.registerClass(ids.CLSID_MMDEVICEENUMERATOR, ()=>createEnumerator());

    return {
        /** Sets the event of each running client whose period has come and has room. */
        tick(){
            for (const client of clients)
            {
                client.tick();
            }
        },
        diagnostics(){
            return {
                ...counters,
                open: clients.size,
                running: [...clients].filter(c=>c.started).length,
            };
        },
    };
}
