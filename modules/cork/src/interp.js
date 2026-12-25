/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The interpreter tier (plan step 5.2): cork's decoder of 2.1 and evaluator of
 * 2.2, run over the state block one instruction at a time. It is the tier for
 * the instruction met once -- cold code, a refused instruction, a volatile
 * page -- where translating a whole region would cost more than running it.
 *
 * An instruction the evaluator has no model for throws `Unsupported`, which
 * the host takes as the engine's no-tier answer: the run stops there, the
 * instruction named.
 */

import { FRAME_OUT, FRAME_TRIMMED, deltaOf, reaches } from '@bottlify/cellar';
import { decode } from './decode/decoder.js';
import { Fault, Unsupported, asChange, createState, evaluate, operandAddress } from './ir.js';
import { ZF } from './decode/flag-bits.js';
import { compileFast } from './fast.js';
import { storeVector } from './ir-simd.js';
import { eflagsOf } from './emit/flags.js';
import { wrappedAddress } from './runtime/layout.js';
import { Tables, codeRangesAt, mmuAt, pageFlagsAt } from './runtime/layout.js';
import { PageFlag, STORE_FLAGS, markWritten } from './runtime/pages.js';

export { Fault, Unsupported, createState };

/** Decoded runs per state, by their first address, with the bytes they were
 * decoded from. A hit is checked byte for byte against memory, so code
 * rewritten in place (by the guest or the host) is decoded again without any
 * invalidation; the check is a few byte reads where a decode builds every
 * instruction's record. Those met since runs were last forgotten (`forgetRuns`), and
 * those met only before: a program's start is interpreted once, and its runs were
 * most of what was held.
 * @type {WeakMap<object, { met: Map<number, Run>, before: Map<number, Run> }>} */
const runsBy = new WeakMap();
/** The most runs met between two forgettings. */
const RUNS_CAP = 1 << 14;
/** The most instructions one run holds. */
const RUN_LENGTH = 64;
const NO_BYTES = new Uint8Array(0);

/**
 * Instructions that fall through from one to the next, decoded and compiled
 * once: the unit the interpreter looks up, checks and reports, rather than
 * one instruction at a time. A run ends after a jump, a call, a return, a
 * `hlt` and anything that traps or faults by design (`closed`); a conditional
 * branch does not end it, and a taken one leaves it midway. It grows as
 * execution first reaches its end, so what is decoded is what ran: cold code
 * runs once or twice, and decoding ahead of it was most of its cost. A
 * refusal is a run of its own with no instructions, not kept.
 *
 * @typedef {{ start: number, bytes: Uint8Array, count: number, closed: boolean,
 *     starts: number[], nexts: number[],
 *     steps: (((state: import('./ir.js').EvalState) => void) | null)[],
 *     decoded: import('./decode/decoder.js').Instruction[],
 *     refused: import('./decode/decoder.js').Refusal | null }} Run
 */

/**
 * Whether memory still holds `bytes` at `address`, read as the decoder would
 * (a fault where it would fault). A memory that knows its own layout answers
 * it without a call a byte (`blockState`'s `same`).
 *
 * @param {{ read: (address: number, size: number) => number }} memory
 * @param {number} address @param {Uint8Array} bytes
 */
function sameBytes(memory, address, bytes){
    for (let i = 0; i < bytes.length; i++)
    {
        if (memory.read(address + i, 1) !== bytes[i])
        {
            return false;
        }
    }
    return true;
}

/**
 * Lets go of the runs a state has not met since the last time it was asked.
 *
 * @param {object} state
 */
export function forgetRuns(state){
    const runs = runsBy.get(state);
    if (runs !== undefined)
    {
        runs.before = runs.met;
        runs.met = new Map();
    }
}

/** @param {import('./decode/decoder.js').Instruction} instruction */
const endsRun = ({ op, faults })=>faults === 'halt' || faults === 'trap' || faults === 'invalid'
    || op === 'jmp' || op === 'call' || op === 'ret'
    // The host looks at TF before the next one.
    || op === 'popf' || op === 'iret';

/**
 * Decodes the instruction at the run's end onto it, with its bytes. The first
 * instruction of a run is decoded as the processor fetches it -- a fault there
 * is the fetch's own -- and a later one only if it decodes: one that would
 * fault or be refused is left for a run of its own, reached when execution
 * gets there. A memory that cannot say when a run's own bytes are written
 * (`watch`) gets runs of one.
 *
 * @param {import('./ir.js').EvalState} state @param {Run} run
 * @returns {boolean} whether an instruction was added
 */
function extendRun(state, run){
    const { memory } = state;
    const at = run.count === 0 ? run.start : run.nexts[run.count - 1];
    /** @param {number} address */
    const read = address=>memory.read(address, 1);
    /** @type {import('./decode/decoder.js').Instruction
     *     | import('./decode/decoder.js').Refusal} */
    let decoded;
    if (run.count === 0)
    {
        decoded = decode(read, at);
    }
    else
    {
        try
        {
            decoded = decode(read, at);
        }
        catch {
            return false;
        }
    }
    if ('refused' in decoded)
    {
        if (run.count === 0)
        {
            run.refused = decoded;
        }
        return false;
    }
    const next = (at + decoded.length) >>> 0;
    run.starts.push(at);
    run.nexts.push(next);
    run.steps.push(memory.atomic === true && isLocked(decoded)
        ? lockedStep(decoded) : compileFast(decoded));
    run.decoded.push(decoded);
    run.count++;
    run.closed = endsRun(decoded) || run.count >= (memory.watch === undefined ? 1 : RUN_LENGTH);
    const bytes = new Uint8Array(run.bytes.length + decoded.length);
    bytes.set(run.bytes);
    for (let i = 0; i < decoded.length; i++)
    {
        bytes[run.bytes.length + i] = memory.read(at + i, 1);
    }
    run.bytes = bytes;
    return true;
}

/**
 * @param {import('./ir.js').EvalState} state
 * @param {{ met: Map<number, Run>, before: Map<number, Run> }} cache  the state's
 * @returns {Run}
 */
function runAt(state, cache){
    const { memory, eip } = state;
    // A fetch fault is raised at the instruction being fetched.
    state.faultEip = eip;
    let hit = cache.met.get(eip);
    if (hit === undefined)
    {
        hit = cache.before.get(eip);
        if (hit !== undefined)
        {
            cache.met.set(eip, hit);
        }
    }
    if (hit !== undefined)
    {
        try
        {
            if (memory.same !== undefined
                ? memory.same(eip, hit.bytes) : sameBytes(memory, eip, hit.bytes))
            {
                return hit;
            }
        }
        catch (e){
            // Some of the run's bytes cannot be fetched now (a page it spans
            // was freed or protected): decoded afresh, its leading
            // instructions run and the fetch faults at the one that reaches
            // the page, as the processor's own fetch would.
            if (!(e instanceof Fault))
            {
                throw e;
            }
        }
    }
    /** @type {Run} */
    const run = {
        start: eip, bytes: NO_BYTES, count: 0, closed: false, starts: [], nexts: [], steps: [],
        decoded: [], refused: null,
    };
    extendRun(state, run);
    if (run.refused === null)
    {
        if (cache.met.size >= RUNS_CAP)
        {
            forgetRuns(state);
        }
        cache.met.set(eip, run);
    }
    return run;
}

