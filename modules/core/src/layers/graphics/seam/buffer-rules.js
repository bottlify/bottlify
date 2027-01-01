/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Whether a program leaves alone what its draws read, while asked for (`bufferRules`, a debugging
 * switch on a running program): the bytes of its dynamic buffers that a draw of this frame or the
 * last one read, and that are others since, by the lock they were written under. A graphics worker
 * that reads a buffer in place counts on the promise of NOOVERWRITE and on there being a lock.
 *
 * Every lock comes to the host while it is on, so that draws and locks are seen as the program
 * made them, and what draws read is copied: counts only, never beside a time. Direct3D 8 and 9.
 *
 * cold: works only while the switch is on, for a report.
 */

/** A frame's draws are kept for this many after it. */
const FRAMES_KEPT = 1;
const READONLY = 0x10, NOOVERWRITE = 0x1000, DISCARD = 0x2000;

/** @typedef {'noLock' | 'noOverwrite' | 'plain' | 'discard'} Under  how bytes were written */
/**
 * @typedef {{ name: string, draws: number, discards: number, times: Record<Under, number>,
 *     bytes: Record<Under, number> }} Rules  of a buffer: the reads of it by draws, the DISCARD
 *     locks over what was drawn, and how often bytes drawn were written, and how many
 * @typedef {{ from: number, to: number, frame: number }} Drawn
 * @typedef {{ rules: Rules, base: number, copy: Uint8Array, drawn: Drawn[], held: Under | null,
 *     locks: number, guest: any,
 *     watch: { take: (address: number, length: number) => number[] } }} Kept
 */

/** The one of them that holds all of `[from, to)`. @param {Drawn[]} drawn @param {number} from
 * @param {number} to */
const drawnWithin = (drawn, from, to)=>drawn.find(one=>one.from <= from && one.to >= to);

export class BufferRules {
    on = false;
    frame = 0;
    /** @type {Rules[]} */
    buffers = [];
    /** @type {WeakMap<object, Kept>} */
    #kept = new WeakMap();
    /** Buffers locked before a draw of them, and under what.
     * @type {WeakMap<object, { held: Under | null, locks: number }>} */
    #locks = new WeakMap();
    #other = 0;

    clear(){
        this.frame = 0;
        this.buffers = [];
        this.#kept = new WeakMap();
        this.#locks = new WeakMap();
    }

    /** Its lock: one it was under as the count began is taken for one with neither flag.
     * @param {any} buffer @returns {{ held: Under | null, locks: number }} */
    #lockOf(buffer){
        const known = this.#locks.get(buffer);
        const locks = buffer.lockCount ?? 0;
        return known ?? { held: locks > 0 ? 'plain' : null, locks };
    }

    presented(){
        this.frame++;
    }

    /** The buffer `#taken` reads for, and where in it. @type {Uint8Array} */
    #copy = new Uint8Array(0);
    #at = 0;
    /**
     * One piece of the program's memory taken into the copy, and what of it was other there.
     *
     * @param {number} base @param {number} done @param {Uint8Array} now
     */
    #taken = (base, done, now)=>{
        const at = this.#at + done;
        for (let k = 0; k < now.length; k++)
        {
            this.#other += this.#copy[at + k] === now[k] ? 0 : 1;
            this.#copy[at + k] = now[k];
        }
        return base;
    };
    /** @param {Kept} kept @param {number} from @param {number} length  of the buffer's bytes */
    #take({ guest, base, copy }, from, length){
        this.#copy = copy;
        this.#at = from;
        guest.foldBytes(base + from, length, this.#taken, base);
    }

    /**
     * What was drawn from and is other now, written under `under`.
     *
     * @param {Kept} kept @param {Under} under
     */
    #look(kept, under){
        const { base, drawn, copy, rules } = kept;
        kept.drawn = drawn.filter(one=>this.frame - one.frame <= FRAMES_KEPT);
        const pages = [...kept.watch.take(base, copy.length)];
        this.#other = 0;
        for (const page of pages)
        {
            const low = page * 4096 - base;
            for (const { from, to } of kept.drawn)
            {
                const at = Math.max(from, low);
                const length = Math.min(to, low + 4096) - at;
                length > 0 && this.#take(kept, at, length);
            }
        }
        if (this.#other > 0)
        {
            rules.times[under]++;
            rules.bytes[under] += this.#other;
        }
    }

    /** The counts of a buffer first drawn from. @param {any} buffer @returns {Rules} */
    #counted({ format, length, usage = 0 }){
        const rules = { name: `${format === undefined ? 'vertices' : 'indices'} of ${length} bytes,`
            + ` usage 0x${usage.toString(16)}`, draws: 0, discards: 0,
        times: { noLock: 0, noOverwrite: 0, plain: 0, discard: 0 },
        bytes: { noLock: 0, noOverwrite: 0, plain: 0, discard: 0 } };
        this.buffers.push(rules);
        return rules;
    }

    /** What is kept of a buffer on the memory it is on. @param {any} buffer @param {Rules} rules
     * @param {Kept['watch']} watch @param {any} guest @returns {Kept} */
    #begun(buffer, rules, watch, guest){
        const { held, locks } = this.#lockOf(buffer);
        return { rules, base: buffer.base, copy: new Uint8Array(buffer.length), drawn: [], watch,
            guest, held, locks };
    }

    /**
     * A draw made that reads `[from, to)` of a buffer.
     *
     * @param {any} buffer @param {number} from @param {number} to @param {any} guest
     * @param {((address: number, length: number) => Kept['watch'] | null) | null} [watchWrites]
     */
    drew(buffer, from, to, guest, watchWrites){
        const { base, length } = buffer;
        let kept = this.#kept.get(buffer);
        if (kept === undefined || kept.base !== base)
        {
            const watch = watchWrites?.(base, length) ?? null;
            if (watch === null)
            {
                return;
            }
            kept = this.#begun(buffer, kept?.rules ?? this.#counted(buffer), watch, guest);
            this.#kept.set(buffer, kept);
            watch.take(base, length);
        }
        this.#look(kept, kept.held ?? 'noLock');
        kept.rules.draws++;
        const end = Math.min(to, length);
        const same = drawnWithin(kept.drawn, from, end);
        if (same)
        {
            same.frame = this.frame;
        }
        else if (end > from)
        {
            kept.drawn.push({ from, to: end, frame: this.frame });
            this.#take(kept, from, end - from);
        }
    }

    /** A lock of a buffer taken. @param {any} buffer @param {number} flags */
    locked(buffer, flags){
        const kept = this.#kept.get(buffer);
        if (kept)
        {
            this.#look(kept, kept.held ?? 'noLock');
        }
        const on = kept ?? this.#lockOf(buffer);
        kept ?? this.#locks.set(buffer, on);
        on.locks++;
        if ((flags & READONLY) !== 0)
        {
            return;
        }
        on.held = (flags & NOOVERWRITE) !== 0 ? 'noOverwrite'
            : (flags & DISCARD) !== 0 ? 'discard' : 'plain';
        if (kept && on.held === 'discard' && kept.drawn.length > 0)
        {
            // Other memory, as far as the program is told: what was drawn is not under it.
            kept.rules.discards++;
            kept.drawn = [];
        }
    }

    /** One let go of. @param {any} buffer */
    unlocked(buffer){
        const kept = this.#kept.get(buffer);
        const on = kept ?? this.#locks.get(buffer);
        if (!on)
        {
            return;
        }
        if (kept)
        {
            this.#look(kept, kept.held ?? 'noLock');
        }
        on.locks = Math.max(on.locks - 1, 0);
        if (on.locks === 0)
        {
            on.held = null;
        }
    }
}

