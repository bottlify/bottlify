/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A Direct3D device's calls replayed on a second device of the same build.
 *
 * The device the program talks to keeps its model and answers every call, with
 * no renderer behind it: its state, its return codes, the guest pointers its
 * locks hand out. Every call the program makes on it and on the objects it
 * hands out is recorded (`wire.js`) -- the method, the arguments with the
 * device's objects by number, the guest memory each allocation in the call
 * gave, and after an unlock the bytes the lock let the program write -- and
 * played, in the same order, on a device made with the renderer, wherever
 * that one lives. The two take the same calls, so they hold the same state,
 * and the renderer behind the second draws what the first was told to; the
 * guest memory the second reads is the bytes that were sent to it, as they
 * were when they were sent.
 *
 * What only the renderer can answer -- what a device's diagnostics say, when
 * its frames are done -- is asked of the second device (`answered`).
 */

import { GuestSpan, RunMarks } from '../internal/guest-span.js';
import {
    OP, SECTION, SERVICE_REF, WAIT, allocationAt, createReader, createSite, eachLend, isCounted,
} from './wire.js';
import {
    WRITTEN_SPANS, unsentOf, writtenSpans,
} from '../webgpu/internal/changed.js';
import { bufferRules } from '../seam/buffer-rules.js';
import { ringReads } from './ring-reads.js';
import { createDrawPlaces } from './draw-places.js';
import { createBreaches } from './breaches.js';
import { createDrawCheck } from './draw-check.js';
import { D3D_COUNTS, failed as refusing } from './counted.js';
import {
    Astray, answerTo, loseCall, lossOf, lostCalls, playedCall,
} from '../internal/lost-rooms.js';
import { createBlockSizes } from '../internal/block-sizes.js';
import { NumberList } from '../internal/number-list.js';
import { sizedList } from '../internal/sized-list.js';
import { createInPlace } from './in-place.js';
import { createLocker } from './fence.js';
import { GivenLocks } from './given-locks.js';
import { createPromised } from './promised.js';
import { LOCKED_TO } from '../seam/structs.js';
import { createPort } from '../../../system/port.js';
import { liesIn } from '../../../system/buffer-now.js';
import { SmallMap, SmallSet } from '../../../system/small.js';
import { buffersHere, watchingBuffers } from '../../../system/buffers.js';

/**
 * The calls whose answer the played device holds back while it has too many
 * frames in flight, and the caller with it.
 */
const PACED = new Set(['Present']);

/**
 * Getters that answer with plain values from state the recording device holds
 * as the played one does, and hand out no object and take no reference: made
 * on the recording device alone, not sent. A getter that hands out an object
 * stays recorded, for the reference it takes on the played side too.
 */
const PURE_GETTERS = new Set([
    'GetStorageUnread',
    'GetRenderState', 'GetTransform', 'GetTextureStageState', 'GetSamplerState',
    'GetViewport', 'GetMaterial', 'GetLight', 'GetLightEnable', 'GetClipPlane',
    'GetClipStatus', 'GetScissorRect', 'GetNPatchMode', 'GetFVF',
    'GetSoftwareVertexProcessing', 'GetStreamSourceFreq', 'GetCurrentTexturePalette',
    'GetPaletteEntries', 'GetVertexShaderConstant', 'GetVertexShaderConstantF',
    'GetVertexShaderConstantI', 'GetVertexShaderConstantB', 'GetPixelShaderConstant',
    'GetPixelShaderConstantF', 'GetPixelShaderConstantI', 'GetPixelShaderConstantB',
    'GetDesc', 'GetLevelDesc', 'GetLevelCount', 'GetLOD', 'GetPriority', 'GetType',
    'GetAvailableTextureMem', 'GetCreationParameters', 'GetNumberOfSwapChains',
    'GetPresentParameters', 'GetGammaRamp',
    // Direct3D 10's: which interfaces an object has, asked whenever the seam
    // hands one out, and whether a map waits for a copy into the resource --
    // never, on a device with no renderer, whose map is the played one's.
    'supports', 'pendingReadback',
    // OpenGL's: the buffers whose bytes this side has to ask for, and those bytes come.
    'storesAsked', 'storeVersion', 'takeStore',
    // And which calls of a ring's runs this side leaves to the played one, and what was bound.
    'leaves', 'takeBound', 'looks', 'namedLists',
    // The error a program asks for is this side's, kept by its ring's doubts (`doubts.js`).
    'takeError', 'putError', 'errorCause',
]);

/**
 * Whether a method may hand out one of the device's objects through a
 * structure it is given -- what makes one, gets one or asks for one -- so
 * that the structures are looked through after it. Both sides ask this, of
 * every call: the answer is kept by name, the names being few.
 *
 * @param {string} name
 */
function handsOut(name){
    let hands = HANDS_OUT.get(name);
    if (hands === undefined)
    {
        hands = handsOutByName(name);
        HANDS_OUT.set(name, hands);
    }
    return hands;
}

/** Direct3D 10's getters of what is bound: answered by the side that records, and of them the
 * other is sent the references they take alone, as it may not keep what is bound. */
const BOUND_GETTERS = /^(?:(?:IA|VS|HS|DS|GS|PS|CS|RS|OM|SO)Get|GetPredication$)/;

/** `handsOut`'s answers so far. @type {Map<string, boolean>} */
const HANDS_OUT = new Map();

/** @param {string} name */
function handsOutByName(name){
    return name.startsWith('Create') || name.startsWith('Get') || name.startsWith('Query')
        || name === 'EndStateBlock'
        // DXGI's enumerations, and Direct3D 10's getters of a stage's bindings:
        // EnumAdapters, IAGetVertexBuffers, PSGetShader; and Direct3D 11's
        // command lists and context states, which a context hands back.
        || name.startsWith('Enum') || /^[A-Z]{2}Get/.test(name)
        || name === 'FinishCommandList' || name === 'SwapDeviceContextState'
        // A share's object of this device.
        || name.startsWith('OpenShared');
}

/**
 * A run of a device's command ring (`d3d8/commands.js` runCommands, `opengl/commands.js`):
 * one call that makes many, with the objects its records name as the argument at
 * `RUN_LIST`, read for the run alone.
 */
const RUN = 'commands';
const RUN_LIST = 1;
/** D3DUSAGE_DYNAMIC. */
const DYNAMIC = 0x200;
/** The objects a run sent as its place names at the most, and the numbers of its lends, three each:
 * its record lies in one piece, in less than half the ring of calls. */
const RUN_OBJECTS_MOST = 65536;
const RUN_LENT_MOST = 3 * 8192;

/** What an object is, for a message: its class, or some of what it can do. @param {any} object */
function kindOf(object){
    if (object === null || object === undefined)
    {
        return 'none';
    }
    const name = object.constructor?.name;
    return name && name !== 'Object' ? `a ${name}`
        : `an object with ${Object.keys(object).slice(0, 4).join(', ')}`;
}

/** The calls that hand out one of a texture's levels as an object of its own. */
const LEVELS = new Set(['GetSurfaceLevel', 'GetCubeMapSurface', 'GetVolumeLevel']);

/** The calls after which the bytes a lock let the program write are sent. */
const UNLOCKS = new Set(['Unlock', 'UnlockRect', 'UnlockCubeRect', 'UnlockBox', 'ReleaseDC']);

/**
 * Whether a call reads no resource's bytes on the played side -- a state set, a
 * lock, a dirty region marked, a level handed out, a reference taken or given
 * back -- so that bytes unlocked before it wait for one that may (`shipPending`): a
 * renderer takes a texture's bytes at the first draw that samples it, and the
 * program's writes up to there are in what it draws; sent sooner, their lend
 * waits for a read that may never come. A buffer's go at the unlock.
 *
 * @param {string} name
 */
function readsNothing(name){
    return (name.startsWith('Set') && name !== 'SetCursorProperties')
        || name.startsWith('Lock') || name.startsWith('Unlock')
        || name === 'BeginScene' || name === 'LightEnable' || name === 'AddRef'
        || name === 'addRef' || name === 'Release' || name === 'release'
        || name.startsWith('AddDirty') || LEVELS.has(name);
}

/**
 * Which part of a resource a lock or an unlock names: its leading numbers --
 * a level, a face and a level -- up to the structure the lock answers into.
 * A buffer's unlock names none, and so every lock of it.
 *
 * @param {any[]} args
 */
function partOf(args){
    let part = '';
    for (let at = 0; at < args.length && typeof args[at] === 'number'; at++)
    {
        part += at === 0 ? String(args[at]) : `,${args[at]}`;
    }
    return part;
}

/**
 * A lock's address and the bytes from it the program may write, null for the
 * rest of the block it lies in; none for a lock taken to read.
 *
 * @typedef {{ address: number, length: number | null, readOnly?: boolean,
 *     loose?: boolean }} Locked
 */

/** @typedef {import('../webgpu/internal/changed.js').Unsent} Unsent */
/** The longest piece joined of a run's draws: a lend is copied into one room. */
const JOINED_MOST = 64 << 10;

/**
 * What was last lent of a dynamic buffer a draw read, or an unlock lent whole: where, the watch
 * over its writes, what was written and not lent since (`dirty`), what a move left the played side
 * without (`stale`), the run all of it was looked at in, its number there, its last piece.
 *
 * @typedef {{ base: number, length: number, dirty: Unsent,
 *     stale?: Unsent, watch: import('../webgpu/internal/changed.js').Watch,
 *     askedRun?: number, number?: number, drawnIn?: number, drawnAt?: number }} Sent
 */

/**
 * Direct3D 9's copies whose first argument is the surface or texture they
 * read: what they carry of it is the rows they wrote, not what was unlocked
 * of it.
 */
const MOVES_OUT_OF = new Set(['UpdateTexture', 'UpdateSurface']);

/**
 * The slot a call's record gives a range it reads that could not be lent: its
 * played side reads it in place, the call fenced. Past every lend's number (2^49).
 */
const READ_IN_PLACE = 2 ** 52;

/** D3DPOOL_SYSTEMMEM, the same number in both versions of the API. */
const D3DPOOL_SYSTEMMEM = 2;
const D3DPOOL_MANAGED = 1;

/** D3DLOCK_READONLY, the same number in both versions of the API. */
const LOCK_READ_ONLY = 0x10;
/** D3DLOCK_NO_DIRTY_UPDATE. */
const LOCK_UNMARKED = 0x8000;
/** Has every managed texture taken up again from the program's memory. */
/** What goes to the GPU before a draw asks (`sendQuiet`): a texture not written for as many
 * presents, and as many bytes a frame, past which the next waits. */
const QUIET_PRESENTS = 2;
const QUIET_BYTES = 4 << 20;
const EVICTS = new Set(['EvictManagedResources', 'ResourceManagerDiscardBytes']);

/** D3DLOCK_NOOVERWRITE and DISCARD, the same in both versions too. */
const D3DLOCK_NOOVERWRITE = 0x1000;
/** What GetData answers while the count is not back. */
const S_FALSE = 1;
/** How many batches the played side goes without a present before it looks at its objects at zero. */
const SWEEP_BATCHES = 64;
/**
 * How many objects at a count of zero one look takes up, the next going on
 * where it stopped: a texture's levels sit there for as long as the texture
 * lives, and a program holding thousands had the worker look at every one,
 * every frame, while the queries behind them waited -- 21 ms a frame.
 */
export const SWEEP_SLICE = 512;
const D3DLOCK_DISCARD = 0x2000;

/**
 * Whether a lock was taken to read only: its flags are its last argument, in
 * every lock of both versions.
 *
 * @param {any[]} args
 */
const readOnlyLock = args=>{
    const flags = args[args.length - 1];
    return typeof flags === 'number' && (flags & LOCK_READ_ONLY) !== 0;
};

/** Whether a lock asked that what it writes be marked nowhere (D3DLOCK_NO_DIRTY_UPDATE).
 * @param {any[]} args */
const unmarkedLock = args=>(args[args.length - 1] & LOCK_UNMARKED) !== 0;

/**
 * How many bytes from the address a lock handed out it covers, where its
 * arguments say: a buffer's size (zero is the rest of the buffer), or a
 * rectangle's rows at the pitch the lock answered with. Null where they do
 * not -- a whole level, a box -- and the rest of the block is taken.
 *
 * @param {string} name @param {any[]} args @param {any} out  the structure the lock answered into
 * @returns {number | null}
 */
function lockedLength(name, args, out, lines = 1){
    // A buffer's lock -- Direct3D 8's and 9's, or Direct3D 7's of a range --
    // names its size second.
    if ((name === 'Lock' || name === 'LockRange') && typeof args[1] === 'number')
    {
        return args[1] > 0 ? args[1] : null;
    }
    if ((name.startsWith('LockRect') || name === 'LockCubeRect')
        && typeof out.Pitch === 'number' && out.Pitch > 0)
    {
        const rect = lockedRect(args);
        // One of blocks has its pitch from a row of them to the next.
        return rect ? Math.max(0, Math.ceil(rect.bottom / lines) - Math.floor(rect.top / lines))
            * out.Pitch : null;
    }
    return null;
}

/** The rectangle a lock names, undefined for all of it. @param {any[]} args */
function lockedRect(args){
    for (let k = 0; k < args.length; k++)
    {
        const arg = args[k];
        if (arg !== null && typeof arg === 'object'
            && typeof arg.top === 'number' && typeof arg.bottom === 'number')
        {
            return arg;
        }
    }
    return undefined;
}

/**
 * The call a recording sends for a reference taken or given back: the count
 * the object was left with (`countTo` in `createRecording`).
 */
const REFS_TO = '#refsTo';

/**
 * The record after a call that made objects: how many the recording has numbered, and the
 * call. The played side holds its own numbers to it.
 */
const MADE = '#made';

/** What stands at the number of an object the played side has none for. */
class Lost {
    /** @param {number} hr  what a call on it answers */
    constructor(hr){
        this.hr = hr;
    }
}

const E_FAIL = 0x80004005;
/** What a call lost to a full memory answers a program that waits for it. */
const E_OUTOFMEMORY = 0x8007000e;
/** @param {any} answer  a call's */
const isRefusal = answer=>typeof answer === 'number' && answer >>> 31 !== 0;
/** A played side given nobody to tell of a loss ends at it. @param {string} detail */
const neverLost = detail=>{
    throw new Error(`remote: ${detail}`);
};
/** @param {any} answer  a call's */
const saidOf = answer=>(typeof answer === 'number' ? `0x${(answer >>> 0).toString(16)}`
    : answer instanceof Promise ? 'a promise' : typeof answer);

/**
 * Takes or gives back references on a played object until its count is the
 * recorded one's, through its own AddRef and Release, so that a crossing of
 * zero does here what it did there.
 *
 * @param {any} target @param {number} count
 */
function refsTo(target, count){
    for (let guard = 0; target.refCount < count && guard < 0x10000; guard++)
    {
        target.addRef();
    }
    for (let guard = 0; target.refCount > count && guard < 0x10000; guard++)
    {
        target.release();
    }
    return count;
}

/**
 * The calls that say which bytes to copy rather than copy them: the arguments they say it in
 * and copy into.
 */
const COPIES = /** @type {Record<string, { held: number, into: number } | undefined>} */ ({
    CopyRects: { held: 5, into: 3 }, UpdateTexture: { held: 2, into: 1 },
});

/**
 * The moves of a call's structure, its caller left none: the recording makes them.
 *
 * @param {{ moves?: any[] } | null | undefined} held @returns {readonly any[]}
 */
function takeMoves(held){
    const moves = held?.moves;
    if (!held || !moves?.length)
    {
        return NOTHING;
    }
    held.moves = /** @type {any} */ (NOTHING);
    return moves;
}

/**
 * A list each call fills again - what its services answered, what it unlocked: counted, not cut. An
 * array emptied by its length gives its room back, and takes room for seventeen at the next push.
 *
 * @template T
 */
class CountedList {
    /** @type {T[]} */
    items = [];
    length = 0;

    /** @param {T} item */
    push(item){
        this.items[this.length++] = item;
    }

    /** Emptied, holding none of what it had. */
    clear(){
        for (let at = 0; at < this.length; at++)
        {
            this.items[at] = /** @type {any} */ (null);
        }
        this.length = 0;
    }
}

/** No arguments to look through. */
const NOTHING = /** @type {readonly unknown[]} */ (Object.freeze([]));
/** What no object's `type` is. */
const NO_TYPE = Symbol('no type');

/** What a promise whose answer nobody reads is ended with. */
const NOTHING_DONE = ()=>{};

/** The objects found to be a device's: one never stops being one. @type {WeakSet<object>} */
const DEVICE_OBJECTS = new WeakSet();

/**
 * Objects of another model a recording names by number without wrapping
 * them -- a DirectDraw surface a Direct3D 7 device draws into -- which the
 * caller hands back as it got them. @type {WeakSet<object>}
 */
const ADOPTED = new WeakSet();

/**
 * A span travels as raw bytes. Its port is local, never part of the device
 * object graph or an output structure, just like a typed array's buffer.
 * @param {unknown} value
 */
const byteArgument = value=>value instanceof GuestSpan || ArrayBuffer.isView(value);

/**
 * Whether a value is one of a device's objects -- the device, a resource, a
 * swap chain: an object with methods. Descriptors, structures and the objects
 * a call writes its answers into have none.
 *
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isDeviceObject(value){
    if (value === null || typeof value !== 'object' || Array.isArray(value)
        || byteArgument(value) || value instanceof Promise)
    {
        return false;
    }
    if (ADOPTED.has(value))
    {
        return false;
    }
    if (DEVICE_OBJECTS.has(value))
    {
        return true;
    }
    if (isCounted(value))
    {
        DEVICE_OBJECTS.add(value);
        return true;
    }
    // Asked of the same few objects on every call, each with a hundred
    // methods: a walk that stops at the first, and once known, never again.
    for (const key in value)
    {
        if (typeof /** @type {any} */ (value)[key] === 'function')
        {
            DEVICE_OBJECTS.add(value);
            return true;
        }
    }
    return false;
}

/**
 * Numbers every device object a call's answer or arguments reached, in one
 * order on both sides: the answer, then each argument, each with its own
 * members -- where a call puts what it makes, an out-structure's member --
 * and no deeper.
 *
 * @param {unknown} result @param {readonly unknown[]} args
 * @param {(object: Record<string, any>) => void} bind  numbers one not yet numbered
 */
function bindAll(result, args, bind){
    visit(result, bind);
    for (let index = 0; index < args.length; index++)
    {
        visit(args[index], bind);
    }
}

/**
 * @param {unknown} value
 * @param {(object: Record<string, any>) => void} bind
 */
function visit(value, bind){
    if (value === null || typeof value !== 'object' || byteArgument(value)
        || value instanceof Promise)
    {
        return;
    }
    if (isDeviceObject(value))
    {
        bind(value);
        return;
    }
    if (Array.isArray(value))
    {
        for (let index = 0; index < value.length; index++)
        {
            if (isDeviceObject(value[index]))
            {
                bind(value[index]);
            }
        }
        return;
    }
    for (const key in value)
    {
        const member = /** @type {any} */ (value)[key];
        if (isDeviceObject(member))
        {
            bind(member);
        }
    }
}

/**
 * What a played call answers a call the caller waits for: its answer, and the
 * structures it was given as the call left them.
 *
 * @typedef {Object} PlayedAnswer
 * @property {any} answer
 * @property {any[]} outs
 * @property {OcclusionCount[]} [counts]  with an occlusion query's answer, the
 *     occlusion counts the played side already holds, its own among them
 */

/**
 * An occlusion query's count the played side holds: the number of the object it is
 * counted on (`Counting`: a query, or OpenGL's context), which of its measurements the
 * count is of, and the count, null where the device answers with none.
 *
 * @typedef {[number, number, number | null]} OcclusionCount
 */

