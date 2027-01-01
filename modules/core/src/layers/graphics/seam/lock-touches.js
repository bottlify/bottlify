/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * lock-touches - what a program does with a render target it locks, for a report: whether the lock
 * must wait for the card's pixels. The rows' pages are held from it till the unlock (`holdPages`),
 * so the first access to each is met; one whose bytes differ then was written. Reads are met where
 * translated code tests them (`checkReads`, which the option turns on), the engine's own never.
 *
 * cold: a measurement asked for by an option, never in a run played.
 */

import { FNV_OFFSET, fnv1a } from '../../../system/hash.js';
import { SURFACE_TYPE } from '../d3d9/validity.js';

const PAGE = 4096;
/** Kinds told apart; the rest are not counted. */
const KINDS = 16;
/** Instructions between a lock and its unlock, as a report parts them; the rest are past the last. */
const SPANS = [500, 5000, 50_000, 500_000];
/** Calls between them a report names, the most made first. */
const NAMED = 8;

/**
 * How far the program has come: what it ran and the calls it made of the host, all its threads.
 *
 * @typedef {{ instructions: () => number, calls: () => number,
 *     named: (count: number) => string[] }} Progress
 */

/** @param {number} hash @param {number} _offset @param {Uint8Array} bytes */
const foldHash = (hash, _offset, bytes)=>fnv1a(bytes, hash);

/** @typedef {Pick<import('../../../system/port.js').Port, 'foldBytes'>} GuestBytes */
/** The rows a lock names. @typedef {{ top: number, bottom: number } | null} Rows */

/**
 * @typedef {{ name: string, locks: number, untouched: number, unheld: number, pages: number,
 *     touched: number, written: number, firstMs: number, heldMs: number, ran: number,
 *     most: number, spans: number[], calls: number, names: Map<string, number> }} Kind
 */

/**
 * @param {Object} deps
 * @param {{ watchPages?: (address: number, length: number, reader: any) => any,
 *     guest: GuestBytes }} deps.memory
 * @param {Progress | null} [deps.progress]
 * @param {() => number} [deps.now]
 */
