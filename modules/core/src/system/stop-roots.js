/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a collector could find of a thread it had stopped: its registers as GetThreadContext gave
 * them and its stack from there to its base, copied as they were, for the last collections. A
 * diagnostic, kept where a run asks (`memoryReport.roots`): looked through only in a report, which
 * asks who held an address, and at which stop nobody did any more.
 * cold: a diagnostic.
 */

/** The bytes kept in all, a ring: the oldest stacks are written over. */
const ROOM = 48 << 20;
/** A stack longer than this is kept from its top for this long. */
const LONGEST = 1 << 20;
/** A CONTEXT's registers, RAX to R15 and RIP. */
const [REGISTERS, REGISTERS_BYTES] = [0x78, 17 * 8];
const NAMES = ['rax', 'rcx', 'rdx', 'rbx', 'rsp', 'rbp', 'rsi', 'rdi', 'r8', 'r9', 'r10', 'r11',
    'r12', 'r13', 'r14', 'r15', 'rip'];

/** @typedef {{ stop: number, at: number, thread: number, collects: boolean, sp: number, from: number, length: number, whole: number }} Kept */
/** @type {{ bytes: Uint8Array, view: DataView, next: number, list: Kept[], stop: number, open: boolean, most: number, ms: number, mostMs: number, stopMs: number } | null} */
let kept = null;

/** @param {number} stops  how many collections are kept */
export const keepRoots = stops=>{
    const bytes = new Uint8Array(ROOM);
    kept = { bytes, view: new DataView(bytes.buffer), next: 0, list: [], stop: 0, open: false,
        most: stops, ms: 0, mostMs: 0, stopMs: 0 };
};
export const rootsKept = ()=>kept !== null;

/**
 * A stopped thread's registers and stack, or the collector's own.
 *
 * @param {(address: number, length: number, into: Uint8Array) => unknown} read
 * @param {number} thread @param {number} context  where its CONTEXT was written, 0 for `registers`
 * @param {bigint[] | null} registers @param {number} sp @param {number} base
 */
export function noteRoots(read, thread, context, registers, sp, base){
    if (kept === null)
    {
        return;
    }
    const began = performance.now();
    const length = Math.max(0, Math.min(base - sp, LONGEST)) & ~7;
    const all = REGISTERS_BYTES + length;
    const from = kept.next + all > ROOM ? 0 : kept.next;
    kept.next = from + all;
    // Those the ring comes round to are gone.
    while (kept.list.length > 0 && kept.list[0].from < from + all
        && kept.list[0].from + REGISTERS_BYTES + kept.list[0].length > from)
    {
        kept.list.shift();
    }
    if (registers === null)
    {
        read(context + REGISTERS, REGISTERS_BYTES, kept.bytes.subarray(from, from + REGISTERS_BYTES));
    }
    else
    {
        for (let k = 0; k < 17; k++)
        {
            kept.view.setBigUint64(from + k * 8, registers[k] ?? 0n, true);
        }
    }
    length > 0 && read(sp, length, kept.bytes.subarray(from + REGISTERS_BYTES, from + all));
    kept.list.push({ stop: kept.stop, at: began, thread, collects: registers !== null, sp, from,
        length, whole: base - sp });
    const took = performance.now() - began;
    kept.ms += took;
    kept.stopMs += took;
    kept.mostMs = Math.max(kept.mostMs, kept.stopMs);
}
/** Whether this is the first thread read of a stop, which it is from now on. */
export const beginsStop = ()=>{
    if (kept === null || kept.open)
    {
        return false;
    }
    kept.open = true;
    kept.stop++;
    kept.stopMs = 0;
    while (kept.list.length > 0 && kept.list[0].stop <= kept.stop - kept.most)
    {
        kept.list.shift();
    }
    return true;
};
/** A thread was let go: the next one read is of another stop. */
export const endsStop = ()=>{
    if (kept !== null)
    {
        kept.open = false;
    }
};

const hex = (/** @type {number} */ value)=>`0x${value.toString(16)}`;
/**
 * Who held an address of `[from, to)`, stop by stop, the last first.
 *
 * @param {number} from @param {number} to @returns {string[]}
 */
export function rootsOf(from, to){
    if (kept === null)
    {
        return ['not kept'];
    }
    const { list, view } = kept;
    /** @type {string[]} */
    const lines = [`${kept.stop} stops in all, ${new Set(list.map(one=>one.stop)).size} kept, copied in ${
        kept.ms.toFixed(1)} ms, at most ${kept.mostMs.toFixed(2)} ms a stop`];
    for (let stop = kept.stop; stop > 0; stop--)
    {
        const threads = list.filter(one=>one.stop === stop);
        if (threads.length === 0)
        {
            break;
        }
        /** @type {string[]} */
        const held = [];
        let count = 0;
        for (const one of threads)
        {
            for (let k = 0; k < (REGISTERS_BYTES + one.length) / 8; k++)
            {
                const at = one.from + k * 8;
                const value = view.getUint32(at, true) + view.getUint32(at + 4, true) * 2 ** 32;
                if (value >= from && value < to)
                {
                    count++;
                    held.length < 24 && held.push(`thread ${one.thread} ${k < 17 ? NAMES[k]
                        : `[sp+${hex((k - 17) * 8)}]`}=${hex(value)} (+${hex(value - from)})`);
                }
            }
        }
        const cut = threads.filter(one=>one.whole > one.length + 7).map(one=>one.thread);
        lines.push(`stop ${stop} at ${threads[0].at.toFixed(1)} ms, by thread ${
            threads.find(one=>one.collects)?.thread ?? '?'}, ${threads.length} threads (${
            threads.map(one=>one.thread).join(' ')}), ${
            (threads.reduce((sum, one)=>sum + one.length, 0) / 1024).toFixed(0)} KiB${
            cut.length > 0 ? `, cut short: ${cut.join(' ')}` : ''}: ${
            count === 0 ? 'NOBODY HELD IT' : `${count} times: ${held.join(', ')}`}`);
    }
    return lines;
}
