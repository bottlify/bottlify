/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The two halves of a Direct3D 8 or 9 root whose rendering is somewhere
 * else: the recorded root the program is given, with no renderer behind it,
 * and the played root that draws, wherever its calls are carried to.
 */

import { keepsFloat32 } from '../d3d8/kept-format.js';
import { createRecording, playedInPlace } from './replay.js';
import { OP, WAIT } from './wire.js';
import { createRingCheck } from './ring-reads.js';
import { KIND, openRingIn, openRingOut } from './ring.js';
import { spentOnceSent } from '../internal/recorded.js';
import { createRoom } from '../internal/room.js';
import { createPort, observed } from '../../../system/port.js';
import { createLender } from './lending.js';
import { pixelsWritten } from '../d3d9/resources.js';

/** D3DQUERYTYPE_EVENT. */
const D3DQUERYTYPE_EVENT = 8;

/** D3DUSAGE_RENDERTARGET, the same in Direct3D 8 and 9. */
const RENDERTARGET = 0x1;

/**
 * The calls whose answer only a renderer has: what it has done, when its
 * frames are finished, what an occlusion query counted, and the pixels it
 * drew, read back.
 */
const ANSWERED = new Set(['diagnostics', 'idle', 'GetData', 'GetRenderTargetData',
    'GetFrontBufferData', 'GetFrontBuffer']);

/** Every method `answeredByRenderer` may say yes to. */
const CANDIDATES = new Set([...ANSWERED, 'LockRect', 'GetDC', 'CopyRects']);

/** Where CopyRects's structure is: the moves it makes, and whether it read a target back. */
const COPIED = 5;

/** What a surface answers of itself. @type {{ desc?: { Usage?: number } }} */
const DESCRIBED = {};
/** @param {any} surface */
function isRenderTarget(surface){
    if (typeof surface?.GetDesc !== 'function')
    {
        return false;
    }
    surface.GetDesc(DESCRIBED);
    return ((DESCRIBED.desc?.Usage ?? 0) & RENDERTARGET) !== 0;
}

/**
 * Whether a call's answer is the played device's: one of `ANSWERED`, or a
 * lock or a context of a render target or a copy that has one's pixels read
 * back first. Asked once the recorded device has made the call.
 *
 * @param {any} target @param {string} name @param {any[]} args
 */
export function answeredByRenderer(target, name, args){
    if (name === 'GetData')
    {
        // An event query is signalled once its end is issued, by the
        // recording device as by any other: asking the renderer only made the
        // program wait for it to play everything before it, which pacing the
        // presents already bounds.
        return target?.type !== D3DQUERYTYPE_EVENT;
    }
    if (ANSWERED.has(name))
    {
        return true;
    }
    if (name === 'LockRect' || name === 'GetDC')
    {
        return isRenderTarget(target) && target.pixelsAsked !== false;
    }
    return name === 'CopyRects' && args[COPIED]?.readBack === true;
}

/**
 * The root the program is given: every call made on a device with no renderer, and sent.
 *
 * @param {(services: any) => any} factory  `createDirect3D9` or `createDirect3D8`
 * @param {any} services  the factory's, backend unused; `holdPages` holds the pages a
 *     call lends where they lie (`lending.js`), never copied; `watchWrites` the engine's
 *     write watch, or null by name where a test records without one
 * @param {import('./replay.js').Transport} transport
 * @returns {any}
 */
