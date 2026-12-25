/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A machine for the emitter's tests: cork's own layout over a small memory,
 * code written where a test says, a region formed and translated at an
 * entry, the function run, the state read back. No host, no runtime:
 * the smallest thing that executes translated code.
 */

import { mapFrame } from '@bottlify/cellar';
import { formRegion } from '../region.js';
import { ModuleBuilder, RANGE_IMPORT } from '../wasm/encoder.js';
import { features } from '../wasm/features.js';
import { widthOf } from '../emit/width.js';
import {
    emitRegion, enterRegion, finishModule, MARK_SHIFT, mathImports, prepareModule, TIER_SLOT,
} from '../emit/region.js';
import { buildHelpersModule } from '../emit/helpers.js';
import { PAGE, Tables, apicWord, basesOf, closeFramesPastRam, executorBytes, executorLayout,
    frameTableOf, inRun, nullFrameOf, ownLayout, pagesFor, placedLayout, runReach, sharedLayout,
    tablesSize, writeStackBounds } from '../runtime/layout.js';
import { PageFlag, createPageTable } from '../runtime/pages.js';
import { ANY_TOP, createEntries } from '../runtime/entries.js';
import { SHAPE } from '../emit/x87.js';
import { isX87 } from '../emit/x87-stack.js';
import { FIXED_FRAME_MISS, PRECISION, STACK_FRAME_MISS } from '../emit/memory.js';
import { eflagsOf, setEflags } from '../emit/flags.js';
import { placeFrames, readPlaced, writePlaced } from './frames.js';
import { mapOf } from '../runtime/transfer-checks.js';

const REGISTERS = ['eax', 'ecx', 'edx', 'ebx', 'esp', 'ebp', 'esi', 'edi'];

/**
 * @param {{ ramSize?: number, trapPort?: number,
 *     trap?: (value: number) => number, rdtsc?: () => number,
 *     leaveOut?: string[], precise?: boolean,
 *     resume?: boolean, looseStacks?: boolean, stackRun?: boolean,
 *     executor?: number, hashSlots?: number,
 *     processors?: number, shared?: boolean, growing?: { floor: number, tablesAt: number },
 *     atomic?: boolean, features?: Partial<import('../wasm/features.js').Features>,
 *     rangeAt?: number, runAt?: number, memory?: WebAssembly.Memory }} [given]
 *     trapPort: `out dx, eax` to it calls
 *     `trap` from inside the region (answering 1 when it moved EIP), as under a host with
 *     a call channel; without `trap`, one that answers 0; precise: nothing relaxed -- on
 *     unless a test asks, since the tests and the corpus judge the processor's behaviour;
 *     resume: a miss of the hash calls what `setTier` put in the
 *     table's `TIER_SLOT`; looseStacks: a store through esp alone tests no page, outside
 *     precise (`prepareModule`); stackRun: a thread's stack is named, all of its RAM, on unless a
 *     test asks for none; executor: the machine is that executor of a memory with room
 *     for it, its state page and tables past the first's (`executorLayout`), 0 by default;
 *     processors: the executors `cpuid` says the machine has (`ownLayout`), one by default;
 *     shared: regions translated for the process's shared layout (`sharedLayout`) and run
 *     here with this executor's bases, as every executor of a process runs them; features:
 *     another host's engine in place of this one's (`features`), the regions translated as
 *     that host's translator makes them -- an arm64 one's default NaN is positive; growing:
 *     a memory that grows (`ownLayout`'s `ramFloor`), its RAM at 0 with the tables inside it
 *     at `tablesAt`, holding `floor` bytes of it and every page past them closed; atomic:
 *     the regions in the atomic variant (`prepareModule`), as a process whose threads run on
 *     more than one executor translates them; rangeAt: the process's own range there, past
 *     its RAM at 0 (`ownLayout`'s `stateAt`), its regions made for it at 0 and moved there
 *     as they are loaded (`placedLayout`); runAt: with `rangeAt`, the RAM's frames in one run
 *     from there and the regions flat over it (`flatLayout`); memory: of a machine as this one
 *     and done with, cleared and taken: a browser gives a page a few score, not one a case
 */
