/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * two-emitters - the same batches down two emitters, everything they answer compared: the
 * module's bytes, each row, the refusals and their words, and what is left once room ran out.
 * An emitter is a function of `emitBatch`'s form (runtime/emit-built.js): the seam a second one
 * is put in at.
 */

import { MODE_64 } from '../../modules/cork/src/decode/decoder.js';
import { FrameFallback } from '../../modules/cork/src/emit/module-options.js';
import { formRegion } from '../../modules/cork/src/region.js';
import { PAGE, inRun, ownLayout, placedLayout, sharedLayout }
    from '../../modules/cork/src/runtime/layout.js';
import { resultOf } from '../../modules/cork/src/testing/batch-results.fixture.js';
import { HOST, RUN, corpus } from './emit-corpus.mjs';

/** @typedef {typeof import('../../modules/cork/src/runtime/emit-built.js').emitBatch} Emit */
/** @typedef {Parameters<Emit>[0][number]} Job */
/** @typedef {Parameters<Emit>[1]} Layout */
/** @typedef {Record<string, any>} Options */
/**
 * A batch: `jobs` forms its regions anew for each emitter, as one may keep something on them.
 * @typedef {{ name: string, bits: 32 | 64, jobs: () => Job[], layout: Layout,
 *     features: Parameters<Emit>[2], options: Options, throws?: boolean }} Batch
 *     throws: one no emitter takes, refused as a whole
 */

const RAM = 16 << 20;
/** No power of two: a read past it is wrapped another way. */
const ODD_RAM = 24 << 20;
const SPACE = 2 ** 33;
const WIDE = /** @type {const} */ ({ address: 'i64', entryBytes: 8 });

/** The layouts a run emits for, with the options that go with each. @param {32 | 64} bits
 * @returns {{ name: string, layout: Layout, options: Options }[]} */
export function layoutsOf(bits){
    const flat = { flat: true };
    if (bits === 32)
    {
        const own = { ramSize: RAM, ramBase: 0, stateAt: RAM };
        const run = inRun(ownLayout(own), RUN);
        const several = inRun(ownLayout({ ...own, processors: 3 }), RUN);
        return [
            { name: 'alone', layout: ownLayout({ ramSize: RAM, ramBase: PAGE }), options: {} },
            { name: 'alone, flat', options: flat,
                layout: ownLayout({ ramSize: RAM, ramBase: PAGE }) },
            { name: 'alone, flat, three executors', options: { ...flat, atomic: true },
                layout: sharedLayout(ownLayout({ ramSize: ODD_RAM, processors: 3 })) },
            { name: 'three executors', options: { atomic: true },
                layout: sharedLayout(ownLayout({ ramSize: RAM, processors: 3 })) },
            { name: 'run', layout: run, options: flat },
            { name: 'run placed', options: flat, layout: placedLayout(sharedLayout(run)) },
            { name: 'run placed, three executors', options: { ...flat, atomic: true },
                layout: placedLayout(sharedLayout(several)) },
            // A process of 32 bits in a run whose memory passes 4 GiB.
            { name: 'memory64 placed', options: {},
                layout: placedLayout(ownLayout({ ...own, ...WIDE })) },
            { name: 'memory64 placed, three executors', options: { atomic: true },
                layout: placedLayout(sharedLayout(ownLayout({ ...own, ...WIDE, processors: 3 }))) },
        ];
    }
    const space = { ramSize: RAM, bits: /** @type {const} */ (64), space: SPACE, ramBase: 0 };
    return [
        { name: 'alone', layout: ownLayout({ ramSize: RAM, bits: 64 }), options: {} },
        { name: 'alone, flat', layout: ownLayout({ ramSize: RAM, bits: 64 }), options: flat },
        { name: 'alone, flat, three executors', options: { ...flat, atomic: true },
            layout: sharedLayout(ownLayout({ ramSize: ODD_RAM, bits: 64, processors: 3 })) },
        { name: 'space', layout: ownLayout(space), options: {} },
        { name: 'space in a run', options: flat,
            layout: inRun(ownLayout({ ...space, stateAt: RAM }), RUN) },
        { name: 'memory64', options: {}, layout: ownLayout({ ...space, stateAt: RAM,
            address: 'i64', entryBytes: 8 }) },
        { name: 'space, code past 4 GiB', options: {},
            layout: ownLayout({ ...space, codeBase: 2 ** 32 }) },
        { name: 'space placed', options: {},
            layout: placedLayout(ownLayout({ ...space, stateAt: RAM })) },
        { name: 'space in a run placed', options: flat,
            layout: placedLayout(sharedLayout(inRun(ownLayout({ ...space, stateAt: RAM }), RUN))) },
        { name: 'space in a run placed, three executors', options: { ...flat, atomic: true },
            layout: placedLayout(sharedLayout(inRun(ownLayout({ ...space, stateAt: RAM,
                processors: 3 }), RUN))) },
        { name: 'memory64 placed', options: {}, layout: placedLayout(ownLayout({ ...space,
            stateAt: RAM, address: 'i64', entryBytes: 8 })) },
        { name: 'memory64 placed, three executors', options: { atomic: true },
            layout: placedLayout(sharedLayout(ownLayout({ ...space, stateAt: RAM, processors: 3,
                address: 'i64', entryBytes: 8 }))) },
    ];
}