export function recordedDirect3D(factory, services, transport){
    if (services.watchWrites === undefined)
    {
        // What every process has: a gate that left it out never ran the lending games run.
        throw new Error('remote: a recording is given the engine\'s write watch, or null');
    }
    // The program's heap when the caller has one, which may refuse; addresses of nothing
    // otherwise, as the device itself would hand out, so the locked bytes' blocks are known.
    const guest = services.allocate ?? createRoom({}).allocate;
    /** @type {ReturnType<typeof createRecording> | null} */
    let recording = null;
    /** The program's memory. @type {import('../../../system/port.js').Port} */
    const memory = services.guest;
    const recorded = factory({
        ...services,
        backend: undefined,
        createSampler: undefined,
        // What the played device has to say about the program is the whole
        // of it; this one would add what only lacking a renderer makes it say.
        divergence: undefined,
        // The recording's diagnostic, not the device's: an option the device
        // does not take lands in its caps, and a function there makes the caps
        // an object to number, which the played side's never are.
        checkDraws: undefined,
        holdPages: undefined,
        touches: undefined,
        renderedElsewhere: true,
        allocate: (/** @type {number} */ bytes, /** @type {boolean | undefined} */ cleared)=>{
            const address = guest(Math.max(bytes, 1), cleared);
            recording?.allocated(address, bytes);
            return address;
        },
        free: (/** @type {number} */ address)=>
            /** @type {NonNullable<typeof recording>} */ (recording).freed(address,
                ()=>services.free?.(address)),
        // A draw from a dynamic buffer sends what the program wrote there
        // after the unlock: the played side's copy of guest memory has only
        // what was sent.
        drawsFrom: (/** @type {any} */ buffer, /** @type {number} */ from, /** @type {number} */ to)=>
            recording?.drawsFrom(buffer, from, to),
        sentFrom: (/** @type {any} */ buffer, /** @type {number} */ at)=>
            recording?.sentFrom(buffer, at) ?? null,
        // What the played side's processor reads of guest memory to make a draw
        // (`reportProcessorReads`), sent with it.
        drawReads: (/** @type {number} */ address, /** @type {number} */ length)=>
            recording?.read(address, length),
        // An update into a texture with no storage is taken from its source.
        updatesFrom: (/** @type {number} */ address, /** @type {number} */ length)=>
            recording?.read(address, length),
        // A buffer moved off a storage (`d3d8/device-buffer.js`): the program may
        // write there again once the call has returned.
        /** @param {number} address @param {number} length @param {any} buffer */
        leftStorage(address, length, buffer){
            recording?.moved(buffer);
            recording?.claimAtEnd(address, length);
        },
        redirtied: (/** @type {any} */ texture, /** @type {number} */ base)=>
            recording?.redirtied(texture, base),
        // What the device writes there the played side is told of.
        guest: createPort(observed(memory, {
            writing: (address, length)=>recording?.writing(address, length),
            wrote: (address, length)=>recording?.wrote(address, length),
        }), memory.pointerSize),
        // The display is told which device owns the ramp: the one the
        // program holds.
        gamma: services.gamma && {
            applies: ()=>services.gamma.applies(),
            set: (/** @type {any} */ owner, /** @type {any} */ ramp)=>
                services.gamma.set(recording?.outward(owner) ?? owner, ramp),
        },
    });

    recording = createRecording({
        root: recorded,
        guest: memory,
        holdPages: services.holdPages,
        watchWrites: services.watchWrites,
        checkDraws: services.checkDraws,
        transport,
        answered: answeredByRenderer,
        answers: CANDIDATES,
        readInto: pixelsWritten,
        touches: services.touches,
        isTarget: isRenderTarget,
        // Each row is read where it lies and written at once, before the
        // guest runs again: no copy of it is kept.
        applyMoves: (/** @type {readonly any[]} */ moves)=>{
            for (const move of moves)
            {
                for (let row = 0; row < move.rows; row++)
                {
                    memory.copy(move.to + row * move.toPitch, move.from + row * move.fromPitch,
                        move.rowBytes);
                }
            }
        },
    });
    return recording.root;
}

/**
 * The root that draws, over the program's memory read where it lies.
 *
 * @param {(services: any) => any} factory
 * @param {any} services  what the factory is given but for memory: `writeBack` is where
 *     what the played device writes outside a call goes - a render target's pixels read
 *     back, which the program waits for; `borrower`, the lending's reading side
 *     (`lending.js`)
 * @returns {{ root: any, play: (call: import('./wire.js').ReadCall) => any,
 *     counts: () => import('./replay.js').OcclusionCount[],
 *     read: (buffer: ArrayBufferLike, each: (call: import('./wire.js').ReadCall) => boolean | void,
 *         length?: number, start?: number)
 *         => number | undefined,
 *     spent: (buffer: ArrayBufferLike, give: () => void) => void,
 *     figures: () => import('../figures.js').FrameFigures | null }}
 *     `read` reads a batch of calls for `play`, and answers how long the look
 *     at its objects at a count of zero took when the batch made one; `figures`
 *     is the device made last's (`figures.js`), sent with every present
 */