/**
 * Runs instructions from `state.eip` until the budget is spent or the machine
 * halts, answering how many were retired.
 *
 * The host tier hands a whole slice's budget to one call. Two hooks make that
 * possible without giving up the boundary the translator needs: `shouldStop`
 * is asked before each run of instructions (`Run`) and ends the call there
 * (the host stops when the next address has an entry, or when a trap has been
 * recorded and only the host can answer it), and `onStep` is told each run's
 * start before it runs, with whether it was reached by a jump rather than by
 * falling through from the instruction before (the host counts hotness at
 * those starts only). A jump's target always starts a run, so every start a
 * jump reaches is told. `entered` says the first instruction is itself such a
 * start -- a jump's target the call begins at -- rather than a place an
 * earlier call stopped midway through a block. Both hooks are optional, so
 * the tight loop the corpus and tests use is unchanged. `force` runs the
 * first instruction whatever `shouldStop` answers, alone: the host's progress
 * guarantee, for a turn that would otherwise retire nothing. `asked` says the
 * caller has just put `shouldStop`'s question to the first start itself -- the
 * host looks for an entry there before it calls -- so the first run goes
 * ahead without it.
 *
 * @param {import('./ir.js').EvalState} state
 * @param {number} [maxInstructions]
 * @param {{ shouldStop?: () => boolean, onStep?: (eip: number, jumped: boolean) => void,
 *     force?: boolean, entered?: boolean, asked?: boolean, jumped?: boolean }} [options]
 *     jumped: set on return, whether the address the call stopped at was reached by a
 *     jump -- a start a caller going on from there counts as `onStep` would have
 * @returns {number}
 */
export function interpret(state, maxInstructions = 1, options = {}){
    const { shouldStop, onStep, force, entered, asked } = options;
    const before = state.retired;
    state.until = before + maxInstructions;
    const { memory } = state;
    // A growing memory may have grown since the last run (`fit`).
    /** @type {any} */ (memory).fit?.();
    // Where falling through from the last instruction lands.
    let fallthrough = entered === true ? -1 : state.eip;
    let first = force === true;
    let unasked = first || asked === true;
    let cache = runsBy.get(state);
    if (cache === undefined)
    {
        cache = { met: new Map(), before: new Map() };
        runsBy.set(state, cache);
    }
    /** @type {import('./decode/decoder.js').Instruction | null} */
    let running = null;
    try
    {
        while (state.retired < state.until && !state.halted)
        {
            if (!unasked && shouldStop !== undefined && shouldStop())
            {
                break;
            }
            unasked = false;
            running = null;
            const run = runAt(state, cache);
            if (run.refused !== null)
            {
                // An encoding that is no instruction is the program's #UD, which
                // its own handler may answer; one this engine does not know is
                // the engine's gap.
                if (run.refused.invalid)
                {
                    throw new Fault(6, run.refused.eip);
                }
                throw new Unsupported(run.refused.opcode, run.refused.eip);
            }
            onStep?.(run.start, run.start !== fallthrough);
            const alone = first;
            first = false;
            // A store into the run's own bytes ends it after the instruction
            // that made it, so what follows is decoded again as written.
            memory.watch?.(run.start, run.start + run.bytes.length);
            const { starts, nexts, steps } = run;
            for (let i = 0; state.retired < state.until; i++)
            {
                if (i === run.count)
                {
                    running = null;
                    if (alone || run.closed || !extendRun(state, run))
                    {
                        break;
                    }
                    memory.watch?.(run.start, run.start + run.bytes.length);
                }
                const next = nexts[i];
                const step = steps[i];
                running = run.decoded[i];
                // The instruction's own address, for a page fault raised from
                // inside the step after eip has moved to the next instruction.
                state.faultEip = starts[i];
                fallthrough = next;
                if (step !== null)
                {
                    // A compiled step finds eip and the count already moved, as
                    // `evaluate` moves them before its work.
                    state.eip = next;
                    state.retired++;
                    step(state);
                }
                else
                {
                    evaluate(run.decoded[i], state);
                }
                if (state.eip !== next || memory.hit === true)
                {
                    break;
                }
            }
        }
    }
    catch (e){
        // The no-tier answer carries the address of the instruction the
        // model could not run, not the one the run started at: the host
        // names what it actually met.
        if (e instanceof Unsupported && e.eip === undefined)
        {
            e.eip = state.faultEip;
        }
        // Of its own access, not of its fetch.
        throw running === null ? e : asChange(e, running);
    }
    finally
    {
        memory.watch?.(0, 0);
        options.jumped = state.eip !== fallthrough;
    }
    return state.retired - before;
}

/**
 * The memory a `BlockState` runs over: cork's own RAM, tested against the
 * page flags and the code ranges in its tables. A class, so every machine's
 * memory has one shape and one set of methods: a literal of closures made
 * per machine gave each machine's its own functions, and the interpreter's
 * call sites, shared by every machine in a process, saw one more with each.
 */
/**
 * The whole elements on an address's page from it the way a string
 * instruction goes: going up to the page's end, going down to its start, and
 * none when the element at the address crosses the page's end.
 *
 * @param {number} address @param {number} size @param {boolean} down
 */
function pageRoom(address, size, down){
    const offset = address & 0xfff;
    return !down ? (0x1000 - offset) / size | 0
        : offset > 0x1000 - size ? 0 : (offset / size | 0) + 1;
}

/**
 * The memory a block of `layout` reads through: a memory64's places by its 8-byte entries.
 *
 * @param {WebAssembly.Memory} memory
 * @param {import('../../core/src/layers/cpu/engine.js').StateLayout} layout
 * @param {((address: number, size: number) => void) | null} onCodeWrite
 * @param {{ faultEip: number, frameAway?: ((frame: number) => boolean) | null,
 *     pageHeld?: ((address: number) => boolean) | null }} owner
 * @returns {BlockMemory}
 */
export const blockMemoryOf = (memory, layout, onCodeWrite, owner)=>(layout.entryBytes === 8
    ? new WideBlockMemory(memory, layout, onCodeWrite, owner)
    : new BlockMemory(memory, layout, onCodeWrite, owner));