/** As a run has them, which each of `OPTION_SETS` changes something of. */
export const USUAL = { hash: true, callReturn: true, looseStacks: true, trapPort: 0xb077,
    memory: { shared: true, maxPages: 65536 } };

/** @type {Options[]} */
export const OPTION_SETS = [
    { hash: false, callReturn: false, looseStacks: false, trapPort: undefined,
        memory: undefined },
    {},
    { resume: true, profileCalls: true },
    { place: true, crossTailCalls: false },
    { countTransfers: true, blockProfile: true },
    { checkTransfers: true },
    { precise: true, wide: true },
    { narrow: true, checkReads: true },
    { atomic: true, watchWrites: true, firstCallBytes: 0 },
    { alignedVectors: true },
    { leaveOut: ['sse', 'x87', 'mmx'] },
];

/** The hosts a module is emitted for. @type {{ name: string, features: any }[]} */
export const HOSTS = [
    { name: 'x64', features: HOST },
    { name: 'arm64', features: { ...HOST, armHost: true, defaultNaNNegative: false } },
    { name: 'no tail calls', features: { ...HOST, tailCalls: false } },
];

/** What is asked of a region besides, by turns; null for a job whose bytes changed.
 * @type {(Omit<NonNullable<Job>, 'region'> | null)[]} */
export const JOB_KINDS = [
    { entryTop: 0 },
    { entryTop: 0, checked: true },
    { entryTop: 0, copies: true },
    { entryTop: 3, precision: 'wide' },
    null,
    { entryTop: 6, precision: 'narrow', floats: true, checked: true },
    { entryTop: 0, frameFallback: FrameFallback.TABLE },
    { entryTop: 0, frameFallback: FrameFallback.STACK | FrameFallback.FIXED, copies: true },
    { entryTop: 0, frameFallback: FrameFallback.CLOSED, ownWindows: true },
];

/** What an emitter may read and this does not compare, and why. */
export const NOT_COMPARED = {
    expansion: 'a diagnostic build\'s: told of each instruction as it is emitted, in JavaScript',
    timings: 'how long it took',
    room: 'every batch is given room: its own case, `dirtyRoom`',
    progress: 'every batch is told of: compared as the order of its jobs',
    simd: 'an engine without it is refused: its own case, `refusedBatches`',
};

/** Room that holds others' bytes, as a run lends it: never read before it is written. */
const dirtyRoom = (/** @type {number} */ length)=>
    new Uint8Array(new SharedArrayBuffer(length)).fill(0xa5);

/**
 * The corpus in batches, each region under each option set, layout and host in turn, so that
 * every kind of one meets every kind of the others somewhere.
 *
 * @param {32 | 64} bits
 * @param {{ regions?: number, sequences?: number, size?: number,
 *     programs?: Iterable<{ name: string, code: Uint8Array, at: number, entry: number,
 *         formed?: object }>
 * }} [of]  programs: these in the corpus' place, each formed as its `formed` says
 * @returns {Generator<Batch>}
 */