/**
 * Where a recording writes its calls, and what it is told of each: the
 * writer's end of `wire.js`, and the carrier that takes what is written.
 *
 * @typedef {{ address: number, length: number }} Filled
 *
 * @typedef {Object} Transport
 * @property {ReturnType<typeof import('./wire.js').createWriter>} writer
 * @property {(wait: number, name: string, result?: any, arrived?: (reply: any) => void,
 *     into?: Filled | null) => any} called
 *     the call just written is whole but for how it is waited for, which this
 *     writes: what it gives back is a waited call's `PlayedAnswer` (or a
 *     promise of one), and for a paced call a promise when the caller is held. `arrived`
 *     has the answer as it is read, before what the played side did after it; `into` is the
 *     program's memory the answer's bytes go to, where the call says it
 * @property {() => boolean} [ended]  whether the root has gone and nothing is recorded
 * @property {() => any} [reported]  what the played side's diagnostics said last
 * @property {() => string | null} [stopped]  why it stopped before its end, or null
 * @property {() => void} recorded  a record that is not a call was written
 * @property {() => void} ran  a run's was (`RUN_WORD`): a call nobody waits for
 * @property {import('./read-back.js').KeepFrames} [keepFrames]
 * @property {boolean} [readsRings]  whether the played side reads a command ring where it lies
 *     (`ring-reads.js`): a thread of its own, over the run's memory
 * @property {(heard: () => void) => void} [onUnkept]  whom to tell that the played side lacks
 *     a client range it was named (`opengl/kept-ranges.js` doubt)
 * @property {(detail: string) => void} [lost]  a range read outside any call that could not
 *     be lent even after a fence: not copied, a loss said
 * @property {(done: () => boolean) => boolean} [hear]  sleeps till what the played side says
 *     makes `done` so; false where it stopped first
 * @property {() => void} [lockGiven]  a target's lock was given with its pixels not asked for
 * @property {() => void} [lockTouched]  and then asked for after all
 * @property {() => number} [behind]  how many presents the played side still owes
 * @property {(figures: { textures: number, bytes: number }) => void} [quietly]  given what goes
 *     to the GPU before a draw asks, counted on
 * @property {() => void} fence  returns once the played side has played every record so
 *     far: a call that could not lend what it hands over waits on it before the program
 *     goes on, as GL's calls take their data at the call
 * @property {(address: number, length: number, kind: string, why: string)
 *     => void} [unlent]  a range of the call being
 *     recorded that could not be lent, which the played side reads before the next fence ends
 * @property {() => void} [flush]  what is recorded handed to the played side now
 * @property {(of: string, bytes: number) => void} [lent]  bytes of guest memory a call
 *     reads lent where they lie rather than copied (`fence.js`), by what it read them for
 * @property {(ms: number, polls: number, asks: number, beside: boolean, sentAfter: number,
 *     trip: number, events: OcclusionEvent[]) => void} [counted]
 * @property {(ms: number, polls: number, asks: number, events: OcclusionEvent[]) => void}
 *     [abandoned]  an occlusion query was issued again before it was told: how long it
 *     had been waited for, its polls and asks
 *     an occlusion query was answered: this long after its END was issued, after
 *     this many polls of the program's and asks of the played side; `beside`
 *     when its count came with another query's answer; `sentAfter` how long
 *     after the END the ask that brought the count went, `trip` how long it took;
 *     `events` what happened to the measurement, in order
 * @property {(listener: (counts: OcclusionCount[]) => void) => void} [hearCounts]
 *     the listener is told the occlusion counts the played side sends unasked
 * @property {() => void} [heard]  takes what the played side has said by now
 * @property {(name: string, bytes: number) => void} [recordedCall]
 *     a call's record is whole, this many bytes of the batch, copies included
 * @property {() => void} [writing]
 *     a call's record is begun - written before the call, finished after it, ended
 *     by `called` - and nothing may send the batch before it ends
 * @property {import('./lending.js').Lender | null} [lender]
 *     what lends where the played side reads guest memory in place: everything a
 *     call hands over (`createRecording` refuses a transport without one)
 * @property {(figures: () => import('./draw-check.js').DrawCheckFigures) => void} [checking]
 *     with `checkDraws`, where the recording's draw check is read for a report
 */

/**
 * One thing that happened to an occlusion measurement on the recording side:
 * what, when on the clock every thread shares (`performance.timeOrigin` plus
 * `now`), and how many polls the program had made by then -- 'end', 'poll'
 * (the first), 'ask', 'came' (with the played side's answer), 'beside' (its
 * count come with another's), 'told'.
 *
 * @typedef {[kind: string, at: number, polls: number, answer?: number]} OcclusionEvent
 */

/** The time on the clock every thread shares. */
const sharedNow = ()=>ORIGIN + performance.now();
const ORIGIN = performance.timeOrigin;

/**
 * The recording side: a proxy of the root object the program is given, whose
 * every call -- and every call on what it hands out -- is made on the root and
 * recorded.
 *
 * @param {Object} options
 * @param {Record<string, any>} options.root
 *     the device's root (`IDirect3D9`), made with no renderer behind it
 * @param {(moves: readonly any[]) => void} [options.applyMoves]
 *     makes the copies a call describes in guest memory, as the caller would
 *     have (`COPIES`): for a copy back the program is answered before it is made
 * @param {import('../../../system/port.js').Port} options.guest
 *     the program's memory, accessed by address even across physical frames
 * @param {(address: number, length: number) => (import('../webgpu/internal/changed.js').Watch | null)} [options.watchWrites]
 *     a watch over a range, the program's writes and the host's, whose `take`
 *     answers the pages that may differ since its last look; null, or absent,
 *     where the engine cannot say, and every byte is looked at
 * @param {Transport} options.transport
 * @param {(target: any, name: string, args: any[]) => boolean} [options.answered]
 *     whether a call's answer is the other side's: what only its renderer
 *     knows, which the recorded device has no say in. It is given the
 *     device's own objects, so what it asks of them is not recorded.
 * @param {import('./given-locks.js').Touches} [options.touches]  tells the first touch of a
 *     locked target's pixels: a lock of one may be given before they are there (`given-locks.js`)
 * @param {(surface: any) => boolean} [options.isTarget]  a render target of its own
 * @param {(surface: any) => Filled | null} [options.readInto]  where a surface's pixels read back
 *     are written, all of it
 * @param {ReadonlySet<string>} [options.answers]  the only methods `answered` is asked about
 * @param {import('./counted.js').Counting} [options.counting]  how the API's queries are
 *     counted, Direct3D 9's by default
 * @param {(name: string) => string} [options.readsAs]  what a call reads the program's memory
 *     for (`texels`, `buffers`, ...), which the bytes it read are counted under, the call's
 *     own name by default; a read outside any call is `outside`
 * @param {boolean} [options.readsAlone]  the played side reads nothing beside what it is lent
 *     (`fence.js`, `alone`)
 * @param {boolean | (() => number)} [options.checkDraws]  a diagnostic: each draw from a buffer
 *     compares what it reads in guest memory with what the played side was sent of it
 *     (`draw-check.js`); a function is a switch, read at every send and draw: how many
 *     times it was turned on, 0 while it is off
 * @param {number} [options.placesFrom]  bytes of the program's a call hands over go as their
 *     place, lent for the call, from this many on: for a device whose played one reads them
 *     within the call
 * @param {import('./fence.js').PageHold['hold']} [options.holdPages]  where the transport
 *     lends (`Transport.lender`): the memory layer's hold of pages from the program's
 *     stores. Everything a call hands the played side is then lent where it lies and held
 *     until the played side has read it
 * @returns {{ root: any, allocated: (address: number, bytes?: number) => void,
 *     freed: (address: number, give: () => void) => void,
 *     writing: (address: number, length: number) => void,
 *     wrote: (address: number, length: number) => void,
 *     read: (address: number, length: number) => void,
 *     redirtied: (texture: any, base: number) => void, outward: (value: any) => any,
 *     drawsFrom: (buffer: any, from: number, to: number) => boolean,
 *     storeOf: (buffer: any) => import('../d3d8/drawn.js').Store | null,
 *     drewOf: (number: number, from: number, to: number) => void,
 *     readPromised: (of: object, address: number, length: number,
 *         noOverwrite: boolean) => void,
 *     playedFirst: () => void, unplaced: (address: number) => void,
 *     moved: (buffer: any) => void,
 *     claimAtEnd: (address: number, length: number) => void,
 *     adopt: (object: object) => void, tell: (object: object, name: string) => void }}
 *     `allocated` records each allocation answer, including zero. For storage
 *     the device can lock, pass its byte count and call `freed` on release.
 *     `writing` sees every write about to be made into guest memory and
 *     `wrote` every one made, by address and length (the
 *     recording reads the bytes itself, so an access through a port it
 *     observes makes nothing); `freed` gives a block back to the heap (`give`)
 *     once the played side has read what was lent of it and written what it was
 *     asked for; and `read` -- by a device that reads the program's memory at the call
 *     rather than through its locks -- every read, whose bytes the played
 *     device is sent ahead of the call; `playedFirst` has the call being made
 *     return only once it is played; `drawsFrom` the bytes of a dynamic
 *     buffer a draw reads, of which what the program wrote since they were
 *     last sent goes ahead of the call; `moved` a buffer put on another of its storages;
 *     `outward` is a value of the device's
 *     as the caller is given it; `adopt` numbers an object of another model,
 *     unwrapped, as the next the played side binds -- what the call just
 *     recorded answered there
 */
