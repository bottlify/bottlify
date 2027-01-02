/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { floatBits } from '../../../system/floats.js';
import { struct } from '../../../system/layout.js';
import { dispatch } from './automation.js';
import { FORMAT_WAVE_FORMAT_EX, GUID_NULL, MEDIATYPE_AUDIO, waitForFilter } from './filter.js';
import { SOUND_DEVICE_GUID } from '../devices.js';
import { VARIANT } from '../common/variant.js';
import { describe } from '../common/com-interface.js';
import { lowDword } from '../common/pointers.js';
import { IBASIC_AUDIO_SLOTS, IID_IBASIC_AUDIO } from './interfaces.js';

const E_INVALIDARG = 0x80070057;
const E_POINTER = 0x80004003;
const S_OK = 0;
const SILENT = -10000;

/** IBasicAudio measures attenuation in hundredths of a decibel. @param {number} level */
const gain = level=>level <= SILENT ? 0 : 10 ** (level / 2000);

export function audioControls(){
    return { volume: 0, balance: 0, levels: [1, 1], stride: 0,
        at: 0, narrow: /** @type {import('./filter.js').CopyInto | null} */ (null),
        device: /** @type {import('./filter.js').Output | null} */ (null),
        track: /** @type {import('./filter.js').AudioTrack | null} */ (null) };
}

/** @typedef {ReturnType<typeof audioControls>} AudioControls */

/**
 * Balance attenuates only the far side. A failed put leaves both gains alone.
 * @template T
 * @param {import('../common/guest.js').Guest} guest
 * @param {(state: T) => AudioControls} controls
 * @param {import('./filter.js').FilterHost | undefined} host
 */
export function basicAudio(guest, controls, host){
    /** @param {T} state @param {'volume' | 'balance'} name @param {number} word */
    const put = (state, name, word)=>{
        const value = lowDword(word) | 0;
        if (value < SILENT || value > (name === 'volume' ? 0 : -SILENT))
        {
            return E_INVALIDARG;
        }
        const audio = controls(state);
        audio[name] = value;
        audio.levels[0] = gain(audio.volume - Math.max(0, audio.balance));
        audio.levels[1] = gain(audio.volume + Math.min(0, audio.balance));
        if (audio.track)
        {
            audio.track.balance = audio.levels;
        }
        return S_OK;
    };
    /** @param {number} out @param {number} value */
    const get = (out, value)=>{
        if (!out)
        {
            return E_POINTER;
        }
        guest.set32(out, value >>> 0);
        return S_OK;
    };
    return describe(IID_IBASIC_AUDIO, IBASIC_AUDIO_SLOTS, {
        ...dispatch(host, IID_IBASIC_AUDIO),
        put_Volume: (state, [word])=>put(state, 'volume', word),
        get_Volume: (state, [out])=>get(out, controls(state).volume),
        put_Balance: (state, [word])=>put(state, 'balance', word),
        get_Balance: (state, [out])=>get(out, controls(state).balance),
    });
}

/**
 * The decoder lends the current output only until the next decode.
 * @param {AudioControls} audio @param {Int16Array} samples @param {number} channels
 */
export function levelAudio(audio, samples, channels){
    if (audio.levels[0] === 1 && audio.levels[1] === 1)
    {
        return;
    }
    const volume = Math.max(audio.levels[0], audio.levels[1]);
    for (let i = 0; i < samples.length; i++)
    {
        const channel = i % channels;
        const level = channels === 1 || channel > 1 ? volume
            : channel ? audio.levels[1] : audio.levels[0];
        samples[i] = Math.round(samples[i] * level);
    }
}

const WAVE = struct([['wFormatTag', 'u16'], ['nChannels', 'u16'], ['nSamplesPerSec', 'u32'],
    ['nAvgBytesPerSec', 'u32'], ['nBlockAlign', 'u16'], ['wBitsPerSample', 'u16']]);
const VFW_E_INVALIDMEDIATYPE = 0x80040200;
const VFW_E_NO_AUDIO_HARDWARE = 0x80040256;
const E_OUTOFMEMORY = 0x8007000e;
const GET_POINTER = 3;
const GET_ACTUAL_DATA_LENGTH = 11;

const PCM = '{00000001-0000-0010-8000-00AA00389B71}';
const IEEE_FLOAT = '{00000003-0000-0010-8000-00AA00389B71}';

