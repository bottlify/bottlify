/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a draw's constants and samplers change from the draw before, against what is laid for
 * it: counted over the draws of a played frame as the fake GPU was given them
 * (`shader-reads.fixture.js`), for `tools/read/graphics-replay.mjs --constants`. Counts alone,
 * nothing of a register's value or a texture's.
 */

/** A uniform block's bytes in the ring: laid at the next multiple of this. */
const ALIGNMENT = 256;
/** What the integer and boolean files take where they are bound. */
const INTS_BYTES = 256;
const BOOLS_BYTES = 64;

/** The upper bounds the registers changed at a draw are sorted into. */
export const CHANGED_BUCKETS = [0, 1, 2, 4, 8, 16, 32, 64, Infinity];

/** @param {number} at */
const bucketName = at=>{
    const most = CHANGED_BUCKETS[at];
    const least = at > 0 ? CHANGED_BUCKETS[at - 1] + 1 : 0;
    return most === Infinity ? 'more' : least < most ? `${least}-${most}` : `${most}`;
};

/** @param {number} bytes */
const aligned = bytes=>Math.ceil(bytes / ALIGNMENT) * ALIGNMENT;

/** @param {ArrayLike<number> | undefined} a @param {ArrayLike<number> | undefined} b */
const sameWords = (a, b)=>{
    if (a === undefined || b === undefined || a.length !== b.length)
    {
        return a === b;
    }
    for (let k = 0; k < a.length; k++)
    {
        if (a[k] !== b[k])
        {
            return false;
        }
    }
    return true;
};

const stageCounts = ()=>({
    /** Draws whose stage has a constant file. */
    draws: 0,
    /** Of them, those of a shader other than the draw's before. */
    switched: 0,
    /** Those whose shader reads a float register by an address, an integer, a boolean. */
    indexed: 0, readsInts: 0, readsBools: 0,
    /** Float registers bound, read, and read with other bits than at the shader's last draw. */
    registersBound: 0, registersRead: 0, registersChanged: 0,
    /** Draws by how many of those they changed (`CHANGED_BUCKETS`). */
    byChanged: CHANGED_BUCKETS.map(()=>0),
    /** Draws whose block is the draw's before, bit for bit, and whose block the frame had. */
    sameAsBefore: 0, metInFrame: 0,
    /** Bytes in the ring with a block a draw of floats, and of floats where they changed. */
    everyDraw: 0, whereChanged: 0,
    /** Bytes in the ring of the integers and booleans, were they laid at every draw. */
    intsAndBools: 0,
    /** Draws with a register of the floats that is not zero. */
    notZero: 0,
});

/** What `watchDraws` tells, counted. */
export function createDrawChanges(){
    const counts = { frames: 0, draws: 0, fixed: 0, vertex: stageCounts(), pixel: stageCounts(),
        samplers: { draws: 0, bound: 0, changed: 0, same: 0 } };
    /** @type {Record<'vertex' | 'pixel', { module: any, bits: any,
     *     byShader: WeakMap<object, Uint32Array>, met: Map<any, Set<string>> }>} */
    const last = {
        vertex: { module: null, bits: null, byShader: new WeakMap(), met: new Map() },
        pixel: { module: null, bits: null, byShader: new WeakMap(), met: new Map() },
    };
    /** @type {any[] | null} */
    let samplers = null;

    /**
     * @param {'vertex' | 'pixel'} which
     * @param {any} drawn  as `watchDraws` tells a stage
     */
    const stage = (which, { module, reads, bits })=>{
        const floats = bits.c;
        const read = reads.c;
        if (floats === undefined || read === undefined)
        {
            return;
        }
        const count = counts[which];
        const before = last[which];
        count.draws++;
        count.switched += before.module !== module ? 1 : 0;
        count.indexed += read.whole ? 1 : 0;
        const ints = (reads.ci?.registers.length ?? 0) > 0;
        const bools = (reads.cb?.registers.length ?? 0) > 0;
        count.readsInts += ints ? 1 : 0;
        count.readsBools += bools ? 1 : 0;
        count.registersBound += read.count;
        count.registersRead += read.registers.length;
        count.notZero += floats.some((/** @type {number} */ word)=>word !== 0) ? 1 : 0;
        const was = before.byShader.get(module);
        let changed = 0;
        for (const register of read.registers)
        {
            const at = register * 4;
            changed += was === undefined || was[at] !== floats[at] || was[at + 1] !== floats[at + 1]
                || was[at + 2] !== floats[at + 2] || was[at + 3] !== floats[at + 3] ? 1 : 0;
        }
        count.registersChanged += changed;
        count.byChanged[CHANGED_BUCKETS.findIndex(most=>changed <= most)]++;
        const same = before.module === module && sameWords(before.bits.c, floats)
            && (!ints || sameWords(before.bits.ci, bits.ci))
            && (!bools || sameWords(before.bits.cb, bits.cb));
        count.sameAsBefore += same ? 1 : 0;
        let met = before.met.get(module);
        if (met === undefined)
        {
            met = new Set();
            before.met.set(module, met);
        }
        const key = [floats.join(), ints ? bits.ci?.join() : '', bools ? bits.cb?.join() : '']
            .join('|');
        count.metInFrame += met.has(key) ? 1 : 0;
        met.add(key);
        const block = floats.length * 4;
        count.everyDraw += aligned(block);
        count.whereChanged += same ? 0
            : aligned(block + (ints ? INTS_BYTES : 0) + (bools ? BOOLS_BYTES : 0));
        count.intsAndBools += aligned(INTS_BYTES) + aligned(BOOLS_BYTES);
        before.byShader.set(module, floats);
        before.module = module;
        before.bits = bits;
    };

    return {
        /** @param {any} draw  as `watchDraws` tells it */
        draw(draw){
            counts.draws++;
            if (draw.pixel.bits.c === undefined)
            {
                counts.fixed++;
                return;
            }
            stage('vertex', draw.vertex);
            stage('pixel', draw.pixel);
            const now = (draw.groups[2]?.group.entries ?? [])
                .map((/** @type {any} */ entry)=>entry.resource);
            const count = counts.samplers;
            count.draws++;
            count.bound += now.length / 2;
            let changed = 0;
            for (let at = 0; at < now.length; at += 2)
            {
                changed += samplers?.[at] !== now[at] || samplers?.[at + 1] !== now[at + 1] ? 1 : 0;
            }
            count.changed += changed;
            count.same += changed === 0 && samplers?.length === now.length ? 1 : 0;
            samplers = now;
        },
        /** A frame ends: no block is kept past it. */
        frame(){
            counts.frames++;
            for (const one of [last.vertex, last.pixel])
            {
                one.module = null;
                one.met.clear();
            }
            samplers = null;
        },
        counts: ()=>structuredClone(counts),
    };
}