export function createRecording(options){
    const { root, guest, transport, answered = ()=>false, answers = new Set(),
        applyMoves = null, watchWrites = null, readsAs = null,
        holdPages = null, counting = D3D_COUNTS, readInto,
        touches = null, isTarget = ()=>false, readsAlone = false } = options;
    const givenLocks = touches && readInto
        ? new GivenLocks(touches, { given: transport.lockGiven, touched: transport.lockTouched })
        : null;
    if (!transport.lender || !holdPages)
    {
        throw new Error('remote: a recording lends what its calls hand over where it lies:'
            + ' it needs a transport that lends and the hold of pages of the memory layer');
    }
    const locker = createLocker({ lender: transport.lender, pages: { hold: holdPages },
        alone: readsAlone });
    /**
     * Lend by address. Only the optional draw checker needs to materialize
     * the bytes of a range that may span discontiguous pages.
     *
     * @param {number} address @param {number} length @param {NumberList} into
     * @param {string} kind @param {boolean} [ahead]
     */
    const lendRange = (address, length, into, kind, ahead = false)=>{
        const bytes = locker.lendWhole(address, length, kind, into, ahead);
        if (bytes < length)
        {
            refused(address, length, kind);
            into.push(address);
            into.push(length);
            into.push(READ_IN_PLACE);
        }
        checking()?.sent(address, length);
        return bytes;
    };

    /** @param {NumberList} ranges @param {NumberList} into @param {string} kind */
    const lendHeld = (ranges, into, kind)=>{
        let bytes = 0;
        for (let at = 0; at < ranges.length; at += 2)
        {
            // Of nothing: taken back since (`unplaced`).
            bytes += ranges.at(at + 1) === 0 ? 0
                : lendRange(ranges.at(at), ranges.at(at + 1), into, kind);
        }
        if (bytes > 0)
        {
            transport.lent?.(kind, bytes);
        }
    };

    /**
     * What a run's draws read of dynamic buffers, told as where it lies: nothing is held or copied,
     * as `draw-places.js` keeps what would write over it off.
     *
     * @param {NumberList} ranges @param {NumberList} into
     */
    const drawnInPlace = (ranges, into)=>{
        let bytes = 0;
        for (let at = 0; at < ranges.length; at += 2)
        {
            into.push(ranges.at(at));
            into.push(ranges.at(at + 1));
            into.push(READ_IN_PLACE);
            bytes += ranges.at(at + 1);
            drawPlaces?.told(ranges.at(at), ranges.at(at + 1));
        }
        transport.lent?.('dynamic, in place', bytes);
    };

    /** @param {number} address @param {number} length @param {NumberList} into @param {string} kind */
    const lendBefore = (address, length, into, kind)=>{
        const bytes = lendRange(address, length, into, kind, true);
        if (bytes > 0)
        {
            transport.lent?.(kind, bytes);
        }
        return bytes === length;
    };

    /**
     * A range that could not be lent - no slot or stash room, pages that cannot be
     * held: the played side reads it in place, and the call that reads it returns
     * once it has (`fenced`), no copy made.
     */
    let fenceDue = false;
    /** @param {number} address @param {number} length @param {string} kind */
    const refused = (address, length, kind)=>{
        fenceDue = true;
        transport.unlent?.(address, length, kind, locker.why());
    };
    /**
     * A record's end (`Transport.called`), fenced where a range it reads could not
     * be lent.
     *
     * @param {number} wait @param {string} name
     * @param {any} [result]  what a paced call answers when let through
     * @param {(reply: any) => void} [arrived]  `Transport.called`'s
     * @param {Filled | null} [into]  `Transport.called`'s
     */
    const called = (wait, name, result = undefined, arrived = undefined, into = undefined)=>{
        const answer = transport.called(wait, name, result, arrived, into);
        afterCalled();
        return answer;
    };
    const afterCalled = ()=>{
        if (fenceDue)
        {
            fenceDue = false;
            transport.fence();
        }
        writesDue.length > 0 && waitToWrite();
    };
    /**
     * A range the program's memory holds that the played side reads after no
     * call of its own - a host's write, a read outside any call - lent ahead of
     * the call that reads it.
     *
     * @param {number} address @param {number} length @param {string} kind
     */
    const lentAhead = (address, length, kind)=>{
        const lent = aheadLent;
        lent.clear();
        if (!lendBefore(address, length, lent, kind))
        {
            // No record is open here: what was lent goes, the played side catches up,
            // which frees the stash and slots it read, and the range is lent again.
            // Refused still (past the stash, pages that cannot be held), the next
            // call fences.
            writeLent(lent, false);
            lent.clear();
            fenceDue = false;
            transport.fence();
            if (!lendBefore(address, length, lent, kind))
            {
                transport.lost?.(`${kind}: ${length} bytes at 0x${address.toString(16)} could`
                    + ' not be lent even with the played side caught up: read unguarded by the'
                    + ' next call');
            }
        }
        writeLent(lent);
    };
    /**
     * The lends made outside a call and inside one, each its address, length and slot,
     * kept from call to call: a call makes no array of them.
     */
    const aheadLent = new NumberList();
    const shippedLent = new NumberList();
    const callLent = new NumberList();
    /**
     * Lends made outside any call, as a record of their own. One refused is said too, before
     * those made: the played side takes it up while the call to come is fenced, where it would
     * take a range nobody told it of for one nobody wrote.
     *
     * @param {NumberList} lent  address, length and slot each @param {boolean} [refusedToo]
     */
    const writeLent = (lent, refusedToo = true)=>{
        let count = 0;
        for (let at = 2; at < lent.length; at += 3)
        {
            count += refusedToo || lent.at(at) !== READ_IN_PLACE ? 1 : 0;
        }
        if (count === 0)
        {
            return;
        }
        begins('lends');
        writer.u8(OP.LENT);
        writer.u32(count);
        refusedToo && writeThose(lent, true);
        writeThose(lent, false);
        transport.recorded();
    };
    /** @param {NumberList} lent @param {boolean} unmade  those refused, or those made */
    const writeThose = (lent, unmade)=>{
        for (let at = 0; at < lent.length; at += 3)
        {
            const slot = lent.at(at + 2);
            if ((slot === READ_IN_PLACE) === unmade)
            {
                writer.addressAt(lent, at);
                writer.u32(lent.at(at + 1));
                writer.whole(unmade ? slot : lender.sentAs(slot));
            }
        }
    };
    // On from the start, or switched on and off as the program runs: the
    // switch says how many times it was turned on (0 while off), and a check
    // turned on again starts afresh, since it saw nothing sent while off.
    const checkSwitch = typeof options.checkDraws === 'function' ? options.checkDraws
        : ()=>(options.checkDraws === true ? 1 : 0);
    /** @type {import('./draw-check.js').DrawCheck | null} */
    let check = null;
    let checkTurn = 0;
    const checking = ()=>{
        const turn = checkSwitch();
        if (turn !== checkTurn)
        {
            checkTurn = turn;
            check = turn === 0 ? null : createDrawCheck(guest);
            if (check)
            {
                transport.checking?.(check.figures);
            }
        }
        return check;
    };
    const { writer } = transport;
    const lender = transport.lender;
    const promised = createPromised({ lender, guest, checked: ()=>checking() !== null,
        broken: detail=>transport.lost?.(detail) });
    /** @param {number} address @param {number} length */
    const lendUnpromised = (address, length)=>void lendRange(address, length, callLent, 'promised');
    /**
     * The answers asked for and not yet come: the played side writes what it
     * read back into guest memory ahead of each, at addresses the recorded
     * device gave out when it was asked.
     *
     * @type {Set<Promise<unknown>>}
     */
    const unanswered = new Set();
    /** An answer waited for where it is asked, not by who awaits it (`hearLock`).
     * @type {{ heard: boolean } | null} */
    let hearing = null;
    /** @param {{ heard: boolean }} one @param {((reply: PlayedAnswer) => void) | undefined} then
     * @returns {(reply: PlayedAnswer) => void} */
    const heardNow = (one, then)=>reply=>{
        then?.(reply);
        one.heard = true;
    };
    /**
     * @param {string} name @param {(reply: PlayedAnswer) => void} [arrived]
     * @param {Filled | null} [into]  see `Transport.called`
     */
    const ask = (name, arrived, into)=>{
        const reply = called(WAIT.ANSWER, name, undefined, hearing === null ? arrived
            : heardNow(hearing, arrived), into);
        if (reply instanceof Promise)
        {
            outstanding(reply);
        }
        return reply;
    };
    /** Holds what is freed meanwhile until `coming` has settled (`freed`). @param {Promise<any>} coming */
    const outstanding = coming=>{
        unanswered.add(coming);
        const done = ()=>unanswered.delete(coming);
        coming.then(done, done);
    };
    /** @type {WeakMap<object, number>} */
    const numbers = new WeakMap([[root, 0]]);
    let next = 1;
    /** @type {WeakMap<object, any>} */
    const proxies = new WeakMap();
    /** @type {WeakMap<object, object>} */
    const raws = new WeakMap();
    /**
     * The guest address each lock of an object handed out and that is not
     * yet unlocked, by the part of it the lock named, with the bytes from it
     * the lock covers where its arguments say -- null for the rest of the
     * block it lies in.
     *
     * @type {WeakMap<object, SmallMap<string, Locked>>}
     */
    const lockedAt = new WeakMap();
    /**
     * A texture's levels handed out as surfaces or volumes, by the part a
     * lock on the texture names: a level is one lock, whichever of the two
     * takes it and whichever gives it back.
     *
     * @type {WeakMap<object, SmallMap<string, object>>}
     */
    const levelsOf = new WeakMap();
    /** And the other way: the texture a level, a face or a volume is part of. @type {WeakMap<object, object>} */
    const containerOf = new WeakMap();
    /** The stand-ins of the caller's services, passed where the services were. @type {WeakSet<object>} */
    const services = new WeakSet();
    /**
     * The functions the caller put on the device's objects, its own.
     *
     * @type {WeakMap<object, SmallSet<string>>}
     */
    const owned = new WeakMap();
    /** The allocations held, by address, for the extent of a locked block. */
    const blocks = { starts: /** @type {number[]} */ ([]), ends: /** @type {number[]} */ ([]) };
    // Nested device calls belong to the outer record. Keep its addresses
    // and its address/length pairs across calls, never views into guest memory.
    const allocs = new NumberList();
    // A managed texture can be sampled again without another lock after
    // EvictManagedResources. Track its allocations until the device frees
    // them, including all faces of a cube and the separate volume levels.
    /** @type {Map<number, { device: object, texture: object, reload: boolean }>} */
    const managed = new Map();
    const writes = new NumberList();
    const reads = new NumberList();
    /** What the call hands over of the program's as its place (`placesFrom`). */
    const placed = new NumberList();
    if (options.placesFrom !== undefined)
    {
        transport.writer.placing(options.placesFrom, (address, length)=>{
            if (open === RUN)
            {
                // A ring's own records: it is cleared and written again as the call returns.
                return false;
            }
            placed.push(address);
            placed.push(length);
            return true;
        });
    }
    const drawn = new NumberList();
    /**
     * Blocks let go of inside a record, freed once it has lent what it reads: a ring's run may draw
     * from a buffer and unbind it, its last holder, and the heap had it before the draw's lend.
     */
    const freedInside = { addresses: new NumberList(), gives: /** @type {(() => void)[]} */ ([]) };
    /** The number of the call `drawn` is of. */
    let drawnFor = 0;
    const handed = new NumberList();
    /** How deep in calls the program is: a call the device makes back through the caller is part of its own. */
    let depth = 0;
    /**
     * The parts of each object (`partOf`) an unlock has sent the bytes of:
     * a part not among them the played side has only as it was made.
     *
     * @type {WeakMap<object, SmallSet<string>>}
     */
    const sentParts = new WeakMap();
    /**
     * What the played side's memory holds of each dynamic buffer a draw has
     * read, and of each buffer an unlock sent whole (`sentWhole`), by the
     * buffer: it is what was last sent of it, by its unlocks and by draws
     * (`drawsFrom`), and a draw or an unlock sends only what differs from it.
     *
     * `watch`: the writes to it since (`changedIn`), where the engine says.
     *
     * @type {WeakMap<object, Sent>}
     */
    const sentOf = new WeakMap();
    /**
     * Each storage of a buffer that has more than one (`d3d8/storages.js`)
     * as a key of its own for `sentOf`: what was sent of one is not what the
     * played side holds of another. A buffer
     * on the storage it was made with is its own key.
     *
     * @type {WeakMap<object, Map<number, object>>}
     */
    const storageKeys = new WeakMap();
    /** The buffers moved since a call last read or sent them. @type {WeakSet<object>} */
    const moved = new WeakSet();
    /**
     * What was sent of the storage a buffer is on, if anything is known of it. The played
     * side has one copy on the GPU of all a buffer's storages: after a move it holds none of
     * this one's, and the draws after bring all they reach of it again.
     *
     * @param {any} buffer @returns {Sent | undefined}
     */
    const sentTo = buffer=>{
        const sent = sentOf.get(storageOf(buffer));
        if (sent === undefined || sent.base !== buffer.base)
        {
            return undefined;
        }
        if (moved.delete(buffer))
        {
            if (sent.stale)
            {
                sent.stale.whole(true);
            }
            else
            {
                sent.stale = unsentOf(sent.watch, sent.base, sent.length, true);
            }
        }
        return sent;
    };
    /** @param {any} buffer @returns {object} */
    const storageOf = buffer=>{
        const base = buffer.base;
        if (!Array.isArray(buffer.storages) || base === buffer.storages[0])
        {
            return buffer;
        }
        let keys = storageKeys.get(buffer);
        if (!keys)
        {
            keys = new Map();
            storageKeys.set(buffer, keys);
        }
        let key = keys.get(base);
        if (!key)
        {
            key = {};
            keys.set(base, key);
        }
        return key;
    };
    /**
     * The run of recorded calls being made (`RUN`), 0 outside one. A run's draws were put in
     * the ring before it began, so what they read was stored, and its pages marked, by then: a
     * page the watch was asked of for one draw is not asked again for the next. Only what the
     * device writes inside the run is newer, and makes it another run here.
     */
    let runNow = 0;
    let runs = 0;
    /** The storages of the run being made, by the number each is told of by. @type {Sent[]} */
    const stores = [];
    /** What `storeOf` answers, filled again by each. @type {import('../d3d8/drawn.js').Store} */
    const STORE = { buffer: new ArrayBuffer(0), unsent: 0, stale: 0, length: 0, offset: 0,
        number: 0 };
    /** @param {Sent} sent */
    const storeIn = ({ dirty, stale, number })=>{
        STORE.buffer = dirty.sets.views.ints.buffer;
        STORE.unsent = dirty.place.at;
        STORE.stale = stale === undefined ? 0 : stale.place.at;
        STORE.length = dirty.length;
        STORE.offset = dirty.offset;
        STORE.number = /** @type {number} */ (number);
        return STORE;
    };
    const beginRun = ()=>{
        runNow = ++runs;
        stores.length = 0;
    };
    /**
     * Whether what its watch says of a storage stands: looked at whole, once a run, which every
     * draw of the run is known by. Outside one a draw looks at what it reads.
     *
     * @param {Sent} sent
     */
    const lookedAt = sent=>{
        if (runNow !== 0 && sent.askedRun !== runNow)
        {
            sent.askedRun = runNow;
            sent.dirty.wrote(sent.watch.take(sent.base, sent.length));
        }
        return runNow !== 0;
    };
    /**
     * What of `[from, to)` the played side may not have: with the engine's
     * write watch, the pages written since they were last sent, as they are
     * -- a write the watch saw is all a comparison could find, and comparing
     * them against a copy of the buffer kept here was most of a skinning
     * game's draws on the engine thread, and the played side compared them
     * again.
     *
     * @param {Sent} sent
     * @param {number} from @param {number} to  in the buffer
     * @param {NumberList} into
     * @param {boolean} [looked]  the watch was asked already
     */
    const changedIn = (sent, from, to, into, looked = false)=>{
        const count = writtenSpans(/** @type {any} */ (sent), from, to, looked);
        for (let index = 0; index < count; index += 2)
        {
            into.push(sent.base + WRITTEN_SPANS[index]);
            into.push(WRITTEN_SPANS[index + 1] - WRITTEN_SPANS[index]);
        }
    };

    /**
     * What a draw put in `drawn` from `before` on, joined to the last piece of the same buffer
     * where it goes on from it: a program that appends its vertices draws them piece after
     * piece, and each was a lend. All of a call's are lent together, at its end, so a joined
     * one is of the same bytes; never of two buffers, as each takes in a lend that lies in it.
     *
     * @param {Sent} sent @param {number} before
     */
    const joinLast = (sent, before)=>{
        if (before === drawn.length)
        {
            return;
        }
        const last = sent.drawnIn === drawnFor ? sent.drawnAt ?? -1 : -1;
        const length = last < 0 ? 0 : drawn.at(last + 1) + drawn.at(before + 1);
        if (last >= 0 && drawn.at(last) + drawn.at(last + 1) === drawn.at(before)
            && length <= JOINED_MOST)
        {
            drawn.set(last + 1, length);
            drawn.remove(before, 2);
        }
        sent.drawnIn = drawnFor;
        sent.drawnAt = before === drawn.length ? last : drawn.length - 2;
    };

    /**
     * Numbers an object, under itself and under its proxy, so that either is
     * found by one look.
     *
     * @param {object} object
     */
    const bind = object=>{
        const own = raws.get(object) ?? object;
        if (!numbers.has(own) && !services.has(own))
        {
            const number = next++;
            numbers.set(own, number);
            if (/** @type {any} */ (own).counter?.owner)
            {
                crossers.add(own);
            }
            if (counting.counts(own))
            {
                occlusionQueries.set(number, new WeakRef(own));
                countersGone.register(own, number);
            }
            const proxy = proxies.get(own);
            if (proxy)
            {
                numbers.set(proxy, number);
            }
        }
        else if (crossers.has(own))
        {
            // Handed out again, the played side counts one more: what was sent of it is no more so.
            countsSent.delete(own);
        }
    };

    /**
     * What one of the values a call is given is on the wire.
     *
     * @type {import('./wire.js').RefOf}
     */
    const refOf = value=>numbers.get(value) ?? (services.has(value) ? SERVICE_REF : undefined);

    /**
     * An argument as the recorded device takes it: its own objects rather than
     * their proxies, one level into an array - a new one, or one of `lists` where the
     * device reads the list for the call alone (a run's, `RUN_LIST`).
     *
     * @param {any} value @param {any[][] | null} [lists] @returns {any}
     */
    const unwrap = (value, lists = null)=>{
        const object = raws.get(value);
        if (object)
        {
            return object;
        }
        if (!Array.isArray(value))
        {
            return value;
        }
        let first = 0;
        while (first < value.length && !raws.has(value[first]))
        {
            first++;
        }
        if (first === value.length)
        {
            return value;
        }
        const out = lists ? sizedList(lists, value.length) : new Array(value.length);
        for (let index = 0; index < value.length; index++)
        {
            const one = value[index];
            out[index] = raws.get(one) ?? one;
        }
        return out;
    };
    /**
     * A run's list of objects as its device takes it, the lists of each depth of calls: the
     * device reads it for the run alone (`runCommands`), and a list made a run
     * was a frame's garbage, a slot a record of the run.
     *
     * @type {any[][][]}
     */
    const runLists = [];
    /**
     * After a call: what it wrote into a structure the caller passed, the
     * device's objects in it given as their proxies.
     *
     * @param {any} value
     */
    const wrapInto = value=>{
        if (byteArgument(value) || isDeviceObject(value) || raws.has(value))
        {
            return;
        }
        for (const key in value)
        {
            const member = value[key];
            if (!raws.has(member) && isDeviceObject(member))
            {
                value[key] = proxyOf(member);
            }
            else if (Array.isArray(member) && member.some(one=>!raws.has(one)
                && isDeviceObject(one)))
            {
                // Direct3D 10's getters hand out arrays of objects.
                value[key] = member.map(one=>(!raws.has(one) && isDeviceObject(one)
                    ? proxyOf(one) : one));
            }
        }
    };

    /**
     * The objects a getter put into a structure, given as their proxies, and the reference to each
     * taken on both sides in the place of the getter's own.
     *
     * @param {any} out
     */
    const referTo = out=>{
        for (const key in out)
        {
            const member = out[key];
            if (!Array.isArray(member))
            {
                out[key] = referred(member);
                continue;
            }
            for (let at = 0; at < member.length; at++)
            {
                member[at] = referred(member[at]);
            }
        }
    };
    /** @param {any} object */
    const referred = object=>{
        if (!isDeviceObject(object))
        {
            return object;
        }
        const proxy = raws.has(object) ? object : proxyOf(object);
        proxy.addRef();
        /** @type {any} */ (raws.get(object) ?? object).release();
        return proxy;
    };

    /** @type {CountedList<Locked>} */
    const unlocked = new CountedList();
    /** @param {Locked} range */
    const noteWritable = range=>{
        if (!range.readOnly)
        {
            unlocked.push(range);
        }
    };

    /**
     * A read-only lock still counts as a lock. Falling back to the whole
     * surface for one would send a back buffer each time the program reads it.
     *
     * @param {object} object @param {string} part
     */
    const takeLocks = (object, part)=>{
        const locks = lockedAt.get(object);
        if (!locks?.size)
        {
            return false;
        }
        if (part === '')
        {
            locks.forEach(noteWritable);
            locks.clear();
            return true;
        }
        const range = locks.get(part);
        if (!range)
        {
            return false;
        }
        noteWritable(range);
        locks.delete(part);
        return true;
    };

    /**
     * A texture's lock can be ended on its level and vice versa. A context
     * drawing into a surface can also write it without a lock.
     *
     * @param {any} object @param {string} part
     */
    const lockedRanges = (object, part)=>{
        unlocked.clear();
        let found = takeLocks(object, part);
        const levels = !found && levelsOf.get(object);
        if (levels)
        {
            for (const [named, level] of levels)
            {
                if ((part === '' || named === part) && takeLocks(level, ''))
                {
                    found = true;
                }
            }
        }
        if (!found && typeof object.base === 'number')
        {
            unlocked.push({ address: object.base, length: null });
        }
        return unlocked;
    };

    /**
     * A single pending range belongs to its owner as soon as the lock is
     * removed. Only a second address needs an index (levels or rectangles).
     * @typedef {Locked | Map<number, number | null>} Pending
     *
     * An object unlocked bytes may wait on (`keyOf`, none for `UNNAMED`), whether it is a
     * state block, and the ranges that wait on it.
     */
    /** What ranges wait on: `touched`, the present it was last written before; `queued`, it is in
     * `pending.quiet`.
     * @typedef {{ key: object | null, applies: boolean, ranges: Pending | null, touched: number,
     *     queued: boolean }} Named */

    /**
     * Textures' and surfaces' bytes unlocked and not yet sent, by where they
     * begin, and what each waits on: the texture, for a level's bytes as for
     * its own, or the surface. Sent with the next call that may read them, or
     * that is made on what they belong to.
     *
     * Kept by what they wait on, so a call finds the bytes it may read by the
     * objects it names: a texture unlocked and never drawn again waits for
     * good, and a search through every one at each draw and each run of the
     * ring was half of one title's engine thread.
     */
    const pending = {
        /** What ranges wait on. @type {Set<Named>} */
        waiting: new Set(),
        /** What each range waits on. @type {Map<number, Named>} */
        owners: new Map(),
        /** Only partial locks need an index to find them at free. @type {Map<number, Set<number>>} */
        offsets: new Map(),
        /** The surfaces among them: every call that may read reads them. @type {Set<Named>} */
        surfaces: new Set(),
        /** The managed textures written since and maybe still waiting (`sendQuiet`).
         * @type {Named[]} */
        quiet: [],
    };

    /**
     * The blocks a lock with no dirty update wrote into, and what each is of. The played device
     * draws nothing of that until the program says so, or a write beside it does, by when a call
     * may have read what was lent of it: from the first to the last of it goes each time any of
     * its block does.
     *
     * @type {Map<number, { on: Named, from: number, to: number }>}
     */
    const loose = new Map();
    /** All of a block to go with the next call that reads its texture. @param {Named} on @param {number} base */
    const pendBlock = (on, base)=>{
        pend(on, { address: base, length: null });
        if (runNow !== 0)
        {
            // And with this one: the run being made may draw with it yet.
            reads.push(base);
            reads.push(extentOf(base, null));
        }
    };

    /** @param {{ on: Named, from: number, to: number }} written */
    const pendLoose = ({ on, from, to })=>pend(on, { address: from, length: to - from });
    /**
     * @param {number} base  the block's @param {Named} on @param {Locked} range
     */
    const loosen = (base, on, { address, length })=>{
        const to = address + extentOf(address, length);
        const held = loose.get(base);
        // cold: a lock with no dirty update.
        loose.set(base, { on, from: Math.min(address, held?.from ?? address),
            to: Math.max(to, held?.to ?? to) });
    };
    /** What of a level the played device takes up at once: where `takenUp` leaves it. */
    const rows = { start: 0, end: 0 };
    /** The level an address was last found in: its bytes, and those from row to row. */
    const levelAt = { start: 0, end: 0, pitch: 1 };
    /** @param {any} target  a texture, or a surface @param {number} address */
    const findLevel = (target, address)=>{
        const own = typeof target.base === 'number';
        levelAt.start = own ? target.base : blocks.starts[blockAt(address)];
        levelAt.end = own ? target.base + target.pitch : blocks.ends[blockAt(address)];
        levelAt.pitch = Math.max(1, own ? target.pitch : 1);
        for (let place = own ? -1 : (target.cube ? 6 : 1) * target.levels - 1; place >= 0; place--)
        {
            const level = place % target.levels;
            const base = target.levelBase((place - level) / target.levels, level);
            if (base <= address)
            {
                levelAt.start = base;
                levelAt.pitch = Math.max(1, target.levelPitch(level));
                return;
            }
            levelAt.end = base;
        }
    };
    /**
     * What the played device takes up of the bytes from `start` to `end` of a texture or a
     * surface: all of the rows they are in, of blocks where the format has them, and all of a
     * volume. A row half handed over is neither here nor there.
     *
     * @param {any} into @param {number} start @param {number} end
     */
    const takenUp = (into, start, end)=>{
        const target = raws.get(into) ?? into;
        const found = blockAt(start);
        const last = found < 0 ? end : blocks.ends[found];
        if (found < 0 || typeof target.LockBox === 'function')
        {
            rows.start = found < 0 ? start : blocks.starts[found];
            rows.end = last;
            return;
        }
        findLevel(target, start);
        rows.start = start - (start - levelAt.start) % levelAt.pitch;
        end > levelAt.end && findLevel(target, end - 1);
        const { start: from, pitch } = levelAt;
        rows.end = Math.min(last, from + Math.ceil((end - from) / pitch) * pitch);
    };

    /** What an object's unlocked bytes wait on. @param {object} object */
    const keyOf = object=>containerOf.get(object) ?? object;

    /**
     * What each object, by itself or by its proxy, is to the bytes that wait: one look for
     * each of the thousands of objects a run of the ring names, a texture's levels its own.
     * @type {WeakMap<object, Named>}
     */
    const named = new WeakMap();
    /** What waits on nothing: a value that is no object of the device's. @type {Named} */
    const UNNAMED = { key: null, applies: false, ranges: null, touched: 0, queued: false };

    /** @param {object} key  `keyOf` an object @returns {Named} */
    const namedKey = key=>{
        let found = named.get(key);
        if (found === undefined)
        {
            found = { key, applies: typeof (/** @type {any} */ (key).Apply) === 'function',
                ranges: null, touched: 0, queued: false };
            named.set(key, found);
        }
        return found;
    };

    /** @param {object} value  an object of the device's, its proxy, or anything else @returns {Named} */
    const nameOf = value=>{
        let found = named.get(value);
        if (found === undefined)
        {
            const own = raws.get(value) ?? value;
            if (own === value && !numbers.has(value))
            {
                return UNNAMED;
            }
            found = namedKey(keyOf(own));
            named.set(value, found);
        }
        return found;
    };

    /**
     * Whether bytes waiting on this are a texture's, which the device that
     * draws itself reads at the first draw that samples the texture -- the
     * program's writes up to there are in what it draws -- rather than at the
     * next call that may read anything, as it does a surface's.
     *
     * @param {object} key
     */
    const isTexture = key=>typeof (/** @type {any} */ (key).base) !== 'number';

    /** @param {Named} on @param {Locked} range */
    const pend = (on, range)=>{
        const { address, length } = range;
        const found = blockAt(address);
        if (found < 0)
        {
            return;
        }
        const base = blocks.starts[found];
        const was = pending.owners.get(address);
        if (base !== address && was === undefined)
        {
            let offsets = pending.offsets.get(base);
            if (!offsets)
            {
                offsets = new Set();
                pending.offsets.set(base, offsets);
            }
            offsets.add(address);
        }
        const previous = was?.ranges;
        const held = previous instanceof Map ? previous.get(address) : previous?.length;
        if (held !== undefined)
        {
            range.length = held === null || length === null ? null : Math.max(held, length);
        }
        if (was !== undefined && was !== on)
        {
            unpend(was, address);
        }
        const { ranges } = on;
        if (!ranges)
        {
            on.ranges = range;
            pending.waiting.add(on);
            if (!isTexture(/** @type {object} */ (on.key)))
            {
                pending.surfaces.add(on);
            }
            else if (/** @type {any} */ (on.key).pool === D3DPOOL_MANAGED
                && typeof (/** @type {any} */ (on.key).PreLoad) === 'function')
            {
                on.queued || pending.quiet.push(on);
                on.queued = true;
            }
        }
        else if (ranges instanceof Map)
        {
            ranges.set(address, range.length);
        }
        else if (ranges.address === address)
        {
            on.ranges = range;
        }
        else
        {
            const many = new Map();
            many.set(ranges.address, ranges.length);
            many.set(address, range.length);
            on.ranges = many;
        }
        on.touched = presents;
        pending.owners.set(address, on);
    };

    /** @param {Named} on @param {number} address */
    const unpend = (on, address)=>{
        pending.owners.delete(address);
        const { ranges } = on;
        if (ranges instanceof Map)
        {
            ranges.delete(address);
            if (ranges.size > 0)
            {
                return;
            }
        }
        emptied(on);
    };

    /** Nothing waits on it any more. @param {Named} on */
    const emptied = on=>{
        on.ranges = null;
        pending.waiting.delete(on);
        pending.surfaces.delete(on);
    };

    /**
     * A freed block can be allocated again before the next draw. Drop every
     * pending unlock of it now, including locks of rectangles within the block.
     *
     * @param {number} base
     */
    const forgetPending = base=>{
        // cold: as a block is freed, and only one a lock with no dirty update wrote.
        loose.has(base) && loose.delete(base);
        const owner = pending.owners.get(base);
        if (owner)
        {
            unpend(owner, base);
        }
        const offsets = pending.offsets.get(base);
        if (offsets)
        {
            for (const address of offsets)
            {
                const on = pending.owners.get(address);
                if (on)
                {
                    unpend(on, address);
                }
            }
            pending.offsets.delete(base);
        }
    };

    /**
     * Whether a resource's bytes live only in system memory, where Direct3D
     * 8 and 9 draw nothing from: a texture or volume texture made so, or a
     * surface or volume whose description says so.
     *
     * @param {any} object
     */
    const inSystemMemory = object=>{
        if (typeof object?.pool === 'number')
        {
            return object.pool === D3DPOOL_SYSTEMMEM;
        }
        if (typeof object?.GetDesc !== 'function')
        {
            return false;
        }
        /** @type {{ desc?: { Pool?: number } }} */
        const out = {};
        object.GetDesc(out);
        return out.desc?.Pool === D3DPOOL_SYSTEMMEM;
    };

    /**
     * Whether a run applies a state block it names by its token alone.
     *
     * @param {any} target @param {any} records
     */
    const appliesByToken = (target, records)=>typeof target.appliesStateBlocks === 'function'
        && (records instanceof Uint8Array || records instanceof GuestSpan)
        && target.appliesStateBlocks(records) === true;

    /** The selected owners' ranges, in lend order. @type {CountedList<Pending>} */
    const shipping = new CountedList();

    /** What `shipPending` leaves on this side. @type {object | null} */
    let selecting = null;

    /**
     * Emptying it as it is selected also handles repeated arguments and textures named both
     * by the call and by a bound stage.
     *
     * @param {Named} on
     */
    const selectPending = on=>{
        const { ranges } = on;
        if (ranges !== null && on.key !== selecting)
        {
            shipping.push(ranges);
            emptied(on);
        }
    };

    /** @param {object | null | undefined} texture  of a device's stage */
    const selectBound = texture=>{
        if (texture)
        {
            selectPending(nameOf(texture));
        }
    };

    /** @param {any} value @returns {boolean} whether it is a state block */
    const selectArgument = value=>{
        if (value === null || typeof value !== 'object')
        {
            return false;
        }
        const on = nameOf(value);
        selectPending(on);
        return on.applies;
    };

    const keep = ()=>null;

    /** @param {number | null} length @param {number} address */
    const shipRange = (length, address)=>{
        pending.owners.delete(address);
        const found = blockAt(address);
        const base = blocks.starts[found];
        if (base !== address)
        {
            const offsets = pending.offsets.get(base);
            offsets?.delete(address);
            if (offsets?.size === 0)
            {
                pending.offsets.delete(base);
            }
        }
        const extent = extentOf(address, length, found);
        if (extent > 0)
        {
            const entry = managed.get(address);
            if (entry?.reload)
            {
                // A worker cannot fault in a cold guest frame. Visit the range
                // on the recording thread before splitting it into physical
                // runs and lending it, without allocating a contiguous copy.
                guest.foldRuns(address, extent, keep, null);
                entry.reload = false;
            }
            lendBefore(address, extent, shippedLent, 'unlocked');
        }
    };

    /**
     * Lend surfaces first, then the call's own resources and those bound for
     * drawing. When the bindings cannot be known, lend all pending resources: a command that
     * applies a state block can bind textures the run never names, and Direct3D 8 can apply
     * one by token alone.
     *
     * @param {any} target @param {string} name @param {any[]} args
     * @param {object | null} except  A system-memory source copied on this side.
     */
    const shipPending = (target, name, args, except)=>{
        const run = name === RUN;
        const draws = run || name.startsWith('Draw');
        const bound = draws ? target.boundTextures : null;
        let all = draws && (!bound || (run && appliesByToken(target, args[0])));
        shippedLent.clear();
        selecting = except;
        try
        {
            if (!all)
            {
                pending.surfaces.forEach(selectPending);
                selectPending(nameOf(target));
                for (let index = 0; index < args.length; index++)
                {
                    const arg = args[index];
                    if (!Array.isArray(arg))
                    {
                        all = selectArgument(arg) || all;
                        continue;
                    }
                    for (let k = 0; k < arg.length; k++)
                    {
                        all = selectArgument(arg[k]) || all;
                    }
                }
                bound?.forEach(selectBound);
            }
            if (all && draws)
            {
                pending.waiting.forEach(selectPending);
            }
            for (let index = 0; index < shipping.length; index++)
            {
                const held = shipping.items[index];
                if (held instanceof Map)
                {
                    held.forEach(shipRange);
                }
                else
                {
                    shipRange(held.length, held.address);
                }
            }
        }
        finally
        {
            shipping.clear();
            selecting = null;
        }
        writeLent(shippedLent);
    };

    /** Presents recorded, and what `sendQuiet` sent so far. */
    let presents = 0;
    const quietly = { textures: 0, bytes: 0 };
    transport.quietly?.(quietly);
    /** @param {Named} on  one that waits */
    const waitingBytes = ({ ranges })=>{
        if (!(ranges instanceof Map))
        {
            return ranges === null ? 0 : extentOf(ranges.address, ranges.length);
        }
        let bytes = 0;
        for (const [address, length] of ranges) // cold: a texture of levels, sent once
        {
            bytes += extentOf(address, length);
        }
        return bytes;
    };
    /**
     * After a frame: a managed texture the program wrote and let be goes to the GPU, some a
     * frame, while the played side is not behind. Else all that a level of a game loaded goes up
     * in the frame that first draws it, which waits for it.
     */
    const sendQuiet = ()=>{
        presents++;
        let room = QUIET_BYTES;
        const { quiet } = pending;
        const behind = (transport.behind?.() ?? 0) > 1;
        let left = 0;
        for (let k = 0; k < quiet.length; k++)
        {
            const on = quiet[k];
            if (on.ranges !== null && (behind || room <= 0
                || presents - on.touched <= QUIET_PRESENTS))
            {
                quiet[left++] = on;
                continue;
            }
            on.queued = false;
            const bytes = waitingBytes(on);
            if (bytes > 0)
            {
                room -= bytes;
                quietly.textures++;
                quietly.bytes += bytes;
                proxyOf(/** @type {object} */ (on.key)).PreLoad();
            }
        }
        quiet.length = left;
    };

    /** What the draws of a ring's runs read where it lies, null where all is lent. */
    const drawPlaces = transport.readsRings && transport.keepFrames
        ? createDrawPlaces(transport.keepFrames, ms=>{
            ringReads.waits++;
            ringReads.waitedMs += ms;
        }, createBreaches(guest, detail=>{
            ringReads.breaches++;
            transport.lost?.(detail);
        })) : null;
    /** Ranges the call being recorded lets the program write, waited for once its record ended:
     * the worker may have to be sent what it is to read. */
    const writesDue = new NumberList();
    const waitToWrite = ()=>{
        for (let at = 0; at < writesDue.length; at += 2)
        {
            drawPlaces?.beforeWrite(writesDue.at(at), writesDue.at(at + 1));
        }
        writesDue.clear();
    };
    /** Whether the run being made has its draws read where they lie, and a storage of it cannot be. */
    let inPlaceNow = false;
    let lentNow = false;
    /** Once no draw reads it where it lies. @param {number} address @param {number} length
     * @param {() => void} give */
    const givenOnceDrawn = (address, length, give)=>{
        // cold: as an object is let go of.
        drawPlaces?.whenRead(address, ()=>givenBack(address, length, give));
    };
    /** @param {number} address @param {number} length @param {() => void} give */
    const giveWhenRead = (address, length, give)=>{
        if (drawPlaces === null || drawPlaces.size() === 0)
        {
            givenBack(address, length, give);
            return;
        }
        givenOnceDrawn(address, length, give);
    };
    /** @param {number} address @param {number} length @param {() => void} give */
    const givenBack = (address, length, give)=>{
        if (lender)
        {
            lender.whenRead(address, length, give);
            return;
        }
        give();
    };
    /**
     * A read-back not answered yet is written where the surface was: the heap could hand the span
     * to someone else before those pixels land on it.
     *
     * @param {number} address @param {number} length @param {() => void} give
     */
    const giveOnceAnswered = (address, length, give)=>{
        // cold: a surface let go of with its pixels still on their way back.
        Promise.allSettled([...unanswered]).then(()=>giveWhenRead(address, length, give));
    };
    /** A block goes back to the heap once what was lent of it is read. @param {number} address
     * @param {() => void} give */
    const freeBlock = (address, give)=>{
        const found = blockAt(address);
        if (found < 0 || blocks.starts[found] !== address)
        {
            give();
            return;
        }
        const length = extentOf(address, null, found);
        forgetPending(address);
        managed.delete(address); // cold: as a texture is let go of
        blocks.starts.splice(found, 1);
        blocks.ends.splice(found, 1);
        if (unanswered.size === 0)
        {
            giveWhenRead(address, length, give);
            return;
        }
        giveOnceAnswered(address, length, give);
    };
    /** Those let go of inside the record that is over, if the program is in no other. */
    const freeInside = ()=>{
        const { addresses, gives } = freedInside;
        if (depth > 0)
        {
            return;
        }
        while (gives.length > 0)
        {
            const last = addresses.length - 1;
            const address = addresses.at(last);
            addresses.remove(last, 1);
            freeBlock(address, /** @type {() => void} */ (gives.pop()));
        }
    };

    /**
     * Before something on this side lets the program, or the device, write a
     * range: a lend of it the played side has not read yet keeps its bytes.
     *
     * @param {number} address @param {number | null} length  null to its block's end
     */
    const claim = (address, length)=>{
        const extent = extentOf(address, length);
        if (extent > 0)
        {
            lender.claim(address, extent);
        }
    };

    /**
     * The same for what the program may write once the recorded call returned: claimed by
     * the end of its record at the latest.
     *
     * @param {number} address @param {number | null} length  null to its block's end
     */
    const claimAtEnd = (address, length)=>{
        const extent = extentOf(address, length);
        if (extent > 0)
        {
            lender.claimAtEnd(address, extent);
        }
    };

    /**
     * DISCARD and plain buffer locks let the program write anywhere in the
     * buffer afterwards, under NOOVERWRITE locks taken in the guest. Only
     * NOOVERWRITE alone claims just this lock's span.
     *
     * @param {string} name @param {any[]} args
     * @param {number} bits @param {number | null} length
     */
    const claimLock = (name, args, bits, length)=>{
        if (name === 'Lock' && ((args[3] ?? 0)
            & (D3DLOCK_NOOVERWRITE | D3DLOCK_DISCARD)) !== D3DLOCK_NOOVERWRITE)
        {
            claimAtEnd(bits - (args[0] ?? 0), null);
            if (drawPlaces !== null && drawPlaces.size() > 0)
            {
                const at = bits - (args[0] ?? 0);
                writesDue.push(at);
                writesDue.push(extentOf(at, null));
            }
        }
        else
        {
            claimAtEnd(bits, length);
        }
    };

    /** The dynamic buffers under a lock the played side was not told of. @type {WeakSet<object>} */
    const lockedAlone = new WeakSet();
    /**
     * Whether a lock of a buffer is this side's alone, and its unlock with it: of a dynamic one
     * whose writes are watched, as each draw says what it reads. One locked before it was so stays
     * the played side's till it is let go. Only one of NOOVERWRITE: after any other the played side
     * gives the draws to come a buffer of their own.
     *
     * @param {any} target @param {boolean} locking @param {number} flags
     */
    const keptHere = (target, locking, flags)=>{
        if ((target.usage & DYNAMIC) === 0 || !Array.isArray(target.storages)
            || transport.ended?.())
        {
            return false;
        }
        if (locking && target.locks.count === 0)
        {
            (flags & (D3DLOCK_NOOVERWRITE | D3DLOCK_DISCARD)) === D3DLOCK_NOOVERWRITE
                && sentOf.get(storageOf(target))?.base === target.base
                ? lockedAlone.add(target) : lockedAlone.delete(target);
        }
        return lockedAlone.has(target);
    };
    /** Such a call made: what its lock lets the program write is not read by then.
     * @param {any} target @param {Function} method @param {any[]} args */
    const lockedHere = (target, method, args)=>{
        const result = method.apply(target, args);
        args.length > 0 && result === 0 && !readOnlyLock(args)
            && claim(target.base + args[0], args[1] > 0 ? args[1] : null);
        return result;
    };

    /**
     * What a call let be written that is not a lock's: a surface's bytes a
     * context draws on until it is released, and the copies the caller makes
     * in guest memory after a call that described them.
     *
     * @param {any} target @param {string} name @param {any[]} args
     */
    const claimWritten = (target, name, args)=>{
        if (name === 'GetDC' && typeof target.base === 'number')
        {
            claimAtEnd(target.base, null);
        }
        // Loops by index: every call comes here, and an iterator a loop was its garbage.
        for (let index = 0; index < args.length; index++)
        {
            const moves = args[index]?.moves;
            if (!Array.isArray(moves))
            {
                continue;
            }
            for (let k = 0; k < moves.length; k++)
            {
                const move = moves[k];
                if (move.rows > 0)
                {
                    claimAtEnd(move.to, (move.rows - 1) * move.toPitch + move.rowBytes);
                }
            }
        }
    };

    /**
     * How many bytes from an address a range covers: to the end of the
     * allocation it lies in, and never past that; none outside every one.
     *
     * @param {number} address @param {number | null} length @param {number} [found]
     */
    const extentOf = (address, length, found = blockAt(address))=>{
        if (found < 0)
        {
            return 0;
        }
        const rest = blocks.ends[found] - address;
        return length === null ? rest : Math.min(length, rest);
    };

    /**
     * Where an address's block lies among those held: its index, or -1.
     *
     * @param {number} address
     */
    const blockAt = address=>{
        let lo = 0;
        let hi = blocks.starts.length - 1;
        let found = -1;
        while (lo <= hi)
        {
            const mid = (lo + hi) >> 1;
            if (blocks.starts[mid] <= address)
            {
                found = mid;
                lo = mid + 1;
            }
            else
            {
                hi = mid - 1;
            }
        }
        return found >= 0 && address < blocks.ends[found] ? found : -1;
    };

    /**
     * An unlock's ranges, read and sent as they are; one that sends all of a
     * buffer the played side knows none of yet leaves it known (`sentOf`),
     * watched from before the read, so the next unlock of it sends only the
     * pages written since -- dynamic or not, drawn from or not. Call of Duty
     * 4 locks a buffer of 4.5 MB whole twice a frame, and its unlocks sent
     * all of it each time: 62 GB in four minutes of its menu, a sixth of the
     * process's executor spent posting it. Only with the engine's watch: a
     * buffer's copy to compare against is not kept for this.
     *
     * @param {any} target @param {number} address @param {number} extent
     */
    const sentWhole = (target, address, extent)=>{
        const base = target.base;
        const length = target.length;
        if (watchWrites && typeof base === 'number' && typeof length === 'number' && length > 0
            && address === base && extent >= length)
        {
            const watch = watchWrites(base, length);
            if (watch)
            {
                sentOf.set(storageOf(target), { base, length, watch,
                    dirty: unsentOf(watch, base, length) });
            }
        }
    };

    /**
     * A buffer's unlocked ranges as the one its device reads: from the first to the last of
     * them.
     *
     * @param {any} target @param {CountedList<Locked>} ranges
     */
    const sendRanges = (target, ranges)=>{
        let from = Infinity;
        let to = 0;
        for (let k = 0; k < ranges.length; k++)
        {
            const { address, length } = ranges.items[k];
            from = Math.min(from, address);
            to = Math.max(to, address + extentOf(address, length));
        }
        if (to > from)
        {
            handOver(target, from, 0, to - from);
        }
    };

    /**
     * The ranges of `list` from its place `at` on, handed over in the whole words the GPU's
     * queue takes: the played side reads the bytes beside them too, which the program may
     * be writing unless they are lent as well.
     *
     * @param {NumberList} list @param {number} at
     */
    const inWholeWords = (list, at)=>{
        for (let index = at; index < list.length; index += 2)
        {
            const address = list.at(index);
            const start = address - address % 4;
            const end = address + list.at(index + 1);
            list.set(index, start);
            list.set(index + 1, extentOf(start, Math.ceil((end - start) / 4) * 4));
        }
    };

    /**
     * What is noted as sent is the range to the byte (`changedIn`), not the words it is
     * handed over in: the played side takes in what was locked, and the next lock may
     * begin inside a word.
     *
     * @param {any} target
     * @param {number} base  the address both ends are counted from: `make`, too large to have this
     *     built in, handed over two addresses made anew
     * @param {number} low @param {number} high
     */
    const handOver = (target, base, low, high)=>{
        const start = base + low;
        const extent = extentOf(start, high - low);
        if (extent <= 0)
        {
            return;
        }
        const before = handed.length;
        const sent = sentTo(target);
        const from = sent ? start - sent.base : -1;
        const to = sent ? Math.min(from + extent, sent.length) : 0;
        if (sent && from >= 0 && to > from && (target.usage & DYNAMIC) !== 0)
        {
            // Each draw of it says what it reads, and the watch has what was written.
            return;
        }
        if (sent && from >= 0 && to > from)
        {
            changedIn(sent, from, to, handed);
        }
        else
        {
            if (!sent)
            {
                sentWhole(target, start, extent);
            }
            handed.push(start);
            handed.push(extent);
        }
        inWholeWords(handed, before);
    };

    /**
     * A call's answer as the caller is given it: one of the device's objects
     * as its proxy, and a structure holding some as a copy holding theirs --
     * the device's own is left as it is, since it may be its state.
     *
     * @param {any} result
     */
    const answerOf = result=>{
        if (result === null || typeof result !== 'object' || byteArgument(result)
            || result instanceof Promise || Array.isArray(result))
        {
            return result;
        }
        if (isDeviceObject(result))
        {
            return proxyOf(result);
        }
        /** @type {Record<string, any> | null} */
        let copy = null;
        for (const key in result)
        {
            const member = result[key];
            const listed = Array.isArray(member) && member.some(isDeviceObject);
            if (listed || isDeviceObject(member))
            {
                /** @type {Record<string, any>} */
                const held = copy ?? { ...result };
                held[key] = listed
                    ? member.map(each=>(isDeviceObject(each) ? proxyOf(each) : each))
                    : proxyOf(member);
                copy = held;
            }
        }
        return copy ?? result;
    };

    /**
     * Each occlusion query's count as the renderer answers it, asked once its
     * end is issued and taken when it comes: a program polls, and waiting for the
     * answer held it for the replay of everything recorded before, every frame.
     * `told` once it came, `value` what was counted, null where the device answers with none;
     * `of` the measurement it is of: one of another is no answer to a poll.
     *
     * @type {WeakMap<object, { of: number, told: boolean, value: number | null,
     *     beside?: boolean, sentAt?: number, cameAt?: number }>}
     */
    const counts = new WeakMap();
    /** What is kept of the measurement an object is on, if anything. @param {any} target */
    const countOf = target=>{
        const count = counts.get(target);
        return count?.of === counting.measurement(target) ? count : undefined;
    };
    /** The objects that count, by number, from when they are made. */
    /** @type {Map<number, WeakRef<object>>} */
    const occlusionQueries = new Map();
    /** No count comes for one never asked about, and its number stayed. */
    const countersGone = new FinalizationRegistry((/** @type {number} */ number)=>
        occlusionQueries.delete(number));
    /**
     * Each occlusion measurement the program closed and has not been told the
     * count of: when, and how often it has asked since.
     *
     * @type {WeakMap<object, { at: number, polls: number, asks: number,
     *     events: OcclusionEvent[] }>}
     */
    const waiting = new WeakMap();
    const timed = import.meta.BOTTLIFY_DIAGNOSTICS !== false && Boolean(transport.counted);
    /**
     * Counts sent beside an answer, held as answers: a program that waits on
     * its queries one after another -- polling each until it is counted --
     * crossed to the played side and back for every one, where the GPU had
     * counted them all in one read.
     *
     * @param {object | null} asked  the query whose answer they came with, none when sent unasked
     * @param {OcclusionCount[] | undefined} given
     * @param {number} [sentAt] @param {number} [cameAt]  when that ask went and came back
     */
    const takeCounts = (asked, given, sentAt = 0, cameAt = 0)=>{
        for (const [number, of, value] of given ?? [])
        {
            const query = occlusionQueries.get(number)?.deref();
            if (!query)
            {
                occlusionQueries.delete(number);
                continue;
            }
            if (counting.told)
            {
                counting.told(query, of, value ?? 0);
                continue;
            }
            if (counting.measurement(query) !== of || countOf(query)?.told)
            {
                continue;
            }
            counts.set(query, { of, told: true, value, beside: query !== asked, sentAt, cameAt });
            /** @type {any} */ (query).whenCounted?.(value ?? 0);
            const measured = timed ? waiting.get(query) : undefined;
            query !== asked && measured?.events.push(['beside', sharedNow(), measured.polls]);
        }
    };

    // The played side sends a count as soon as the GPU has it: asked for at
    // the program's first poll, it came a crossing later, polled thousands of
    // times in between.
    transport.hearCounts?.(given=>{
        const at = timed ? performance.now() : 0;
        takeCounts(null, given, at, at);
    });

    /**
     * The system-memory surfaces a GetRenderTargetData is still filling, each
     * with when it will have: the copy is queued as a driver queues it, and
     * only reading the surface waits for its pixels. Waiting at the copy held
     * the program for every frame the renderer had still to play, a quarter of
     * a second at worst, though it read the pixels frames later.
     *
     * @type {WeakMap<object, Promise<void>>}
     */
    const readbacks = new WeakMap();
    /**
     * The render targets a copy asked the pixels of, until they have come: when that is, and the
     * moves of later copies out of the same picture, made then too.
     *
     * @type {WeakMap<object, { filled: Promise<any>, moves: any[] }>}
     */
    const pixelsComing = new WeakMap();
    /**
     * Whether a copy into this surface can be answered before it is made:
     * one the recording can wait on later, at whatever reads it.
     *
     * @param {any} surface
     */
    const copiesBack = surface=>surface !== null && typeof surface === 'object';

    /**
     * What a played call wrote into a structure the caller passed, into the
     * caller's: its plain values, the device's objects left as the recorded
     * call gave them.
     *
     * @param {any} into @param {any} from
     */
    const copyOut = (into, from)=>{
        if (into === null || typeof into !== 'object' || from === null || typeof from !== 'object'
            || byteArgument(into) || raws.has(into) || isDeviceObject(into)
            || services.has(into) || ADOPTED.has(into))
        {
            return;
        }
        for (const key of Object.keys(from))
        {
            const value = from[key];
            if (value === null || typeof value !== 'object')
            {
                if (value !== undefined)
                {
                    into[key] = value;
                }
            }
            else if (ArrayBuffer.isView(value))
            {
                into[key] = /** @type {any} */ (value).slice();
            }
            else if (!isDeviceObject(value) && !isDeviceObject(into[key]))
            {
                if (into[key] === null || typeof into[key] !== 'object')
                {
                    into[key] = Array.isArray(value) ? [] : {};
                }
                copyOut(into[key], value);
            }
        }
    };

    /**
     * A service's function as a call is given it. Its arguments by name, as `methodOf`'s.
     *
     * @param {Record<string, any>} service @param {string} key
     * @param {{ replies: CountedList<any> }} holder
     * @returns {(...args: any[]) => any}
     */
    const standInFor = (service, key, holder)=>/** @type {(...args: any[]) => any} */ (
        function(a0, a1, a2, a3, more){
            if (more !== undefined)
            {
                throw new RangeError(`remote: a service's ${key} given more than four`);
            }
            // Read at the call: what the service holds then is what answers.
            const answer = service[key](a0, a1, a2, a3);
            holder.replies.push(answer);
            return answer;
        });

    /**
     * A service of the caller's as a call is given it: each of its functions
     * the service's own, what it answers kept for the played side.
     *
     * @param {Record<string, any>} service @param {CountedList<any>} replies
     */
    const serviceOf = (service, replies)=>{
        // One stand-in a service, its answers going to the call being made: a ring's run
        // hands the same one at every run, and a stand-in made each time was a run's garbage.
        let held = standIns.get(service);
        if (held === undefined)
        {
            const holder = { replies };
            /** @type {Record<string, any>} */
            const standIn = {};
            for (const key of Object.keys(service))
            {
                const value = service[key];
                standIn[key] = typeof value === 'function' ? standInFor(service, key, holder)
                    : value;
            }
            services.add(standIn);
            held = { standIn, holder };
            standIns.set(service, held);
        }
        held.holder.replies = replies;
        return held.standIn;
    };
    /**
     * Each service's stand-in and where its answers go now (`serviceOf`).
     * @type {WeakMap<object, { standIn: Record<string, any>,
     *     holder: { replies: CountedList<any> } }>}
     */
    const standIns = new WeakMap();

    /**
     * `applied` with the argument at `index` as the device takes it, copied
     * from `args` the first time one differs; a run's list into one of `lists`.
     *
     * @param {any[]} applied @param {any[]} args @param {number} index
     * @param {any[][] | null} [lists]
     */
    const unwrapInto = (applied, args, index, lists = null)=>{
        const arg = args[index];
        if (arg === null || typeof arg !== 'object')
        {
            return applied;
        }
        const own = unwrap(arg, lists);
        if (own === arg)
        {
            return applied;
        }
        let copy = applied;
        if (applied === args)
        {
            copy = listOf(ownLists, args.length);
            for (let at = 0; at < args.length; at++)
            {
                copy[at] = args[at];
            }
        }
        copy[index] = own;
        return copy;
    };

    /** The call whose record is being written, its arguments in and its end not yet. */
    let open = '';
    /**
     * A record begins. One inside another cuts the outer in two, and the played side reads past
     * the batch's end at a record that is no record: what a call of the device's made here sets
     * off has to wait for its end. @param {string} name
     */
    const begins = name=>{
        if (open !== '')
        {
            throw new Error(`remote: ${name} recorded inside the record of ${open}`);
        }
    };
    /** The call that made objects, until `MADE` says so. @type {string | null} */
    let madeBy = null;
    let madeId = -1;
    /** Says what `madeBy` made, ahead of whatever record names it. */
    const sendMade = ()=>{
        const name = madeBy;
        madeBy = null;
        if (transport.ended?.())
        {
            return;
        }
        transport.writing?.();
        begins(MADE);
        if (madeId < 0)
        {
            writer.u8(OP.CALL);
            writer.u32(0);
            madeId = writer.string(MADE);
            writer.u8(2);
        }
        else
        {
            writer.call(0, madeId, 2);
        }
        writer.value(next, refOf);
        writer.value(name, refOf);
        writer.u8(0);
        called(WAIT.NONE, MADE);
    };

    /** The number `refsTo` has in the writer's table, once it has one. */
    let refsToId = -1;
    const countSite = createSite();
    /**
     * Each method's argument places, shared by every object of one kind: the
     * structures one method is given have one shape whichever buffer it is
     * called on. Kept per object, every buffer a level made defined its
     * shapes anew, and the table of shapes on both sides grew with them.
     *
     * @type {Map<string, import('./wire.js').Site[]>}
     */
    const sitesByMethod = new Map();

    /**
     * A reference taken or given back here, sent as the count it left. The
     * guest takes and gives back references the host never sees -- every one
     * that is not a zero crossing (`bridge/internal/vtable.js`) -- so the
     * played object's count follows them only by being told what this one's
     * is whenever it comes through here; a last Release then ends it there
     * too, however many references the guest took and gave back on the way.
     *
     * @param {object} target @param {number} number @param {Function} method
     * @param {any[]} applied
     */
    const countTo = (target, number, method, applied)=>{
        depth++;
        let result;
        try
        {
            result = method.apply(target, applied);
        }
        finally
        {
            depth--;
            freeInside();
        }
        if (result === 0)
        {
            // A query let go of: nobody asks for a count of it.
            occlusionQueries.delete(number);
        }
        return sendCount(target, number, result);
    };

    /**
     * The count an object is left with, sent as `REFS_TO` (`countTo`).
     *
     * @param {object} target @param {number} number @param {number} result
     */
    const sendCount = (target, number, result)=>{
        begins(REFS_TO);
        countsSent.set(target, result >>> 0);
        if (refsToId < 0)
        {
            writer.u8(OP.CALL);
            writer.u32(number);
            refsToId = writer.string(REFS_TO);
            writer.u8(1);
        }
        else
        {
            writer.call(number, refsToId, 1);
        }
        writer.value(result >>> 0, refOf, 0, countSite);
        writer.u8(0);
        called(WAIT.NONE, REFS_TO);
        return result;
    };

    /**
     * The objects whose crossings of zero the guest may make itself, with no
     * call that comes here (`ReferenceCount.owner`: a device's own surfaces),
     * and the count each was last sent with. A Reset is the played side's one
     * reading of their counts -- whether the program still holds one -- so
     * before it each is sent again where it moved.
     *
     * @type {Set<any>}
     */
    const crossers = new Set();
    /** @type {WeakMap<object, number>} */
    const countsSent = new WeakMap();
    const sendCrossings = ()=>{
        for (const object of crossers)
        {
            if (object.destroyed)
            {
                crossers.delete(object);
                continue;
            }
            const count = object.refCount >>> 0;
            const number = numbers.get(object);
            if (number !== undefined && countsSent.get(object) !== count)
            {
                sendCount(object, number, count);
            }
        }
    };

    /**
     * A call on an object whose root has gone, a report's as a rule: made here, played nowhere.
     *
     * @param {object} target @param {string} name @param {Function} method @param {any[]} args
     */
    const afterEnd = (target, name, method, args)=>(name === 'diagnostics'
        ? transport.reported?.() ?? null
        : answerOf(method.apply(target, args.map(arg=>unwrap(arg)))));

    /**
     * Tells a target that the pixels asked for did not come. Apart from `make`, where a closure
     * over the target has every call make a context for it.
     *
     * @param {any} target @returns {(reply: { answer: any }) => void}
     */
    const pixelsHeard = target=>({ answer })=>{
        if (answer !== 0)
        {
            target.pixelsLost();
        }
    };

    /**
     * A method of the device's objects as the caller calls it on a proxy: made on
     * the object, recorded and sent. One for every object that has the method: made for
     * each, the closures were kilobytes a surface, and a program has them by the ten thousand.
     *
     * @param {string} name @param {Function} method
     * @returns {(...args: any[]) => any}
     */
    const methodOf = (name, method)=>{
        // The guest already has this device's command block. Only the surfaces
        // it names need their proxies, whose pointers the guest's getters hand out.
        if (name === 'ringState')
        {
            return /** @this {any} */ function(/** @type {any} */ write){
                return method.call(raws.get(this), write, depth === 0 ? proxyOf : undefined);
            };
        }
        const unlocking = UNLOCKS.has(name);
        // A buffer's bytes go with its unlock; a texture's or a surface's
        // wait (`readsNothing`).
        const deferring = unlocking && name !== 'Unlock';
        const quiet = readsNothing(name);
        const locking = name.startsWith('Lock');
        const paced = PACED.has(name);
        const mayAnswer = answers.has(name);
        const making = handsOut(name);
        const evicts = name === 'EvictManagedResources';
        const textureOut = name === 'CreateTexture' ? 6 : name === 'CreateCubeTexture' ? 5
            : name === 'CreateVolumeTexture' ? 7 : -1;
        const creating = name.startsWith('Create') || name.startsWith('OpenShared');
        const copies = COPIES[name];
        const bound = BOUND_GETTERS.test(name);
        const pure = bound || PURE_GETTERS.has(name);
        const subData = name === 'glGetBufferSubDataARB';
        const namedBuffer = name === 'namedBuffer';
        const referring = name === 'addRef' || name === 'release';
        const renews = counting.renews.has(name);
        const polls = name === counting.poll;
        const hears = counting.hears?.has(name) ?? false;
        const resetting = name === 'Reset' || name === 'ResetEx';
        const running = name === RUN;
        const processes = name === 'ProcessVertices';
        /** What it reads the program's memory for, asked by its name once. */
        const reading = readsAs?.(name) ?? String(name);
        /** The method's number in the writer's table, once it has one. */
        let nameId = -1;
        /**
         * Each argument's place, for the shapes of the structures passed there, and the
         * type of object it is for.
         *
         * @type {import('./wire.js').Site[]}
         */
        let sites = [];
        /** @type {any} */
        let sitesType = NO_TYPE;
        /**
         * What a call is to a lock given with its pixels not asked for (`given-locks.js`): that
         * lock itself, its unlock, or one that comes after it. The answer, or null for a call
         * made as any is. Apart, as a frame has one.
         *
         * @param {any} target @param {any[]} args
         */
        const lockGiven = (target, args)=>{
            const locks = /** @type {GivenLocks} */ (givenLocks);
            if (name === 'Present')
            {
                locks.presented();
            }
            if (locks.target !== null)
            {
                if (name !== 'UnlockRect' || locks.target !== target)
                {
                    name === 'diagnostics' || locks.come();
                    return null;
                }
                locks.unlocked();
                notLocked(target);
                return 0;
            }
            // Not the one made for a touch (`hearLock`): that one waits.
            return name === 'LockRect' && hearing === null && locks.may() && isTarget(target)
                ? giveLock(target, args) : null;
        };
        /** A lock that has the pixels asked for only as they are touched, or null: made as any is.
         * @param {any} target @param {any[]} args */
        const giveLock = (target, args)=>{
            const answer = target.LockRect(args[0], args[1], args[2]);
            if (answer !== 0)
            {
                // Refused, which the call made as ever says again.
                return null;
            }
            if (target.pixelsAsked === false)
            {
                // Its memory holds them: nobody waits.
                target.UnlockRect();
                return null;
            }
            if (!untilTouched(target, args[1], args[2]))
            {
                notLocked(target);
                return null;
            }
            return answer;
        };
        /** @param {any} target @param {any} rect @param {number} flags */
        const untilTouched = (target, rect, flags)=>{
            const again = [{}, rect && { ...rect }, flags]; // cold: a target's lock, once a frame.
            const pixels = readInto?.(target);
            return !!pixels && givenLocks?.give(target, pixels, LOCKED_TO[0],
                lockedAgain(target, again));
        };
        /** @param {any} target @param {any[]} args */
        const lockedAgain = (target, args)=>()=>{ // cold: with it.
            notLocked(target);
            hearing = { heard: false }; // cold: at a touch.
            hearLock(call, proxyOf(target), args, hearing);
        };
        /**
         * The call made of its arguments in `args`, a list kept for the next call (`listOf`):
         * what outlives the call takes a copy, and is made in a function of its own, since a
         * closure here has every call make a context for it.
         *
         * @param {any} target @param {any[]} args @param {number} count @returns {any}
         */
        const make = (target, args, count)=>{
            if (resetting && depth === 0)
            {
                sendCrossings();
            }
            // What the device writes into a buffer itself.
            processes && depth === 0 && drawPlaces?.beforeAny();
            if (givenLocks !== null && depth === 0 && !pure)
            {
                const answer = lockGiven(target, args);
                if (answer !== null)
                {
                    return answer;
                }
            }
            if ((name === 'Lock' || name === 'Unlock') && depth === 0
                && keptHere(target, locking, args[3] ?? 0))
            {
                return lockedHere(target, method, args);
            }
            // A read of a surface a copy back from the GPU is still filling
            // waits for it, then is made: a lock or a DC on it, and a copy out
            // of it or of its texture, which moves the bytes it holds here.
            const filling = name === 'LockRect' || name === 'GetDC' ? readbacks.get(target)
                : name === 'UpdateSurface' || name === 'UpdateTexture' || name === 'CopyRects'
                    ? readbacks.get(unwrap(args[0])) : undefined;
            if (filling)
            {
                return madeAfter(filling, proxyOf(target), call, args.slice());
            }
            /** What the device is given: its own objects rather than their proxies. */
            let applied = args;
            // bufferStore already fetched this getter's reply. Replaying the
            // getter would send the bytes back and issue a second GPU read.
            if (depth > 0 || pure || (subData && args[3])
                || (namedBuffer && args[0] === 'glGetBufferSubDataARB' && args[2][2]))
            {
                if (running)
                {
                    // Made as a part of the call it came inside, and played nowhere.
                    begins(name);
                }
                for (let index = 0; index < count; index++)
                {
                    applied = unwrapInto(applied, args, index);
                }
                const result = method.apply(target, applied);
                if (bound && depth === 0)
                {
                    args.forEach(referTo);
                }
                return depth > 0 ? result : answerOf(result);
            }
            if (transport.ended?.())
            {
                return afterEnd(target, name, method, args);
            }
            if (name === 'diagnostics' && transport.stopped?.())
            {
                // A report is asked of every device: one that stopped says so in its part, where
                // a call of the program's on it throws.
                return { ...transport.reported?.() ?? {}, stopped: transport.stopped() };
            }
            // A poll of an occlusion count already asked is answered here and
            // recorded nowhere: the played side has nothing to do with it, and
            // a program polls hundreds of thousands of times a minute.
            const polling = polls && depth === 0 && counting.counts(target);
            if (hears)
            {
                // Told by the count as it is known here: what was said of it is taken first.
                transport.heard?.();
            }
            if (polling && counting.waits)
            {
                let waited = counting.waits(target, args);
                if (waited.counted && !waited.blocks)
                {
                    transport.heard?.();
                    waited = counting.waits(target, args);
                }
                // Told, refused, or asked for already: this side answers.
                if (!waited.counted || (!waited.blocks && asking.has(waited.counted)))
                {
                    return method.apply(target, args);
                }
            }
            if (polling && countOf(target)?.told === false)
            {
                transport.heard?.();
            }
            const known = polling ? countOf(target) : undefined;
            const measured = timed && polling ? waiting.get(target) : undefined;
            if (measured)
            {
                if (measured.polls++ === 0)
                {
                    measured.events.push(['poll', sharedNow(), 1]);
                }
            }
            if (known)
            {
                const refusal = counting.refused?.(target, args);
                if (refusal !== undefined)
                {
                    return refusal;
                }
                if (!known.told)
                {
                    return S_FALSE;
                }
                if (measured)
                {
                    waiting.delete(target);
                    measured.events.push(['told', sharedNow(), measured.polls]);
                    transport.counted?.(performance.now() - measured.at, measured.polls,
                        measured.asks, known.beside === true,
                        (known.sentAt ?? measured.at) - measured.at,
                        (known.cameAt ?? 0) - (known.sentAt ?? 0), measured.events);
                }
                counting.say?.(args, known.value);
                return 0;
            }
            // Direct3D 9's copy out of a surface or a texture in system memory
            // carries what it moves, not what was unlocked of its source: the
            // recording device makes the copy in guest memory and sends the
            // rows it wrote over the twin's. A game that locks a system-memory
            // volume every frame, marks a few boxes dirty and updates its twin
            // from it sent and stashed the whole volume each frame for the
            // boxes. Direct3D 8's device -- the one with CopyRects -- leaves
            // its copies to the caller, and its twin copies from what it was
            // sent of the source, which goes first as before.
            const raw = MOVES_OUT_OF.has(name) && typeof (/** @type {any} */ (target)).CopyRects
                !== 'function' && args[0] !== null && typeof args[0] === 'object'
                ? keyOf(raws.get(args[0]) ?? args[0]) : null;
            const source = raw && inSystemMemory(raw) ? raw : null;
            if (pending.waiting.size > 0 && !quiet)
            {
                shipPending(target, name, args, source);
            }
            const number = numbers.get(target);
            if (number === undefined)
            {
                throw new Error(`remote: ${name} called on ${kindOf(target)} handed out where`
                    + ' neither side numbers what it finds (`bindAll`)');
            }
            if (target.type !== sitesType)
            {
                sitesType = target.type;
                const kind = `${name}:${sitesType ?? ''}`;
                sites = sitesByMethod.get(kind) ?? [];
                sitesByMethod.set(kind, sites);
            }
            if (referring && typeof (/** @type {any} */ (target)).refCount === 'number')
            {
                return countTo(target, number, method, applied);
            }
            /** @type {CountedList<any> | null} */
            let replies = null;
            /** @type {RunMarks | null} */
            let marks = null;
            transport.writing?.();
            placed.clear();
            begins(name);
            const start = writer.size();
            open = name;
            if (nameId < 0)
            {
                writer.u8(OP.CALL);
                writer.u32(number);
                nameId = writer.string(name);
                writer.u8(count);
            }
            else
            {
                writer.call(number, nameId, count);
            }
            for (let index = 0; index < count; index++)
            {
                const arg = args[index];
                if (running && arg instanceof RunMarks)
                {
                    // Filled by the play here, and told of after it.
                    marks = arg;
                    writer.value(null, refOf);
                    continue;
                }
                if (running && index === RUN_LIST && Array.isArray(arg))
                {
                    writer.list(arg, refOf);
                    applied = unwrapInto(applied, args, index, runLists[depth] ??= []);
                    continue;
                }
                if (writer.value(arg, refOf, 0, sites[index] ??= createSite()))
                {
                    // A service of the caller's: the device is given one that
                    // keeps what it answers.
                    if (replies === null)
                    {
                        replies = replyLists[nested] ??= new CountedList();
                        replies.length = 0;
                    }
                    args[index] = serviceOf(arg, replies);
                }
                applied = unwrapInto(applied, args, index);
            }
            handed.clear();
            // A D3D8 or D3D9 buffer already holds the union of its writes.
            // Part names cannot say which nested locks the renderer will read.
            const bufferLocks = name === 'Lock' || name === 'Unlock'
                ? /** @type {any} */ (target).locks : null;
            if (unlocking && bufferLocks)
            {
                if (bufferLocks.writtenTo > 0)
                {
                    const base = /** @type {any} */ (target).base;
                    handOver(target, base, bufferLocks.writtenFrom, bufferLocks.writtenTo);
                }
            }
            else if (unlocking)
            {
                // What a lock taken to read let the program see is the device's
                // own, and goes nowhere: a program that reads its back buffer
                // every frame would otherwise send the whole frame back.
                const part = name === 'ReleaseDC' ? '' : partOf(args);
                const ranges = lockedRanges(target, part);
                if (deferring)
                {
                    const on = namedKey(keyOf(target));
                    for (let k = 0; k < ranges.length; k++)
                    {
                        const range = ranges.items[k];
                        const base = blocks.starts[blockAt(range.address)];
                        range.loose && base !== undefined && loosen(base, on, range);
                        pend(on, range);
                        const written = loose.get(base);
                        written && pendLoose(written);
                    }
                    if (ranges.length > 0)
                    {
                        const parts = sentParts.get(target) ?? new SmallSet();
                        parts.add(part);
                        sentParts.set(target, parts);
                    }
                }
                else
                {
                    // A dynamic buffer a draw has read is known on the other
                    // side, so its unlock sends only what differs: a program
                    // that unlocks all of a large one every frame sends what
                    // it wrote, not the buffer.
                    sendRanges(target, ranges);
                }
                unlocked.clear();
            }
            allocs.clear();
            writes.clear();
            reads.clear();
            drawn.clear();
            drawnFor++;
            depth++;
            let result;
            let failed = true;
            try
            {
                if (running)
                {
                    beginRun();
                }
                result = method.apply(target, applied);
                failed = false;
            }
            finally
            {
                depth--;
                runNow = 0;
                const lent = callLent;
                lent.clear();
                if (reads.length)
                {
                    lendHeld(reads, lent, reading);
                }
                if (promised.any())
                {
                    const bytes = promised.lend(lent, lendUnpromised);
                    transport.lent?.('promised', bytes);
                }
                if (placed.length)
                {
                    lendHeld(placed, lent, 'arguments');
                }
                if (!failed)
                {
                    if (handed.length)
                    {
                        lendHeld(handed, lent, 'unlocked');
                    }
                    if (drawn.length)
                    {
                        lendHeld(drawn, lent, 'dynamic');
                    }
                    if (writes.length)
                    {
                        // UpdateSurface's one rectangle is taken up by itself (`takeUp`), of
                        // texels as it is and of blocks by their rows.
                        const into = copies ? applied[copies.into]
                            : name === 'UpdateSurface' && applied[2].lines > 1 ? applied[2] : null;
                        into && asTakenUp(into, writes);
                        lendHeld(writes, lent, 'writes');
                    }
                }
                // Whatever the call did, the record is finished, so the next
                // one starts where it should.
                writer.u8((allocs.length ? SECTION.ALLOCS : 0) | (replies ? SECTION.REPLIES : 0)
                    | (creating && isRefusal(result) ? SECTION.REFUSED : 0)
                    | (lent.length > 0 ? SECTION.LENT : 0)
                    | (marks !== null && marks.count > 0 ? SECTION.MARKS : 0));
                if (allocs.length)
                {
                    writer.u32(allocs.length);
                    for (let index = 0; index < allocs.length; index++)
                    {
                        writer.addressAt(allocs, index);
                    }
                }
                if (replies)
                {
                    writer.u32(replies.length);
                    for (let index = 0; index < replies.length; index++)
                    {
                        writer.value(replies.items[index], refOf, 1);
                    }
                }
                if (lent.length > 0)
                {
                    writer.u32(lent.length / 3);
                    for (let at = 0; at < lent.length; at += 3)
                    {
                        writer.addressAt(lent, at);
                        writer.u32(lent.at(at + 1));
                        writer.whole(lender.sentAs(lent.at(at + 2)));
                    }
                }
                marks !== null && marks.count > 0 && writer.marks(marks);
                open = '';
                freeInside();
                // Which calls the batches are made of, for a report; a batch
                // sent while the record was written leaves it uncounted.
                if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && writer.size() >= start)
                {
                    transport.recordedCall?.(name, writer.size() - start);
                }
                if (failed)
                {
                    // The record is sent as it is, and what the played device
                    // makes of it is its own failure, not this one's.
                    try
                    {
                        called(WAIT.NONE, name);
                    }
                    catch {
                        // The caller is told of the recorded call's failure.
                    }
                }
            }
            if (result === 0 && EVICTS.has(name))
            {
                // cold: once a level or less.
                loose.forEach(pendLoose);
            }
            const numbered = next;
            bindAll(result, making ? args : NOTHING, bind);
            if (textureOut >= 0 && result === 0 && allocs.length
                && typeof target.EvictManagedResources === 'function')
            {
                const texture = args[textureOut]?.texture;
                if (texture?.pool === D3DPOOL_MANAGED)
                {
                    const owner = raws.get(texture) ?? texture;
                    for (let i = 0; i < allocs.length; i++)
                    {
                        managed.set(allocs.at(i),
                            { device: target, texture: owner, reload: false });
                    }
                }
            }
            if (evicts && result === 0)
            {
                // Defer each transfer until the next draw that can sample it.
                // cold: as the program evicts
                for (const [address, entry] of managed)
                {
                    if (entry.device === target)
                    {
                        entry.reload = true;
                        pend(namedKey(entry.texture), { address, length: null });
                    }
                }
            }
            if (next !== numbered)
            {
                madeBy = name;
            }
            if (LEVELS.has(name))
            {
                const out = args[count - 1];
                const level = out?.surface ?? out?.volume;
                if (level)
                {
                    const levels = levelsOf.get(target) ?? new SmallMap();
                    const own = raws.get(level) ?? level;
                    levels.set(partOf(args), own);
                    levelsOf.set(target, levels);
                    containerOf.set(own, target);
                    // It may have been named before, as a render target the device had.
                    named.delete(own);
                    named.delete(level);
                }
            }
            // A lock taken to read is marked so whatever the answer: a render
            // target's comes from the played device later, and an unlock with
            // no lock on record sends the whole surface. But not the first of
            // a part the played side was never sent: what it has there is
            // what the part held when it was made, and a managed texture's
            // first upload takes its system copy whatever the locks said -- a
            // program that fills a level under D3DLOCK_READONLY is drawn with
            // what it wrote on Windows. That first one goes as a write. A buffer's never
            // does: its device takes nothing at the unlock of a lock to read, and bytes
            // lent to it then would be noted as sent.
            const readOnly = locking && readOnlyLock(args)
                && (name === 'Lock' || sentParts.get(target)?.has(partOf(args)) === true
                    || typeof (/** @type {any} */ (result))?.then === 'function');
            if (readOnly && !bufferLocks)
            {
                const locks = lockedAt.get(target) ?? new SmallMap();
                // Inside a lock to write of the same part, that one's bytes are still owed.
                if (!locks.has(partOf(args)))
                {
                    locks.set(partOf(args), { address: 0, length: 0, readOnly });
                }
                lockedAt.set(target, locks);
            }
            // A replay of the guest's own lock has no out argument to read.
            // A refused lock can leave an old pointer there.
            if (bufferLocks && locking)
            {
                if (!readOnly && result === 0)
                {
                    const base = /** @type {any} */ (target).base;
                    claimLock(name, args, base + args[0], args[1] > 0 ? args[1] : null);
                }
            }
            else if (making || (locking && !readOnly))
            {
                for (let index = 0; index < count; index++)
                {
                    const arg = args[index];
                    if (arg === null || typeof arg !== 'object')
                    {
                        continue;
                    }
                    if (making)
                    {
                        wrapInto(arg);
                    }
                    const bits = arg.pBits;
                    if (locking && typeof bits === 'number')
                    {
                        const length = lockedLength(name, args, arg, target.lines);
                        const locks = lockedAt.get(target) ?? new SmallMap();
                        // A volume's level goes up whole, whatever box of it was written.
                        const whole = name === 'LockBox';
                        const part = whole || length !== null && arg.Pitch > 0;
                        part && takenUp(target, bits, bits + (length ?? 0));
                        locks.set(partOf(args), part
                            ? { address: rows.start, length: rows.end - rows.start,
                                loose: unmarkedLock(args) }
                            : { address: bits, length, loose: unmarkedLock(args) });
                        lockedAt.set(target, locks);
                        claimLock(name, args, bits, length);
                    }
                }
            }
            claimWritten(target, name, args);
            if (paced)
            {
                const held = called(WAIT.PACED, name, result);
                return held instanceof Promise ? held : result;
            }
            if (timed && renews && !counting.waits && counting.counts(target))
            {
                // One issued again before it was told is a count the program
                // gave up waiting for, which the counts told never show.
                const untold = waiting.get(target);
                if (untold)
                {
                    untold.events.push(['abandoned', sharedNow(), untold.polls]);
                    transport.abandoned?.(performance.now() - untold.at, untold.polls,
                        untold.asks, untold.events);
                }
                waiting.delete(target);
                if (counting.ends(name, applied, result))
                {
                    waiting.set(target, { at: performance.now(), polls: 0, asks: 0,
                        events: [['end', sharedNow(), 0]] });
                }
            }
            // A copy out of a target whose pixels an earlier one asked for and that have not
            // come yet: its memory holds them when that one is answered.
            const moves = copies && applyMoves ? takeMoves(applied[copies.held]) : NOTHING;
            const coming = moves.length > 0 ? pixelsComing.get(applied[0]) : undefined;
            if (!mayAnswer || !answered(target, name, applied))
            {
                called(WAIT.NONE, name);
                if (copies && moves.length > 0)
                {
                    return copyInTurn(applied[copies.into], moves, coming);
                }
                // A target locked while the pixels a copy asked for are on their way.
                const pixels = name === 'LockRect' || name === 'GetDC'
                    ? pixelsComing.get(target) : undefined;
                if (pixels && result === 0)
                {
                    return pixels.filled.then(()=>0);
                }
                return typeof result === 'object' ? answerOf(result) : result;
            }
            if (name === 'GetRenderTargetData' && applied[1])
            {
                const into = applied[1];
                fillLater(into, Promise.resolve(ask(name, undefined, readInto?.(into)))
                    .then(NOTHING_DONE, NOTHING_DONE));
                return typeof result === 'object' ? answerOf(result) : result;
            }
            // A copy out of a render target is queued as GetRenderTargetData
            // is: the program goes on, and only what reads the destination --
            // a lock, a DC, a copy out of it -- waits for its pixels. Into a
            // surface the GPU holds, the played device copies there and has no
            // bytes to send at all. Waiting at the copy held the program for the
            // replay of everything recorded before, twice a frame in a program
            // that copies its targets.
            if (name === 'CopyRects' && applyMoves && copiesBack(applied[3]))
            {
                // The copies are made when the pixels come; made now, they
                // would copy what the target's memory held before.
                return filledLater(applied[3], askCopy(target, applied[0], name, moves), moves);
            }
            if (polling && counting.waits)
            {
                return askWaited(target, args, name, result);
            }
            if (polling)
            {
                if (counting.refused && refusing(result))
                {
                    called(WAIT.NONE, name);
                    return result;
                }
                askCount(target, name);
                return S_FALSE;
            }
            const reply = /** @type {PlayedAnswer | Promise<PlayedAnswer>} */ (
                ask(name, target.pixelsLost ? pixelsHeard(target) : undefined,
                    name === 'LockRect' || name === 'GetDC' ? readInto?.(target) : null));
            if (name === 'LockRect' && hearing === null && reply instanceof Promise)
            {
                givenLocks?.waited();
            }
            return reply instanceof Promise ? tookLater(reply, args.slice())
                : took(args, reply);
        };
        // Its arguments by name: `arguments`, or a rest of them, is a list a browser's V8 makes
        // at every call. One left out at the end and one given as undefined are the same here.
        /** @type {(...args: any[]) => any} */
        const call = /** @this {any} */ function(a0, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11,
            a12, a13, a14, a15, more)
        {
            const target = raws.get(this);
            if (target === undefined)
            {
                throw new TypeError(`remote: ${name} called on nothing the recording made`);
            }
            if (more !== undefined)
            {
                throw new RangeError(`remote: ${name} given more than ${GIVEN.length} arguments`);
            }
            GIVEN[0] = a0;
            GIVEN[1] = a1;
            GIVEN[2] = a2;
            GIVEN[3] = a3;
            GIVEN[4] = a4;
            GIVEN[5] = a5;
            GIVEN[6] = a6;
            GIVEN[7] = a7;
            GIVEN[8] = a8;
            GIVEN[9] = a9;
            GIVEN[10] = a10;
            GIVEN[11] = a11;
            GIVEN[12] = a12;
            GIVEN[13] = a13;
            GIVEN[14] = a14;
            GIVEN[15] = a15;
            let count = GIVEN.length;
            while (count > 0 && GIVEN[count - 1] === undefined)
            {
                count--;
            }
            const args = listOf(argLists, count);
            for (let index = 0; index < count; index++)
            {
                args[index] = GIVEN[index];
                GIVEN[index] = undefined;
            }
            nested++;
            try
            {
                const result = make(target, args, count);
                if (madeBy !== null && depth === 0)
                {
                    sendMade();
                }
                name === 'Present' && depth === 0 && (bufferRules.presented(), sendQuiet());
                return result;
            }
            finally
            {
                // Nothing of the caller's is held past its call.
                args.fill(null);
                ownLists[nested]?.[count]?.fill(null);
                nested--;
            }
        };
        return running && transport.readsRings === true ? runCall(method, call) : call;
    };
    /**
     * `commands`, a run of a program's ring: one that lies where the played side reads it goes as
     * its place, and any other as the call it is.
     *
     * @param {Function} method @param {(...args: any[]) => any} call
     */
    const runCall = (method, call)=>/** @this {any} */ function(/** @type {any} */ records,
        /** @type {any} */ beside, /** @type {any} */ from, /** @type {any} */ to)
    {
        const hand = depth === 0 && from === undefined && ringReads.place
            && !(beside?.length > RUN_OBJECTS_MOST) ? records.hand ?? null : null;
        const target = hand === null ? undefined : raws.get(this);
        return target === undefined || transport.ended?.()
            ? call.call(this, records, beside, from, to)
            : ranInPlace(target, method, hand, records, beside);
    };
    /** What is asked of a run before it is made (`shipPending`). */
    const runArgs = /** @type {any[]} */ ([null, null]);
    /** @type {any[][]} */
    const runObjects = [];
    /**
     * A run made here, and its record written once it is (`RUN_WORD`): what it lends is known by
     * then, and the played side begins no run this side is in.
     *
     * @param {any} target @param {Function} method @param {import('./ring-reads.js').RingHand} hand
     * @param {any} records
     * @param {readonly any[] | RunMarks | null | undefined} beside  the objects its records name,
     *     or its marks, filled by the play here
     */
    const ranInPlace = (target, method, hand, records, beside)=>{
        const number = numbers.get(target);
        if (number === undefined)
        {
            throw new Error(`remote: a run of ${kindOf(target)}, which neither side numbers`
                + ' (`bindAll`)');
        }
        givenLocks !== null && givenLocks.target !== null && givenLocks.come();
        if (pending.waiting.size > 0)
        {
            runArgs[0] = records;
            runArgs[1] = beside;
            shipPending(target, RUN, runArgs, null);
            runArgs[0] = runArgs[1] = null;
        }
        transport.writing?.();
        begins(RUN);
        open = RUN;
        const marks = beside instanceof RunMarks ? beside : null;
        const objects = marks === null && Array.isArray(beside) ? beside : null;
        objects !== null && writer.names(objects, refOf);
        placed.clear();
        handed.clear();
        allocs.clear();
        writes.clear();
        reads.clear();
        drawn.clear();
        drawnFor++;
        depth++;
        beginRun();
        inPlaceNow = ringReads.draws && drawPlaces !== null;
        lentNow = false;
        let failed = true;
        try
        {
            const made = method.call(target, records,
                objects === null ? beside : unwrap(objects, runObjects));
            failed = false;
            return made;
        }
        finally
        {
            depth--;
            runNow = 0;
            endRun(number, hand, objects === null ? 0 : objects.length, marks, failed);
        }
    };
    /** @param {number} number @param {import('./ring-reads.js').RingHand} hand
     * @param {number} objects @param {RunMarks | null} marks @param {boolean} failed */
    const endRun = (number, hand, objects, marks, failed)=>{
        const lent = callLent;
        lent.clear();
        const inPlace = inPlaceNow;
        reads.length > 0 && lendHeld(reads, lent, RUN);
        if (promised.any())
        {
            transport.lent?.('promised', promised.lend(lent, lendUnpromised));
        }
        placed.length > 0 && lendHeld(placed, lent, 'arguments');
        if (!failed && drawn.length > 0)
        {
            inPlace && !lentNow ? drawnInPlace(drawn, lent) : lendHeld(drawn, lent, 'dynamic');
        }
        !failed && writes.length > 0 && lendHeld(writes, lent, 'writes');
        for (let at = 2; at < lent.length; at += 3)
        {
            lent.set(at, lender.sentAs(lent.at(at)));
        }
        open = '';
        inPlaceNow = false;
        if (lent.length > RUN_LENT_MOST)
        {
            // cold: a record lies in one piece, and what is lent ahead is read as its own is.
            writeLent(lent);
            lent.clear();
        }
        const start = writer.size();
        // One that failed is taken again, and read through by then.
        writer.ran(number, hand.run, !failed, objects, marks, lent, allocs);
        failed || hand.sent(transport, inPlace ? drawPlaces : null);
        freeInside();
        if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && writer.size() >= start)
        {
            transport.recordedCall?.(RUN, writer.size() - start);
        }
        try
        {
            transport.ran();
            afterCalled();
        }
        catch (e){
            if (!failed)
            {
                throw e;
            }
            // The caller is told of the run's own failure.
        }
    };

    /**
     * The arguments of the calls being made and what the device is given of them, a list for
     * each depth of a call within a call and each count: a list a call was the engine's most
     * for a run of commands. @type {any[][][]}
     */
    const argLists = [];
    /** As before its lock, its pixels not there: the next one asks. @param {any} target */
    const notLocked = target=>{
        target.UnlockRect();
        target.pixelsLost();
    };
    /**
     * Makes a lock and waits for its pixels here, its caller being at their first touch.
     *
     * @param {(...args: any[]) => any} lock @param {any} target @param {any[]} args
     * @param {{ heard: boolean }} answer  `hearing`, told as it is read
     */
    const hearLock = (lock, target, args, answer)=>{
        let coming;
        try
        {
            coming = lock.apply(target, args);
        }
        finally
        {
            hearing = null;
        }
        if (coming instanceof Promise)
        {
            coming.catch(NOTHING_DONE);
            heardAll(answer) || transport.lost?.('a locked target\'s pixels, asked for at their'
                + ' first touch, did not come: the program reads what its memory held');
        }
    };
    /** @param {{ heard: boolean }} answer */
    const heardAll = answer=>transport.hear?.(()=>answer.heard) === true; // cold: a touch.
    /** @type {any[][][]} */
    const ownLists = [];
    /** What the services handed to a call answered in it, by its depth. @type {CountedList<any>[]} */
    const replyLists = [];
    /** The arguments of the call being made, until its list has them. @type {any[]} */
    const GIVEN = new Array(16).fill(undefined);
    let nested = 0;
    /** @param {any[][][]} lists @param {number} count @returns {any[]} */
    const listOf = (lists, count)=>(lists[nested] ??= [])[count] ??= new Array(count).fill(null);

    /**
     * A call made again once `filling` has ended.
     *
     * @param {Promise<any>} filling @param {any} proxy @param {(...args: any[]) => any} call
     * @param {any[]} args
     */
    const madeAfter = (filling, proxy, call, args)=>filling.then(()=>call.apply(proxy, args));

    /**
     * What the played device answered, in the structures the caller handed over.
     *
     * @param {any[]} args @param {PlayedAnswer} played
     */
    const took = (args, played)=>{
        for (let index = 0; index < args.length; index++)
        {
            copyOut(args[index], played.outs[index]);
        }
        return played.answer;
    };
    /** @param {Promise<PlayedAnswer>} reply @param {any[]} args */
    const tookLater = (reply, args)=>reply.then(played=>took(args, played));

    /**
     * Asks for a render target's pixels and the copies out of them, made as the answer is read:
     * the target's memory is written again by the next answer, which may be read right after.
     *
     * @param {any} target  the device @param {object} source @param {string} name
     * @param {readonly any[]} moves  the copies
     * @returns {Promise<any>} settled once the copies are made
     */
    const askCopy = (target, source, name, moves)=>{
        /** @type {{ filled: Promise<any>, moves: any[] }} */
        const copies = { filled: Promise.resolve(), moves: [...moves] };
        const reply = ask(name, ({ answer })=>{
            if (pixelsComing.get(source) === copies)
            {
                pixelsComing.delete(source);
            }
            if (answer === 0)
            {
                applyMoves?.(copies.moves);
                return;
            }
            target.pictureLost?.(source);
        });
        copies.filled = Promise.resolve(reply).then(NOTHING_DONE, NOTHING_DONE);
        if (reply instanceof Promise)
        {
            pixelsComing.set(source, copies);
        }
        return copies.filled;
    };

    /**
     * What a copy into `into`, filled later, answers the program: at once where only a call of
     * its own reads the surface; where a draw may, once it is filled, as the played side takes
     * a texture's bytes at the draw.
     *
     * @param {any} into @param {Promise<any>} filled @param {readonly any[]} moves
     * @returns {number | Promise<number>}
     */
    const filledLater = (into, filled, moves)=>{
        fillLater(into, filled);
        if (inSystemMemory(into))
        {
            return 0;
        }
        moves.forEach(claimMove);
        return filled.then(()=>{
            tellMoves(into, moves);
            return 0;
        });
    };

    /** A move of its own, for a copy that waits: a device fills its moves again by the next call
     * (`LevelsUpdate`). @param {any} move */
    // cold: only where a picture is awaited
    const movesKept = move=>({ ...move });
    /** The bytes a move writes, from its first to its last. @param {any} move */
    const movedLength = move=>(move.rows - 1) * move.toPitch + move.rowBytes;
    /** @param {any} move */
    const claimMove = move=>claim(move.to, movedLength(move));
    /**
     * The ranges of `list` as what the played device takes up of them, each where
     * the last ended or apart from it.
     *
     * @param {any} into  the texture or surface they are of @param {NumberList} list
     */
    const asTakenUp = (into, list)=>{
        let kept = 0;
        for (let at = 0; at < list.length; at += 2)
        {
            const start = list.at(at);
            takenUp(into, start, start + list.at(at + 1));
            const last = kept > 0 ? list.at(kept - 2) : 0;
            if (kept > 0 && rows.start >= last && rows.start <= last + list.at(kept - 1))
            {
                list.set(kept - 1, Math.max(list.at(kept - 1), rows.end - last));
                continue;
            }
            list.set(kept, rows.start);
            list.set(kept + 1, rows.end - rows.start);
            kept += 2;
        }
        list.remove(kept, list.length - kept);
    };
    const told = new NumberList();
    /**
     * What copies the caller made wrote, lent as the played device takes it up.
     *
     * @param {any} into @param {readonly any[]} moves
     */
    const tellMoves = (into, moves)=>{
        told.clear();
        for (let k = 0; k < moves.length; k++)
        {
            told.push(moves[k].to);
            told.push(movedLength(moves[k]));
        }
        asTakenUp(into, told);
        for (let at = 0; at < told.length; at += 2)
        {
            lentAhead(told.at(at), told.at(at + 1), 'writes');
        }
    };

    /**
     * Copies out of what the memory holds, or will once `coming` has: after the copies made
     * into the same surface before them, which the program waits for where they come from
     * another picture.
     *
     * @param {any} into @param {readonly any[]} moves
     * @param {{ filled: Promise<any>, moves: any[] } | undefined} coming
     * @returns {number | Promise<number>}
     */
    const copyInTurn = (into, moves, coming)=>{
        const filling = readbacks.get(into);
        if (coming && (filling === undefined || filling === coming.filled))
        {
            const kept = moves.map(movesKept);
            kept.forEach(move=>coming.moves.push(move));
            return filledLater(into, coming.filled, kept);
        }
        if (filling === undefined)
        {
            copyTo(into, moves);
            return 0;
        }
        const kept = moves.map(movesKept);
        return Promise.all([filling, coming?.filled]).then(()=>{
            copyTo(into, kept);
            return 0;
        });
    };

    /**
     * Copies a call left to its caller, made here: the played side draws from what they write
     * and is lent it, as the memory may be another's by the time it plays the draw. Nothing of
     * system memory is drawn.
     *
     * @param {any} into @param {readonly any[]} moves
     */
    const copyTo = (into, moves)=>{
        moves.forEach(claimMove);
        applyMoves?.(moves);
        if (!inSystemMemory(into))
        {
            tellMoves(into, moves);
        }
    };

    /**
     * A surface a copy back fills until `filled`, and the texture its level is read through
     * as well: copies back are answered in order, so the last one asked is the one to wait for.
     *
     * @param {any} into @param {Promise<any>} filled
     */
    const fillLater = (into, filled)=>{
        outstanding(filled);
        const filledNow = [into, into.container].filter(
            one=>one !== null && typeof one === 'object');
        for (const one of filledNow)
        {
            readbacks.set(one, filled);
        }
        // For who answers a lock without a call that comes here (`createLevelLocks`).
        into.filling = filled;
        filled.then(()=>{
            for (const one of filledNow)
            {
                if (readbacks.get(one) === filled)
                {
                    readbacks.delete(one);
                    into.filling = null;
                }
            }
        });
    };
    /**
     * An occlusion query's count asked for: told (`whenCounted`) as it comes, and answered
     * from here to every poll after.
     *
     * @param {any} target @param {string} name
     */
    const askCount = (target, name)=>{
        const asked = { of: counting.measurement(target), told: false, value: null,
            sentAt: timed ? performance.now() : 0 };
        counts.set(target, asked);
        // Its answer is told (`whenCounted`) as it comes, a count or
        // null for one to ask for again: a caller may poll it without
        // asking here.
        /** @type {any} */ (target).countsLater = true;
        const measured = timed ? waiting.get(target) : undefined;
        if (measured)
        {
            measured.asks++;
            measured.events.push(['ask', sharedNow(), measured.polls]);
        }
        Promise.resolve(ask(name)).then(played=>{
            const cameAt = timed ? performance.now() : 0;
            measured?.events.push(['came', sharedNow(), measured.polls, played.answer]);
            takeCounts(target, played.counts, asked.sentAt, cameAt);
            // Still this measurement's and its count not among them: the GPU has none yet, and
            // it is asked for again at the next poll.
            if (countOf(target) === asked)
            {
                counts.delete(target);
                /** @type {any} */ (target).whenCounted?.(null);
                if (played.answer === 0)
                {
                    transport.lost?.(`${name} was answered where it is drawn, and its count did`
                        + ' not come with it: it is asked for again');
                }
            }
        }, ()=>{
            if (counts.get(target) === asked)
            {
                counts.delete(target);
                /** @type {any} */ (target).whenCounted?.(null);
            }
        });
    };

    /** The measurements of `Counting.waits` asked for and not answered. @type {WeakSet<object>} */
    const asking = new WeakSet();
    /**
     * A count asked for that its object keeps (`Counting.waits`): the program waits for it
     * where the form does, and is answered as this side has it otherwise.
     *
     * @param {any} target @param {any[]} args @param {string} name @param {any} result
     */
    const askWaited = (target, args, name, result)=>{
        const waited = /** @type {NonNullable<typeof counting.waits>} */ (
            counting.waits)(target, args);
        const { counted } = waited;
        const answer = Promise.resolve(ask(name)).then(played=>{
            takeCounts(target, played.counts);
            return played.answer;
        });
        if (waited.blocks)
        {
            return answer;
        }
        if (counted)
        {
            asking.add(counted);
            const done = ()=>asking.delete(counted);
            answer.then(done, done);
        }
        return result;
    };

    /** Each method as the caller calls it, by the object's own and its name. */
    /** @type {WeakMap<Function, Map<string, Function>>} */
    const methods = new WeakMap();
    /** @param {string} name @param {Function} method */
    const recordedAs = (name, method)=>{
        let byName = methods.get(method);
        if (byName === undefined)
        {
            byName = new Map();
            methods.set(method, byName);
        }
        let as = byName.get(name);
        if (as === undefined)
        {
            as = methodOf(name, method);
            byName.set(name, as);
        }
        return as;
    };

    /** @type {NonNullable<ProxyHandler<any>['get']>} */
    const get = (target, key)=>{
        const value = Reflect.get(target, key);
        if (typeof value === 'function' && typeof key === 'string')
        {
            return owned.get(target)?.has(key) ? value : recordedAs(key, value);
        }
        return typeof key === 'string' ? reached(target, key, value) : value;
    };

    /**
     * A property read that is not a method: one of the device's objects is
     * given as its proxy, and numbered on both sides the first time.
     *
     * @param {object} target @param {string} key @param {any} value
     */
    const reached = (target, key, value)=>{
        // An object's count is this side's bookkeeping, kept where the guest
        // moves it: the played object is told what it comes to (`countTo`).
        if (key === 'counter' || !isDeviceObject(value))
        {
            return value;
        }
        if (!numbers.has(value))
        {
            begins(key);
            bind(value);
            writer.u8(OP.GET);
            writer.u32(/** @type {number} */ (numbers.get(target)));
            writer.string(key);
            transport.recorded();
        }
        return proxyOf(value);
    };

    /** @type {NonNullable<ProxyHandler<any>['set']>} */
    const set = (target, key, value)=>{
        if (typeof key === 'string' && typeof value === 'function')
        {
            // The caller's own wrapping of a method, on its side alone:
            // what it calls through is recorded as it is called.
            const keys = owned.get(target) ?? new SmallSet();
            keys.add(key);
            owned.set(target, keys);
            return Reflect.set(target, key, value);
        }
        if (typeof key === 'string')
        {
            begins(`${key} set`);
            writer.u8(OP.SET);
            writer.u32(/** @type {number} */ (numbers.get(target)));
            writer.string(key);
            writer.value(value, refOf);
            transport.recorded();
        }
        return Reflect.set(target, key, unwrap(value));
    };
    /** Every proxy's handler. @type {ProxyHandler<any>} */
    const handler = { get, set };
    /** @param {object} given */
    const proxyOf = given=>{
        const object = raws.get(given) ?? given;
        let proxy = proxies.get(object);
        if (!proxy)
        {
            proxy = new Proxy(object, handler);
            proxies.set(object, proxy);
            raws.set(proxy, object);
            const number = numbers.get(object);
            if (number !== undefined)
            {
                numbers.set(proxy, number);
            }
        }
        return proxy;
    };

    return {
        root: proxyOf(root),
        outward: answerOf,
        allocated(address, bytes){
            if (depth > 0)
            {
                allocs.push(address);
            }
            if (!address || bytes === undefined)
            {
                return;
            }
            let at = blocks.starts.length;
            while (at > 0 && blocks.starts[at - 1] > address)
            {
                at--;
            }
            blocks.starts.splice(at, 0, address);
            blocks.ends.splice(at, 0, address + Math.max(bytes, 1));
        },
        freed(address, give){
            if (depth > 0)
            {
                freedInside.addresses.push(address);
                freedInside.gives.push(give);
                return;
            }
            freeBlock(address, give);
        },
        claimAtEnd: (address, length)=>claimAtEnd(address, length),
        writing(address, length){
            if (runNow !== 0)
            {
                runNow = ++runs;
            }
            claim(address, length);
        },
        wrote(address, length){
            if (depth > 0)
            {
                // Shipped when the call ends, before anything else runs: the bytes where they lie.
                writes.push(address);
                writes.push(length);
                return;
            }
            lentAhead(address, length, 'writes');
        },
        adopt(object){
            ADOPTED.add(object);
            numbers.set(object, next++);
        },
        tell(object, name){
            begins(name);
            writer.u8(OP.CALL);
            writer.u32(/** @type {number} */ (numbers.get(object)));
            writer.string(name);
            writer.u8(0);
            writer.u8(0);
            called(WAIT.NONE, name);
        },
        drawsFrom(buffer, from, to){
            const base = buffer?.base;
            if (typeof base !== 'number' || depth === 0)
            {
                return true;
            }
            bufferRules.on && bufferRules.drew(buffer, from, to, guest, watchWrites);
            lentNow ||= inPlaceNow && /** @type {any} */ (drawPlaces).reads(buffer) === false;
            const sent = sentTo(buffer);
            if (!sent)
            {
                // What the played side holds of the buffer is not known until
                // all of it is lent: once, at its first draw, watched from
                // before. With no watch to say what changed, each draw lends
                // what it reads.
                const watch = watchWrites?.(base, buffer.length) ?? null;
                const whole = watch !== null;
                const address = whole ? base : base + from;
                const length = whole ? buffer.length : Math.min(to, buffer.length) - from;
                if (watch)
                {
                    sentOf.set(storageOf(buffer), { base, length: buffer.length, watch,
                        dirty: unsentOf(watch, base, buffer.length) });
                }
                drawn.push(address);
                drawn.push(length);
                const now = checking();
                now?.sent(address, length);
                now?.drew(base + from, to - from, { buffer: buffer.length, from, to,
                    first: true });
                return true;
            }
            // The watch at every draw outside a run, however recently the range
            // was sent: the program's other threads write while a call or a host
            // entry runs, and reading the watch only takes its marks.
            const before = drawn.length;
            if (sent.stale !== undefined && sent.stale.size > 0)
            {
                sent.stale.giveAround(sent.dirty, from, Math.min(to, sent.length));
            }
            changedIn(sent, from, to, drawn, lookedAt(sent));
            const now = checking();
            if (now)
            {
                // The draw's own sends go with the call: the played side has
                // them when it makes the draw.
                for (let index = before; index < drawn.length; index += 2)
                {
                    now.sent(drawn.at(index), drawn.at(index + 1));
                }
                now.drew(base + from, to - from, { buffer: buffer.length, from, to,
                    watched: true, dirty: sent.dirty.size });
            }
            const fed = drawn.length > before;
            joinLast(sent, before);
            return fed;
        },
        storeOf(buffer){
            if (runNow === 0 || typeof buffer?.base !== 'number' || checking() !== null
                || bufferRules.on)
            {
                return null;
            }
            const sent = sentTo(buffer);
            // One whose sets the run has no room for is looked at draw by draw.
            if (!sent || sent.dirty.place.at < 0 || (sent.stale?.place.at ?? 0) < 0)
            {
                return null;
            }
            lentNow ||= inPlaceNow && /** @type {any} */ (drawPlaces).reads(buffer) === false;
            lookedAt(sent);
            if (stores[sent.number ?? -1] !== sent)
            {
                sent.number = stores.length;
                stores.push(sent);
            }
            return storeIn(sent);
        },
        drewOf(number, from, to){
            const sent = stores[number];
            const before = drawn.length;
            drawn.push(sent.base + from);
            drawn.push(to - from);
            joinLast(sent, before);
        },
        moved(buffer){
            moved.add(buffer);
        },
        playedFirst(){
            fenceDue = true;
        },
        // What the call hands over there the played side does not read.
        unplaced(address){
            for (let at = placed.length - 2; at >= 0; at -= 2)
            {
                if (placed.at(at) === address)
                {
                    placed.set(at + 1, 0);
                }
            }
        },
        // The program says its memory differs from what is drawn, however that came to be.
        redirtied(texture, base){
            if (texture.pool !== D3DPOOL_SYSTEMMEM)
            {
                pendBlock(namedKey(keyOf(texture)), base);
            }
        },
        /**
         * The same of bytes the program promised not to write again (`promised.js`).
         *
         * @param {object} of @param {number} address @param {number} length
         * @param {boolean} noOverwrite  into a storage that may have more unread
         */
        readPromised(of, address, length, noOverwrite){
            if (noOverwrite && lender.reader.reads(address, length) >= 0)
            {
                // The watch may tell more than was written: a count, and no proof.
                transport.lent?.('promised, where some is unread', length);
            }
            if (depth === 0 || !promised.read(of, address, length))
            {
                this.read(address, length);
                return;
            }
            checking()?.sent(address, length);
        },
        read(address, length){
            // Written into the record when the call is finished, before the
            // program runs again: the memory still holds the bytes it read,
            // since no call writes what it read.
            if (depth > 0)
            {
                // One range for an image read a row or a page at a time: the
                // next piece starting within a page of the last one's end
                // extends it, so the whole is lent as one rather than each piece
                // being too small to lend and sent instead.
                const last = reads.length - 2;
                if (last >= 0 && address >= reads.at(last)
                    && address <= reads.at(last) + reads.at(last + 1) + 0x1000)
                {
                    reads.set(last + 1, Math.max(reads.at(last + 1),
                        address + length - reads.at(last)));
                    return;
                }
                reads.push(address);
                reads.push(length);
                return;
            }
            lentAhead(address, length, readsAs ? 'outside' : 'reads');
        },
    };
}