export class BlockMemory {
    /**
     * @param {WebAssembly.Memory} memory
     * @param {import('../../core/src/layers/cpu/engine.js').StateLayout} layout
     * @param {((address: number, size: number) => void) | null} onCodeWrite
     * @param {{ faultEip: number, frameAway?: ((frame: number) => boolean) | null,
     *     pageHeld?: ((address: number) => boolean) | null }} owner
     *     the state whose instruction a fault names, and who faults a frame in
     */
    constructor(memory, layout, onCodeWrite, owner){
        this.memory = memory;
        this.layout = layout;
        this.ramBase = layout.ramBase;
        // A growing layout's wrap word (`ramFloor`), -1 for the constant wrap.
        this.wrapAt = layout.wrap ?? -1;
        // The views, empty until `fit` takes them over the memory.
        this.view = new DataView(new ArrayBuffer(0));
        /** Whether the memory grows with the frames given: its tables inside its RAM. */
        this.growsWithFrames = layout.place !== undefined || (layout.ramFloor === undefined
            && layout.tables < layout.ramBase + layout.ramSize);
        this.ramBytes = new Uint8Array(0);
        /** Where `ramBytes` ends, for a memory that grows with the frames; else past any place. */
        this.seenEnd = 0;
        this.pageFlags = new Uint8Array(0);
        this.frames = new Uint32Array(0);
        /**
         * A memory64's 8-byte entries (`entryBytes`), each read whole (Cellar's frame-table),
         * its delta of the whole address: the block's place in its space (`blockBase`, a 4
         * GiB block of a space past 4 GiB) added to an address of the block.
         */
        this.wideFrames = layout.entryBytes === 8 ? new BigInt64Array(0) : null;
        this.blockBase = /** @type {{ blockBase?: number }} */ (layout).blockBase ?? 0;
        this.bytes8 = new Uint8Array(0);
        this.words16 = new Uint16Array(0);
        this.words32 = new Uint32Array(0);
        this.words64 = new BigUint64Array(0);
        this.fittedMask = 0;
        this.fit();
        this.codeRanges = codeRangesAt(layout);
        this.onCodeWrite = onCodeWrite;
        this.owner = owner;
        // The bytes of the run being interpreted (`watch`): a store into them
        // sets `hit`, and the run ends after the instruction that made it.
        this.watchStart = 0;
        this.watchEnd = 0;
        this.hit = false;
        // Ranges past RAM a read finds where an untested translated read does
        // (`readThrough`), [from, to) each.
        /** @type {[number, number][]} */
        this.readThrough = [];
        this.ramSize = layout.ramSize;
        // The locked instructions as one indivisible access each (`lockedStep`),
        // as the atomic variant's translated code makes them.
        this.atomic = false;
        // The process's lock word (`layout.lockWord`), -1 on one processor.
        this.lockAt = /** @type {{ lockWord?: number }} */ (layout).lockWord ?? -1;
    }

    /**
     * `body` made holding the process's lock word, spun for, as the atomic
     * variant's translated code holds it (`emit/locked.js` `lockHeld`): a locked
     * access no host atomic spans, indivisible against every other such access.
     *
     * @template T @param {() => T} body @returns {T}
     */
    held(body){
        if (!this.atomic || this.lockAt < 0)
        {
            return body();
        }
        const at = this.lockAt >>> 2;
        while (Atomics.compareExchange(this.words32, at, 0, 1) !== 0)
        {
            // Another executor's few instructions.
        }
        try
        {
            return body();
        }
        finally
        {
            Atomics.store(this.words32, at, 0);
        }
    }

    /**
     * The views over the memory as it is now: taken at the start and again
     * once a growing memory (`ramFloor`) has grown, whose old buffer stays
     * whole but ends where the memory ended then. The RAM's view holds what of
     * the RAM the memory holds; a page past it is closed in the page flags, so
     * nothing reads there through it.
     */
    fit(){
        // Asked of the views and the wrap word rather than of `memory.buffer`,
        // whose getter is a crossing into the engine: a memory that grew says
        // so in its word, and an unshared one detaches the old buffer.
        // A memory whose tables lie inside its RAM (`stateAt`) grows with the frames
        // given and has no wrap word: its length says.
        if (this.bytes8.byteLength !== 0
            && (this.wrapAt >= 0 ? this.view.getUint32(this.wrapAt, true) === this.fittedMask
                : !this.growsWithFrames
                    || this.memory.buffer.byteLength === this.bytes8.byteLength))
        {
            return;
        }
        const buffer = this.memory.buffer;
        const layout = this.layout;
        this.view = new DataView(buffer);
        // The decoder reads code a byte at a time, so the byte path skips the
        // DataView call and its bounds check; wider accesses keep the DataView.
        this.ramBytes = new Uint8Array(buffer, layout.ramBase,
            // A space's frames lie anywhere in its memory (`place`): all of it.
            Math.min(layout.place !== undefined ? Infinity : layout.ramSize,
                buffer.byteLength - layout.ramBase));
        this.seenEnd = this.growsWithFrames ? this.ramBytes.byteLength : Infinity;
        // The page flags as bytes: every access tests one or two, and a typed
        // array is cheaper than a DataView call.
        this.pageFlags = new Uint8Array(buffer, pageFlagsAt(layout), Tables.PAGE_FLAGS_SIZE);
        // The frame table every access goes through (`place`).
        if (this.wideFrames === null)
        {
            this.frames = new Uint32Array(buffer, mmuAt(layout), Tables.MMU_SIZE / 4);
        }
        else
        {
            this.wideFrames = new BigInt64Array(buffer, mmuAt(layout), Tables.MMU_SIZE / 4);
        }
        this.bytes8 = new Uint8Array(buffer);
        this.words16 = new Uint16Array(buffer, 0, Math.floor(buffer.byteLength / 2));
        this.words32 = new Uint32Array(buffer, 0, Math.floor(buffer.byteLength / 4));
        this.words64 = new BigUint64Array(buffer, 0, Math.floor(buffer.byteLength / 8));
        this.fittedMask = this.wrapAt < 0 ? 0 : this.view.getUint32(this.wrapAt, true);
    }

    /**
     * Where an untested translated read finds `address` (`wrappedAddress`): by
     * the growing layout's mask as it is now, or the RAM's own size.
     *
     * @param {number} address
     */
    wrapped(address){
        return this.wrapAt >= 0 ? (address & this.view.getUint32(this.wrapAt, true)) >>> 0
            : wrappedAddress(address, this.ramSize);
    }

    /**
     * Where `address` lies in the RAM: its frame's delta added (`roadmap/mmu.md`).
     * An access within one page lies within one frame. `write`: what a frame that cannot be
     * brought back faults as.
     *
     * @param {number} address @param {boolean} [write]
     */
    place(address, write = false){
        const frame = address >>> Tables.MMU_SHIFT;
        let entry = this.frames[frame];
        while ((entry & (FRAME_OUT | FRAME_TRIMMED)) !== 0)
        {
            this.faultFrameIn(address, write);
            entry = this.frames[frame];
        }
        const at = (address + deltaOf(entry)) >>> 0;
        return at < this.seenEnd ? at : this.seen(at);
    }