/** This thread's. */
export const bufferRules = new BufferRules();

/**
 * Turns the count on, from nothing, or off, or leaves it; answers what it came to until then as a
 * report's lines, or none while it was off.
 *
 * @param {boolean} [on] @param {BufferRules} [rules]
 * @returns {string[]}
 */
export function bufferRulesPlay(on, rules = bufferRules){
    const lines = rules.on ? rulesLines(rules) : [];
    if (on !== undefined)
    {
        rules.on = on;
        rules.clear();
    }
    return lines;
}

/** @param {Rules} one */
const broken = one=>one.times.noLock + one.times.noOverwrite > 0;

/** @param {Rules[]} buffers @param {Under} under */
const writtenUnder = (buffers, under)=>buffers.filter(one=>one.times[under] > 0).length;
/** @param {Rules[]} buffers @param {'draws' | 'discards'} what */
const total = (buffers, what)=>buffers.reduce((sum, one)=>sum + one[what], 0);
/** @param {Rules} one */
const said = ({ name, draws, times, bytes })=>`  ${name}: ${draws} reads, no lock ${times.noLock}`
    + ` times (${bytes.noLock} bytes), NOOVERWRITE ${times.noOverwrite} (${bytes.noOverwrite}),`
    + ` neither ${times.plain} (${bytes.plain})`;

/** The most buffers that break a rule said one by one. */
const SAID = 12;

/** @param {{ buffers: Rules[], frame: number }} rules */
export function rulesLines({ buffers, frame }){
    if (buffers.length === 0)
    {
        return ['buffers written after they were drawn from: not measured (no draw from a dynamic'
            + ` buffer in ${frame} frames)`];
    }
    const bad = buffers.filter(broken);
    const draws = total(buffers, 'draws');
    return [`buffers written after they were drawn from, ${frame} frames: of ${buffers.length} the`
        + ` program may write as it draws ${writtenUnder(buffers, 'noLock')} with no lock,`
        + ` ${writtenUnder(buffers, 'noOverwrite')} under NOOVERWRITE,`
        + ` ${writtenUnder(buffers, 'plain')} under a lock with neither flag; the first two have`
        + ` ${(100 * total(bad, 'draws') / draws).toFixed(1)} % of ${draws} reads by draws; DISCARD`
        + ` over what was drawn ${total(buffers, 'discards')} times`,
    ...bad.sort((a, b)=>b.draws - a.draws).slice(0, SAID).map(said)];
}
