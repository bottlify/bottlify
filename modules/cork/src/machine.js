/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A machine of the translator's alone: flat 32-bit memory, the registers, and
 * the loop that hands the program between the interpreter and translated
 * regions -- for a caller that wants x86 code run in wasm with no operating
 * system under it. Its RAM is a run of frames in a run's memory, as a process's is.
 *
 * It is the smallest host the runtime has: the interpreter runs cold code and
 * counts the starts jumps reach, a start reached often enough is handed to the
 * translator, and once its region is in, the region runs it. What a program
 * asks of the world -- `int n`, the trap port, a fault -- stops the run and is
 * the caller's to answer, so a host of its own (a system call table, a
 * debugger) is a loop around `run`. The core's cpu layer is the other host,
 * with Win32 behind it; this one carries none of that.
 */

import { createMemory, mapFrame } from '@bottlify/cellar';
import { blockState, interpret } from './interp.js';
import { Fault, Unsupported } from './ir.js';
import { PAGE, Tables, apicWord, frameTableOf, inRun, nullFrameOf, ownLayout, tablesSize }
    from './runtime/layout.js';
import { PageFlag } from './runtime/pages.js';
import { workspaceRun } from './emit/workspace.js';
import { createWriteTrace, writeTraceBytes } from './runtime/write-trace.js';
import { createCorkRuntime } from './runtime/cork-runtime.js';
import { eflagsOf, setEflags } from './emit/flags.js';
import { TRAP_END_TURN } from './emit/exit-vectors.js';
import { placeFrames, readPlaced, writePlaced } from './testing/frames.js';

/** The registers by name, in the state block's order. */
const REGS = ['eax', 'ecx', 'edx', 'ebx', 'esp', 'ebp', 'esi', 'edi'];

/** Jumps to one start before it is handed to the translator. */
const HOT_JUMPS = 50;
/** Instructions the interpreter runs at a time between looks at the translator. */
const INTERPRET_CHUNK = 1 << 16;
/** Instructions a region runs at a time, so a loop that never leaves still yields. */
const REGION_CHUNK = 1 << 24;
/**
 * The program's clock: a millisecond a million instructions retired, about
 * what translated code runs at. The translator times a page's rewrites
 * (`volatileWindowMs`) by it, so which code runs translated follows the program
 * alone -- by the host's clock it followed how busy the machine was, and a
 * program run twice was translated two ways.
 */
const PROGRAM_MS = 1e-6;
/** What a run opened for one machine has past its RAM and its tables: this thread's workspace, a
 * translator's with what a batch under way is lent. Memory no one writes is none of the tab's. */
const TRANSLATING_BYTES = 48 << 20;

/**
 * Why a run ended: the program's `hlt`; an `int n` (eip past it, `vector` n); a
 * processor exception (eip at the instruction, `vector` its number); a write
 * to the trap port (`value` what it wrote); an instruction neither tier has a
 * model for; or the instructions the caller allowed.
 *
 * @typedef {Object} MachineStop
 * @property {'halt' | 'interrupt' | 'fault' | 'trap' | 'unsupported' | 'limit'} reason
 * @property {number} retired     instructions this run retired
 * @property {number} translated  of them, by translated code
 * @property {number} [vector]
 * @property {number} [value]
 * @property {string} [op]        the instruction the model has no case for
 */

/**
 * @param {{ ramSize?: number, config?: import('../../core/src/layers/cpu/engine.js').EngineConfig,
 *     trapPort?: number, features?: import('./wasm/features.js').Features,
 *     now?: () => number, run?: import('@bottlify/cellar').MemoryHandle }} [options]
 *     `ramSize`: guest memory in bytes, a multiple of 64 KiB (default 16 MiB); `config`: the
 *     translator's (`EngineConfig`); `trapPort`: an I/O port whose `out` stops the run as a
 *     `trap` (default none: every `out` is one); `features`: the host the translator makes
 *     code for, another than this one (an arm64 one's, `armHost`), this one's by default;
 *     `now`: the clock in milliseconds the translator times a page's rewrites by, the
 *     program's own by default (`PROGRAM_MS`); `run`: the memory the RAM, the tables and the
 *     translators' work lie in (Cellar's `createMemory`): by default this thread's
 *     (`placeWorkspaceIn`), or one
 *     opened for the machine where it has none
 */
