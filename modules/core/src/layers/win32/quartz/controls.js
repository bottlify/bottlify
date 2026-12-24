/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { struct } from '../../../system/layout.js';
import { dispatch } from './automation.js';
import { waitForFilter } from './filter.js';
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
const E_FAIL = 0x80004005;
const GET_POINTER = 3;
const GET_ACTUAL_DATA_LENGTH = 11;

/**
 * @param {import('./filter.js').FilterHost} host
 * @param {AudioControls} audio @param {import('./filter.js').MediaType | null} type
 */
function startTrack(host, audio, type){
    const W = WAVE.at(host.guest.pointerSize);
    if (!type || type.format.length < W.SIZE)
    {
        return VFW_E_INVALIDMEDIATYPE;
    }
    const view = new DataView(type.format.buffer, type.format.byteOffset, type.format.length);
    const channels = view.getUint16(W.nChannels, true);
    const sampleRate = view.getUint32(W.nSamplesPerSec, true);
    const bitsPerSample = view.getUint16(W.wBitsPerSample, true);
    const stride = view.getUint16(W.nBlockAlign, true);
    const tag = view.getUint16(W.wFormatTag, true);
    const float = tag === 3;
    if (!channels || !sampleRate || stride !== channels * bitsPerSample / 8
        || (float ? bitsPerSample !== 32 : tag !== 1 || ![8, 16, 24, 32].includes(bitsPerSample)))
    {
        return VFW_E_INVALIDMEDIATYPE;
    }
    const track = host.openOutput?.()?.open({ channels, sampleRate, bitsPerSample, float });
    if (!track || track.slot < 0)
    {
        track?.close();
        return VFW_E_NO_AUDIO_HARDWARE;
    }
    audio.stride = stride;
    audio.track = track;
    track.balance = audio.levels;
    return S_OK;
}

/**
 * @typedef {Object} Playback
 * @property {AudioControls} audio
 * @property {number} generation
 * @property {(() => void)[]} held
 * @property {number[]} length
 * @property {number[]} pointer
 */

/**
 * Receive holds the caller's sample until the device has taken every frame.
 * The mixer's ring outlives that call, so fill its reservation directly.
 * @param {import('./filter.js').FilterHost} host
 * @param {import('./filter.js').Pin} pin @param {number} sample
 * @param {Playback} state
 */
export async function playSample(host, pin, sample, state){
    const { guest } = host;
    const { audio, generation, pointer, length } = state;
    const thread = host.currentThread();
    length[0] = sample;
    const bytes = await host.callGuest(guest.method(sample, GET_ACTUAL_DATA_LENGTH), length,
        thread) | 0;
    if (bytes <= 0 || state.generation !== generation)
    {
        return bytes < 0 ? E_INVALIDARG : S_OK;
    }
    if (!audio.track)
    {
        const started = startTrack(host, audio, pin.type);
        if (started !== S_OK)
        {
            return started;
        }
    }
    const track = audio.track;
    if (!track || bytes % audio.stride)
    {
        return E_INVALIDARG;
    }
    const scratch = host.allocate(guest.pointerSize);
    if (!scratch)
    {
        return E_OUTOFMEMORY;
    }
    let at;
    try
    {
        pointer[0] = sample;
        pointer[1] = scratch;
        const got = await host.callGuest(guest.method(sample, GET_POINTER), pointer, thread);
        if (got !== S_OK)
        {
            return got;
        }
        at = guest.ptr(scratch);
        if (!at)
        {
            return E_POINTER;
        }
    }
    finally
    {
        host.free(scratch);
    }
    let stalls = 0;
    for (let sent = 0; sent < bytes && generation === state.generation;)
    {
        if (track.paused)
        {
            await waitForFilter(state.held, 0xffffffff);
            continue;
        }
        const room = Math.min(track.room(), bytes - sent);
        const take = room - room % audio.stride;
        if (!take)
        {
            // A device that stopped draining must not strand a streaming thread.
            if (++stalls > 100)
            {
                return E_FAIL;
            }
            await waitForFilter(state.held, 10);
            continue;
        }
        track.writeMade(take, guest.snapshot, at + sent);
        sent += take;
        stalls = 0;
    }
    return S_OK;
}
