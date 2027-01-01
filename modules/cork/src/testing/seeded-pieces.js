/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Seeded programs for the gate of several translators: pieces of code -- a
 * loop each, with registers it leaves set -- noted hot in a seeded order and
 * translated until every start has an entry, each start then run from the same
 * registers. What a translator path publishes is judged by what those runs
 * observe, against the same program translated inline.
 */

import { ownLayout, pagesFor, tablesSize } from '../runtime/layout.js';
import { createCorkRuntime } from '../runtime/cork-runtime.js';

/**
 * @param {Record<string, unknown>} config
 * @param {{ shared?: boolean, placed?: boolean, now?: () => number, room?: number }} [options]
 *     `shared`: the memory a run of several threads has, which a worker can be given without a
 *     copy, and may grow by `room` pages; `placed`: that, its code made for a range placed
 *     anywhere; `now`: its clock
 */
export function machine(config = {}, { shared = false, placed = false, now = ()=>0,
    room = 0 } = {})
{
    const layout = ownLayout({ ramSize: 4 << 20, hashSlots: 1 << 16,
        ...placed ? { ramBase: 0, stateAt: 16 << 20, processors: 2 } : {} });
    const pages = pagesFor(layout, tablesSize(layout));
    const memory = new WebAssembly.Memory(shared || placed
        ? { initial: pages, maximum: pages + room, shared: true } : { initial: pages });
    const bytes = ()=>new Uint8Array(memory.buffer);
    const view = ()=>new DataView(memory.buffer);
    view().setUint8(layout.x87Empty, 0xff);
    view().setUint16(layout.x87Control, 0x37f, true);
    const runtime = createCorkRuntime({
        // A test's program is over before a region's one forming again for its calls.
        memory, layout, config: { reformWait: 0, ...config },
        read: address=>bytes()[layout.ramBase + address],
        imports: { trap: ()=>0, rdtsc: ()=>0 },
        // A page's rewrites timed on a clock of the test's, standing still unless it
        // says: how many make a page volatile, not how fast the machine made them.
        now,
    });
    return {
        runtime,
        memory,
        runtimeLayout: layout,
        layout,
        /** @param {number} at @param {number[]} code */
        write(at, code){
            bytes().set(code, layout.ramBase + at);
        },
        /** @param {number} index @param {number} value */
        setReg(index, value){
            view().setUint32(layout.regs + index * 4, value >>> 0, true);
        },
        /** @param {number} index */
        reg(index){
            return view().getUint32(layout.regs + index * 4, true);
        },
        eip(){
            return view().getUint32(layout.eip, true);
        },
    };
}

/**
 * Waits until `count` translators have loaded, however long a busy machine
 * takes to start their workers: the test's own timeout is the bound.
 *
 * @param {ReturnType<typeof machine>} m @param {number} count
 */
export async function untilTranslatorsLoaded(m, count){
    while (/** @type {any} */ (m.runtime.diagnostics()).translatorsReady !== count)
    {
        await new Promise(resolve=>setTimeout(resolve, 10));
    }
}

/**
 * Asks the translator again until `done`, however long its workers take to
 * answer: the test's own timeout is the bound.
 *
 * @param {ReturnType<typeof machine>} m @param {() => boolean} done
 */
export async function translateUntil(m, done){
    while (!done())
    {
        await m.runtime.translatePending();
        await new Promise(resolve=>setTimeout(resolve, 5));
    }
}

/**
 * mov eax, a; mov ecx, n; L: add eax, k; xor ebx, eax; dec ecx; jnz L; hlt
 * @param {number} a @param {number} n @param {number} k
 * @returns {{ code: number[], loop: number }}  loop: the offset of L
 */
export function piece(a, n, k){
    const le = (/** @type {number} */ v)=>[v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff,
        (v >>> 24) & 0xff];
    const code = [0xb8, ...le(a), 0xb9, ...le(n), 0x05, ...le(k), 0x31, 0xc3, 0x49, 0x75, 0, 0xf4];
    // jnz back to L (offset 10): rel8 from the end of the jnz.
    code[code.length - 2] = (10 - (code.length - 1)) & 0xff;
    return { code, loop: 10 };
}