export function createTestMachine(given = {}){
    const { ramSize = 1 << 20, trapPort, trap, rdtsc, leaveOut = [],
        precise = true, resume = false, looseStacks = false, stackRun = true,
        executor = 0, shared = false,
        atomic = false, rangeAt, runAt } = given;
    // A small entry hash: a test's program has few block starts, and a machine
    // per test zeroing the engine's default would be most of the suite's time.
    const growing = given.growing;
    const laid = ownLayout({ ramSize, hashSlots: given.hashSlots ?? 1 << 16,
        processors: given.processors ?? 1, ...growing === undefined ? {}
            : { ramBase: 0, tablesAt: growing.tablesAt, ramFloor: growing.floor },
        ...rangeAt === undefined ? {} : { ramBase: 0, stateAt: rangeAt } });
    const first = runAt === undefined ? laid : inRun(laid, { at: runAt, bytes: ramSize });
    const firstPages = pagesFor(first, tablesSize(first));
    const layout = executor === 0 ? first
        : executorLayout(first, firstPages * PAGE + (executor - 1) * executorBytes(first),
            executor);
    // What regions are translated for, and the globals that place them here: the range's
    // place, and the two bases of a shared layout.
    const translatedFor = shared ? sharedLayout(first) : layout;
    const emitLayout = placedLayout(translatedFor);
    /** @param {number} value */
    const constant = value=>new WebAssembly.Global({ value: 'i32', mutable: false }, value);
    const bases = {
        ...emitLayout.placed === true
            ? { [RANGE_IMPORT.field]: constant(translatedFor.place ?? 0) } : {},
        ...shared ? Object.fromEntries(Object.entries(basesOf(layout)).map(([name, value])=>
            [name, constant(value)])) : {},
    };
    const initial = Math.max(firstPages + executor * executorBytes(first) / PAGE,
        // A frame past the run for one put aside (`putAside`).
        runAt === undefined ? 0 : Math.ceil((runAt + ramSize) / PAGE) + 1);
    const memory = given.memory ?? new WebAssembly.Memory({ initial });
    if (given.memory)
    {
        if (memory.buffer.byteLength !== initial * PAGE)
        {
            throw new Error('machine: a memory of another machine\'s size');
        }
        new Uint8Array(memory.buffer).fill(0);
    }
    const pages = createPageTable(memory, layout);
    // The frames past the RAM to the null frame, their pages closed, as an engine's are.
    closeFramesPastRam(memory, layout);
    if (runAt !== undefined)
    {
        const frames = frameTableOf(memory, layout);
        for (let at = 0; at < ramSize; at += PAGE)
        {
            mapFrame(frames, nullFrameOf(layout), at / PAGE, runAt + at);
        }
        pages.clearRange(0, ramSize, PageFlag.INACCESSIBLE);
        new DataView(memory.buffer).setUint32(/** @type {number} */ (layout.runTop),
            runReach(ramSize), true);
    }
    // All its RAM is a thread's stack, as the runtime names one (`writeStackBounds`): with none
    // named, every region is compiled with no stack run, and what a game runs is not tested.
    if (stackRun)
    {
        writeStackBounds(new DataView(memory.buffer), layout, 0, growing?.floor ?? ramSize);
    }
    // Where each guest address lies, as the frame table says (`frames.js`).
    const place = placeFrames(memory, layout);
    if (growing !== undefined && first.wrap !== undefined)
    {
        new DataView(memory.buffer).setUint32(first.wrap, growing.floor - 1, true);
        pages.markRange(growing.floor, ramSize - growing.floor, PageFlag.INACCESSIBLE);
    }
    // The x87 as a fresh processor has it: every register empty, the
    // default control word.
    new DataView(memory.buffer).setUint8(layout.x87Empty, 0xff);
    new DataView(memory.buffer).setUint16(layout.x87Control, 0x37f, true);
    new DataView(memory.buffer).setUint32(layout.mxcsr, 0x1f80, true);
    if (layout.apic !== undefined)
    {
        new DataView(memory.buffer).setUint32(layout.apic, apicWord(layout.processor ?? 0), true);
    }
    const view = ()=>new DataView(memory.buffer);
    const bytes = ()=>new Uint8Array(memory.buffer);
    const found = { ...features(), ...given.features };
    // Where the range lies, where the regions carry it as their last parameter.
    const rangeParam = widthOf(emitLayout, found).range === undefined ? undefined
        : translatedFor.place ?? 0;
    // The function table and the entry hash a runtime keeps, so a program
    // run through `runProgram` transfers between its regions as the
    // runtime's would.
    const table = found.tailCalls
        ? new WebAssembly.Table({ element: 'anyfunc', initial: resume ? TIER_SLOT + 1 : 0 })
        : null;
    const entries = createEntries(table
        ? { memory, hashBase: layout.tables + Tables.HASH, shift: layout.hashShift ?? 16 } : {});
    // The shared helpers module, one instance per machine, over its memory.
    /** @type {any} */
    let helperInstance = null;
    const helperImports = ()=>{
        if (helperInstance === null)
        {
            const module = new WebAssembly.Module(
                /** @type {Uint8Array<ArrayBuffer>} */ (buildHelpersModule(layout)));
            helperInstance = new WebAssembly.Instance(module, { env: { memory } }).exports;
        }
        return helperInstance;
    };
    /**
     * What `runProgram` translated, by its entry and options, with every byte it was formed of:
     * a program run again over other data is most of a suite's time otherwise.
     *
     * @type {Map<string, { unit: any, from: Map<number, number> }>}
     */
    const kept = new Map();
    /** The bytes the translation under way is formed of. @type {Map<number, number> | null} */
    let formedOf = null;
    /** @param {number} address */
    const codeByte = address=>bytes()[layout.ramBase + place(address)];
    /** A number for each object an option holds, a helper: as text they would all read alike.
     * @type {WeakMap<object, number>} */
    const numbers = new WeakMap();
    let numbered = 0;
    /** @param {unknown} value */
    const named = value=>{
        if (typeof value !== 'object' || value === null)
        {
            return String(value);
        }
        const known = numbers.get(value) ?? ++numbered;
        numbers.set(value, known);
        return `#${known}`;
    };
    /**
     * The region `make` translates, or the one it made before where its bytes are the same.
     *
     * @template {{ enter: () => void }} T
     * @param {number} entry @param {Record<string, any>} options @param {() => T} make
     * @returns {T}
     */
    const translatedOnce = (entry, options, make)=>{
        const { callTargets, ...plain } = options;
        const noStackRun = layout.stackHi !== undefined
            && view().getUint32(layout.stackHi, true) === 0;
        const how = Object.entries(plain).map(([name, value])=>
            `${name}=${Array.isArray(value) ? value.map(named) : named(value)}`);
        const key = String([entry, noStackRun, how.join(';'),
            [...callTargets ?? []].map(([at, to])=>`${at}>${to}`)]);
        const before = kept.get(key);
        if (before && [...before.from].every(([address, byte])=>codeByte(address) === byte))
        {
            before.unit.enter();
            return before.unit;
        }
        formedOf = new Map();
        const unit = make();
        kept.set(key, { unit, from: formedOf });
        formedOf = null;
        return unit;
    };
    return {
        layout,
        memory,
        pages,
        /** @param {number} address @param {ArrayLike<number>} data */
        write(address, data){
            writePlaced(bytes(), layout.ramBase, place, address, data);
        },
        /** @param {number} address @param {number} length */
        read(address, length){
            return readPlaced(bytes(), layout.ramBase, place, address, length);
        },
        /** @param {number} address */
        readU32(address){
            return new DataView(readPlaced(bytes(), layout.ramBase, place, address, 4).buffer)
                .getUint32(0, true);
        },
        /** @param {number} address @param {number} value */
        writeU32(address, value){
            view().setUint32(layout.ramBase + place(address), value >>> 0, true);
        },
        /** @param {string} name */
        reg(name){
            return view().getUint32(layout.regs + REGISTERS.indexOf(name) * 4, true);
        },
        /** @param {string} name @param {number} value */
        setReg(name, value){
            view().setUint32(layout.regs + REGISTERS.indexOf(name) * 4, value >>> 0, true);
        },
        eflags(){
            return eflagsOf(view(), layout);
        },
        /** @param {number} value */
        setEflags(value){
            setEflags(view(), layout, value);
        },
        eip(){
            return view().getUint32(layout.eip, true);
        },
        counter(){
            return view().getUint32(layout.counter, true);
        },
        /** @param {number} value */
        setFsBase(value){
            view().setUint32(layout.fsBase, value >>> 0, true);
        },
        /**
         * With `runAt`: the frame of `address` lies past the run from now on, its pages
         * flagged to flat code as a host flags them, and `poison` where it lay.
         * @param {number} address @param {number} poison
         * @returns {{ at: number, home: Uint8Array }}  at: where it lies
         */
        putAside(address, poison){
            const frame = Math.floor(address / PAGE);
            const home = bytes().subarray(layout.ramBase + place(frame * PAGE)).subarray(0, PAGE);
            const at = /** @type {number} */ (runAt) + ramSize;
            bytes().set(home, at);
            home.fill(poison);
            mapFrame(frameTableOf(memory, layout), nullFrameOf(layout), frame, at - layout.ramBase);
            pages.markRange(frame * PAGE, PAGE, PageFlag.AWAY);
            return { at, home };
        },
        /** The function a miss of the hash calls under `resume`: the interpreter tier's
         * entry, or a stand-in. @param {Function} entry */
        setTier(entry){
            /** @type {WebAssembly.Table} */ (table).set(TIER_SLOT, entry);
        },
        /**
         * Forms and translates a region at `entry` and returns a runner over
         * it, plus what the emitter said.
         *
         * @param {number} entry
         * @param {{ maxBlocks?: number, maxBytes?: number, undoLog?: boolean,
         *     entryTop?: number, hash?: boolean, leafCalls?: boolean, wide?: boolean,
         *     narrow?: boolean, speculate?: boolean, callTargets?: Map<number, number[]>,
         *     copies?: boolean, frameFallback?: number,
         *     helpers?: boolean | readonly import('../helpers.js').RuntimeHelper[] }} [options]
         *     hash: register the region's entries in the machine's hash, so a transfer from
         *     another region finds them; wide: compiled for the wide precision controls;
         *     narrow: compiled for single precision;
         *     speculate: an x87 region's entries test the stack's shape its blocks were
         *     compiled for, and leave with `SHAPE` when it is not the machine's -- off, the
         *     region is the `checked` one, which runs from any stack; copies: as `emitRegion`
         *     takes it, on unless false
         */
        translate(entry, options = {}){
            const { undoLog = false, entryTop = 0, hash = false, wide = false, narrow = false,
                speculate = false, copies = true, frameFallback, ...regionOptions } = options;
            const noStackRun = layout.stackHi !== undefined
                && view().getUint32(layout.stackHi, true) === 0;
            if (looseStacks && noStackRun && stackRun)
            {
                throw new Error('machine: a loose stack asked for, and none named: the region'
                    + ' would be compiled strict');
            }
            const fallback = (frameFallback ?? 0) | (noStackRun ? 1 : 0);
            const read = (/** @type {number} */ address)=>{
                const byte = codeByte(address);
                formedOf?.set(address, byte);
                return byte;
            };
            const region = formRegion(read, entry, regionOptions);
            const m = new ModuleBuilder();
            const context = prepareModule(m, emitLayout, found, {}, {
                undoLog, hash: table !== null && hash, wide, narrow, precise, resume, looseStacks,
                atomic, flat: runAt !== undefined,
                ...(trapPort === undefined ? {} : { trapPort }), leaveOut: new Set(leaveOut),
            });
            const translation = emitRegion(context, region,
                { entryTop, checked: !speculate, copies, frameFallback: fallback });
            finishModule(context, [translation.functionIndex]);
            m.exportFunction('region', translation.functionIndex);
            const built = m.toBytes();
            const compiled = new WebAssembly.Module(built); // throws with the engine's message
            const instance = new WebAssembly.Instance(compiled, {
                env: {
                    memory, ...mathImports(), ...helperImports(), ...(table ? { table } : {}),
                    trap: trap ?? (()=>0),
                    rdtsc: ()=>new DataView(memory.buffer).setFloat64(layout.tsc,
                        rdtsc?.() ?? 0, true), ...bases,
                },
            });
            const run = /** @type {import('../runtime/entries.js').Entry['fn']} */ (
                /** @type {any} */ (instance.exports).region);
            /** @type {number[]} the hash entries this region made */
            const slots = [];
            const index = table && hash ? table.grow(1) : -1;
            const drop = ()=>{
                for (const slot of slots.splice(0))
                {
                    entries.remove(slot);
                }
            };
            const enter = ()=>{
                if (!table || index < 0)
                {
                    return;
                }
                drop();
                table.set(index, run);
                const top = translation.cut.size > 0
                    || region.blocks.some(block=>block.instructions.some(isX87))
                    ? entryTop : ANY_TOP;
                for (const [eip, label] of mapOf(translation.labels))
                {
                    if (!translation.cut.has(label))
                    {
                        const slot = entries.add(eip, run, label, top, index);
                        if (entries.fnOf(slot) === run)
                        {
                            slots.push(slot);
                        }
                    }
                }
            };
            enter();
            return {
                region,
                translation,
                bytes: built,
                /** Puts the region's entries into the hash, as its making did. */
                enter,
                /** Takes the region's entries out of the hash. */
                drop,
                /**
                 * Runs from a block start with a budget; answers the exit.
                 *
                 * @param {number} eip @param {number} [budget]
                 */
                run(eip, budget = 1_000_000){
                    const label = mapOf(translation.labels).get(eip);
                    if (label === undefined)
                    {
                        throw new Error(`no block starts at 0x${eip.toString(16)}`);
                    }
                    const code = enterRegion(run, label, budget, view(), layout, rangeParam)
                        & (1 << MARK_SHIFT) - 1;
                    return { kind: code & 0xff, vector: code >>> 8 };
                },
            };
        },
        /**
         * Runs a whole program from `entry`: a region is translated at every
         * address execution reaches that has none yet, and run until it
         * halts, faults, runs out of budget, or meets an instruction the
         * emitter leaves out. The smallest runtime there is, for tests.
         *
         * @param {number} entry
         * @param {{ budget?: number, maxRegions?: number, undoLog?: boolean,
         *     leafCalls?: boolean, wide?: boolean, speculate?: boolean,
         *     callTargets?: Map<number, number[]>,
         *     helpers?: boolean | readonly import('../helpers.js').RuntimeHelper[] }} [options]
         *     wide: x87 regions compiled for the wide precision controls until one finds
         *     single set, then everything again for single until one finds another, then
         *     everything again with a test at every rounding operation -- as the runtime does;
         *     speculate: x87 regions compiled for the stack's shape at their entries until
         *     an entry finds another, then everything again `checked` (the runtime counts
         *     such exits per region and leaves the block to its interpreter meanwhile; with
         *     no interpreter here, the checked translation runs it)
         * @returns {{ kind: number, vector: number, eip: number, regions: number, runs: number,
         *     unsupported: Map<string, number>, retired: number,
         *     only?: { run: (eip: number, budget?: number) =>
         *         { kind: number, vector: number } } }}  runs: times a region
         *     function was called from here (a transfer between regions is not one); only: the
         *     region, where one call of it was the whole run
         */
        runProgram(entry, options = {}){
            const { budget = 10_000_000, maxRegions = 2000, undoLog = false,
                leafCalls = true, callTargets, helpers } = options;
            /** @type {'wide' | 'narrow' | 'mixed'} */
            let precision = options.wide ?? true ? 'wide' : 'mixed';
            let speculate = options.speculate ?? true;
            let frameFallback = 0;
            /** @type {Map<number, ReturnType<typeof this.translate>>} */
            const translated = new Map();
            /** @type {ReturnType<typeof this.translate>[]} */
            const made = [];
            /** @type {Map<string, number>} */
            const unsupported = new Map();
            let eip = entry;
            let left = budget;
            let regions = 0;
            let runs = 0;
            view().setUint32(layout.eip, eip, true);
            for (;;)
            {
                const top = view().getUint8(layout.x87Top);
                let unit = translated.get(eip * 16 + top);
                if (!unit)
                {
                    if (regions >= maxRegions)
                    {
                        return {
                            kind: -1, vector: 0, eip, regions, runs, unsupported,
                            retired: budget - left,
                        };
                    }
                    const how = { undoLog, entryTop: top, hash: true, leafCalls,
                        wide: precision === 'wide', narrow: precision === 'narrow', speculate,
                        frameFallback,
                        ...(callTargets ? { callTargets } : {}),
                        ...(helpers === undefined ? {} : { helpers }) };
                    const at = eip;
                    unit = translatedOnce(at, how, ()=>this.translate(at, how));
                    made.push(unit);
                    regions++;
                    for (const [opcode, count] of unit.translation.unsupported)
                    {
                        unsupported.set(opcode, (unsupported.get(opcode) ?? 0) + count);
                    }
                    // A cut block is no entry, as the runtime keeps none: a run
                    // that leaves at one has a region formed there for the top
                    // the machine then has.
                    for (const [start, label] of mapOf(unit.translation.labels))
                    {
                        if (start === eip || !unit.translation.cut.has(label))
                        {
                            translated.set(start * 16 + top, unit);
                        }
                    }
                }
                const before = this.counter();
                const from = eip;
                const exit = unit.run(eip, left);
                runs++;
                left -= this.counter() - before;
                eip = this.eip();
                if (exit.kind === 0 && (exit.vector === STACK_FRAME_MISS
                    || exit.vector === FIXED_FRAME_MISS))
                {
                    const flag = exit.vector === STACK_FRAME_MISS ? 1 : 2;
                    if (frameFallback & flag)
                    {
                        throw new Error('frame assumption failed in its fallback variant');
                    }
                    frameFallback |= flag;
                    translated.clear();
                    for (const one of made)
                    {
                        one.drop();
                    }
                    continue;
                }
                if (exit.kind === 0 && exit.vector === PRECISION && precision !== 'mixed')
                {
                    // Another precision control seen: translated again for it,
                    // and out of the hash too, so a transfer finds the new ones.
                    precision = precision === 'wide' ? 'narrow' : 'mixed';
                    translated.clear();
                    for (const one of made)
                    {
                        one.drop();
                    }
                    continue;
                }
                if (exit.kind === 0 && exit.vector === SHAPE && speculate)
                {
                    // Out of the hash too, so a transfer finds the checked ones.
                    speculate = false;
                    translated.clear();
                    for (const one of made)
                    {
                        one.drop();
                    }
                    continue;
                }
                if (exit.kind !== 0 || left <= 0)
                {
                    return { ...exit, eip, regions, runs, unsupported, retired: budget - left,
                        ...runs === 1 ? { only: unit } : {} };
                }
                // Back where it started with nothing retired: the emitter cut
                // the region before the instruction at this address, and
                // running it again would come straight back again.
                if (eip === from && this.counter() === before)
                {
                    return {
                        kind: -2, vector: 0, eip, regions, runs, unsupported,
                        retired: budget - left,
                    };
                }
            }
        },
    };
}
