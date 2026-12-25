/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How fast the machine itself was while a run went on: the same three pieces of work every ten
 * seconds on a thread beside it. A cloud machine shares its cores and caches with strangers: one
 * walk of a megabyte cost 24 ms and then 48 on an idle one, by the processor's own time and with
 * none of it said to be stolen. It tells a disturbed run; it corrects none, being on another core
 * than the program (24.12.2026: 0.3 with the speed of Doom 3 over 36 stretches).
 */

import { readFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';

const EVERY_MS = 10_000;
/** The slowest of a piece of work past this many times its fastest is said loudly. */
const UNEVEN = 1.25;

/**
 * The work: arithmetic alone, a walk of 1 MB, which a core's own cache holds, and one of 64 MB,
 * which is the cache all cores share and the memory. Ms of the thread's processor time each.
 *
 * @typedef {{ sums: number, near: number, far: number }} Reading
 */
/** @type {(keyof Reading)[]} */
const WORK = ['sums', 'near', 'far'];
const NAMES = { sums: 'arithmetic', near: 'a walk of 1 MB', far: 'one of 64 MB' };

/** Every address of a table once, by chance. @param {number} count */
function ring(count){
    const next = new Int32Array(count).map((_, at)=>at);
    let seed = 12345;
    for (let at = count - 1; at > 0; at--)
    {
        seed = Math.imul(seed, 1103515245) + 12345 >>> 0;
        const other = seed % at;
        const was = next[at];
        next[at] = next[other];
        next[other] = was;
    }
    return next;
}

function read(){
    const near = ring(1 << 18);
    const far = ring(1 << 24);
    let sum = 1;
    const at = { near: 0, far: 0 };
    /** @param {Int32Array} table @param {number} from @param {number} steps */
    const walk = (table, from, steps)=>{
        for (let n = 0; n < steps; n++)
        {
            from = table[from];
        }
        return from;
    };
    const work = {
        sums(){
            for (let n = 0; n < 4e6; n++)
            {
                sum = Math.imul(sum, 1103515245) + 12345 | 0;
            }
        },
        near(){
            at.near = walk(near, at.near, 3e6);
        },
        far(){
            at.far = walk(far, at.far, 3e5);
        },
    };
    /** @param {keyof Reading} name */
    const time = name=>{
        const from = process.threadCpuUsage();
        work[name]();
        const { user, system } = process.threadCpuUsage(from);
        return (user + system) / 1000;
    };
    const all = ()=>({ sums: time('sums'), near: time('near'), far: time('far') });
    // Compiled first: the work is the machine's to time, not the compiler's.
    for (let n = 0; n < 5; n++)
    {
        all();
    }
    const tell = ()=>parentPort?.postMessage(all());
    tell();
    setInterval(tell, workerData.every);
}

/** Time taken by other machines of the same host, and all time, in ticks; null where not told. */
function stolen(){
    try
    {
        const ticks = readFileSync('/proc/stat', 'utf8').split('\n')[0].trim().split(/\s+/)
            .slice(1, 9).map(Number);
        return { taken: ticks[7], all: ticks.reduce((sum, one)=>sum + one, 0) };
    }
    catch {
        return null;
    }
}

/**
 * Begins to read; `end` stops, and answers what was read and the share of time stolen.
 *
 * @param {{ every?: number }} [how]
 * @returns {{ end: () => Promise<{ readings: Reading[], stolen: number | null }> }}
 */
export function watchMachine({ every = EVERY_MS } = {}){
    /** @type {Reading[]} */
    const readings = [];
    const from = stolen();
    const worker = new Worker(fileURLToPath(import.meta.url), { name: 'machine speed',
        workerData: { machineSpeed: true, every } });
    worker.on('message', reading=>readings.push(reading));
    // A run is measured without it sooner than not at all, and the line says so.
    worker.on('error', ()=>{});
    worker.unref();
    return { end: async()=>{
        await worker.terminate();
        const to = stolen();
        return { readings, stolen: from && to && to.all > from.all
            ? (to.taken - from.taken) / (to.all - from.all) : null };
    } };
}

/**
 * The machine in one line: each piece of work's middle, its fastest and slowest.
 *
 * @param {{ readings: Reading[], stolen: number | null }} machine
 * @param {string} [processor]
 * @returns {string}
 */
export function describeMachine({ readings, stolen: share }, processor = cpus()[0]?.model){
    if (readings.length === 0)
    {
        return 'the machine\'s own speed: not measured';
    }
    let uneven = 1;
    const said = WORK.map(name=>{
        const ms = readings.map(one=>one[name]).sort((a, b)=>a - b);
        uneven = Math.max(uneven, ms[ms.length - 1] / ms[0]);
        return `${NAMES[name]} ${ms[ms.length >> 1].toFixed(0)} ms (${ms[0].toFixed(0)}-${
            ms[ms.length - 1].toFixed(0)})`;
    });
    const line = `the machine's own speed, ${readings.length} readings: ${said.join(', ')}; ${
        share === null ? 'stolen time not told' : `${(100 * share).toFixed(1)} % stolen`}; ${
        processor ?? 'processor not told'}`;
    return uneven <= UNEVEN ? line : `!!! UNEVEN MACHINE, the same work cost up to ${
        uneven.toFixed(1)} times as much: one run here says nothing of speed !!! ${line}`;
}

if (!isMainThread && workerData?.machineSpeed)
{
    read();
}