/**
 * Whether a call's arguments hold a view of a batch's bytes: as the reader
 * makes them, typed arrays in arrays and plain objects, not a played object's
 * members.
 *
 * @param {unknown} value @param {ArrayBufferLike} buffer @returns {boolean}
 */
const viewsInto = (value, buffer)=>{
    if (ArrayBuffer.isView(value))
    {
        return liesIn(value, buffer);
    }
    if (Array.isArray(value))
    {
        return value.some(member=>viewsInto(member, buffer));
    }
    if (value !== null && typeof value === 'object'
        && Object.getPrototypeOf(value) === Object.prototype)
    {
        return Object.values(value).some(member=>viewsInto(member, buffer));
    }
    return false;
};

/**
 * @typedef {Object} PlayedLend
 * @property {(slot: number, address: number, length: number) => void} take  read through
 *     for the call, and given back once it is played
 * @property {(address: number, length: number) => void} inPlace  a range the call reads
 *     that could not be lent, read in place: the call was fenced
 * @property {(slot: number, address: number, length: number) => void} ahead  a lend made
 *     ahead of the call that reads it, whichever that is: read where the memory is read
 * @property {(address: number, length: number) => void} owed @property {() => void} takeUpOwed
 */

/**
 * The playing side: the calls a recording wrote, made in their order on a
 * root of the same build, with the same objects by the same numbers.
 *
 * @param {Object} options
 * @param {Record<string, any>} options.root
 * @param {PlayedLend} options.lend  the guest memory a call reads where it lies
 *     (`fence.js`): taken for the call, and given back once it is played; one made
 *     ahead of the call that reads it, read where the memory is read. The copies a
 *     call describes are the caller's, made in the program's memory already
 * @param {import('./counted.js').Counting} [options.counting]  as the recording's
 * @param {(detail: string) => void} [options.lose]  told of an object one side made and the other
 *     did not, and of calls lost to a full memory; with nobody to tell, the played side ends there
 * @param {number} [options.lostAnswer]  what a call lost so answers
 * @param {import('../../../system/port.js').Port} [options.guest]  the program's memory as it is
 *     lent, where the bytes a call hands over as their place are read
 * @returns {{ play: (call: import('./wire.js').ReadCall) => any, allocate: () => number,
 *     object: (number: number) => any, counts: () => OcclusionCount[],
 *     read: (buffer: ArrayBufferLike, each: (call: import('./wire.js').ReadCall) => boolean | void,
 *         length?: number, start?: number)
 *         => number | undefined,
 *     spent: (buffer: ArrayBufferLike, give: () => void) => void }}
 *     `play` answers a waited call with its `PlayedAnswer` (or a promise of
 *     one), a paced one with the promise its device holds the caller on, and
 *     any other with what the call answered;
 *     `allocate` is the played device's, the next address its recorded call
 *     was given; `read` reads a batch of calls (the `length` bytes at `start` of
 *     the buffer, all of it by default), and answers how long the look
 *     at the objects at a count of zero took when the batch made one;
 *     `spent` gives a read batch's buffer back once nothing played from it needs it
 */