/** A small seeded generator (mulberry32). @param {number} seed */
export function random(seed){
    let state = seed >>> 0;
    return ()=>{
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/**
 * A seeded program of pieces, its starts and loop heads noted hot in a seeded
 * order and batch size, translated until every start has an entry; then each
 * start run from the same registers. What every run is observed to do.
 *
 * @param {number} seed @param {Record<string, unknown>} config
 * @param {(m: ReturnType<typeof machine>) => Promise<number>} [attach]  translators lent from
 *     outside (a host's pool), and how many: awaited before anything is noted
 * @param {Parameters<typeof machine>[1]} [options]
 * @returns {Promise<{ runs: string[], ranges: number, workerMs: number, formedInPart: number,
 *     publishedInPart: number, cacheHits: number, compiledApart: number,
 *     lookedUpInPart: number, relinked: number, answeredFirst: number,
 *     sharedModules: number, firstsApart: number, waited: number }>} each start's exit
 *     kind, retired count and registers, or 'untranslated'; the ranges
 *     lent its batches; the milliseconds translators
 *     emitted for it; the calls that formed or published part of a batch (`holdMs`); the
 *     store's hits, their modules compiled off the thread and the calls that left a batch's
 *     answers half read; the regions relinks moved; and the calls forming or looking up cut
 *     short for another executor's ask (`awaited`); the hits whose modules a runtime sharing
 *     the store had compiled already (`shared-modules.js`); the regions translators formed first,
 *     and those that waited for their functions to be compiled (`publishCompiled`)
 */
export async function observe(seed, config, attach = undefined, options = {}){
    const next = random(seed);
    const size = 1 + Math.floor(next() * 6);
    const m = machine({ batchRegions: size, maxBatchRegions: size, ...config }, options);
    /** @type {{ at: number, loop: number }[]} */
    const pieces = [];
    for (let i = 0; i < 24; i++)
    {
        const at = 0x2000 + i * 0x40;
        const { code, loop } = piece(Math.floor(next() * 1e9), 1 + Math.floor(next() * 300),
            Math.floor(next() * 1e9));
        m.write(at, code);
        pieces.push({ at, loop: at + loop });
    }
    try
    {
        if (attach !== undefined)
        {
            await untilTranslatorsLoaded(m, await attach(m));
        }
        else if (config.worker === true)
        {
            await untilTranslatorsLoaded(m, /** @type {number} */ (config.translators));
        }
        const noted = pieces.flatMap(({ at, loop })=>(next() < 0.5 ? [at, loop] : [at]))
            .sort(()=>next() - 0.5);
        for (const at of noted)
        {
            m.runtime.noteHot(at, 0, 2 + Math.floor(next() * 60));
            if (next() < 0.5)
            {
                await m.runtime.translatePending();
            }
        }
        await translateUntil(m, ()=>pieces.every(({ at })=>m.runtime.entryOf(at) >= 0)
            && (!(Number(config.relinkAfter) > 0) || (/** @type {any} */ (
                m.runtime.diagnostics()).relinked ?? 0) > 0));
        const runs = pieces.map(({ at })=>{
            if (m.runtime.entryOf(at) < 0)
            {
                return 'untranslated';
            }
            for (let r = 0; r < 8; r++)
            {
                m.setReg(r, r === 4 ? 0x80000 : 0);
            }
            const exit = m.runtime.run(m.runtime.entryOf(at), 1_000_000);
            return [exit.kind, exit.retired, m.reg(0), m.reg(1), m.reg(3)].join(',');
        });
        const d = /** @type {any} */ (m.runtime.diagnostics());
        return { runs, ranges: d.batchRooms.ranges, workerMs: d.workerMs ?? 0,
            formedInPart: d.formedInPart,
            publishedInPart: d.publishedInPart, cacheHits: d.cacheHits,
            compiledApart: d.compiledApart, lookedUpInPart: d.lookedUpInPart,
            relinked: d.relinked, answeredFirst: d.answeredFirst,
            sharedModules: d.sharedModules, firstsApart: d.firstsApart,
            waited: d.waitedCompiled };
    }
    finally
    {
        await m.runtime.flush();
        m.runtime.releaseModules?.();
    }
}

/**
 * At `at`: mov ecx, n; L: mov eax, ecx; and eax, 1; call [TABLE + eax*4]; dec ecx; jnz L; hlt;
 * F: add edx, 1; ret; G: add edx, 3; ret -- an indirect call going to F and G in turn.
 * @param {number} at
 */
export const callingLoop = at=>{
    const table = at + 0x100;
    const [f, g] = [at + 21, at + 25];
    const code = [0xb9, 0x40, 0x06, 0, 0, 0x89, 0xc8, 0x83, 0xe0, 0x01,
        0xff, 0x14, 0x85, table & 0xff, table >>> 8 & 0xff, table >>> 16 & 0xff, 0,
        0x49, 0x75, 0xf1, 0xf4, 0x83, 0xc2, 0x01, 0xc3, 0x83, 0xc2, 0x03, 0xc3];
    const slots = [f, g].flatMap(slot=>[slot & 0xff, slot >>> 8 & 0xff, slot >>> 16 & 0xff, 0]);
    return { code, table, slots, f, g };
};