    /**
     * A place past the views: another thread gave the frame since they were made, in memory it
     * grew, which this thread may not have been told of (`reaches`). A byte read there would be
     * no number and one written lost.
     *
     * @param {number} at
     */
    seen(at){
        if (reaches(this.memory, this.ramBase + at + 1))
        {
            this.fit();
        }
        return at;
    }

    /**
     * `place` through a memory64's 8-byte entry, read whole: the block's address and its
     * delta, of the whole address. A memory64's block takes it as its `place`
     * (`blockMemoryOf`), so a memory32's place takes no test for it.
     *
     * @param {number} address @param {boolean} [write]
     */
    widePlace(address, write = false){
        const frames = /** @type {BigInt64Array} */ (this.wideFrames);
        let entry = Atomics.load(frames, address >>> Tables.MMU_SHIFT);
        while ((Number(entry & 0xffffn) & (FRAME_OUT | FRAME_TRIMMED)) !== 0)
        {
            this.faultFrameIn(address, write);
            entry = Atomics.load(/** @type {BigInt64Array} */ (this.wideFrames),
                address >>> Tables.MMU_SHIFT);
        }
        const at = this.blockBase + address + Number(entry - (entry & 0xffffn));
        return at < this.seenEnd ? at : this.seen(at);
    }

    /**
     * `place` of the first of two runs, the second placed too: bringing the second's frame
     * in may put the first's out, so the first is asked for until it stays.
     *
     * @param {number} first @param {number} second @param {boolean} [write]  the first is
     */
    placeBoth(first, second, write = false){
        for (;;)
        {
            const at = this.place(first, write);
            this.place(second);
            if (this.place(first, write) === at)
            {
                return at;
            }
        }
    }

    /**
     * Ask the host to bring the frame back. Another thread can evict it again
     * before we load its entry, so the caller checks each new delta.
     *
     * @param {number} address @param {boolean} write
     */
    faultFrameIn(address, write){
        if (this.owner.frameAway?.(address >>> Tables.MMU_SHIFT) !== true)
        {
            throw Object.assign(new Fault(13, this.owner.faultEip), { address, write });
        }
        // Faulted in, the frame may lie past where this thread's views end.
        this.fit();
    }

    /**
     * Whether `size` bytes at `address` run past its frame's end, where the next
     * frame may lie anywhere: such an access goes a byte at a time.
     *
     * @param {number} address @param {number} size
     */
    crossesFrame(address, size){
        return (address & 0xffff) > 0x10000 - size;
    }

    /**
     * A locked access's read, as one load: of its own width on an address that
     * is a multiple of it, of the aligned qword holding it otherwise, and plain
     * across two qwords (its swap holds the lock word), as the atomic variant's
     * code does it. A locked access
     * writes, so a page a store may not reach faults it here.
     *
     * @param {number} address @param {number} size
     */
    loadLocked(address, size){
        this.reach(address, size, true);
        const at = this.ramBase + this.place(address, true);
        if ((at & (size - 1)) === 0)
        {
            return size === 1 ? Atomics.load(this.bytes8, at)
                : size === 2 ? Atomics.load(this.words16, at >>> 1)
                    : Atomics.load(this.words32, at >>> 2);
        }
        if ((at & 7) + size <= 8)
        {
            const qword = Atomics.load(this.words64, at >>> 3);
            return Number(qword >> BigInt((at & 7) * 8) & BigInt(size === 2 ? 0xffff : 0xffffffff));
        }
        return this.read(address, size);
    }

    /**
     * A locked access's write: `value` in place of `expected`, as one
     * compare-and-swap of the same width as `loadLocked`'s load; whether
     * memory still held `expected`. What a store notes -- the run's own bytes,
     * translated code -- is noted as for `write`.
     *
     * @param {number} address @param {number} size @param {number} expected @param {number} value
     */
    exchangeLocked(address, size, expected, value){
        const at = this.ramBase + this.place(address, true);
        const mask = size === 1 ? 0xff : size === 2 ? 0xffff : 0xffffffff;
        const old = (expected & mask) >>> 0;
        const next = (value & mask) >>> 0;
        let swapped;
        if ((at & (size - 1)) === 0)
        {
            swapped = (size === 1 ? Atomics.compareExchange(this.bytes8, at, old, next)
                : size === 2 ? Atomics.compareExchange(this.words16, at >>> 1, old, next)
                    : Atomics.compareExchange(this.words32, at >>> 2, old, next)) === old;
        }
        else if ((at & 7) + size <= 8)
        {
            const shift = BigInt((at & 7) * 8);
            const bits = BigInt(mask) << shift;
            const qword = Atomics.load(this.words64, at >>> 3);
            swapped = (qword & bits) >> shift === BigInt(old)
                && Atomics.compareExchange(this.words64, at >>> 3, qword,
                    qword & ~bits | BigInt(next) << shift) === qword;
        }
        else
        {
            // Across two qwords: a split lock, which no wasm atomic spans either.
            return this.held(()=>{
                if (this.read(address, size) !== old)
                {
                    return false;
                }
                this.write(address, size, next);
                return true;
            });
        }
        if (swapped)
        {
            this.noteStore(address, size);
        }
        return swapped;
    }

    /**
     * A locked quadword's read, as `loadLocked` reads the narrower ones: one
     * load where it is aligned, plain where not.
     *
     * @param {number} address @returns {bigint}
     */
    loadQword(address){
        this.reach(address, 8, true);
        if (this.crossesFrame(address, 8))
        {
            return BigInt(this.read(address, 4)) | BigInt(this.read(address + 4, 4)) << 32n;
        }
        const at = this.ramBase + this.place(address, true);
        return (at & 7) === 0 ? BigInt.asUintN(64, Atomics.load(this.words64, at >>> 3))
            : this.view.getBigUint64(at, true);
    }

    /**
     * `cmpxchg8b`'s qword: one compare-and-swap where it is aligned, a plain
     * read and write holding the lock word where not. Answers what memory held.
     *
     * @param {number} address @param {bigint} expected @param {bigint} value
     */
    exchangeQword(address, expected, value){
        this.reach(address, 8, true);
        const at = this.ramBase + this.place(address, true);
        let held;
        if ((at & 7) === 0)
        {
            held = Atomics.compareExchange(this.words64, at >>> 3, expected, value);
        }
        else
        {
            held = this.held(()=>{
                const now = this.loadQword(address);
                if (now === expected)
                {
                    this.poke(address, 4, Number(value & 0xffffffffn));
                    this.poke((address + 4) >>> 0, 4, Number(value >> 32n));
                }
                return now;
            });
        }
        if (held === expected)
        {
            this.noteStore(address, 8);
        }
        return held;
    }