export function createPlayer({ root, lend, counting = D3D_COUNTS, lose = neverLost,
    lostAnswer = E_OUTOFMEMORY, guest })
{
    /** @param {number} slot @param {number} address @param {number} length */
    const ahead = (slot, address, length)=>(slot === READ_IN_PLACE ? lend.owed(address, length)
        : lend.ahead(slot, address, length));
    /** @param {number} slot @param {number} address @param {number} length */
    const takeLend = (slot, address, length)=>{
        if (slot === READ_IN_PLACE)
        {
            lend.inPlace(address, length);
            return;
        }
        lend.take(slot, address, length);
    };

    /**
     * The played objects by the number the recording gave each. One is held
     * here until it says it is destroyed, and weakly after: an object at a
     * count of zero may still be called through the pointer the program kept
     * while its device owns it (a level of a texture, a back buffer), so the
     * count alone does not say it is done. Held strongly for good, every
     * buffer a level's loading made and dropped stayed for the rest of the
     * run.
     *
     * @type {(object | WeakRef<object>)[]}
     */
    const objects = [root];
    /**
     * Which objects said their count, by number: the recording sends every reference taken
     * or given back on one (`REFS_TO`), so no other call on it moves its count, and it is
     * looked at after those alone. One with no count is looked at after every call.
     *
     * @type {boolean[]}
     */
    const countKnown = [false];
    /** A slot held weakly is emptied once its object is collected. */
    const collected = new FinalizationRegistry((/** @type {number} */ number)=>{
        const held = objects[number];
        if (held instanceof WeakRef && held.deref() === undefined)
        {
            delete objects[number];
        }
    });
    /** @param {number} number @returns {any} */
    const objectAt = number=>{
        const held = objects[number];
        return held instanceof WeakRef ? held.deref() : held;
    };
    /**
     * The objects at a count of zero not destroyed yet -- one released while
     * a stream still binds it goes when the stream lets go, with no call on
     * it -- looked at again after each batch.
     *
     * @type {Set<number>}
     */
    const uncounted = new Set();
    /** Whether a present was played since `uncounted` was last looked at, and the batches since. */
    let presentedSinceSweep = false;
    let batchesSinceSweep = 0;
    /** The batch being read. @type {ArrayBufferLike | null} */
    let reading = null;
    /**
     * The batches an answer still to come keeps a view of, as its arguments
     * a device fills when it settles: how many such answers, and what gives
     * the buffer back once the last one has (`spent`).
     *
     * @type {Map<ArrayBufferLike, { owed: number, give: (() => void) | null }>}
     */
    const kept = new Map();
    /** Where the last look stopped (`SWEEP_SLICE`); a set's iterator follows its changes. */
    let sweeping = uncounted.values();
    /**
     * The numbers of a texture and of the levels of it the program was given, by their count and
     * by each: an object at its end is asked for nothing more.
     *
     * @type {WeakMap<object, number[]>}
     */
    const besides = new WeakMap();
    /** @param {number} number */
    const holdWeakly = number=>{
        const object = objects[number];
        if (object && !(object instanceof WeakRef))
        {
            uncounted.delete(number);
            counters.delete(number);
            sentCounts.delete(number);
            objects[number] = new WeakRef(object);
            collected.register(object, number);
        }
    };
    /**
     * After a call that may move its count, or a batch: held weakly once destroyed.
     *
     * @param {number} number @param {any} object
     */
    const holdAsCounted = (number, object)=>{
        if (!object || objects[number] instanceof WeakRef)
        {
            return;
        }
        if (object.destroyed === true)
        {
            holdWeakly(number);
            // A texture and its levels have one count: no call comes on the others any more.
            besides.get(object)?.forEach(holdWeakly);
        }
        else
        {
            const count = object.refCount;
            countKnown[number] = typeof count === 'number';
            if (count === 0)
            {
                uncounted.add(number);
            }
            else
            {
                uncounted.delete(number);
            }
        }
    };
    /** @type {WeakSet<object>} */
    const known = new WeakSet([root]);
    /** The device takes its addresses and service replies during this call.
     * @type {import('./wire.js').ReadCall | undefined} */
    let active;
    let allocated = 0;
    let replied = 0;
    /** The numbers of the objects that count, from when they are made. @type {Set<number>} */
    const counters = new Set();
    /** The measurement of each whose count was sent last: a count goes once. @type {Map<number, number>} */
    const sentCounts = new Map();
    /**
     * The counts the played device holds and has not sent.
     *
     * @returns {OcclusionCount[]}
     */
    const heldCounts = ()=>{
        /** @type {OcclusionCount[]} */
        const held = [];
        for (const number of counters)
        {
            const query = objectAt(number);
            if (!query)
            {
                counters.delete(number);
                sentCounts.delete(number);
                continue;
            }
            for (const [of, value] of counting.held(query, sentCounts.get(number)))
            {
                held.push([number, of, value]);
                sentCounts.set(number, of);
            }
        }
        return held;
    };
    /**
     * Every service of the caller's, played: whatever is asked of it, the
     * answer the caller's gave in the recorded call. It counts no references, by which a
     * device's object is known (`isCounted`): it has no number on the recording side.
     */
    const standIn = new Proxy({}, {
        get: (_, key)=>(typeof key === 'string' && key !== 'addRef' ? nextReply : undefined),
    });
    const nextReply = ()=>active?.replies?.[replied++];
    /** An argument: none where this side has none for it. @param {number} number */
    const argumentAt = number=>{
        const object = objectAt(number);
        return object instanceof Lost ? null : object;
    };
    const reader = createReader({ ref: argumentAt, service: ()=>standIn, run: RUN, guest });

    /** What the last call that may make objects answered here. @type {any} */
    let lastMade;
    /**
     * Keeps this side's numbers the recording's after a call that made objects on one side and
     * not the other: what is missing here is lost, said with both answers, and what the program
     * was refused goes back.
     *
     * @param {number} count  how many the recording has numbered
     * @param {string} name  its call
     */
    const holdNumbers = (count, name)=>{
        if (objects.length === count)
        {
            return;
        }
        const missing = count - objects.length;
        lose(missing > 0 ? `${name} gave the program ${missing} object(s) and answered`
            + ` ${saidOf(lastMade)} where it is drawn: every call on them is lost`
            : `${name} refused the program and answered ${saidOf(lastMade)} where it is drawn:`
            + ` ${-missing} object(s) made for nobody`);
        const refused = isRefusal(lastMade) ? lastMade : E_FAIL;
        while (objects.length < count)
        {
            objects.push(new Lost(refused));
            countKnown.push(true);
        }
        while (objects.length > count)
        {
            const number = objects.length - 1;
            const extra = objectAt(number);
            objects.length = countKnown.length = number;
            uncounted.delete(number);
            counters.delete(number);
            if (extra?.refCount > 0)
            {
                extra.release();
            }
        }
    };

    /** @param {object} object */
    const bind = object=>{
        if (!known.has(object))
        {
            known.add(object);
            const { counter } = /** @type {any} */ (object);
            if (counter?.shared === true)
            {
                const beside = besides.get(counter) ?? [];
                besides.set(counter, beside);
                besides.set(object, beside);
                beside.push(objects.length);
            }
            if (counting.counts(object))
            {
                counters.add(objects.length);
            }
            objects.push(object);
            countKnown.push(false);
        }
    };

    /**
     * Holds a batch's buffer until an answer that keeps a view of it is
     * settled and sent: the receiver sends it on `settled`, after this, so the
     * buffer goes back a microtask later still.
     *
     * @param {ArrayBufferLike} buffer @param {Promise<unknown>} settled
     */
    const keep = (buffer, settled)=>{
        const entry = kept.get(buffer) ?? { owed: 0, give: null };
        entry.owed++;
        kept.set(buffer, entry);
        const done = ()=>queueMicrotask(()=>{
            if (--entry.owed === 0)
            {
                kept.delete(buffer);
                entry.give?.();
            }
        });
        settled.then(done, done);
    };

    /** How many of each call were lost. @type {Map<string, number>} */
    const lostOf = new Map();
    /** One that fails each time it is made is told at its first, its tenth, its hundredth.
     * @param {string} name @param {string} detail */
    const loseOne = (name, detail)=>{
        const count = (lostOf.get(name) ?? 0) + 1;
        lostOf.set(name, count);
        if (Number.isInteger(Math.log10(count)))
        {
            lose(count === 1 ? detail : `${detail} (the ${count}th lost so)`);
        }
    };
    /** What came of a call later failed: its loss is told, and answered as one. */
    const lostLater = (/** @type {any} */ e)=>{
        if (e instanceof Astray)
        {
            throw e;
        }
        loseOne('a call answered later',
            `a call not made: ${lossOf(e)}`);
        return answerTo(e, lostAnswer);
    };
    /**
     * What a call answered later hands back. Apart from `play`: the closure there would cost
     * every call played a context.
     *
     * @param {Promise<any>} answer
     * @param {any[]} args  the reader's list, which the next call is read into: copied
     * @param {boolean} counted  whether the occlusion counts held then go with it
     */
    const toCome = (answer, args, counted)=>{
        const outs = args.slice();
        return answer.catch(lostLater).then(value=>(counted
            ? { answer: value, outs, counts: heldCounts() } : { answer: value, outs }));
    };

    /**
     * A call on an object this side has none for, whose loss was said: it does nothing, its
     * lends are given back, and one waited for is refused.
     *
     * @param {Lost} target @param {import('./wire.js').ReadCall} call
     */
    const playLost = (target, call)=>{
        if (call.op === OP.GET)
        {
            // The recording numbered what it read.
            objects.push(target);
            countKnown.push(true);
            return undefined;
        }
        if (call.op !== OP.CALL)
        {
            return undefined;
        }
        if (call.lentCount)
        {
            eachLend(call, takeLend);
        }
        lastMade = target.hr;
        if (call.m === 'diagnostics' || call.m === 'reachable')
        {
            // Asked of an object that is gone too, and answered the same.
            const none = call.m === 'reachable' ? false : null;
            return call.wait === WAIT.ANSWER ? { answer: none, outs: call.a?.slice() ?? [] } : none;
        }
        return call.wait === WAIT.ANSWER ? { answer: target.hr, outs: call.a?.slice() ?? [] }
            : undefined;
    };

    return {
        play(call){
            const target = /** @type {any} */ (objectAt(call.t));
            if (target instanceof Lost && call.op !== OP.LENT)
            {
                return playLost(target, call);
            }
            if (call.op === OP.GET)
            {
                // The recording sends a read only when it numbered what it
                // read: the same is numbered here whatever it holds, or every
                // number after it would name another object.
                const value = target[/** @type {string} */ (call.m)];
                if (value === null || typeof value !== 'object')
                {
                    throw new Error(`remote: ${String(call.m)} read on the played side`
                        + ' is no object');
                }
                bind(value);
                return undefined;
            }
            if (call.op === OP.SET)
            {
                target[/** @type {string} */ (call.m)] = call.v;
                return undefined;
            }
            if (call.op === OP.LENT)
            {
                eachLend(call, ahead);
                lend.takeUpOwed();
                return undefined;
            }
            if (call.op !== OP.CALL)
            {
                return undefined;
            }
            const playing = /** @type {string} */ (call.m);
            if (playing === 'Present')
            {
                presentedSinceSweep = true;
            }
            const args = /** @type {any[]} */ (call.a);
            // A slot is emptied only once its object said it was destroyed and
            // was collected, and a destroyed object is reachable through no
            // pointer: the bridge asks again of one it held at a count of zero.
            if (target === undefined && playing === 'reachable')
            {
                return call.wait === WAIT.ANSWER ? { answer: false, outs: args.slice() } : false;
            }
            // A layer reports on the last device it made, which the program may
            // have made only to ask what the hardware does and let go of.
            if (target === undefined && playing === 'diagnostics')
            {
                return call.wait === WAIT.ANSWER ? { answer: null, outs: args.slice() } : null;
            }
            if (playing === MADE)
            {
                holdNumbers(args[0], args[1]);
                return undefined;
            }
            if (playing === REFS_TO)
            {
                const counted = refsTo(target, args[0]);
                holdAsCounted(call.t, target);
                return counted;
            }
            if (typeof target?.[playing] !== 'function')
            {
                // Its number is another object's here, and so may every later one be: no call
                // after it could be trusted with the program's memory.
                throw new Error(`remote: ${playing} called on object ${call.t}, which is`
                    + ` ${kindOf(target)} on the played side and has no such method`);
            }
            // Once the call has read its lends the program may write there.
            const lentCount = call.lentCount;
            if (lentCount > 0 && !lend)
            {
                throw new Error(`remote: ${playing} was lent guest memory on a side that`
                    + ' cannot read it');
            }
            if (lentCount)
            {
                eachLend(call, takeLend);
            }
            // A call can read a nested batch. Resume the outer call at its next address and reply.
            const outer = active;
            const outerAllocated = allocated;
            const outerReplied = replied;
            active = call;
            allocated = replied = 0;
            playedCall();
            let answer;
            let remaining;
            try
            {
                // A Reset follows the recording's count of the objects the program holds.
                answer = target[playing].apply(target, playing === 'Reset'
                    ? args.concat(call.allocCount > 0) : args);
                remaining = call.allocCount - allocated;
            }
            catch (e){
                loseCall(e);
                // The program was answered already, or is told what Windows answers it then.
                answer = answerTo(e, lostAnswer);
                remaining = 0;
            }
            finally
            {
                const lost = lostCalls();
                if (lost !== null)
                {
                    loseOne(playing, `${playing} of object ${call.t}: ${lost}`);
                }
                active = outer;
                allocated = outerAllocated;
                replied = outerReplied;
            }
            if (!countKnown[call.t])
            {
                holdAsCounted(call.t, target);
            }
            const hands = handsOut(playing);
            const before = objects.length;
            bindAll(answer, hands ? args : NOTHING, bind);
            if (hands)
            {
                lastMade = answer;
                if (call.refused)
                {
                    holdNumbers(before, playing);
                }
            }
            /** Whether the occlusion counts held go with the answer. */
            const counted = playing === counting.poll && call.wait === WAIT.ANSWER
                && counting.counts(target);
            // A creation refused here alone is a loss, which `MADE` says next.
            if (remaining && !(hands && isRefusal(answer)))
            {
                // What the played device answered says which way it went: a
                // refusal (a Reset the device took as lost, with resources it
                // still counts live) or a call that made fewer objects.
                throw new Error(`remote: ${playing} allocated less on the played device: it`
                    + ` answered ${saidOf(answer)}, ${remaining} of the recording's objects`
                    + ' not made');
            }
            if (answer instanceof Promise)
            {
                const settled = toCome(answer, args, counted);
                if (reading && viewsInto(args, reading))
                {
                    keep(reading, settled);
                }
                if (call.wait === WAIT.ANSWER)
                {
                    return settled;
                }
                return call.wait === WAIT.PACED ? answer.catch(lostLater) : undefined;
            }
            // An unwaited call's answer is what a carrier that is asked for
            // it after the call -- what a device says of itself -- passes on.
            if (call.wait !== WAIT.ANSWER)
            {
                return answer;
            }
            return counted ? { answer, outs: args.slice(), counts: heldCounts() }
                : { answer, outs: args.slice() };
        },
        object: objectAt,
        /**
         * What goes to the recording side unasked once the GPU has counted, rather than at
         * the program's next ask.
         */
        counts: heldCounts,
        allocate(){
            // The program was refused before it had this address, and so is this side.
            if (active?.refused && allocated >= active.allocCount)
            {
                return 0;
            }
            if (!active || allocated >= active.allocCount)
            {
                throw new Astray('remote: the played device allocated more than the recorded one'
                    + ` in ${active?.m}`);
            }
            return allocationAt(active, allocated++);
        },
        /**
         * Gives a batch's buffer back once nothing played from it needs it:
         * at once, or when the last answer still to come that keeps a view of
         * it has settled and been sent.
         *
         * @param {ArrayBufferLike} buffer @param {() => void} give
         */
        spent(buffer, give){
            const entry = kept.get(buffer);
            if (entry)
            {
                entry.give = give;
            }
            else
            {
                give();
            }
        },
        read: (buffer, each, length = undefined, start = 0)=>{
            const outer = reading;
            reading = buffer;
            try
            {
                reader.read(buffer, each, length, start);
            }
            finally
            {
                reading = outer;
            }
            // Looked at once a frame, or every so many batches for a program
            // that is not presenting: what it decides is only when a
            // destroyed object is let go, and a look after every batch went
            // through thousands of them hundreds of times a second.
            if (presentedSinceSweep || ++batchesSinceSweep >= SWEEP_BATCHES)
            {
                presentedSinceSweep = false;
                batchesSinceSweep = 0;
                // Timed for the receiver's account of the worker's time: at
                // most once a frame, so two clock readings cost nothing.
                const began = import.meta.BOTTLIFY_DIAGNOSTICS !== false ? performance.now() : 0;
                for (let looked = 0; looked < Math.min(SWEEP_SLICE, uncounted.size); looked++)
                {
                    let next = sweeping.next();
                    if (next.done)
                    {
                        sweeping = uncounted.values();
                        next = sweeping.next();
                    }
                    if (next.done)
                    {
                        break;
                    }
                    holdAsCounted(next.value, objects[next.value]);
                }
                return import.meta.BOTTLIFY_DIAGNOSTICS !== false
                    ? performance.now() - began : undefined;
            }
            return undefined;
        },
    };
}