export function playedDirect3D(factory, services){
    /** Each renderer's `takeUpAt`. @type {Set<(address: number, length: number) => void>} */
    const takers = new Set();
    /** @param {number} address @param {number} length */
    const owing = (address, length)=>{
        // cold: only of what could not be lent.
        for (const take of takers)
        {
            take(address, length);
        }
    };
    const played = playedInPlace(memory=>factory({
        ...services,
        // The renderer may be another than the device's own, which is given no backend then.
        keepsFloat32: keepsFloat32(services.backend),
        guest: memory.guest,
        watchWrites: memory.watch,
        tookIn: memory.tookIn,
        handed: memory.handed,
        readHanded: memory.readHanded,
        takers,
        allocate: memory.allocate,
        free: memory.free,
        // The ramp reaches the display through the recorded device, which
        // the program sets it on; this one only has to know whether it does.
        gamma: services.gamma && { applies: ()=>services.gamma.applies(), set: ()=>{} },
    }), { write: services.writeBack, borrower: services.borrower,
        pointerSize: services.pointerSize, takesIn: true,
        owing,
        lose: services.divergence && (detail=>services.divergence('Direct3D', detail, 'loss')) });
    const { root } = played;
    return {
        ...played,
        spent: spentOnceSent(played, ()=>root.filled?.()),
        /** The device made last's figures (`figures.js`), sent with every present. */
        figures: ()=>root.figures?.() ?? null,
    };
}

/**
 * A carrier that plays each call where it is made, both roots in one thread, each batch read back
 * at once as the graphics thread reads it. `shared`: what lends to the played side, the batches'
 * ring, and the run a batch longer than the ring's records is gathered whole in.
 *
 * @param {Pick<ReturnType<typeof playedDirect3D>, 'read' | 'play' | 'spent'>} played
 * @param {{ lent: Omit<Parameters<typeof createLender>[0], 'lost'>,
 *     calls: import('@bottlify/cellar').RingMemory, run: any }} shared
 * @returns {import('./replay.js').Transport}
 */
export function playedAtOnce(played, { lent, calls, run }){
    /** The calls whose records are begun and not ended, one inside another. */
    let open = 0;
    const playHeld = ()=>{
        if (open === 0 && !writer.empty())
        {
            playAll();
        }
    };
    const lender = createLender({ ...lent, beforeWait: playHeld, lost: detail=>{
        throw new Error(`remote: ${detail}`);
    } });
    const ring = createRingCheck(run);
    /** @type {any} */
    let answer;
    // A batch an answer still to come views is kept, as the worker keeps it, until it settles.
    const into = openRingIn(calls, (kind, buffer, start, length)=>{
        let given = false;
        let taking = true;
        played.read(buffer, call=>{
            if (call.op === OP.RING)
            {
                ring.word(call.serial, /** @type {DataView} */ (call.batch), call.lentAt);
                return;
            }
            const other = ring.next >= 0 && call.m === 'commands' ? ring.meets(call) : null;
            if (other !== null)
            {
                throw new Error(`a ring read where it lies: ${other}`);
            }
            answer = played.play(call);
        }, length, start);
        played.spent(buffer, ()=>{
            given = true;
            if (!taking)
            {
                into.resume();
            }
        });
        taking = false;
        return given;
    }, run, lent.identity);
    const out = openRingOut(calls, { identity: lent.identity, whileFull: ()=>{
        into.drain();
    } });
    const { writer } = out;
    /** @param {number} [wait] @returns {any} */
    const playAll = wait=>{
        if (wait !== undefined)
        {
            writer.u8(wait);
            if (wait === WAIT.ANSWER)
            {
                writer.u32(0);
            }
        }
        answer = undefined;
        out.publish(KIND.BATCH, 0);
        into.drain();
        lender.giveRead();
        return answer;
    };
    return {
        writer,
        lender,
        readsRings: true,
        writing(){
            open++;
        },
        called(wait, _name, result, arrived){
            open = Math.max(0, open - 1);
            const back = playAll(wait);
            if (arrived)
            {
                if (back instanceof Promise)
                {
                    return back.then(reply=>{
                        arrived(reply);
                        return reply;
                    });
                }
                arrived(back);
            }
            return wait === WAIT.PACED && back instanceof Promise
                ? back.then(()=>result) : back;
        },
        recorded: ()=>void playAll(),
        // Every call is played as it is made.
        fence: playHeld,
    };
}