export async function createMachine({ ramSize = 16 << 20, config = {}, trapPort, features,
    now = undefined, run: given = undefined } = {})
{
    const options = { ramSize, ramBase: 0,
        ...(config.hashSlots === undefined ? {} : { hashSlots: config.hashSlots }) };
    const past = tablesSize(ownLayout(options))
        + (config.blockProfile === true ? Tables.BLOCK_PROFILE_SIZE : 0);
    const traceSize = config.watchWrites === undefined ? 0
        : writeTraceBytes(config.watchWrites, 2 ** 32);
    // The state page, then the tables and what lies past them.
    const ownBytes = PAGE + Math.ceil((past + traceSize) / PAGE) * PAGE;
    const lent = given
        ?? /** @type {import('@bottlify/cellar').MemoryHandle | null} */ (workspaceRun());
    const held = lent ?? await createMemory({ memory: {
        hot: ramSize + ownBytes + TRANSLATING_BYTES } });
    const { memory } = held;
    const stateAt = held.place(ownBytes, { name: 'tables' });
    const ramAt = held.place(ramSize, { name: 'ram' });
    if (lent !== null)
    {
        // Another may have had them.
        new Uint8Array(memory.buffer, stateAt, ownBytes).fill(0);
        new Uint8Array(memory.buffer, ramAt, ramSize).fill(0);
    }
    const layout = inRun(ownLayout({ ...options, stateAt }), { at: ramAt, bytes: ramSize });
    const view = ()=>new DataView(memory.buffer);
    const bytes = ()=>new Uint8Array(memory.buffer);
    // Where each guest address lies, as the frame table says (`testing/frames.js`).
    const place = placeFrames(memory, layout);
    // The RAM's frames each at its own place in the run, and the rest of the space no one's.
    const frames = frameTableOf(memory, layout);
    for (let at = 0; at < ramSize; at += PAGE)
    {
        mapFrame(frames, nullFrameOf(layout), at / PAGE, ramAt + at);
    }
    // A processor as it comes out of reset: every x87 register empty, the
    // default control words.
    view().setUint8(layout.x87Empty, 0xff);
    view().setUint16(layout.x87Control, 0x37f, true);
    view().setUint32(layout.mxcsr, 0x1f80, true);
    if (layout.apic !== undefined)
    {
        view().setUint32(layout.apic, apicWord(layout.processor ?? 0), true);
    }
    setEflags(view(), layout, 0x2);
    const started = performance.now();
    const rdtsc = ()=>Math.round((performance.now() - started) * 1e6);
    /** @type {number[]} */
    const trapped = [];
    /** Instructions retired by every run so far: the program's clock (`PROGRAM_MS`). */
    let elapsed = 0;
    const trace = traceSize && config.watchWrites ? createWriteTrace({ memory, layout,
        at: layout.tables + past, ranges: config.watchWrites,
        read: address=>address < ramSize ? bytes()[layout.ramBase + place(address)] : undefined })
        : undefined;
    const giveBack = ()=>{
        held.give(stateAt);
        held.give(ramAt);
        lent ?? held.close();
    };
    /** @template T @param {() => T} make @returns {T} */
    const orGiveBack = make=>{
        try
        {
            return make();
        }
        catch (e){
            giveBack();
            throw e;
        }
    };
    const runtime = orGiveBack(()=>createCorkRuntime({
        writeWatch: trace?.report,
        memory, layout, ...(features === undefined ? {} : { features }),
        now: now ?? (()=>elapsed * PROGRAM_MS),
        // Formed after every run of the interpreter: there are no frames to pace it.
        config: { feed: 'slice', run: held, ...config,
            ...(trapPort === undefined ? {} : { trapPort }) },
        read: address=>bytes()[layout.ramBase + place(address)],
        imports: {
            // A port write from translated code: the run stops past it, the
            // region ending its turn there (`TRAP_END_TURN`) rather than going on.
            trap: value=>{
                trapped.push(value);
                return TRAP_END_TURN;
            },
            rdtsc: ()=>view().setFloat64(layout.tsc, rdtsc(), true),
        },
    }));
    // Open, once the runtime has closed all that no frame is given for.
    runtime.pages.clearRange(0, ramSize, PageFlag.INACCESSIBLE);
    // And all of the RAM there, for good: a read is compared with its ends, no page tested.
    runtime.runWhole?.();
    runtime.framesWritten?.();
    const state = blockState({
        writeTrace: trace,
        memory, layout, rdtsc,
        // An interpreted store into translated code drops the regions there,
        // as a translated store's `stale` exit does.
        onCodeWrite: (address, size)=>runtime.codeWritten(address, size),
        ...(trapPort === undefined ? {} : { ports: {
            trapPort, read: ()=>0xffffffff, write: ()=>{},
        } }),
    });
    // Its pacing, the config's where it names one.
    const hotJumps = config.hotThreshold ?? HOT_JUMPS;
    const regionChunk = config.yieldChunk ?? REGION_CHUNK;
    /** Jumps seen to each start not yet translated. @type {Map<number, number>} */
    const heat = new Map();
    /** Every start a jump went to: a region is formed of code that ran (`seenWith`).
     * @type {Set<number>} */
    const jumpedTo = new Set();
    runtime.seenWith?.(start=>jumpedTo.has(start));
    let noted = false;
    const eip = ()=>view().getUint32(layout.eip, true);
    const top = ()=>view().getUint8(layout.x87Top) & 7;

    /**
     * The interpreter from eip until it reaches translated code or spends `budget`.
     * @param {number} budget @param {boolean} force
     * @returns {{ retired: number, stop: Omit<MachineStop, 'retired' | 'translated'> | null }}
     */
    const interpretFrom = (budget, force)=>{
        state.syncIn();
        state.eip = eip();
        state.halted = false;
        const before = state.retired;
        /** @type {Omit<MachineStop, 'retired' | 'translated'> | null} */
        let stop = null;
        try
        {
            interpret(state, budget, {
                force, asked: true,
                // A start just noted hot ends the chunk too, so the translator
                // has it while the loop that made it hot still runs.
                shouldStop: ()=>noted || state.trapped.length > 0
                    || runtime.entryOf(state.eip, top()) >= 0,
                onStep: (start, jumped)=>{
                    if (!jumped)
                    {
                        return;
                    }
                    jumpedTo.add(start);
                    const seen = (heat.get(start) ?? 0) + 1;
                    heat.set(start, seen);
                    if (seen === hotJumps)
                    {
                        heat.delete(start);
                        runtime.noteHot(start, top(), seen);
                        noted = true;
                    }
                },
            });
        }
        catch (e){
            if (e instanceof Fault)
            {
                // `int n`, `int3` and `into` raise with eip past them, as the
                // processor pushes, and have retired; an exception leaves eip at
                // the instruction, which the model counted before it raised.
                state.eip = e.eip;
                const opcode = state.memory.read(state.faultEip, 1);
                const interrupt = e.eip === state.faultEip + (opcode === 0xcd ? 2 : 1)
                    && (opcode === 0xcd || opcode === 0xcc || opcode === 0xce);
                if (!interrupt && e.eip === state.faultEip)
                {
                    state.retired--;
                }
                stop = { reason: interrupt ? 'interrupt' : 'fault', vector: e.vector };
            }
            else if (e instanceof Unsupported)
            {
                state.eip = e.eip ?? state.faultEip;
                stop = { reason: 'unsupported', op: e.op };
            }
            else
            {
                throw e;
            }
        }
        const retired = state.retired - before;
        state.syncOut();
        if (stop === null && state.trapped.length > 0)
        {
            stop = { reason: 'trap', value: /** @type {number} */ (state.trapped.shift()) };
        }
        if (stop === null && state.halted)
        {
            stop = { reason: 'halt' };
        }
        return { retired, stop };
    };

    // A region may leave at a store after retiring its prefix. Keep that
    // store for the next interpreter step even if it has a translated entry.
    let step = interpretFrom;
    /** @type {Pick<typeof runtime, 'entryOf' | 'run'>} */
    let runner = runtime;
    if (trace)
    {
        let pending = false;
        runner = {
            entryOf: (address, x87Top)=>pending ? -1 : runtime.entryOf(address, x87Top),
            run(entry, budget){
                const exit = runtime.run(entry, budget);
                pending = exit.kind === 'watch';
                return exit;
            },
        };
        step = (budget, force)=>{
            if (!pending)
            {
                return interpretFrom(budget, force);
            }
            pending = false;
            return trace.runAs('translated', ()=>interpretFrom(1, true));
        };
    }

    /**
     * Runs from eip until the program stops or `maxInstructions` are retired.
     * Awaits the translator between chunks, so a long run is translated as it goes.
     *
     * @param {{ maxInstructions?: number }} [options]
     * @returns {Promise<MachineStop>}
     */
    const run = async({ maxInstructions = Number.MAX_SAFE_INTEGER } = {})=>{
        let retired = 0;
        let translated = 0;
        /** @param {Omit<MachineStop, 'retired' | 'translated'>} stop @returns {MachineStop} */
        const ended = stop=>({ ...stop, retired, translated });
        while (retired < maxInstructions)
        {
            if (trapped.length > 0)
            {
                return ended({ reason: 'trap', value: /** @type {number} */ (trapped.shift()) });
            }
            if (noted)
            {
                noted = false;
                await runtime.translatePending();
            }
            const at = eip();
            const remaining = maxInstructions - retired;
            const entry = runner.entryOf(at, top());
            if (entry >= 0)
            {
                const exit = runner.run(entry, Math.min(remaining, regionChunk));
                retired += exit.retired;
                elapsed += exit.retired;
                translated += exit.retired;
                if (exit.kind === 'halt')
                {
                    return ended({ reason: 'halt' });
                }
                if (exit.kind === 'fault')
                {
                    // Left before an access the run of frames may not have: the program's first
                    // 64 KiB and the RAM's last bytes are left so too. The interpreter makes it,
                    // or faults, and a region that keeps leaving reads the frame table.
                    const from = eip();
                    const { retired: made, stop } = step(1, true);
                    retired += made;
                    elapsed += made;
                    if (stop !== null)
                    {
                        return ended(stop);
                    }
                    runtime.runMissed?.(from);
                    continue;
                }
                if (exit.kind === 'trap')
                {
                    // Left past the port write with the value in eax.
                    return ended({ reason: 'trap', value: view().getUint32(layout.regs, true) });
                }
                if (exit.kind === 'untranslated')
                {
                    // An exit to an address the runtime counts misses at: it
                    // queues the address itself once they are many, and the
                    // queue is formed at the next look.
                    noted = true;
                }
                if (exit.retired > 0 || eip() !== at)
                {
                    continue;
                }
                // The region ran nothing here (cut for another x87 top, or
                // leaving at its own entry): one instruction interpreted moves on.
            }
            const { retired: stepped, stop } = step(Math.min(remaining, INTERPRET_CHUNK),
                entry >= 0);
            retired += stepped;
            elapsed += stepped;
            if (stop !== null)
            {
                return ended(stop);
            }
        }
        return ended({ reason: 'limit' });
    };

    const machine = {
        memory, layout, runtime, run,
        /** Copies bytes into guest memory. @param {number} address @param {ArrayLike<number>} data */
        load(address, data){
            writePlaced(bytes(), layout.ramBase, place, address, data);
            runtime.codeWritten(address, data.length);
        },
        /** @param {number} address @param {number} length */
        read: (address, length)=>readPlaced(bytes(), layout.ramBase, place, address, length),
        /**
         * A register by name: the eight general ones, `eip`, `eflags`.
         * @param {string} name
         */
        reg(name){
            if (name === 'eip')
            {
                return eip();
            }
            if (name === 'eflags')
            {
                return eflagsOf(view(), layout) >>> 0;
            }
            const index = REGS.indexOf(name);
            if (index < 0)
            {
                throw new Error(`cork: no register ${name}`);
            }
            return view().getUint32(layout.regs + index * 4, true);
        },
        /** @param {string} name @param {number} value */
        setReg(name, value){
            if (name === 'eip')
            {
                view().setUint32(layout.eip, value >>> 0, true);
                return;
            }
            if (name === 'eflags')
            {
                setEflags(view(), layout, value >>> 0);
                return;
            }
            const index = REGS.indexOf(name);
            if (index < 0)
            {
                throw new Error(`cork: no register ${name}`);
            }
            view().setUint32(layout.regs + index * 4, value >>> 0, true);
        },
        diagnostics: ()=>runtime.diagnostics(),
        /** Ends the translation workers the runtime opened, and gives the run's memory back: the
         * run too where it was made for the machine. */
        async dispose(){
            await runtime.flush();
            runtime.releaseModules?.();
            giveBack();
        },
    };
    if (trace)
    {
        const load = machine.load;
        machine.load = (address, data)=>{
            trace.write(address, data.length, 'host', 0, 'load', ()=>{
                load(address, data);
                return true;
            });
        };
    }
    return machine;
}
