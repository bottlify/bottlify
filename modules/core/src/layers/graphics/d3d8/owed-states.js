/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The states a device that only records takes from its command ring without making the calls,
 * which are asked for here seldom: by a getter, a state block, a reset. A record's words are laid
 * over the last ones of the same state, and `settle` makes the calls owed, one a state, before
 * anything that may read them. What a draw reads here (a clear's scissor) is made at once.
 *
 * The walk in Rust (`remote/ring-walk.js`) lays them too, in the same room, and the bindings
 * beside, and passes over a draw that tells the device nothing: what it reads is in buffers known
 * to have no byte written and not sent, its target drawn into since it was set. What wrote a
 * buffer is asked once a run: whatever a record of the ring needs was stored before the run began,
 * and a thread that writes while it is played races its own draw.
 *
 * Bindings are owed to the end of the run alone: a device keeps a texture bound alive past the
 * program's last Release, and none comes within a run (`HeldBindings`).
 */

import { keptNumber } from '../../../system/kept-numbers.js';
import { D3DRS } from './constants.js';
import { D3DRS as D3DRS9 } from '../d3d9/constants.js';
import { AREA, ENTRY, HOW, MARK, PLACE, ROOM } from '../remote/ring-walk.js';
import { vectorAt } from './commands.js';
import { TURNED, passLast } from './drawn.js';

/** The matrices laid: the types under this many, and the four worlds after. */
const TRANSFORMS = 32;
const WORLD = 256;
const WORLDS = 4;
const MATRIX = 16;
/** Render states a draw or a clear reads of the recording device. */
const AT_ONCE = [D3DRS.FILLMODE, D3DRS.SHADEMODE, D3DRS9.SCISSORTESTENABLE];

/** How a call's record is laid: as the walk names them, and a texture, which it leaves. */
const { STATE, PAIR, TRANSFORM, CONSTANTS } = HOW;
const TEXTURE = 16;
/** Of `ASIDE`, those after which a draw reads here what it read before. */
const BESIDE = Object.freeze(['SetMaterial', 'SetLight', 'LightEnable', 'SetClipPlane',
    'SetViewport', 'SetScissorRect', 'Clear', 'BeginScene', 'EndScene', 'SetPixelShader']);
/** Those after which the next draw is made: its target has nothing drawn, or its vertices are
 * read otherwise. */
const UNFIT = Object.freeze(['SetRenderTarget', 'SetDepthStencilSurface', 'SetVertexShader']);
/** What Direct3D 9 binds by one argument, and where. */
const BOUND_9 = Object.freeze({ SetVertexDeclaration: PLACE.DECLARATION,
    SetVertexShader: PLACE.VERTEX_SHADER, SetPixelShader: PLACE.PIXEL_SHADER });
/** After how many draws with none passed over what a draw read is asked for only after one in so
 * many: a program that appends what it draws has every draw made. Chosen. */
const MISSES = 8;
const ASKED_ONE_IN = 16;
/** The stamps of what lasts past a run: no run's. */
const KEPT_FROM = -0x80000000;
const TABLE_WORDS = ENTRY.SIZE << ENTRY.BITS;

/** A command's slots, past the last of a version's (`commandSlot`). */
const SLOTS = 256;
/** Where no state of an area is owed: above every one. */
const NONE_LOW = 0x7fffffff;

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
 *     from: number, unit: number, at: number,
 *     kind: 'words' | 'floats' | 'ints' }} Area  a setter's states: how many first arguments and
 *     second ones it is laid for, the words of each state, where its first word and its first
 *     mark are, and where its words are in the room (`AREA`): the states owed are there
 */

/**
 * @param {{ commandSlot: (name: string) => number }} set  the version's commands
 * @param {any} device  whose setters are called, none of which settles
 * @param {{ [name: string]: [number, number, ('floats' | 'ints' | 'words')?] }} constants  by a
 *     setter's name its registers, the words of each and their kind
 * @param {(name: string, hr: number) => void} refused  told a call the device refused
 * @param {readonly string[]} [besides]  commands aside in this version alone
 * @param {{ room?: (words: number) => import('../remote/ring-walk.js').WalkRoom,
 *     known?: (of: Parameters<typeof import('./drawn.js').tellKnown>[4]) => boolean,
 *     moves?: () => number }} [walked]  `room`: where the walk in Rust reaches it; `known`: what
 *     the draw just made lets the next ones be known by (`tellKnown`); `moves`: how often the
 *     device's streams or indices were bound
 */