/**
 * A missing subtype leaves the choice of encoding to WAVEFORMATEX. QueryAccept
 * and the track must agree on which sample widths the mixer can consume.
 * @param {import('./filter.js').FilterHost} host
 * @param {import('./filter.js').MediaType | null} type
 * @param {AudioControls} [audio]  Open the track at the first sample.
 */
export function audioFormat(host, type, audio){
    const W = WAVE.at(host.guest.pointerSize);
    if (!type || type.major !== MEDIATYPE_AUDIO || type.formatType !== FORMAT_WAVE_FORMAT_EX)
    {
        return VFW_E_INVALIDMEDIATYPE;
    }
    if (!type.format.length && !audio && (type.sub === PCM || type.sub === IEEE_FLOAT))
    {
        return S_OK;
    }
    if (type.format.length < W.SIZE)
    {
        return VFW_E_INVALIDMEDIATYPE;
    }
    const view = new DataView(type.format.buffer, type.format.byteOffset, type.format.length);
    const channels = view.getUint16(W.nChannels, true);
    const sampleRate = view.getUint32(W.nSamplesPerSec, true);
    const bits = view.getUint16(W.wBitsPerSample, true);
    const stride = view.getUint16(W.nBlockAlign, true);
    const tag = view.getUint16(W.wFormatTag, true);
    const float = tag === 3;
    if (!channels || !sampleRate || stride !== channels * bits / 8
        || type.sub !== GUID_NULL && type.sub !== (float ? IEEE_FLOAT : PCM)
        || (float ? bits !== 32 && bits !== 64
            : tag !== 1 || bits !== 8 && bits !== 16 && bits !== 24 && bits !== 32))
    {
        return VFW_E_INVALIDMEDIATYPE;
    }
    if (!audio)
    {
        return S_OK;
    }
    const bitsPerSample = bits === 64 ? 32 : bits;
    const device = host.openOutput?.();
    if (!device || host.output && host.output() !== device)
    {
        return VFW_E_NO_AUDIO_HARDWARE;
    }
    const track = device.open({ channels, sampleRate, bitsPerSample, float });
    if (!track || track.slot < 0)
    {
        track?.close();
        return VFW_E_NO_AUDIO_HARDWARE;
    }
    audio.stride = channels * bitsPerSample / 8;
    // The device takes floats at single precision. Each wrap starts on a whole float.
    audio.narrow = bits === 64 ? (from, length, into, at)=>{
        for (let i = 0; i < length; i += 4)
        {
            const word = floatBits(host.guest.f64(audio.at + (from + i) * 2));
            into[at + i] = word;
            into[at + i + 1] = word >>> 8;
            into[at + i + 2] = word >>> 16;
            into[at + i + 3] = word >>> 24;
        }
    } : null;
    audio.device = device;
    audio.track = track;
    track.balance = audio.levels;
    return S_OK;
}

/**
 * @typedef {Object} Playback
 * @property {AudioControls} audio
 * @property {number} generation
 * @property {(() => void)[]} held
 * @property {number[]} self
 * @property {number} address
 * @property {number} length
 * @property {number[]} pointer
 */

/**
 * The sample lends its buffer to Receive. Stop or a flush can withdraw
 * the loan while a sample method is running.
 * @param {import('./filter.js').FilterHost} host
 * @param {number} sample @param {Playback} state @param {any} thread
 */
export async function sampleBuffer(host, sample, state, thread){
    const { guest } = host;
    const { generation, pointer, self } = state;
    self[0] = sample;
    const bytes = await host.callGuest(guest.method(sample, GET_ACTUAL_DATA_LENGTH), self,
        thread) | 0;
    if (bytes <= 0 || state.generation !== generation)
    {
        return bytes < 0 ? E_INVALIDARG : S_OK;
    }
    const scratch = host.allocate(guest.pointerSize);
    if (!scratch)
    {
        return E_OUTOFMEMORY;
    }
    try
    {
        pointer[0] = sample;
        pointer[1] = scratch;
        const got = await host.callGuest(guest.method(sample, GET_POINTER), pointer, thread);
        if (got !== S_OK)
        {
            return got;
        }
        const at = guest.ptr(scratch);
        if (!at)
        {
            return E_POINTER;
        }
        if (state.generation === generation)
        {
            state.address = at;
            state.length = bytes;
        }
        return S_OK;
    }
    finally
    {
        host.free(scratch);
    }
}