export function* batchesOf(bits, { regions, sequences, size = 9,
    programs = corpus(bits, regions, sequences) } = {})
{
    const all = [...programs];
    const layouts = layoutsOf(bits);
    const form = bits === 64 ? { mode: MODE_64 } : {};
    let turn = 0;
    for (const [which, set] of OPTION_SETS.entries())
    {
        for (let from = 0; from < all.length; from += size, turn++)
        {
            const some = all.slice(from, from + size);
            const at = layouts[turn % layouts.length];
            const host = HOSTS[Math.floor(turn / layouts.length) % HOSTS.length];
            const kinds = turn;
            const named = `${at.name}, ${host.name}, options ${which}`;
            yield { name: `${bits} bits, ${named}, from ${some[0].name}`, bits,
                layout: at.layout, features: host.features,
                options: { ...USUAL, ...at.options, ...set },
                jobs: ()=>some.map(({ code, at: base, entry, formed }, i)=>{
                    const kind = JOB_KINDS[(kinds + i) % JOB_KINDS.length];
                    return kind === null ? null : { ...kind, region: formRegion(address=>{
                        const offset = address - base;
                        return offset >= 0 && offset < code.length ? code[offset] : 0xf4;
                    }, entry, formed === undefined ? form : { ...form, ...formed }) };
                }) };
        }
    }
}

/** Batches refused whole, before any region: by a host or a layout nothing is emitted for.
 * @returns {Batch[]} */
export function refusedBatches(){
    const jobs = ()=>[];
    const [alone] = layoutsOf(32);
    const [wide, ...others] = layoutsOf(64);
    const past = /** @type {typeof wide} */ (others.find(({ name })=>name === 'memory64'));
    const bare = { ...HOST, simd: false };
    return [
        { name: '64 bits with no SIMD', bits: 64, jobs, layout: wide.layout, features: bare,
            options: USUAL, throws: true },
        { name: '32 bits with no SIMD', bits: 32, jobs, layout: alone.layout, features: bare,
            options: USUAL, throws: true },
        { name: 'a layout with no place for the flags', bits: 32, jobs, features: HOST,
            layout: { ...alone.layout, flagRecord: undefined }, options: USUAL, throws: true },
        { name: 'flat over a memory64', bits: 64, jobs, layout: past.layout, features: HOST,
            options: { ...USUAL, flat: true }, throws: true },
    ];
}

/** An emitter that answers as another but for `change`, told what that answered: what the
 * comparison is to see. @param {Emit} emit
 * @param {(built: ReturnType<Emit>, batch: number) => void} change @returns {Emit} */
export function changed(emit, change){
    let batch = 0;
    return (...given)=>{
        const built = emit(...given);
        change(built, batch++);
        return built;
    };
}

/** Where each function body of a module begins, past its size, and ends.
 * @param {Uint8Array} module @returns {[number, number][]} */
export function bodiesOf(module){
    for (let at = 8; at < module.length;)
    {
        const [length, from] = leb(module, at + 1);
        if (module[at] === 10)
        {
            let [count, body] = leb(module, from);
            return Array.from({ length: count }, ()=>{
                const [size, start] = leb(module, body);
                body = start + size;
                return [start, body];
            });
        }
        at = from + length;
    }
    return [];
}

/**
 * What one emitter answers of a batch, or the error it threw.
 * @param {Emit} emit @param {Batch} batch @param {Watch} [watch]
 * @param {Job[]} [jobs]  its jobs, formed already
 */
function answerOf(emit, batch, watch = undefined, jobs = batch.jobs()){
    /** @type {number[]} */
    const begun = [];
    const options = { ...batch.options, room: dirtyRoom,
        progress: (/** @type {number} */ index)=>{ begun.push(index); } };
    try
    {
        const built = watch === undefined ? emit(jobs, batch.layout, batch.features, options)
            : emit(jobs.map(job=>job && watch.of('job', job)), batch.layout,
                watch.of('feature', batch.features), watch.of('option', options));
        return { error: null, built, begun };
    }
    catch (e){
        return { error: String(e), built: null, begun };
    }
}

/** An unsigned LEB128 at `at`: its value and where it ends. @param {Uint8Array} bytes
 * @param {number} at @returns {[number, number]} */
function leb(bytes, at){
    let value = 0;
    for (let shift = 0; ; shift += 7)
    {
        const byte = bytes[at++];
        value += (byte & 0x7f) * 2 ** shift;
        if (byte < 0x80)
        {
            return [value, at];
        }
    }
}