    /**
     * What a store a locked access made notes: the run's own bytes, translated code.
     * @param {number} address @param {number} size
     */
    noteStore(address, size){
        if (address < this.watchEnd && address + size > this.watchStart)
        {
            this.hit = true;
        }
        this.markWritten(address, size);
        if (this.onCodeWrite !== null
            && (this.codeHit(address) || (size > 1 && this.codeHit(address + size - 1))))
        {
            this.onCodeWrite(address, size);
        }
    }

    /**
     * A store's mark on the watched pages it reaches, as translated code's
     * `codeHit` makes it.
     *
     * @param {number} address @param {number} size
     */
    markWritten(address, size){
        const { pageFlags } = this;
        if ((pageFlags[address >>> 12] & PageFlag.WATCH) !== 0)
        {
            markWritten(pageFlags, address >>> 12);
        }
        const last = (address + size - 1) >>> 12;
        if (last !== address >>> 12 && (pageFlags[last] & PageFlag.WATCH) !== 0)
        {
            markWritten(pageFlags, last);
        }
    }

    /** @param {number} address @param {number} size */
    probeStore(address, size){
        this.reach(address, size, true);
        this.place(address, true);
        if (this.crossesFrame(address, size))
        {
            this.place((address + size - 1) & ~0xffff, true);
        }
    }

    /**
     * The bytes open to the access, or its fault. A page the host holds for another thread's
     * read is the program's still: the host opens it here, for a program that writes into one
     * at every draw would throw and be run again at each.
     *
     * @param {number} address @param {number} size @param {boolean} write
     */
    reach(address, size, write){
        while (this.inaccessible(address, size))
        {
            if (this.owner.pageHeld?.(this.closedFrom(address, size)) !== true)
            {
                throw this.fault(address, size, write);
            }
        }
    }

    /** @param {number} address @param {number} size */
    inaccessible(address, size){
        const { pageFlags } = this;
        if ((pageFlags[address >>> 12] & PageFlag.INACCESSIBLE) !== 0)
        {
            return true;
        }
        return size > 1 && (pageFlags[(address + size - 1) >>> 12] & PageFlag.INACCESSIBLE) !== 0;
    }

    /**
     * Whether the byte lies in translated code: its page flagged and its
     * granule within the page's code range, as the emitter's `codeHit` does.
     *
     * @param {number} address
     */
    codeHit(address){
        if ((this.pageFlags[address >>> 12] & PageFlag.HAS_CODE) === 0)
        {
            return false;
        }
        const range = this.codeRanges + (address >>> 12) * 2;
        const granule = (address >>> Tables.CODE_GRANULE_SHIFT)
            & (0xfff >>> Tables.CODE_GRANULE_SHIFT);
        return granule >= this.view.getUint8(range) && granule < this.view.getUint8(range + 1);
    }

    /**
     * The first byte an access could not reach: what a host reports as a page fault's address,
     * and what a program's handler reads to commit the page and go on.
     *
     * @param {number} address @param {number} size
     */
    closedFrom(address, size){
        // Of an access within one page its own address, though the page is open by now.
        const last = (address + size - 1) >>> 0;
        return (address >>> 12 === last >>> 12
            || (this.pageFlags[address >>> 12] & PageFlag.INACCESSIBLE) !== 0
            ? address : last & ~0xfff) >>> 0;
    }

    /**
     * The fault of an access to a page the program cannot reach: #GP here, as translated code
     * raises it, carrying where it could not reach and whether it wrote.
     *
     * @param {number} address @param {number} size @param {boolean} write
     */
    fault(address, size, write){
        return Object.assign(new Fault(13, this.owner.faultEip),
            { address: this.closedFrom(address, size), write });
    }

    /**
     * An access within one page tests that page's flag once; one that crosses
     * a page tests both, as `inaccessible` does.
     *
     * @param {number} address @param {number} size @returns {number}
     */
    read(address, size){
        if ((address & 0xfff) <= 0x1000 - size
            ? (this.pageFlags[address >>> 12] & PageFlag.INACCESSIBLE) !== 0
            : this.inaccessible(address, size))
        {
            return this.readClosed(address, size);
        }
        if (this.crossesFrame(address, size))
        {
            let value = 0;
            for (let i = size - 1; i >= 0; i--)
            {
                const at = this.place((address + i) >>> 0);
                value = value * 256 + this.ramBytes[at];
            }
            return value;
        }
        const at = this.place(address);
        return size === 1 ? this.ramBytes[at]
            : size === 2 ? this.view.getUint16(this.ramBase + at, true)
                : this.view.getUint32(this.ramBase + at, true);
    }

    /** Whether the byte lies in a `readThrough` range. @param {number} at */
    readsThrough(at){
        for (let k = 0; k < this.readThrough.length; k++)
        {
            if (at >= this.readThrough[k][0] && at < this.readThrough[k][1])
            {
                return true;
            }
        }
        return false;
    }

    /**
     * A read that reaches a closed page: the RAM an untested translated read
     * finds for its bytes in a `readThrough` range, and what the rest hold
     * where it runs on to an open page; the fault if any byte it reads lies in
     * another closed page.
     *
     * @param {number} address @param {number} size @returns {number}
     */
    readClosed(address, size){
        let value = 0;
        for (let i = size - 1; i >= 0; i--)
        {
            const at = (address + i) >>> 0;
            let byte;
            if ((this.pageFlags[at >>> 12] & PageFlag.INACCESSIBLE) === 0)
            {
                const place = this.place(at);
                byte = this.ramBytes[place];
            }
            else if (this.readsThrough(at))
            {
                const place = this.place(this.wrapped(at));
                byte = this.ramBytes[place];
            }
            else
            {
                this.reach(address, size, false);
                return this.read(address, size);
            }
            value = value * 256 + byte;
        }
        return value;
    }

    /** @param {number} address @param {number} size @param {number} value */
    write(address, size, value){
        const plain = (address & 0xfff) <= 0x1000 - size
            && (this.pageFlags[address >>> 12] & (PageFlag.INACCESSIBLE | STORE_FLAGS)) === 0;
        // A store within one page of plain memory -- neither inaccessible nor
        // holding translated code nor watched -- has nothing to test after its flag.
        if (!plain)
        {
            this.reach(address, size, true);
            this.markWritten(address, size);
        }
        this.poke(address, size, value);
        if (address < this.watchEnd && address + size > this.watchStart)
        {
            this.hit = true;
        }
        if (!plain && this.onCodeWrite !== null
            && (this.codeHit(address) || (size > 1 && this.codeHit(address + size - 1))))
        {
            this.onCodeWrite(address, size);
        }
    }