/**
 * A played root's answer, with this thread's buffers where the call asked for
 * its diagnostics (`system/buffers.js`): only this side can say them.
 *
 * @param {{ m?: string }} call @param {any} answer
 */
const withBuffers = (call, answer)=>(call.m === 'diagnostics' && answer && watchingBuffers()
    ? { ...answer, buffers: buffersHere() } : answer);

/**
 * The guest memory a played device is given: the program's, where it lies in the
 * run's memory (`in-place.js`), through which it reads, watches and writes.
 *
 * @typedef {Object} PlayedMemory
 * @property {import('../../../system/port.js').Port} guest  the guest memory port, at
 *     the process's width
 * @property {(address: number, length: number)
 *     => import('../webgpu/internal/changed.js').Watch} watch
 * @property {(address: number, length: number, into?: Uint8Array, at?: number) => Uint8Array}
 *     readHanded  what of a range is, zeros between
 * @property {(base: number, length: number) => number} handed  how much of a range is there to
 *     be read (`in-place.js`, `HANDED`)
 * @property {(base: number, length: number) => void} tookIn  the device has a copy of
 *     the range and reads it no more during this call
 * @property {(address: number, length: number) => boolean} lent  whether the call being
 *     played was lent all of a range, or reads it in place fenced
 * @property {(bytes: number) => number} allocate  the address the recorded device got
 * @property {(address: number) => void} free
 */