/** Where a byte of a module lies: which section, and of the code which function's body.
 * @param {Uint8Array} module @param {number} offset */
export function placeIn(module, offset){
    for (let at = 8; at < module.length;)
    {
        const id = module[at];
        const [length, from] = leb(module, at + 1);
        if (offset < from + length)
        {
            if (id !== 10 || offset < from)
            {
                return `section ${id}`;
            }
            const index = bodiesOf(module).findIndex(([, end])=>offset < end);
            return `code of its function ${index}, byte ${
                offset - bodiesOf(module)[index][0]}`;
        }
        at = from + length;
    }
    return 'past its sections';
}

/** @param {Uint8Array} one @param {Uint8Array} other @returns {string | null} */
function modulesDiffer(one, other){
    const length = Math.min(one.length, other.length);
    let at = 0;
    while (at < length && one[at] === other[at])
    {
        at++;
    }
    return at === one.length && at === other.length ? null
        : `the modules differ from byte ${at} of ${one.length} and ${other.length}: ${
            placeIn(one, at)}`;
}

/** What differs between two answers of a batch, the first of each kind, in words.
 * @param {ReturnType<typeof answerOf>} one @param {ReturnType<typeof answerOf>} other
 * @returns {string[]} */
function answersDiffer(one, other){
    if (one.built === null || other.built === null)
    {
        return one.error === other.error ? []
            : [`one threw ${one.error}, the other ${other.error}`];
    }
    /** @type {string[]} */
    const found = [];
    const [a, b] = [one.built, other.built];
    if (a.rows.count !== b.rows.count)
    {
        return [`${a.rows.count} rows and ${b.rows.count}`];
    }
    for (let row = 0; row < a.rows.count && found.length === 0; row++)
    {
        const [said, answered] = [resultOf(a.rows, row), resultOf(b.rows, row)];
        const [left, right] = [said, answered].map(result=>
            /** @type {Record<string, unknown>} */ (result.ok ? result.region : result));
        for (const key of new Set([...Object.keys(left), ...Object.keys(right)]))
        {
            const [x, y] = [left[key], right[key]].map(value=>JSON.stringify(value));
            if (x !== y && found.length === 0)
            {
                found.push(`row ${row}, ${key}: ${x?.slice(0, 200)} and ${y?.slice(0, 200)}`);
            }
        }
    }
    const modules = modulesDiffer(a.module, b.module);
    modules !== null && found.push(modules);
    for (const [what, x, y] of [['the functions\' bytes', a.bodies, b.bodies],
        ['what it was emitted under', a.options, b.options],
        ['the jobs as they began', one.begun, other.begun]])
    {
        JSON.stringify(x) !== JSON.stringify(y) && found.push(`${what}: ${
            JSON.stringify(x)?.slice(0, 200)} and ${JSON.stringify(y)?.slice(0, 200)}`);
    }
    return found;
}

/** Which properties an emitter reads of what it is given, and in how many ways they were given. */
export class Watch {
    /** By kind and name: the values given. @type {Map<string, Set<string>>} */
    read = new Map();

    /** @template {object} T @param {string} kind @param {T} given @returns {T} */
    of(kind, given){
        const { read } = this;
        return new Proxy(given, { get(target, name, receiver){
            const value = Reflect.get(target, name, receiver);
            if (typeof name === 'string' && name !== 'toJSON')
            {
                const key = `${kind} ${name}`;
                const values = read.get(key) ?? new Set();
                read.set(key, values);
                values.add(typeof value === 'object' && value !== null && kind === 'job'
                    ? 'an object' : JSON.stringify(value) ?? String(value));
            }
            return value;
        } });
    }

    /** What was read and given in one way alone, so that nothing says both emitters heed it. */
    uncovered(){
        return [...this.read].filter(([key, values])=>values.size < 2
            && key !== 'job region' && !((key.split(' ')[1]) in NOT_COMPARED))
            .map(([key, values])=>`${key} (always ${[...values][0]})`);
    }
}

/**
 * The batches down both emitters.
 *
 * @param {Emit} one @param {Emit} other @param {Iterable<Batch>} batches
 * @param {{ most?: number, watch?: Watch, took?: () => number }} [how]  most: the differences
 *     told, each batch's by itself; watch: one for several calls; took: the regions the other
 *     emitted itself so far, for one that leaves the rest to the first
 */