    /**
     * `size` bytes of `value` stored where they lie, nothing tested or noted: a
     * byte at a time where they cross a frame's end.
     *
     * @param {number} address @param {number} size @param {number} value
     */
    poke(address, size, value){
        // The place first: a frame faulted in on the way may lie past the views it
        // made again (`fit`), so the views are read after it.
        if (this.crossesFrame(address, size))
        {
            for (let i = 0; i < size; i++)
            {
                const at = this.place((address + i) >>> 0, true);
                this.ramBytes[at] = value >>> (8 * i) & 0xff;
            }
            return;
        }
        const at = this.place(address, true);
        if (size === 1)
        {
            this.ramBytes[at] = value;
        }
        else if (size === 2)
        {
            this.view.setUint16(this.ramBase + at, value, true);
        }
        else
        {
            this.view.setUint32(this.ramBase + at, value, true);
        }
    }

    /**
     * `Memory.repeat`, as translated code moves a `rep movs` or `rep stos` in
     * bulk (`bulkString` in `emit/integer.js`): every element that lies wholly
     * on the pointers' current pages the way DF goes at once, when the
     * destination's page is neither inaccessible nor holding translated code,
     * the source's can be read, and a copy's destination does not lie just
     * ahead of its source the way the copy goes, where the processor reads
     * what it has just written and a memmove does not: in memory, as one frame
     * may lie at two addresses.
     *
     * @param {boolean} copy @param {number} to @param {number} from
     * @param {number} size @param {number} count @param {number} value
     * @param {boolean} down
     */
    repeat(copy, to, from, size, count, value, down){
        const { pageFlags } = this;
        let n = Math.min(count, pageRoom(to, size, down));
        if (copy)
        {
            n = Math.min(n, pageRoom(from, size, down));
        }
        const bytes = n * size;
        if (n === 0
            || (pageFlags[to >>> 12] & (PageFlag.INACCESSIBLE | STORE_FLAGS)) !== 0)
        {
            return 0;
        }
        // The run's lowest bytes: going down, the pointers less the bytes
        // before their own elements. Each run lies in one page, so in one frame.
        const low = down ? to + size - bytes : to;
        if (copy)
        {
            if ((pageFlags[from >>> 12] & PageFlag.INACCESSIBLE) !== 0)
            {
                return 0;
            }
            const lowest = down ? from + size - bytes : from;
            const lowAt = this.placeBoth(low, lowest, true);
            const source = this.place(lowest);
            const lead = down ? source - lowAt : lowAt - source;
            if (lead > 0 && lead < bytes)
            {
                return 0;
            }
            // The views read after the places, which may have made them again (`fit`).
            this.ramBytes.copyWithin(lowAt, source, source + bytes);
        }
        else
        {
            const lowAt = this.place(low, true);
            const word = value >>> 0;
            const byte = word & 0xff;
            if (word === (size === 4 ? byte * 0x01010101 : size === 2 ? byte * 0x0101 : byte))
            {
                this.ramBytes.fill(byte, lowAt, lowAt + bytes);
            }
            else
            {
                for (let at = lowAt; at < lowAt + bytes; at += size)
                {
                    if (size === 2)
                    {
                        this.view.setUint16(this.ramBase + at, word, true);
                    }
                    else
                    {
                        this.view.setUint32(this.ramBase + at, word, true);
                    }
                }
            }
        }
        if (low < this.watchEnd && low + bytes > this.watchStart)
        {
            this.hit = true;
        }
        return n;
    }

    /**
     * `Memory.pass`, as translated code passes over a `repe`/`repne` `cmps`
     * or `scas` (`bulkScan` in `emit/integer.js`): how many elements from the
     * first do not stop it, among those that lie wholly on the pointers'
     * current pages the way DF goes, all but the last, when those pages can be
     * read. Each is compared as the instruction compares it: the source's
     * element (a `scas`'s value) against the destination's.
     *
     * @param {boolean} compare @param {number} to @param {number} from
     * @param {number} size @param {number} count @param {number} value
     * @param {boolean} down @param {boolean} stopOnEqual
     */
    pass(compare, to, from, size, count, value, down, stopOnEqual){
        const { pageFlags, ramBase } = this;
        let n = Math.min(count, pageRoom(to, size, down));
        if (compare)
        {
            n = Math.min(n, pageRoom(from, size, down));
        }
        if (n < 2 || (pageFlags[to >>> 12] & PageFlag.INACCESSIBLE) !== 0
            || compare && (pageFlags[from >>> 12] & PageFlag.INACCESSIBLE) !== 0)
        {
            return 0;
        }
        const step = down ? -size : size;
        // Each pointer's elements lie in its one page, so in one frame.
        const toAt = compare ? this.placeBoth(to, from) : this.place(to);
        const apart = compare ? this.place(from) - toAt : 0;
        // The views after the places, which may have made them again (`fit`).
        const { ramBytes, view } = this;
        const wanted = size === 4 ? value >>> 0 : value & (size === 2 ? 0xffff : 0xff);
        let k = 0;
        for (let address = toAt; k < n - 1; k++, address += step)
        {
            const mine = size === 1 ? ramBytes[address]
                : size === 2 ? view.getUint16(ramBase + address, true)
                    : view.getUint32(ramBase + address, true);
            const other = !compare ? wanted
                : size === 1 ? ramBytes[address + apart]
                    : size === 2 ? view.getUint16(ramBase + address + apart, true)
                        : view.getUint32(ramBase + address + apart, true);
            if ((mine === other) === stopOnEqual)
            {
                break;
            }
        }
        return k;
    }

    /**
     * The decode cache's check: whether RAM still holds `bytes` at `address`,
     * compared in place when they lie in one accessible page, read one by one
     * (faulting as a fetch would) when not.
     *
     * @param {number} address @param {Uint8Array} bytes
     */
    same(address, bytes){
        const n = bytes.length;
        if ((address & 0xfff) > 0x1000 - n
            || (this.pageFlags[address >>> 12] & PageFlag.INACCESSIBLE) !== 0)
        {
            return sameBytes(this, address, bytes);
        }
        const at = this.place(address);
        const { ramBytes } = this;
        for (let i = 0; i < n; i++)
        {
            if (ramBytes[at + i] !== bytes[i])
            {
                return false;
            }
        }
        return true;
    }

    /** @param {number} start @param {number} end */
    watch(start, end){
        this.watchStart = start;
        this.watchEnd = end;
        this.hit = false;
    }
}

/** A memory64's block: its places by 8-byte entries (`widePlace`). */
class WideBlockMemory extends BlockMemory {
    /** @param {number} address @param {boolean} [write] */
    place(address, write){
        return this.widePlace(address, write);
    }
}