/**
 * A played root over the program's memory, read where it lies: the device `make`
 * builds on it and the player of its calls. Every played root is made so.
 *
 * @template {Record<string, any>} R
 * @param {(memory: PlayedMemory) => R} make
 * @param {{ write: (address: number, bytes: Uint8Array) => void, takesIn?: boolean,
 *     owing?: ((address: number, length: number) => void) | null,
 *     borrower?: import('./lending.js').Borrower, pointerSize?: 4 | 8,
 *     counting?: import('./counted.js').Counting,
 *     lose?: (detail: string) => void, lostAnswer?: number }} options
 *     `lose`, told of what one side made and the other did not, and of calls lost to a full
 *     memory, which answer `lostAnswer`;
 *     `write`, where what the device writes outside a call goes (pixels read back,
 *     which the program waits for); `borrower`, the lending's reading side, which
 *     reads the run's memory: both required, so nothing is dropped or copied;
 *     `pointerSize`, the program's process's; `takesIn` and `owing` as `createInPlace` has them
 * @returns {{ root: R, play: (call: import('./wire.js').ReadCall) => any,
 *     read: (buffer: ArrayBufferLike, each: (call: import('./wire.js').ReadCall) => boolean | void,
 *         length?: number, start?: number) => number | undefined,
 *     spent: (buffer: ArrayBufferLike, give: () => void) => void,
 *     counts: () => OcclusionCount[] }}
 */