export function compareEmitters(one, other, batches, { most = 10, watch = new Watch(),
    took = undefined } = {})
{
    const before = took?.() ?? 0;
    /** @type {string[]} */
    const differences = [];
    const counts = { batches: 0, regions: 0, refused: 0, thrown: 0, bytes: 0, differ: 0 };
    /** By message, refusals met. @type {Map<string, number>} */
    const refusals = new Map();
    for (const batch of batches)
    {
        const answered = answerOf(one, batch, watch);
        const theirs = answerOf(other, batch);
        const found = answersDiffer(answered, theirs);
        // Alike and wrong is wrong: a module no engine takes loses every region of its batch.
        for (const [whose, { built }] of /** @type {const} */ ([['first', answered],
            ['other', theirs]]))
        {
            if (built !== null && !valid(built.module))
            {
                found.push(`the ${whose}'s module is not valid: ${faultOf(built.module)}`);
            }
        }
        counts.batches++;
        if ((answered.built === null) !== (batch.throws === true))
        {
            found.push(answered.built === null ? `the first threw ${answered.error}`
                : 'the first took a batch no emitter takes');
        }
        if (answered.built === null)
        {
            counts.thrown++;
        }
        else
        {
            const { module, rows } = answered.built;
            counts.bytes += module.length;
            for (let row = 0; row < rows.count; row++)
            {
                const result = resultOf(rows, row);
                counts.regions += result.ok ? 1 : 0;
                counts.refused += result.ok ? 0 : 1;
                result.ok || refusals.set(result.message, (refusals.get(result.message) ?? 0) + 1);
            }
        }
        counts.differ += found.length > 0 ? 1 : 0;
        found.length > 0 && differences.length < most
            && differences.push(`${batch.name}: ${found.join('; ')}`);
    }
    const taken = took === undefined ? counts.regions : took() - before;
    return { ...counts, taken, differences, refusals, uncovered: watch.uncovered() };
}

/** @param {Uint8Array} module  in shared memory, which an engine may not read one from */
const valid = module=>WebAssembly.validate(Uint8Array.from(module));

/** @param {Uint8Array} module */
function faultOf(module){
    try
    {
        new WebAssembly.Module(Uint8Array.from(module));
        return 'nothing';
    }
    catch (e){
        return /** @type {Error} */ (e).message;
    }
}

/**
 * What an emitter answers where its room runs out: each row as with room enough, or a refusal;
 * and the batch after it whole again, as if nothing had been.
 *
 * @param {Emit} emit @param {(bytes: number, run: () => void) => void} within  runs it with so
 *     many bytes to work in
 * @param {Batch} batch @param {number[]} sizes
 */
export function compareRoom(emit, within, batch, sizes){
    /** @type {string[]} */
    const differences = [];
    const whole = answerOf(emit, batch);
    let refused = 0;
    let kept = 0;
    for (const bytes of sizes)
    {
        /** @type {ReturnType<typeof answerOf> | null} */
        let tight = null;
        // Formed with room enough: forming is no emitter's.
        const jobs = batch.jobs();
        within(bytes, ()=>{
            tight = answerOf(emit, batch, undefined, jobs);
        });
        const { built, error } = /** @type {ReturnType<typeof answerOf>} */ (
            /** @type {unknown} */ (tight));
        if (built === null || whole.built === null)
        {
            differences.push(`${bytes} bytes: threw ${error} where a region is to be refused`);
            continue;
        }
        for (let row = 0; row < whole.built.rows.count; row++)
        {
            const [said, answered] = [resultOf(whole.built.rows, row), resultOf(built.rows, row)];
            refused += said.ok && !answered.ok ? 1 : 0;
            kept += answered.ok ? 1 : 0;
            if (answered.ok ? JSON.stringify(said) !== JSON.stringify(answered)
                : answered.message === '')
            {
                differences.push(`${bytes} bytes, row ${row}: neither its answer nor a refusal`);
            }
        }
        if (valid(whole.built.module) && !valid(built.module))
        {
            differences.push(`${bytes} bytes: the module is not valid`);
        }
        differences.push(...answersDiffer(whole, answerOf(emit, batch))
            .map(what=>`after ${bytes} bytes: ${what}`));
    }
    return { refused, kept, differences };
}
