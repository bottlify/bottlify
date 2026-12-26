/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The states a device that only records takes from its command ring without making the calls: the
 * device that draws makes them from the same ring, and here they are asked for seldom, by a
 * getter, a state block, a reset. Each record's words are laid where the last ones of the same
 * state lie, in the ring's order, and `settle` makes the calls owed, one a state, before anything
 * that may read them.
 *
 * What a draw reads here (`reportProcessorReads`, a clear's scissor) is made at once, or every
 * draw would settle. Textures, which no draw reads here, are owed to the end of the run alone: a
 * device keeps a texture bound alive past the program's last Release, and none comes within a
 * run (`HeldBindings`).
 */

import { keptNumber } from '../../../system/kept-numbers.js';
import { D3DRS } from './constants.js';
import { D3DRS as D3DRS9 } from '../d3d9/constants.js';
import { vectorAt } from './commands.js';

/** The matrices laid: the types under this many, and the four worlds after. */
const TRANSFORMS = 32;
const WORLD = 256;
const WORLDS = 4;
const MATRIX = 16;
/** Render states a draw or a clear reads of the recording device. */
const AT_ONCE = [D3DRS.FILLMODE, D3DRS.SHADEMODE, D3DRS9.SCISSORTESTENABLE];

/** How a call's record is laid. */
const STATE = 1;
const PAIR = 2;
const TRANSFORM = 3;
const CONSTANTS = 4;
const TEXTURE = 5;

/** The stages a texture is laid for; the displacement map's and the vertex samplers' are made. */
const STAGES = 16;

/**
 * Commands made with nothing settled before them: none reads a state laid here, or sets one.
 * One not named settles, which is only slower.
 */
const ASIDE = Object.freeze(['SetStreamSource', 'SetIndices', 'SetStreamSourceFreq',
    'SetVertexDeclaration', 'SetPixelShader', 'SetFVF', 'BeginScene', 'EndScene', 'Clear',
    'DrawPrimitive', 'DrawIndexedPrimitive', 'DrawPrimitiveUP', 'DrawIndexedPrimitiveUP',
    'SetMaterial', 'SetLight', 'LightEnable', 'SetClipPlane', 'SetViewport', 'SetScissorRect',
    'Buffer.Rename', 'Texture.AddDirtyRect', 'VolumeTexture.AddDirtyBox']);

/**
 * @typedef {{ name: string, how: number, first: number, second: number, words: number,
 *     from: number, unit: number, low: number, high: number,
 *     kind: 'words' | 'floats' | 'ints' }} Area  a setter's states: how many first arguments and
 *     second ones it is laid for, the words of each state, where its first word and its first
 *     mark are, and the states owed, from `low` up to `high`
 */

/**
 * @param {{ commandSlot: (name: string) => number }} set  the version's commands
 * @param {any} device  whose setters are called, none of which settles
 * @param {{ [name: string]: [number, number, ('floats' | 'ints' | 'words')?] }} constants  by a
 *     setter's name its registers, the words of each and their kind
 * @param {(name: string, hr: number) => void} refused  told a call the device refused
 * @param {readonly string[]} [besides]  commands aside in this version alone
 */
export function createOwedStates(set, device, constants, refused, besides = []){
    /** @type {Area[]} */
    const areas = [];
    let from = 0;
    let unit = 0;
    /**
     * @param {string} name @param {number} how @param {number} first @param {number} second
     * @param {number} words @param {Area['kind']} [kind]
     */
    const area = (name, how, first, second, words, kind = 'words')=>{
        areas.push({ name, how, first, second, words, from, unit, low: Infinity, high: 0, kind });
        from += first * second * words;
        unit += first * second;
    };
    area('SetRenderState', STATE, 256, 1, 1);
    area('SetTextureStageState', PAIR, 8, 33, 1);
    if (set.commandSlot('SetSamplerState') > 2)
    {
        area('SetSamplerState', PAIR, 16, 14, 1);
    }
    area('SetTransform', TRANSFORM, TRANSFORMS + WORLDS, 1, MATRIX, 'floats');
    for (const [name, [registers, words, kind = 'floats']] of Object.entries(constants))
    {
        area(name, CONSTANTS, registers, 1, words, kind);
    }
    area('SetTexture', TEXTURE, 0, 0, 0);
    const values = new Int32Array(from);
    const unsigned = new Uint32Array(values.buffer);
    /** A mark a state owed. */
    const owed = new Uint8Array(unit);
    const atOnce = new Uint8Array(256);
    AT_ONCE.forEach(state=>{
        atOnce[state] = 1;
    });
    /** By a command's slot, what is laid of it, and whether it is made with nothing settled. */
    const laid = /** @type {(Area | undefined)[]} */ ([]);
    const aside = new Uint8Array(1024);
    [...ASIDE, ...besides].forEach(name=>{
        aside[set.commandSlot(name)] = 1;
    });
    // The slot of a name the version has not.
    aside[2] = 0;
    for (const one of areas)
    {
        laid[set.commandSlot(one.name)] = one;
    }
    let owing = false;
    /** The textures owed to the run's end, by stage, and a bit for each stage of one. */
    const textures = /** @type {any[]} */ (new Array(STAGES).fill(null));
    let bound = 0;
    const settleTextures = ()=>{
        for (let stage = 0; bound !== 0; stage++)
        {
            if ((bound & 1 << stage) !== 0)
            {
                bound &= ~(1 << stage);
                const texture = textures[stage];
                textures[stage] = null;
                tell('SetTexture', device.SetTexture(stage, texture));
            }
        }
    };

    /** @param {Area} one @param {number} state  its number in the area */
    const settleOne = ({ name, how, second, words, from: start, kind }, state)=>{
        const at = start + state * words;
        switch (how)
        {
            case STATE:
                return device[name](state, keptNumber(unsigned, at));
            case PAIR:
                return device[name](Math.floor(state / second), state % second,
                    keptNumber(unsigned, at));
            default:
                return device[name](state < TRANSFORMS ? state : state - TRANSFORMS + WORLD,
                    vectorAt(values, at, kind, words));
        }
    };
    /** Registers owed one after another go in one call. @param {Area} one */
    const settleConstants = one=>{
        for (let state = one.low; state < one.high; state++)
        {
            const begun = state;
            while (state < one.high && owed[one.unit + state] !== 0)
            {
                owed[one.unit + state++] = 0;
            }
            if (state > begun)
            {
                tell(one.name, device[one.name](begun, vectorAt(values, one.from + begun
                    * one.words, one.kind, (state - begun) * one.words), state - begun));
            }
        }
    };
    /** @param {string} name @param {number | void} hr */
    const tell = (name, hr)=>{
        if ((hr ?? 0) !== 0)
        {
            refused(name, /** @type {number} */ (hr) >>> 0);
        }
    };

    /** Makes the calls owed. Answers false, for `take`. */
    const settle = ()=>{
        settleTextures();
        if (!owing)
        {
            return false;
        }
        owing = false;
        for (const one of areas)
        {
            if (one.how === CONSTANTS)
            {
                settleConstants(one);
            }
            else
            {
                for (let state = one.low; state < one.high; state++)
                {
                    if (owed[one.unit + state] !== 0)
                    {
                        owed[one.unit + state] = 0;
                        tell(one.name, settleOne(one, state));
                    }
                }
            }
            one.low = Infinity;
            one.high = 0;
        }
        return false;
    };

    /**
     * Lays a record's states. False for one whose call is to be made: what it may read is
     * settled by then.
     *
     * @param {number} slot  the command's @param {Int32Array} w @param {number} at  its arguments
     * @param {number} length  the words of them and of what was copied after
     * @param {{ objects: readonly any[], next: number }} run  the objects the run's records name
     */
    const take = (slot, w, at, length, run)=>{
        const one = laid[slot];
        if (one === undefined)
        {
            return aside[slot] !== 0 ? false : settle();
        }
        let state = w[at];
        let source = at + 1;
        let count = 1;
        switch (one.how)
        {
            case STATE:
                // Never owed, so made with nothing settled.
                if (state >>> 0 >= one.first || atOnce[state] !== 0)
                {
                    return false;
                }
                break;
            case PAIR:
                if (state >>> 0 >= one.first || w[at + 1] >>> 0 >= one.second)
                {
                    return false;
                }
                state = state * one.second + w[at + 1];
                source = at + 2;
                break;
            case TRANSFORM:
                if (state >= WORLD && state < WORLD + WORLDS)
                {
                    state += TRANSFORMS - WORLD;
                }
                else if (state >>> 0 >= TRANSFORMS)
                {
                    return false;
                }
                // Past the type and the pointer it was copied from.
                source = at + 2;
                break;
            case TEXTURE:
                if (state >>> 0 >= STAGES)
                {
                    return false;
                }
                textures[state] = run.objects[run.next++];
                bound |= 1 << state;
                return true;
            default:
                count = w[at + 2];
                source = at + 3;
                if (state >>> 0 > one.first || count >>> 0 > one.first - state)
                {
                    return false;
                }
        }
        const words = count * one.words;
        if (source + words > at + length)
        {
            return false;
        }
        const into = one.from + state * one.words;
        for (let k = 0; k < words; k++)
        {
            values[into + k] = w[source + k];
        }
        for (let k = 0; k < count; k++)
        {
            owed[one.unit + state + k] = 1;
        }
        one.low = Math.min(one.low, state);
        one.high = Math.max(one.high, state + count);
        owing = true;
        return true;
    };
    return { take, settle, endRun: settleTextures };
}

/** Methods of a device that read no state laid: a reference counted, what a frame came to. */
const READS_NONE = new Set(['commands', 'addRef', 'release', 'figures', 'idle']);

/** @param {any} device @param {Function} method @param {() => void} settle */
const settledCall = (device, method, settle)=>(/** @type {any[]} */ ...args)=>{
    settle();
    return method.apply(device, args);
};

/**
 * Has every method of a recording device settle first, `commands` apart, which does as each
 * record needs. Answers the device's methods as they were, for the ring's calls.
 *
 * @param {any} device @param {() => void} settle
 */
export function settlingFirst(device, settle){
    const own = Object.defineProperties({}, Object.getOwnPropertyDescriptors(device));
    for (const [name, { value }] of Object.entries(Object.getOwnPropertyDescriptors(device)))
    {
        if (typeof value === 'function' && !READS_NONE.has(name))
        {
            device[name] = settledCall(device, value, settle);
        }
    }
    return own;
}