/**
 * An `EvalState` over cork's own state block (`blockState`). A class, so the
 * states of every machine in a process share one prototype and one layout of
 * fields: made as `Object.create` of a literal of accessors per machine, each
 * machine's state had a prototype of its own, and the interpreter's steps --
 * one set of functions for every machine -- read `state.eip` and the rest
 * through as many shapes as there had been machines, polymorphic from the
 * second and megamorphic from the fifth. The fields a step touches are the
 * instance's own; the rest are accessors on the prototype, since one object
 * holding both was too many accessors for V8's fast properties, and every
 * `state.retired++` and `state.eip =` was a dictionary lookup and an
 * uninlined call.
 */
class BlockState {
    /**
     * @param {WebAssembly.Memory} memory
     * @param {import('../../core/src/layers/cpu/engine.js').StateLayout} layout
     * @param {((address: number, size: number) => void) | null} onCodeWrite
     * @param {(() => number) | undefined} rdtsc
     * @param {import('./ir.js').EvalState['ports']} ports
     */
    constructor(memory, layout, onCodeWrite, rdtsc, ports){
        const view = new DataView(memory.buffer);
        this.wasmMemory = memory;
        this.reg = new Uint32Array(memory.buffer, layout.regs, 8);
        // eip and the flags word are the state's own between `syncIn` and
        // `syncOut`: every step writes eip and most read and write the flags,
        // and a field is cheaper than an accessor over the block.
        this.eip = view.getUint32(layout.eip, true);
        this.eflags = view.getUint32(layout.eflags, true);
        this.memory = blockMemoryOf(memory, layout, onCodeWrite, this);
        this.x87Exact = 0;
        this.x87Shadow = new BigInt64Array(8);
        this.halted = false;
        this.retired = 0;
        /** The count of retired at which the run's budget is spent, and the work charged to
         * budgets past what retired (`chargeWork` in `ir.js`), all told. */
        this.until = Infinity;
        this.work = 0;
        /** @type {number[]} */
        this.trapped = [];
        this.stepping = false;
        this.shadow = false;
        this.rdtsc = rdtsc;
        this.ports = ports;
        // The instruction's own address, kept by `interpret` for a fault's EIP.
        this.faultEip = 0;
        /**
         * The host's answer to a frame paged out or trimmed (Cellar's frames): true
         * once it is in, false for the access's fault.
         *
         * @type {((frame: number) => boolean) | null}
         */
        this.frameAway = null;
        /**
         * Asked of a closed page an access reaches: true once a hold of it for another
         * thread's read is over and the access may go on, false for the access's fault.
         *
         * @type {((address: number) => boolean) | null}
         */
        this.pageHeld = null;
        this.view = view;
        this.layout = layout;
        // The x87 registers are one f64 every sixteen bytes in the block, which
        // no typed array can stride; they are copied in and out around a run,
        // as the XMM registers are -- on the run's first use of them, and back
        // only when it used them: most runs of integer code touch neither, and
        // the copy was most of a short run's cost. The words beside them are
        // read and written directly.
        const f80Bytes = new ArrayBuffer(64);
        this.f80Values = new Float64Array(f80Bytes);
        this.f80Words = new BigInt64Array(f80Bytes);
        this.f80Halves = new Uint32Array(f80Bytes);
        this.xmmWords = new Uint32Array(32);
        this.x87In = false;
        this.xmmIn = false;
    }

    loadX87(){
        if (!this.x87In)
        {
            for (let i = 0; i < 8; i++)
            {
                // By their words: a signalling NaN read as a double and stored
                // as one may come back quieted (`regWords` in `ir-x87.js`).
                const at = this.layout.x87 + i * 16;
                this.f80Halves[2 * i] = this.view.getUint32(at, true);
                this.f80Halves[2 * i + 1] = this.view.getUint32(at + 4, true);
            }
            this.x87In = true;
        }
    }

    loadXmm(){
        if (!this.xmmIn)
        {
            for (let word = 0; word < 32; word++)
            {
                this.xmmWords[word] = this.view.getUint32(this.layout.xmm + word * 4, true);
            }
            this.xmmIn = true;
        }
    }

    get f80(){
        this.loadX87();
        return this.f80Values;
    }

    get f80bits(){
        this.loadX87();
        return this.f80Words;
    }

    get f80words(){
        this.loadX87();
        return this.f80Halves;
    }

    get xmm(){
        this.loadXmm();
        return this.xmmWords;
    }

    get top(){
        return this.view.getUint8(this.layout.x87Top) & 7;
    }

    set top(value){
        this.view.setUint8(this.layout.x87Top, value & 7);
    }

    get empty(){
        return this.view.getUint8(this.layout.x87Empty);
    }

    set empty(value){
        this.view.setUint8(this.layout.x87Empty, value & 0xff);
    }

    get status(){
        return this.view.getUint16(this.layout.x87Status, true);
    }

    set status(value){
        this.view.setUint16(this.layout.x87Status, value & 0xffff, true);
    }

    get control(){
        return this.view.getUint16(this.layout.x87Control, true);
    }

    set control(value){
        this.view.setUint16(this.layout.x87Control, value & 0xffff, true);
    }

    get mxcsr(){
        return this.view.getUint32(this.layout.mxcsr, true);
    }

    set mxcsr(value){
        this.view.setUint32(this.layout.mxcsr, value >>> 0, true);
    }

    get fsBase(){
        return this.layout.fsBase >= 0 ? this.view.getUint32(this.layout.fsBase, true) : 0;
    }

    set fsBase(value){
        if (this.layout.fsBase >= 0)
        {
            this.view.setUint32(this.layout.fsBase, value >>> 0, true);
        }
    }

    /** Takes the block's flags word into the state, and its x87 and XMM
     * registers into the arrays on their first use. */
    syncIn(){
        // An unshared memory that grew detached the buffer these views are on.
        if (this.view.buffer.byteLength === 0)
        {
            this.view = new DataView(this.wasmMemory.buffer);
            this.reg = new Uint32Array(this.wasmMemory.buffer, this.layout.regs, 8);
        }
        this.memory.fit();
        this.x87In = false;
        this.xmmIn = false;
        // The quadwords a `fild` left exact, as the block keeps them for every
        // executor (`layout.x87Exact`); translated code takes the marks off
        // the registers it writes. A layout with no place for them keeps none.
        const exactAt = this.layout.x87Exact ?? -1;
        this.x87Exact = exactAt >= 0 ? this.view.getUint8(exactAt) : 0;
        for (let i = 0; i < 8; i++)
        {
            if ((this.x87Exact >>> i & 1) !== 0)
            {
                this.x87Shadow[i] = this.view.getBigInt64(this.layout.x87 + i * 16 + 8, true);
            }
        }
        // The record a region left is folded into the word the steps use.
        this.eflags = eflagsOf(this.view, this.layout);
    }

