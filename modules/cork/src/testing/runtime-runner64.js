/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Long-mode code run by the shared runtime (`runtime/runtime.js` over a 64-bit
 * layout): its regions, its entry hash and transfers between them, the
 * interpreter (`interp64.js`) taking cold code and every fault, as the
 * smallest host of the runtime does (`machine.js`), for `testing/long-machine.js`
 * to drive: `run(state, budget)`, `invalidate`, `stats`. A write to the trap
 * port (`config.trapPort`) is the interpreter's: its value goes on the state's
 * `trapped`, and the program on past it.
 */

import { createCorkRuntime } from '../runtime/cork-runtime.js';
import { eflagsOf } from '../emit/flags.js';
import { pageFlagsAt } from '../runtime/layout.js';
import { PageFlag, readableFrameOffset } from '../runtime/pages.js';
import { interpret64 } from '../interp64.js';
import { WasmExit } from '../interp-wasm.js';
import { features as probeFeatures } from '../wasm/features.js';
import { SETTINGS } from '../runtime/settings.js';
import { knownOnly, looseAsked } from './asked.js';

/**
 * With `tier`, the interpreter tier in wasm (`createWasmInterpreter`) runs what no
 * region holds, from translated code's misses as from here, as the core's host
 * installs it (`interpretWith`); what it stops for answered as the host answers it.
 *
 * With `low`, a space's block below 4 GiB has a runtime of its own beside the
 * code block's, as the core's host gives it one (`twoBlockRuntime`): a RIP picks the
 * runtime, and the stores into code a run of one met reach the other's.
 *
 * @param {{ memory: WebAssembly.Memory,
 *     layout: import('../../../core/src/layers/cpu/engine.js').StateLayout,
 *     low?: import('../../../core/src/layers/cpu/engine.js').StateLayout,
 *     config?: Record<string, unknown>, defaultNaNNegative?: boolean,
 *     features?: Record<string, boolean>, rdtsc?: () => number,
 *     tier?: import('../../../core/src/layers/cpu/engine.js').WasmInterpreter | null }} settings
 *     `defaultNaNNegative`: the float code as for that host (false: an arm64 one), the
 *     host's own unless given; `low`: the layout of the block below 4 GiB, its tables apart
 *     (`spaceLayout`); `features`: the engine's as the runtime is told them, over its own
 *     probe's; `rdtsc`: what the time-stamp counter reads, 0 unless given
 */
