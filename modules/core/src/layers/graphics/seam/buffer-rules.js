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

    /**
     * Compares one piece of the program's memory with the copy, which then has what is there.
     *
     * @param {Uint8Array} copy @param {number} done @param {Uint8Array} now @param {number} at
     */
    #compare(copy, done, now, at){
        for (let k = 0; k < now.length; k++)
        {
            const place = at + done + k;
            this.#other += copy[place] === now[k] ? 0 : 1;
            copy[place] = now[k];
        }
        return copy;
    }

    /**
     * What was drawn from and is other now, written under `under`.
     *
     * @param {Kept} kept @param {Under} under
     */
    #look(kept, under){
        const { base, drawn, copy, rules, guest } = kept;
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
                length > 0 && guest.foldBytes(base + at, length,
                    (/** @type {Uint8Array} */ into, /** @type {number} */ done,
                        /** @type {Uint8Array} */ now)=>this.#compare(into, done, now, at), copy);
            }
        }
        if (this.#other > 0)
        {
            rules.times[under]++;
            rules.bytes[under] += this.#other;
        }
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
            const none = ()=>({ noLock: 0, noOverwrite: 0, plain: 0, discard: 0 });
            const rules = kept?.rules ?? { name: `${buffer.format === undefined ? 'vertices'
                : 'indices'} of ${length} bytes, usage 0x${(buffer.usage ?? 0).toString(16)}`,
            draws: 0, discards: 0, times: none(), bytes: none() };
            kept === undefined && this.buffers.push(rules);
            kept = { rules, base, copy: new Uint8Array(length), drawn: [], watch,
                guest, ...this.#lockOf(buffer) };
            this.#kept.set(buffer, kept);
            watch.take(base, length);
        }
        this.#look(kept, kept.held ?? 'noLock');
        kept.rules.draws++;
        const end = Math.min(to, length);
        const same = kept.drawn.find(one=>one.from <= from && one.to >= end);
        if (same)
        {
            same.frame = this.frame;
        }
        else if (end > from)
        {
            kept.drawn.push({ from, to: end, frame: this.frame });
            /** @param {Uint8Array} into @param {number} done @param {Uint8Array} now */
            const copied = (into, done, now)=>{
                into.set(now, from + done);
                return into;
            };
            guest.foldBytes(base + from, end - from, copied, kept.copy);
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

/** @param {{ buffers: Rules[], frame: number }} rules */
export function rulesLines({ buffers, frame }){
    if (buffers.length === 0)
    {
        return [`buffers written after they were drawn from: not measured (no draw from a dynamic`
            + ` buffer in ${frame} frames)`];
    }
    const draws = buffers.reduce((sum, one)=>sum + one.draws, 0);
    const count = (/** @type {Under} */ under)=>buffers.filter(one=>one.times[under] > 0).length;
    const bad = buffers.filter(broken);
    const share = 100 * bad.reduce((sum, one)=>sum + one.draws, 0) / draws;
    return [`buffers written after they were drawn from, ${frame} frames: of ${buffers.length}`
        + ` the program may write as it draws ${count('noLock')} with no lock,`
        + ` ${count('noOverwrite')} under`
        + ` NOOVERWRITE, ${count('plain')} under a lock with neither flag; the first two have`
        + ` ${share.toFixed(1)} % of ${draws} reads by draws; DISCARD over what was drawn`
        + ` ${buffers.reduce((sum, one)=>sum + one.discards, 0)} times`,
    ...[...bad].sort((a, b)=>b.draws - a.draws).slice(0, 12).map(one=>`  ${one.name}: ${one.draws}`
        + ` reads, no lock ${one.times.noLock} times (${one.bytes.noLock} bytes), NOOVERWRITE`
        + ` ${one.times.noOverwrite} (${one.bytes.noOverwrite}), neither ${one.times.plain}`
        + ` (${one.bytes.plain})`)];
}