export function playedInPlace(make, { write, borrower, pointerSize = 4, takesIn = false,
    owing = null, counting = D3D_COUNTS, lose = neverLost, lostAnswer = E_OUTOFMEMORY })
{
    if (typeof write !== 'function')
    {
        throw new Error('remote: a played root needs where what it writes outside a call goes');
    }
    if (!borrower)
    {
        throw new Error('remote: a played root reads the program\'s memory where it lies:'
            + ' it needs the lending of a run whose memory holds that');
    }
    const inPlace = createInPlace({ borrower, forward: write, takesIn, owing });
    /** @type {typeof inPlace} */
    const memory = borrower.reading?.(inPlace) ?? inPlace;
    /** @type {ReturnType<typeof createPlayer> | null} */
    let player = null;
    /** Of the played side's objects' blocks. */
    const sizes = createBlockSizes();
    const guest = createPort(memory, pointerSize);
    const root = make({
        guest,
        watch: memory.watch,
        tookIn: memory.tookIn,
        handed: memory.handed,
        readHanded: memory.readHanded,
        lent: memory.lentWhole,
        allocate: bytes=>{
            const address = /** @type {ReturnType<typeof createPlayer>} */ (player).allocate();
            memory.renewed(address, bytes);
            sizes.set(address, bytes);
            return address;
        },
        // What was lent of it and not read nobody reads now: its block waits for that.
        free: address=>{
            memory.renewed(address, sizes.take(address));
        },
    });
    const live = createPlayer({ root, lend: memory, counting, lose, lostAnswer, guest });
    player = live;
    return {
        root,
        play: call=>{
            memory.playing(true, call.op === OP.CALL ? call.m : '');
            try
            {
                return withBuffers(call, live.play(call));
            }
            finally
            {
                memory.playing(false);
                if (call.op === OP.CALL)
                {
                    memory.unlend();
                }
            }
        },
        read: live.read,
        spent: live.spent,
        counts: live.counts,
    };
}