export function createRuntimeRunner64({ memory, layout, low = undefined, config = {},
    defaultNaNNegative = undefined, features = undefined, tier = null, rdtsc = ()=>0,
    ...unknown })
{
    knownOnly('runtime runner', unknown);
    looseAsked(config);
    knownOnly('cork', Object.fromEntries(Object.entries(config)
        .filter(([name])=>!Object.hasOwn(SETTINGS, name))));
    const bytes = ()=>new Uint8Array(memory.buffer);
    const view = ()=>new DataView(memory.buffer);
    const flagsAt = pageFlagsAt(layout);
    /** A byte where its frame puts it, 0 on a closed page. @param {number} address */
    const read = address=>{
        const at = (bytes()[flagsAt + Math.floor(address / 4096)] & PageFlag.INACCESSIBLE) === 0
            ? readableFrameOffset(bytes(), layout, address, 1) : null;
        return at === null ? 0 : bytes()[layout.ramBase + at];
    };
    /** The state the current run is of, whose `trapped` a trap goes on. @type {any} */
    let current = null;
    const stats = { translated: 0, interpreted: 0, exits: 0, stepped: 0, tiered: 0, traps: 0 };
    // A NaN an operation makes carries the host's sign unless `exactNaN` asks for
    // x86's (roadmap/decisions.md): where the code is made for a host whose default
    // NaN is positive, an arm64 one, the runner is held to the interpreter's NaNs
    // with the fix-ups that make them, as the sequence judge is.
    const exact = (defaultNaNNegative ?? probeFeatures().defaultNaNNegative)
        || 'exactNaN' in config ? {} : { exactNaN: true };
    /** @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} of */
    const runtimeOf = of=>createCorkRuntime({
        memory, layout: of,
        ...defaultNaNNegative === undefined && features === undefined ? {}
            : { features: { ...probeFeatures(), ...defaultNaNNegative === undefined ? {}
                : { defaultNaNNegative }, ...features } },
        config: { feed: 'slice', precise: true, hotThreshold: 1, missThreshold: 1,
            // The harness rewrites one code page for every case: never left to the interpreter.
            volatileWindowMs: 0, ...exact, ...config },
        read,
        imports: {
            trap: (/** @type {number} */ value)=>{
                stats.traps++;
                current.trapped.push(value >>> 0);
                return 0;
            },
            // The count goes where the block reads it, not back as an answer.
            rdtsc: ()=>new DataView(memory.buffer).setFloat64(layout.tsc, rdtsc(), true),
        },
    });
    const runtime = runtimeOf(layout);
    const lowRuntime = low === undefined ? null : runtimeOf(low);
    const runtimes = lowRuntime === null ? [runtime] : [runtime, lowRuntime];
    for (const each of runtimes)
    {
        if (tier !== null)
        {
            each.interpretWith?.(tier.entry(), tier.entered);
        }
    }
    /** Ranges the caller or the interpreter rewrote, dropped before the next region
     * runs: the runtime drops a region only for bytes that changed, which they
     * have by then. @type {number[][]} */
    const rewritten = [];
    const rip = ()=>view().getBigUint64(layout.eip, true);

    /** The starts, with their tops, asked of the translator since the code last changed. */
    const asked = new Set();

    /**
     * The entry for `at`: every start is hot here, asked of the translator the
     * first time it is met (formed in the call: the runtime has no worker here).
     * @param {bigint} at
     */
    // The translator's addresses are offsets in the code block (`codeBase`).
    const codeBase = BigInt(layout.codeBase ?? 0);
    /** The runtime whose block RIP lies in, or null. @param {bigint} at */
    const owner = at=>(at >= codeBase && at - codeBase < 2n ** 32n ? runtime
        : lowRuntime !== null && at < 2n ** 32n ? lowRuntime : null);
    const entryAt = (/** @type {bigint} */ at)=>{
        const by = owner(at);
        if (by === null)
        {
            return -1;
        }
        const address = Number(at & 0xffffffffn);
        // Regions are compiled for the x87 stack's top they are entered with.
        const top = view().getUint8(layout.x87Top);
        const key = `${at}@${top}`;
        let entry = by.entryOf(address, top);
        if (entry < 0 && !asked.has(key))
        {
            asked.add(key);
            by.noteHot(address, top, 1);
            void by.translatePending();
            entry = by.entryOf(address, top);
        }
        return entry;
    };

    /**
     * One instruction on the interpreter, the record folded into the word it reads.
     * @param {any} state
     */
    const step = state=>{
        eflagsOf(view(), layout);
        state.syncIn();
        stats.interpreted += interpret64(state, 1, { force: true, shouldStop: ()=>true });
        state.syncOut();
        stats.stepped++;
    };

    return {
        stats,
        runtime,
        /**
         * @param {any} state @param {number} budget
         * @returns {number} retired
         */
        run(state, budget){
            state.syncOut();
            current = state;
            const before = state.retired;
            while (state.retired - before < budget && !state.halted)
            {
                // Code the interpreter wrote, its regions gone before any runs
                // again, as the host's write hook drops them.
                for (const [address, size] of rewritten.splice(0))
                {
                    for (const each of runtimes)
                    {
                        each.codeWritten(address, size);
                    }
                    asked.clear();
                }
                // What the runtimes noted themselves (their misses), formed now.
                for (const each of runtimes)
                {
                    void each.translatePending();
                }
                const at = rip();
                const entry = entryAt(at);
                if (entry < 0)
                {
                    step(state);
                    continue;
                }
                const by = /** @type {ReturnType<typeof createCorkRuntime>} */ (owner(at));
                const exit = by.run(entry, budget - (state.retired - before));
                if ((exit.staleSize ?? 0) > 0)
                {
                    // Stores into code the run met: the other block's runtime is told too.
                    for (const each of runtimes)
                    {
                        if (each !== by)
                        {
                            each.stored(exit.staleAt ?? 0, exit.staleSize ?? 0, true);
                        }
                    }
                    asked.clear();
                }
                state.retired += exit.retired;
                stats.translated += exit.retired;
                if (exit.kind === 'interpreted')
                {
                    // The tier ran in place of a miss and stopped: what for.
                    stats.tiered++;
                    const code = exit.vector & 0xff;
                    if (code === WasmExit.CODE_WRITE)
                    {
                        const held = /** @type {NonNullable<typeof tier>} */ (tier);
                        for (const each of runtimes)
                        {
                            each.codeWritten(held.exitValue(), held.exitSize());
                        }
                        asked.clear();
                    }
                    else if (code === WasmExit.HALT)
                    {
                        state.halted = true;
                    }
                    else if (code === WasmExit.FAULT || code === WasmExit.UNSUPPORTED)
                    {
                        step(state);
                    }
                    continue;
                }
                if (exit.kind === 'halt')
                {
                    state.halted = true;
                }
                else if (exit.kind === 'trap')
                {
                    // Past the write, the handler's to answer: the value in eax.
                    stats.traps++;
                    state.trapped.push(view().getUint32(layout.regs, true));
                }
                else if (exit.kind === 'fault' || exit.retired === 0 && rip() === at)
                {
                    stats.exits++;
                    step(state);
                }
            }
            eflagsOf(view(), layout);
            state.syncIn();
            return state.retired - before;
        },
        /** @param {number} address @param {number} size */
        invalidate(address, size){
            rewritten.push([address, size]);
        },
        /** @param {number} base @param {number} size */
        noteStack(base, size){
            for (const each of runtimes)
            {
                each.noteStack(base, size);
            }
        },
        readsFaulted(){
            for (const each of runtimes)
            {
                each.readsFaulted?.();
            }
        },
    };
}