export function createOwedStates(set, device, constants, refused, besides = [], walked = {}){
    /** @type {Area[]} */
    const areas = [];
    let from = 0;
    let unit = 0;
    /**
     * @param {string} name @param {number} how @param {number} first @param {number} second
     * @param {number} words @param {Area['kind']} [kind]
     */
    const area = (name, how, first, second, words, kind = 'words')=>{
        areas.push({ name, how, first, second, words, from, unit, at: 0, kind });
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
    const areasAt = ROOM.WORDS + SLOTS;
    const placesAt = areasAt + areas.length * AREA.SIZE;
    const tableAt = placesAt + PLACE.COUNT * PLACE.SIZE;
    const marksAt = tableAt + (walked.room ? TABLE_WORDS : 0);
    const valuesAt = marksAt + Math.ceil(unit / 4);
    const lies = walked.room?.(valuesAt + from) ?? null;
    /** The room, which the walk reads and writes by the same numbers. */
    const room = lies?.words ?? new Int32Array(valuesAt + from);
    const values = room.subarray(valuesAt);
    const unsigned = new Uint32Array(values.buffer, values.byteOffset, values.length);
    const unsignedRoom = new Uint32Array(room.buffer, room.byteOffset, room.length);
    room[ROOM.RUN] = 1;
    room[ROOM.KEPT] = KEPT_FROM;
    /** What each state is (`MARK`). */
    const owed = new Uint8Array(room.buffer, room.byteOffset + marksAt * 4, unit);
    room[ROOM.MARKS] = (lies?.at ?? 0) + marksAt;
    room[ROOM.VALUES] = (lies?.at ?? 0) + valuesAt;
    room[ROOM.SLOTS] = SLOTS;
    room[ROOM.PLACES] = placesAt;
    room[ROOM.TABLE] = tableAt;
    AT_ONCE.forEach(state=>{
        owed[areas[0].unit + state] = MARK.AT_ONCE;
    });
    /** By a command's slot, what is laid of it, and whether it is made with nothing settled. */
    const laid = /** @type {(Area | undefined)[]} */ ([]);
    const aside = new Uint8Array(SLOTS);
    const nine = set.commandSlot('SetFVF') > 2;
    /** @param {string} name @param {number} how @param {number} [of] */
    const takenAs = (name, how, of = 0)=>{
        room[ROOM.WORDS + set.commandSlot(name)] = how | of << 8;
    };
    takenAs('DrawPrimitive', HOW.DRAW);
    takenAs('DrawIndexedPrimitive', HOW.INDEXED);
    BESIDE.forEach(name=>takenAs(name, HOW.BESIDE));
    UNFIT.forEach(name=>takenAs(name, HOW.UNFIT));
    takenAs('SetStreamSource', HOW.STREAM, nine ? 1 : 0);
    takenAs('SetIndices', HOW.INDICES, nine ? 0 : 1);
    takenAs('SetTexture', HOW.TEXTURE);
    if (nine)
    {
        takenAs('SetFVF', HOW.FORMAT);
        Object.entries(BOUND_9).forEach(([name, place])=>takenAs(name, HOW.BIND, place));
    }
    areas.forEach((one, k)=>{
        one.at = areasAt + k * AREA.SIZE;
        room.set([one.first, one.second, one.words, one.from, one.unit, NONE_LOW], one.at);
        one.how !== TEXTURE && takenAs(one.name, one.how, one.at);
    });
    // The slot of a name the version has not.
    room[ROOM.WORDS + 2] = HOW.PLAYED;
    [...ASIDE, ...besides].forEach(name=>{
        aside[set.commandSlot(name)] = 1;
    });
    // The slot of a name the version has not.
    aside[2] = 0;
    for (const one of areas)
    {
        laid[set.commandSlot(one.name)] = one;
    }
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

    /**
     * Makes the bindings the walk laid, each the last at its place.
     *
     * @param {readonly any[]} objects  what the run's records name
     */
    const settleBound = objects=>{
        const first = room[ROOM.BOUND];
        const more = room[ROOM.BOUND_MORE];
        room[ROOM.BOUND] = room[ROOM.BOUND_MORE] = 0;
        settlePlaces(objects, 0, first);
        more !== 0 && settlePlaces(objects, 32, more);
    };
    /** @param {readonly any[]} objects @param {number} base @param {number} bits  a place each */
    const settlePlaces = (objects, base, bits)=>{
        for (let left = bits; left !== 0; left &= left - 1)
        {
            const place = base + 31 - Math.clz32(left & -left);
            const at = placesAt + place * PLACE.SIZE;
            const which = room[at + PLACE.OWED];
            room[at + PLACE.OWED] = 0;
            const object = objects[which - 1];
            const one = room[at + PLACE.ONE];
            if (place < PLACE.STREAMS)
            {
                const stride = keptNumber(unsignedRoom, at + PLACE.TWO);
                tell('SetStreamSource', nine ? device.SetStreamSource(place, object,
                    keptNumber(unsignedRoom, at + PLACE.ONE), stride)
                    : device.SetStreamSource(place, object, stride));
            }
            else if (place >= PLACE.TEXTURES)
            {
                tell('SetTexture', device.SetTexture(place - PLACE.TEXTURES, object));
            }
            else
            {
                settleOnly(place, which, object, one);
            }
        }
    };
    /** @param {number} place  one there is one of @param {number} which @param {any} object
     * @param {number} one */
    const settleOnly = (place, which, object, one)=>{
        switch (place)
        {
            case PLACE.INDICES:
                tell('SetIndices', nine ? device.SetIndices(object)
                    : device.SetIndices(object, one >>> 0));
                break;
            case PLACE.DECLARATION:
                which === PLACE.FORMAT ? tell('SetFVF', device.SetFVF(one >>> 0))
                    : tell('SetVertexDeclaration', device.SetVertexDeclaration(object));
                break;
            case PLACE.VERTEX_SHADER:
                tell('SetVertexShader', device.SetVertexShader(object));
                break;
            default:
                tell('SetPixelShader', device.SetPixelShader(object));
        }
    };
    /** What is known by a pointer, kept while its stamp stands. @param {number} pointer
     * @param {number} low @param {number} high @param {number} may @param {boolean} lasts */
    const know = (pointer, low, high, may, lasts)=>{
        if (pointer === 0)
        {
            return;
        }
        const own = Math.imul(pointer, 0x9e3779b1) >>> 32 - ENTRY.BITS;
        let into = -1;
        for (let probe = 0; probe < ENTRY.PROBES; probe++)
        {
            const at = tableAt + (own + probe & (1 << ENTRY.BITS) - 1) * ENTRY.SIZE;
            const stamp = room[at + ENTRY.STAMP];
            if (room[at + ENTRY.KEY] === pointer)
            {
                into = at;
                break;
            }
            if (into < 0 && stamp !== room[ROOM.RUN] && stamp !== room[ROOM.KEPT])
            {
                into = at;
            }
        }
        into = into < 0 ? tableAt + own * ENTRY.SIZE : into;
        room[into + ENTRY.KEY] = pointer;
        room[into + ENTRY.STAMP] = room[lasts ? ROOM.KEPT : ROOM.RUN];
        room[into + ENTRY.LOW] = low;
        room[into + ENTRY.HIGH] = high;
        room[into + ENTRY.MAY] = may;
    };
    /** @param {number} place */
    const pointerAt = place=>room[placesAt + place * PLACE.SIZE + PLACE.POINTER];
    /** What a draw that was made lets the next be known by (`tellKnown`). */
    const KNOWN = {
        /** A stream the declaration reads, whatever is bound there. @param {number} index */
        reads(index){
            room[ROOM.MASK] |= 1 << index;
        },
        /** @param {number} index @param {{ low: number, high: number }} sent
         * @param {boolean} lasts */
        stream(index, { low, high }, lasts){
            know(pointerAt(index), low, high, 0, lasts);
        },
        /** @param {{ low: number, high: number }} sent @param {boolean} lasts
         * @param {number} size @param {boolean} strips */
        indices({ low, high }, lasts, size, strips){
            know(pointerAt(PLACE.INDICES), low, high, size << 1 | (strips ? 1 : 0),
                lasts);
        },
    };
    let turned = -1;
    let moves = -1;
    /** The draws made since one was passed over, and how many were passed over by then. */
    let missed = 0;
    let passedThen = 0;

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
        const high = room[one.at + AREA.HIGH];
        for (let state = room[one.at + AREA.LOW]; state < high; state++)
        {
            const begun = state;
            while (state < high && owed[one.unit + state] === MARK.OWED)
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
        if (room[ROOM.OWING] === 0)
        {
            return false;
        }
        room[ROOM.OWING] = 0;
        for (const one of areas)
        {
            if (one.how === CONSTANTS)
            {
                settleConstants(one);
            }
            else
            {
                const high = room[one.at + AREA.HIGH];
                for (let state = room[one.at + AREA.LOW]; state < high; state++)
                {
                    if (owed[one.unit + state] === MARK.OWED)
                    {
                        owed[one.unit + state] = 0;
                        tell(one.name, settleOne(one, state));
                    }
                }
            }
            room[one.at + AREA.LOW] = NONE_LOW;
            room[one.at + AREA.HIGH] = 0;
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
                if (state >>> 0 >= one.first || owed[one.unit + state] === MARK.AT_ONCE)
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
            owed[one.unit + state + k] = MARK.OWED;
        }
        room[one.at + AREA.LOW] = Math.min(room[one.at + AREA.LOW], state);
        room[one.at + AREA.HIGH] = Math.max(room[one.at + AREA.HIGH], state + count);
        room[ROOM.OWING] = 1;
        return true;
    };
    /** The buffers the run's memory had, each of them all of it that there was then, and others. */
    const reached = new WeakMap([[room.buffer, lies !== null]]);
    /** Whether the walk sees what lies in `buffer`. @param {ArrayBufferLike} buffer */
    const reaches = buffer=>{
        let known = reached.get(buffer);
        if (known === undefined)
        {
            const at = lies?.at ?? 0;
            const words = new Int32Array(buffer, 0, buffer.byteLength >>> 2);
            room[ROOM.TURN]++;
            known = lies !== null && words[at + ROOM.TURN] === room[ROOM.TURN];
            room[ROOM.TURN]++;
            known &&= words[at + ROOM.TURN] === room[ROOM.TURN];
            reached.set(buffer, known);
        }
        return known;
    };
    return { take, settle,
        /** @param {readonly any[]} [objects]  what the run's records name */
        endRun(objects){
            room[ROOM.FIT] = 0;
            (room[ROOM.BOUND] | room[ROOM.BOUND_MORE]) !== 0 && objects && settleBound(objects);
            settleTextures();
            moves = walked.moves?.() ?? -1;
        },
        /**
         * The walk for a run whose records lie in `words`, or null where it does not reach them:
         * `next` answers the place of the first record from `at` that is to be played.
         *
         * @param {Int32Array} words
         */
        walk(words){
            if (lies === null || !reaches(words.buffer))
            {
                return null;
            }
            room[ROOM.FIT] = room[ROOM.OBJECTS] = 0;
            room[ROOM.RUN] = room[ROOM.RUN] + 1 & 0x7fffffff;
            if (turned !== TURNED.times)
            {
                turned = TURNED.times;
                room[ROOM.KEPT] = KEPT_FROM | room[ROOM.KEPT] + 1;
            }
            if (moves !== walked.moves?.())
            {
                // Bound since by a call of its own, whose pointer is not known here.
                for (let place = 0; place <= PLACE.INDICES; place++)
                {
                    room[placesAt + place * PLACE.SIZE + PLACE.POINTER] = 0;
                }
            }
            return lies;
        },
        /**
         * Before a record the walk told is played: what it may read is settled, and the run is at
         * the object it names.
         *
         * @param {number} slot @param {{ objects: readonly any[], next: number }} run
         */
        before(slot, run){
            run.next = room[ROOM.OBJECTS];
            if ((room[ROOM.BOUND] | room[ROOM.BOUND_MORE]) !== 0
                && room[ROOM.WORDS + slot] !== HOW.BESIDE)
            {
                settleBound(run.objects);
            }
        },
        /**
         * It was played.
         *
         * @param {boolean} draws @param {{ next: number }} run
         */
        played(draws, run){
            room[ROOM.OBJECTS] = run.next;
            if (draws)
            {
                missed = room[ROOM.PASSED] === passedThen ? missed + 1 : 0;
                passedThen = room[ROOM.PASSED];
                if (missed > MISSES && missed % ASKED_ONE_IN !== 0)
                {
                    // What it read is not asked for, and the next draw is made.
                    passLast();
                    room[ROOM.FIT] = 0;
                    return;
                }
                room[ROOM.MASK] = 0;
                room[ROOM.FIT] = walked.known?.(KNOWN) === true ? 1 : 0;
                // What a declaration has read of the streams is so wherever it is set.
                know(pointerAt(PLACE.DECLARATION), room[ROOM.MASK], 0, 0, true);
            }
        },
        /** Records the walk took so far, and the draws of them. */
        taken: ()=>room[ROOM.TAKEN],
        passed: ()=>room[ROOM.PASSED] >>> 0,
    };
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