export function createLockTouches({ memory, progress = null, now = ()=>performance.now() }){
    /** @type {Map<string, Kind>} */
    const kinds = new Map();
    /** The locks not watched, by why: none is passed over in silence. @type {Map<string, number>} */
    const missed = new Map();
    const miss = (/** @type {string} */ why)=>void missed.set(why, (missed.get(why) ?? 0) + 1);
    /** @type {WeakMap<object, { end: () => void }>} */
    const open = new WeakMap();
    /** @param {any} surface @param {number} flags */
    const kindOf = (surface, flags)=>{
        /** @type {{ desc?: any }} */
        const held = {};
        surface.GetDesc(held);
        const { Format, Width, Height } = held.desc ?? {};
        const name = `format ${Format} ${Width}x${Height} flags 0x${(flags >>> 0).toString(16)}`;
        const kind = kinds.get(name) ?? { name, locks: 0, untouched: 0, unheld: 0, pages: 0,
            touched: 0, written: 0, firstMs: 0, heldMs: 0, ran: 0, most: 0,
            spans: [0, 0, 0, 0, 0], calls: 0, names: new Map() };
        if (kinds.size < KINDS)
        {
            kinds.set(name, kind);
        }
        return kind;
    };
    /** @param {Kind} kind @param {number} ran  instructions @param {number} made  calls */
    const between = (kind, ran, made)=>{
        kind.ran += ran;
        kind.most = Math.max(kind.most, ran);
        const span = SPANS.findIndex(most=>ran <= most);
        kind.spans[span < 0 ? SPANS.length : span]++;
        kind.calls += made;
        for (const name of made > 0 ? progress?.named(made + 1).slice(0, -1) ?? [] : [])
        {
            kind.names.set(name, (kind.names.get(name) ?? 0) + 1);
        }
    };
    /** What a kind's line says of the program between a lock and its unlock. @param {Kind} kind
     * @param {number} seen */
    const ranLine = (kind, seen)=>{
        const spans = kind.spans.map((count, k)=>`${count} ${
            k < SPANS.length ? `to ${SPANS[k]}` : 'past it'}`).join(', ');
        const names = [...kind.names].sort((a, b)=>b[1] - a[1]).slice(0, NAMED)
            .map(([name, count])=>`${name} ${count}`).join(', ');
        return `; between them ${(kind.ran / seen).toFixed(0)} instructions of all threads, the`
            + ` most ${kind.most} (${spans}), ${(kind.calls / seen).toFixed(1)} calls of the host`
            + (names ? `: ${names}` : '');
    };
    /** @param {NonNullable<typeof memory.watchPages>} watchPages @param {any} surface  a target
     * @param {Rows} rows @param {Kind} kind */
    const watch = (watchPages, surface, rows, kind)=>{
        /** @type {{ desc?: any }} */
        const held = {};
        surface.GetDesc(held);
        const first = surface.base + (rows?.top ?? 0) * surface.pitch;
        const last = surface.base + (rows?.bottom ?? held.desc.Height) * surface.pitch;
        const from = Math.floor(first / PAGE) * PAGE;
        const length = Math.ceil((last - from) / PAGE) * PAGE;
        const touched = new Uint8Array(length / PAGE);
        /** What a page holds, as a number: read where it lies, nothing copied. */
        const sumOf = (/** @type {number} */ page)=>
            memory.guest.foldBytes(from + page * PAGE, PAGE, foldHash, FNV_OFFSET);
        const before = new Uint32Array(touched.length);
        for (let page = 0; page < before.length; page++)
        {
            before[page] = sumOf(page);
        }
        const began = now();
        const ranBefore = progress?.instructions() ?? 0;
        const callsBefore = progress?.calls() ?? 0;
        let firstAt = -1;
        let over = false;
        /** @param {number} address @param {number} bytes @param {boolean} mark */
        const reach = (address, bytes, mark)=>{
            const start = Math.max(0, Math.floor((address - from) / PAGE));
            const end = Math.min(touched.length, Math.ceil((address + bytes - from) / PAGE));
            let some = false;
            for (let page = start; page < end; page++)
            {
                some ||= touched[page] === 0;
                touched[page] ||= mark ? 1 : 0;
            }
            return some;
        };
        const hold = watchPages(from, length, {
            reads: (/** @type {number} */ address, /** @type {number} */ bytes)=>(!over
                && reach(address, bytes, false) ? 1 : -1),
            kindOf: ()=>'a locked target, watched',
            readsInPlace: ()=>!over,
            closed: ()=>over,
            claim: (/** @type {number} */ address, /** @type {number} */ bytes)=>{
                firstAt = firstAt < 0 ? now() : firstAt;
                reach(address, bytes, true);
                return true;
            },
        });
        kind.locks++;
        if (!hold || hold.untested)
        {
            miss('of a target whose pages could not be held');
            kind.unheld++;
            return;
        }
        hold.lend = 1;
        open.set(surface, { end(){
            over = true;
            // The unlock's own call, the last, is none of those between.
            const made = Math.max(0, (progress?.calls() ?? 0) - callsBefore - 1);
            const ran = (progress?.instructions() ?? 0) - ranBefore;
            hold.reader?.look?.();
            const ended = now();
            if (progress)
            {
                between(kind, ran, made);
            }
            const pages = touched.reduce((sum, one)=>sum + one, 0);
            // One not touched is as it was.
            const written = touched.reduce((sum, one, page)=>
                sum + (one === 1 && sumOf(page) >>> 0 !== before[page] ? 1 : 0), 0);
            kind.untouched += pages === 0 ? 1 : 0;
            kind.pages += touched.length;
            kind.touched += pages;
            kind.written += written;
            kind.firstMs += firstAt < 0 ? 0 : firstAt - began;
            kind.heldMs += ended - began;
        } });
    };
    /** @param {Promise<any>} hr @param {any} surface @param {Rows} rows @param {number} flags */
    const later = (hr, surface, rows, flags)=>
        hr.then(answer=>touches.after(answer, surface, rows, flags));
    const touches = {
        /**
         * A lock's answer, passed on, the lock watched from then where it was granted: a target's
         * comes once its pixels do.
         *
         * @param {any} hr @param {any} surface @param {Rows} rows @param {number} flags
         * @returns {any}
         */
        after(hr, surface, rows, flags){
            if (hr instanceof Promise)
            {
                return later(hr, surface, rows, flags);
            }
            hr === 0 ? touches.locked(surface, rows, flags) : miss('that were refused');
            return hr;
        },
        /**
         * A lock the program was given, its pixels there: called before it goes on.
         *
         * @param {any} surface @param {Rows} rows @param {number} flags  D3DLOCK
         */
        locked(surface, rows, flags){
            if (surface.kind !== SURFACE_TYPE.RENDER_TARGET)
            {
                miss(`of a ${surface.kind} surface, which waits for no pixels`);
                return;
            }
            if (!memory.watchPages)
            {
                miss('of a target, no pages to watch here');
                return;
            }
            watch(memory.watchPages, surface, rows, kindOf(surface, flags));
        },
        /** @param {any} surface  one whose lock ends */
        unlocked(surface){
            open.get(surface)?.end();
            open.delete(surface);
        },
        /** A line a kind of target and flags. */
        lines: ()=>[...kinds.values()].map(kind=>{
            const seen = kind.locks - kind.unheld;
            const met = seen - kind.untouched;
            const each = (/** @type {number} */ sum, /** @type {number} */ of, digits = 1)=>
                (of > 0 ? (sum / of).toFixed(digits) : 'not measured');
            return `${kind.name}: ${kind.locks} locks, ${kind.unheld} of them not watched, ${
                kind.untouched} never touched; of ${each(kind.pages, seen, 0)} pages a lock ${
                each(kind.touched, seen)} touched, ${each(kind.written, seen)} changed; the first ${
                each(kind.firstMs, met, 2)} ms after the lock, the unlock ${
                each(kind.heldMs, seen, 2)}${progress && seen > 0 ? ranLine(kind, seen) : ''}`;
        }).concat([...missed].map(([why, count])=>`NOT WATCHED: ${count} locks ${why}`)),
    };
    return touches;
}