/**
 * The counts as lines, a frame's and a draw's.
 * @param {ReturnType<ReturnType<typeof createDrawChanges>['counts']>} counts
 */
export function changeLines(counts){
    const shaderDraws = counts.pixel.draws;
    if (counts.frames === 0 || shaderDraws === 0)
    {
        return [`constants: not measured (${counts.frames} frames, ${counts.draws} draws,`
            + ` ${shaderDraws} through shaders)`];
    }
    /** @param {number} part @param {number} whole */
    const share = (part, whole)=>`${(100 * part / Math.max(1, whole)).toFixed(1)} %`;
    const kb = (/** @type {number} */ bytes)=>`${(bytes / 1024 / counts.frames).toFixed(0)} KB`;
    const lines = [`constants over ${counts.frames} frames: ${(counts.draws / counts.frames)
        .toFixed(0)} draws a frame, ${(shaderDraws / counts.frames).toFixed(0)} of them through`
        + ' shaders'];
    for (const which of /** @type {const} */ (['vertex', 'pixel']))
    {
        const one = counts[which];
        const each = (/** @type {number} */ total)=>(total / Math.max(1, one.draws)).toFixed(1);
        lines.push(`  ${which}: a draw binds ${each(one.registersBound)} float registers, reads`
            + ` ${each(one.registersRead)}, ${each(one.registersChanged)} of them changed since`
            + ' its shader last drew',
        `    changed at a draw: ${CHANGED_BUCKETS.map((_, at)=>
            `${bucketName(at)}: ${share(one.byChanged[at], one.draws)}`).join(', ')}`,
        `    reads integers ${share(one.readsInts, one.draws)}, booleans`
            + ` ${share(one.readsBools, one.draws)}, floats by an address`
            + ` ${share(one.indexed, one.draws)} of the draws; another shader than the draw`
            + ` before ${share(one.switched, one.draws)}`,
        `    the block of the draw before again ${share(one.sameAsBefore, one.draws)}, one the`
            + ` frame had ${share(one.metInFrame, one.draws)}`,
        `    in the ring a frame: ${kb(one.everyDraw)} with floats at every draw,`
            + ` ${kb(one.whereChanged)} with a block where it changed; integers and booleans`
            + ` ${kb(one.intsAndBools)} at every draw`);
        if (one.notZero === 0)
        {
            lines.push(`    every ${which} register is zero: the capture lacks their values, and`
                + ' the changes above are not measured');
        }
    }
    const { draws, bound, changed, same } = counts.samplers;
    lines.push(`  samplers: ${(bound / draws).toFixed(1)} bound at a draw,`
        + ` ${(changed / draws).toFixed(1)} of them changed; all as the draw before's`
        + ` ${share(same, draws)}`);
    return lines;
}