    /** Writes eip, the flags word and the arrays back into the block. */
    syncOut(){
        const { view, layout } = this;
        view.setUint32(layout.eip, this.eip >>> 0, true);
        view.setUint32(layout.eflags, this.eflags >>> 0, true);
        const exactAt = layout.x87Exact ?? -1;
        if (exactAt >= 0)
        {
            view.setUint8(exactAt, this.x87Exact);
            for (let i = 0; i < 8; i++)
            {
                if ((this.x87Exact >>> i & 1) !== 0)
                {
                    view.setBigInt64(layout.x87 + i * 16 + 8, this.x87Shadow[i], true);
                }
            }
        }
        if (this.x87In)
        {
            for (let i = 0; i < 8; i++)
            {
                view.setUint32(layout.x87 + i * 16, this.f80Halves[2 * i], true);
                view.setUint32(layout.x87 + i * 16 + 4, this.f80Halves[2 * i + 1], true);
            }
        }
        if (this.xmmIn)
        {
            for (let word = 0; word < 32; word++)
            {
                view.setUint32(layout.xmm + word * 4, this.xmmWords[word], true);
            }
        }
        this.x87In = false;
        this.xmmIn = false;
    }
}

BlockState.prototype.storeVector = storeVector;

/**
 * An `EvalState` whose registers, flags, eip and fsBase are cork's own state
 * block's, so a program the interpreter runs leaves the same state the
 * translator would. The memory is cork's own RAM.
 *
 * @param {{ memory: WebAssembly.Memory,
 *     layout: import('../../core/src/layers/cpu/engine.js').StateLayout,
 *     writeTrace?: import('./runtime/write-trace.js').StoreObserver,
 *     onCodeWrite?: (address: number, size: number) => void,
 *     rdtsc?: () => number, ports?: import('./ir.js').EvalState['ports'],
 *     atomic?: boolean, readThrough?: [number, number][] }} what
 *     `onCodeWrite` is called after an interpreted store lands in a page
 *     holding translated code, so the caller can invalidate the region it
 *     translated there, as a translated store's `stale` exit does; `atomic`: the
 *     engine's, every locked instruction one indivisible access (`lockedStep`);
 *     `readThrough`: ranges past RAM a read
 *     finds where an untested translated read does (`wrappedAddress`), stores
 *     there faulting: a page the host keeps at that place in RAM.
 * @returns {import('./ir.js').EvalState & { syncIn: () => void, syncOut: () => void }}
 */
export function blockState(what){
    const { memory, layout, onCodeWrite, rdtsc, ports, atomic = false,
        readThrough = [] } = what;
    const state = new BlockState(memory, layout, onCodeWrite ?? null, rdtsc, ports);
    state.memory.atomic = atomic;
    state.memory.readThrough = readThrough;
    what.writeTrace?.observe(state, state, 'storeVector');
    what.writeTrace?.observe(state.memory, state, 'write');
    what.writeTrace?.swaps(state.memory, state);
    return state;
}

/**
 * Whether the instruction is one a process on several executors runs as one
 * indivisible access: a `lock` prefix on a memory form, or `xchg` with memory.
 *
 * @param {import('./decode/decoder.js').Instruction} instruction
 */
function isLocked(instruction){
    return instruction.memory === true
        && (instruction.prefixes.lock === true || instruction.op === 'xchg');
}

/**
 * The memory a locked instruction's `evaluate` reads and writes through: the
 * first read is the locked access's load, a write to the same bytes the value
 * to swap in; anything else goes to memory as it would.
 */
class LockedAccess {
    /** @param {BlockMemory} memory */
    constructor(memory){
        this.memory = memory;
        this.address = -1;
        this.size = 0;
        this.old = 0;
        this.value = 0;
        this.wrote = false;
    }

    /** As new, over `memory`: one access serves every attempt. @param {BlockMemory} memory */
    reset(memory){
        this.memory = memory;
        this.address = -1;
        this.size = 0;
        this.old = 0;
        this.value = 0;
        this.wrote = false;
    }

    /** @param {number} address @param {number} size */
    read(address, size){
        if (this.address < 0)
        {
            this.address = address;
            this.size = size;
            this.old = this.memory.loadLocked(address, size);
            return this.old;
        }
        return address === this.address && size === this.size ? this.old
            : this.memory.read(address, size);
    }

    /** @param {number} address @param {number} size @param {number} value */
    write(address, size, value){
        if (address === this.address && size === this.size)
        {
            this.value = value;
            this.wrote = true;
            return;
        }
        this.memory.write(address, size, value);
    }
}

/**
 * A locked instruction's step in the atomic variant: `evaluate` over the value
 * memory holds, its result swapped in only if memory still holds it, and the
 * whole instruction again -- registers and flags as they were -- if another
 * executor's store came between. `cmpxchg8b`'s two dwords are one qword swap.
 *
 * @param {import('./decode/decoder.js').Instruction} instruction
 * @returns {(state: import('./ir.js').EvalState) => void}
 */
function lockedStep(instruction){
    if (instruction.op === 'cmpxchg8b')
    {
        return state=>{
            const memory = /** @type {BlockMemory} */ (/** @type {unknown} */ (state.memory));
            const at = operandAddress(state, instruction.operands[0]);
            const expected = BigInt(state.reg[2] >>> 0) << 32n | BigInt(state.reg[0] >>> 0);
            const value = BigInt(state.reg[1] >>> 0) << 32n | BigInt(state.reg[3] >>> 0);
            const held = memory.exchangeQword(at, expected, value);
            if (held === expected)
            {
                state.eflags |= ZF;
            }
            else
            {
                state.reg[0] = Number(held & 0xffffffffn);
                state.reg[2] = Number(held >> 32n);
                state.eflags &= ~ZF;
            }
        };
    }
    // A locked instruction runs millions of times in a program that counts
    // references and takes critical sections: a snapshot and an access made
    // per run were most of what a worker's collector had to clear. One of each
    // serves every run, since an instruction never runs inside itself.
    /** @type {Uint32Array | null} */
    let registers = null;
    const access = new LockedAccess(/** @type {any} */ (null));
    return state=>{
        const memory = /** @type {BlockMemory} */ (/** @type {unknown} */ (state.memory));
        // `interpret` moved eip and the count before the step; `evaluate` moves them itself.
        const eip = state.eip;
        const retired = state.retired;
        if (registers === null || registers.length !== state.reg.length)
        {
            registers = new Uint32Array(state.reg.length);
        }
        registers.set(state.reg);
        const eflags = state.eflags;
        for (;;)
        {
            access.reset(memory);
            state.memory = /** @type {any} */ (access);
            try
            {
                state.eip = instruction.eip;
                state.retired = retired - 1;
                evaluate(instruction, state);
            }
            finally
            {
                state.memory = /** @type {any} */ (memory);
            }
            if (access.address < 0 || memory.exchangeLocked(access.address, access.size,
                access.old, access.wrote ? access.value : access.old))
            {
                state.eip = eip;
                state.retired = retired;
                return;
            }
            state.reg.set(registers);
            state.eflags = eflags;
        }
    };
}