/**
 * Receive holds the caller's sample until the device has taken every frame.
 * The mixer's ring outlives that call, so fill its reservation directly.
 * @param {import('./filter.js').FilterHost} host
 * @param {import('./filter.js').Pin} pin @param {number} sample
 * @param {Playback} state @param {any} thread
 */
export async function playSample(host, pin, sample, state, thread){
    const { guest } = host;
    const { audio, generation } = state;
    const hr = await sampleBuffer(host, sample, state, thread);
    const { address: at, length: bytes } = state;
    if (hr !== S_OK || !bytes || state.generation !== generation)
    {
        return hr;
    }
    if (!audio.track)
    {
        const started = audioFormat(host, pin.type, audio);
        if (started !== S_OK)
        {
            return started;
        }
    }
    const track = audio.track;
    const size = audio.narrow ? bytes / 2 : bytes;
    if (!track || size % audio.stride)
    {
        return E_INVALIDARG;
    }
    for (let sent = 0; sent < size && generation === state.generation;)
    {
        // The browser can suspend a live device until the next gesture.
        if (host.output && host.output() !== audio.device)
        {
            track.close();
            audio.track = null;
            audio.device = null;
            return VFW_E_NO_AUDIO_HARDWARE;
        }
        if (track.paused)
        {
            await waitForFilter(state.held, 0xffffffff);
            continue;
        }
        const room = Math.min(track.room(), size - sent);
        const take = room - room % audio.stride;
        if (!take)
        {
            await waitForFilter(state.held, 10);
            continue;
        }
        audio.at = at;
        try
        {
            track.writeMade(take, audio.narrow ?? guest.snapshot, audio.narrow ? sent : at + sent);
        }
        finally
        {
            audio.at = 0;
        }
        sent += take;
    }
    return S_OK;
}

const VT_BSTR = 8;
const PROPERTY_READ = 3;
const DEVICE_NAME = 'DSGuid';
const DEFAULT_PLAYBACK = '{DEF00000-9C6D-47ED-AAF1-4DDA8F2B5C03}';
const DEFAULT_VOICE = '{DEF00002-9C6D-47ED-AAF1-4DDA8F2B5C03}';

/**
 * The default and voice aliases both route to the one playback endpoint.
 * Compare the BSTR where the property bag wrote it, including its terminator.
 * @param {import('../common/guest.js').Guest} guest @param {number} at @param {string} id
 */
function sameDevice(guest, at, id){
    for (let i = 0; i < id.length; i++)
    {
        const c = guest.u16(at + i * 2);
        if ((c >= 97 && c <= 102 ? c - 32 : c) !== id.charCodeAt(i))
        {
            return false;
        }
    }
    return guest.u16(at + id.length * 2) === 0;
}

/**
 * @param {import('./filter.js').FilterHost} host
 * @param {ReturnType<typeof import('./filter.js').createFilterBase>} base
 * @param {number} bag @param {number} log
 */
export async function loadAudioDevice(host, base, bag, log){
    if (!bag)
    {
        return E_POINTER;
    }
    if (!host.clearVariant)
    {
        return 0x80004001;
    }
    const { guest } = host;
    const V = VARIANT.at(guest.pointerSize);
    const value = host.allocate(V.SIZE + (DEVICE_NAME.length + 1) * 2);
    if (!value)
    {
        return E_OUTOFMEMORY;
    }
    try
    {
        guest.fill(value, 0, V.SIZE);
        guest.set16(value + V.vt, VT_BSTR);
        try
        {
            const name = value + V.SIZE;
            guest.writeWide(name, DEVICE_NAME);
            const read = await base.call(bag, PROPERTY_READ, [name, value, log]);
            if (read !== S_OK)
            {
                return read;
            }
            const id = guest.ptr(value + V.value);
            if (guest.u16(value + V.vt) !== VT_BSTR || !id)
            {
                return E_INVALIDARG;
            }
            return sameDevice(guest, id, GUID_NULL) || sameDevice(guest, id, SOUND_DEVICE_GUID)
                || sameDevice(guest, id, DEFAULT_PLAYBACK) || sameDevice(guest, id, DEFAULT_VOICE)
                ? S_OK : VFW_E_NO_AUDIO_HARDWARE;
        }
        finally
        {
            await host.clearVariant(value);
        }
    }
    finally
    {
        host.free(value);
    }
}
