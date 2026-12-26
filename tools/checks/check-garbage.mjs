#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Fails on garbage a settled run did not make before. A run is to make none: the guest's
 * memory is open to every thread, and an object made at a step goes round it. Each scenario
 * (`garbage-run.mjs`) is one path of the engine run in node until it settles, and what each
 * thread allocated a step is held to `garbage-baseline.json`, the sites still to go:
 *
 * - objects by the function that made them, run without inlining so that the function is
 *   the same in every run. One that is not listed fails; one listed, past four times its
 *   bytes where the growth is more than 2 % of its thread's listed bytes; and one listed
 *   that makes none now, until `--write` takes it off;
 * - boxed numbers by thread, run as V8 compiles for production, since a number is boxed or
 *   not by what was inlined; they fail past a quarter over the listed and 100 bytes, in each
 *   of four runs. JavaScriptCore boxes none.
 *
 * Node sees less than a browser makes: Chrome's V8 keeps an integer without an object in 31 bits,
 * node's in 32. An address, a counter or a hash from 2^30 up is a number made in Chrome wherever
 * it is passed to a function not inlined, kept in a field or handed to `Atomics.store`, and none
 * here: that is what `--chrome` is for, and a game's own run (`run/thread-heaps.mjs`).
 *
 * How often the engine's loop waits in a step is the machine's, and which part of a wait makes
 * its garbage is how it was woken: its sites are held as one sum, to twice the listed, and that
 * and the numbers of a thread's turns by as many waits as a step has more than the listed, each
 * by the waits of its own pass: compiled otherwise, the loop waits at another rate.
 *
 * The engine's thread also makes garbage on purpose: a run that does not find it under its
 * maker's name says it could not measure.
 *
 * A small site shows in some windows and not in others, by V8's sampling: what eight of ten
 * runs had is on the list, so that a rare steady reading of it accuses nobody. One that fewer
 * had - a region formed late, a frame weighed in one run and not the next - is listed under
 * `sometimes`: it may make what it is listed with, and nothing.
 *
 * An unlisted site that most windows have, in too few samples to tell a step's from chance, is in
 * doubt: the program is run with longer windows, up to `LONGER`'s last, until it is clear whether
 * an ordinary window has `SURE` samples of it, and one that has is accused if another such run has
 * it too. One not decided fails. What stops as V8 warms up is cleared so: a longer window sees it.
 *
 * The list only shrinks: `--write` lowers a site or takes it off, by the median of five runs,
 * and never adds one. `--anew` makes it anew by the largest of five runs, for a merge of others'
 * code: a site that moves by half between runs is not accused by the next.
 * A listed site past half as much again is named at every run, and by --anew against the list it
 * replaces, without failing: the room of four times is for what runs vary by.
 * An entry its owner has still to read, new or grown and taken in, stands in the thread's
 * `unread` with whose it is and what it was: said at every run, no failure, and taken off by hand
 * once read, or with its site.
 * The amounts are held loosely, as the turns a machine idles through a step vary, and what a
 * run is accused of has to stand in a second one.
 *
 * `--chrome` holds the same scenes on a page of a headless browser to a list of its own
 * (`garbage-chrome-baseline.json`), by hand and before main: 10 minutes. It says
 * of each site it accuses whether node makes it too or it is Chrome's alone.
 *
 * `--part 2/4`: a quarter of the scenarios, each run of its own: the four together are all of them,
 * once. A list being written is written after each scenario, so one cut short keeps what it did.
 *
 *     node tools/checks/check-garbage.mjs [scenario...] [--part N/OF] [--chrome]
 *         [--write | --anew] [--list]
 */

import { execFile } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { launch, shutdown } from '../lib/browser.mjs';
import { commitHere } from '../lib/commit.mjs';
import { REPO_ROOT, isMain, option } from '../lib/common.mjs';

/** Where a scene runs, and the list it is held to. */
const PLACES = {
    node: { run: './garbage-run.mjs', list: './garbage-baseline.json' },
    chrome: { run: './garbage-page.mjs', list: './garbage-chrome-baseline.json' },
};
/** @typedef {keyof typeof PLACES} Place */
/** Sites named of a thread whose boxed numbers grew, the largest first. */
const NAMED_BOXES = 5;

/**
 * How far past its listed bytes a site may read before it has grown: some read two to three
 * times over from run to run. A new site is held strictly.
 */
const GROWN = 4;
/** And the share of its thread's listed bytes a site's growth has to be. */
const WEIGHS = 0.02;
/**
 * Past how much more than listed a site is named, no failure: the room above is for what a run
 * varies by, and a growth within it is not to be silent. And its least share of its thread.
 */
const NAMED_GROWTH = 1.5;
const NAMED_SHARE = 0.005;
/** Runs `--write` takes the median of. */
const WRITTEN_BY = 5;
/** The share of them that have a site for `--anew` to list it. */
const MOST = 0.8;
/**
 * How far past its listed boxed numbers a thread may read: a quarter, and these bytes more, for
 * a program whose step is one host call. A doubling passed under a site's four times.
 */
const NUMBERS_GROWN = 1.25;
const NUMBERS_FLOOR = 100;
/**
 * Runs that have to agree on grown numbers. Two are not enough: a program of threads read up to
 * 1.8 times its median in one run of five, one of sound 1.4, and what grew is in every run. So
 * with a listed site that makes none: a rare miss of the translator's is in no run of some.
 */
const NUMBERS_AGREED = 4;
/** What makes its garbage a wait and not a step: the bell, the link and the answer slept for. */
const WAITED = new RegExp('^(.* cellar/src/(bell|wake|link)\\.js'
    + '|.* modules/core/src/system/run-link\\.js'
    + '|answered modules/core/src/layers/bridge/internal/callback\\.js)$');
/** How far past the listed its waits may read, taken together and for as many of them. */
const WAITS_GROWN = 2;
/** Samples in every window for a site to be a step's: fewer is chance. */
const STEADY = 4;
/**
 * How many times longer the windows are when a site is in doubt, one run after the other. The
 * last is the ceiling: 29 s of windows, where one sample in each short window is sixteen.
 */
const LONGER = [4, 16];
/**
 * Samples an ordinary window has of a site that is to be accused, by the longer ones: with one, a
 * list made of runs of three windows has it. A rarer one may be as old as the program and on no
 * list, and in windows long enough everything the engine does now and then is steady.
 */
const SURE = 1;
/**
 * Samples a listed site's bytes should have given for none to say it is gone. Many: V8 makes
 * a small object in one run and does without it in the next, by how it optimised.
 */
const GONE = 100;
/** What an accusation of boxed numbers calls them, and that of a listed site not there. */
const NUMBERS = 'bytes of boxed numbers';
const GONE_SAID = 'take it off (--write)';
/** Words of one of the objects a run makes on purpose: three of its own and four fields. */
export const KNOWN_WORDS = 7;
/** The windows of a run. */
export const WINDOWS = 3;
/** Bytes between two samples, at which a boxed number is told from an object. */
export const INTERVAL = 1064;

/**
 * Whether a window found what was made in it on purpose, to within a half: read under another
 * name - its maker inlined - or not at all, no site of the window can be trusted.
 * @param {number} seen  objects the samples stand for @param {number} made
 */
export const seesWhatItMade = (seen, made)=>made > 0 && Math.abs(seen / made - 1) < 0.5;

/**
 * @typedef {{ sites: Record<string, number>, sometimes?: Record<string, number>,
 *     unread?: Record<string, string>,
 *     numbers: number, waits?: number,
 *     numbersWaits?: number }} Listed  bytes a step, and the engine's waits a step they were
 *     read at: the sites' in the one pass, the numbers' in the other
 * @typedef {{ bytes: number, line: number, steady: boolean, everywhere?: boolean,
 *     often?: boolean, samples?: number }} Made  `everywhere`: in every window, in however few
 *     samples, `often`: in most; `steady`: in enough of them; `samples`: of all the windows
 * @typedef {{ sites: Map<string, Made>, numbers: number, grain: number, waits?: number,
 *     numbersWaits?: number, boxes?: Map<string, Made> }} Measured  `boxes`: the numbers by
 *     site, named where their sum has grown; `grain`: the bytes a step one sample stands for over
 *     the whole run; `waits` a step, of the pass that names objects and of that of numbers
 * @typedef {{ steps: number, waits?: number,
 *     sites: { site: string, bytes: number, samples: number }[] }} Window
 */

/**
 * A thread's sites over the windows of a settled run, in bytes a step: the median window's,
 * steady where every window has it. What came once - a table grown, code compiled - is in
 * one window and is no step's.
 * @param {Window[]} windows @returns {Map<string, Made>}
 */
export function settled(windows){
    /** @type {Map<string, { line: number, each: { bytes: number, samples: number }[] }>} */
    const all = new Map();
    for (const { steps, sites } of windows)
    {
        /** @type {Map<string, { bytes: number, samples: number }>} */
        const here = new Map();
        for (const { site, bytes, samples } of sites)
        {
            // Two functions of one name in a file are one entry: a line moves with any edit.
            const [, name, line] = /** @type {string[]} */ (/^(.*?)(?::(\d+))?$/.exec(site));
            const sum = here.get(name) ?? { bytes: 0, samples: 0 };
            here.set(name, sum);
            sum.bytes += bytes / steps;
            sum.samples += samples;
            if (!all.has(name))
            {
                all.set(name, { line: Number(line ?? 0), each: [] });
            }
        }
        for (const [name, sum] of here)
        {
            all.get(name)?.each.push(sum);
        }
    }
    return new Map([...all].map(([name, { line, each }])=>{
        const bytes = windows.map((_, at)=>each[at]?.bytes ?? 0).sort((a, b)=>a - b);
        const everywhere = each.length === windows.length;
        return [name, { bytes: bytes[bytes.length >> 1], line, everywhere,
            often: each.length > windows.length / 2,
            samples: each.reduce((sum, { samples })=>sum + samples, 0),
            steady: everywhere && each.every(one=>one.samples >= STEADY) }];
    }));
}

/**
 * Whether a listed site makes nothing now: no window has it, by a run long enough to have
 * seen it. One a window has is not gone, whatever the median window's bytes.
 * @param {string} site @param {number} bytes  listed
 * @param {Map<string, Made>} sites @param {number} grain
 */
const gone = (site, bytes, sites, grain)=>!sites.has(site) && bytes > GONE * grain;

const shown = (/** @type {number} */ bytes)=>String(Number(bytes.toPrecision(3)));

/** What is said of a site that is not listed. @param {string} thread @param {string} site
 * @param {{ bytes: number, line: number }} made */
const unlisted = (thread, site, { bytes, line })=>
    `${thread}: ${site}:${line} allocates ${shown(bytes)} bytes a step and is not listed`;

/** By how much a step waited more often than the list's, one where it did not or none is known.
 * @param {number | undefined} waits @param {number | undefined} listed */
const more = (waits, listed)=>(waits && listed ? Math.max(1, waits / listed) : 1);

/**
 * What a scenario's threads made that its list does not allow, a line each.
 * @param {Record<string, Measured>} measured @param {Record<string, Listed>} listed
 * @returns {string[]}
 */
export function judge(measured, listed){
    const found = [];
    for (const [thread, { sites, numbers, grain, waits, numbersWaits }] of
        Object.entries(measured))
    {
        const list = listed[thread];
        if (!list)
        {
            found.push(`${thread}: a thread that is not listed`);
            continue;
        }
        const whole = Object.values(list.sites).reduce((sum, bytes)=>sum + bytes, 0);
        // A wait's own are one figure: which of them makes its garbage is how it was woken.
        const slept = Object.entries(list.sites).reduce((sum, [site, bytes])=>
            sum + (WAITED.test(site) ? bytes : 0), 0) * more(waits, list.waits);
        let sleeping = 0;
        const sleeps = [...sites.keys()].some(site=>WAITED.test(site));
        for (const [site, { bytes, line, steady }] of sites)
        {
            if (WAITED.test(site))
            {
                sleeping += steady ? bytes : 0;
                continue;
            }
            const allowed = list.sites[site] ?? list.sometimes?.[site];
            if (steady && allowed === undefined)
            {
                found.push(unlisted(thread, site, { bytes, line }));
            }
            else if (steady && bytes > GROWN * allowed && bytes - allowed > WEIGHS * whole)
            {
                found.push(`${thread}: ${site}:${line} allocates ${shown(bytes)} bytes a step, `
                    + `${allowed} listed`);
            }
        }
        if (sleeping > WAITS_GROWN * slept && sleeping - slept > WEIGHS * whole)
        {
            found.push(`${thread}: its waits allocate ${shown(sleeping)} bytes a step, `
                + `${shown(slept)} listed for as many`);
        }
        for (const [site, bytes] of Object.entries(list.sites))
        {
            if (!(sleeps && WAITED.test(site)) && gone(site, bytes, sites, grain))
            {
                found.push(`${thread}: ${site} is listed with ${bytes} bytes a step and makes`
                    + ` none: ${GONE_SAID}`);
            }
        }
        if (numbers > NUMBERS_GROWN * list.numbers * more(numbersWaits, list.numbersWaits)
            + NUMBERS_FLOOR)
        {
            found.push(`${thread}: ${shown(numbers)} ${NUMBERS} a step, `
                + `${list.numbers} listed`);
        }
    }
    for (const thread of Object.keys(listed))
    {
        if (!measured[thread])
        {
            found.push(`${thread}: not measured: the run had none`);
        }
    }
    return found;
}

/**
 * The listed sites that make more than they are listed with and are not accused, a line each.
 * @param {Record<string, Measured>} measured @param {Record<string, Listed>} listed
 * @param {string} [by]  what the figure is of
 */
export const grownLines = (measured, listed, by = 'the median of five runs')=>
    Object.entries(measured)
        .flatMap(([thread, { sites }])=>{
            const list = listed[thread]?.sites ?? {};
            const whole = Object.values(list).reduce((sum, bytes)=>sum + bytes, 0);
            return [...sites].filter(([site, { bytes }])=>list[site] !== undefined
            && !WAITED.test(site) && bytes > NAMED_GROWTH * list[site]
            && bytes - list[site] > NAMED_SHARE * whole)
                .map(([site, { bytes, line }])=>`grown, ${thread}: ${site}:${line} allocates ${
                    shown(bytes)} bytes a step by ${by}, ${list[site]} listed`);
        });

/** @param {string} name @param {number | undefined} one @param {number | undefined} other */
const least = (name, one, other)=>(one === undefined || other === undefined ? {}
    : { [name]: Math.min(one, other) });

/**
 * Two runs of a scenario as one that has only what both have, the less of each, and lacks
 * only what both lack. How often a thread slept in a step is the machine's, and makes a wait's
 * site read several times over; a frame's GPU times are asked for in one run and not the next.
 * @param {Record<string, Measured>} one @param {Record<string, Measured>} other
 * @returns {Record<string, Measured>}
 */
export const agreed = (one, other)=>Object.fromEntries(Object.entries(one)
    .filter(([thread])=>other[thread])
    .map(([thread, { sites, boxes, numbers, grain, waits, numbersWaits }])=>{
        const there = other[thread];
        return [thread, { ...least('waits', waits, there.waits),
            ...least('numbersWaits', numbersWaits, there.numbersWaits),
            numbers: Math.min(numbers, there.numbers), ...boxes ? { boxes } : {},
            // One sample of both together: a run more adds its own steps, no more.
            grain: 1 / (1 / grain + 1 / there.grain), sites: new Map([...there.sites, ...sites].map(([site, made])=>{
                const [a, b] = [sites.get(site), there.sites.get(site)];
                return [site, { line: made.line, bytes: Math.min(a?.bytes ?? 0, b?.bytes ?? 0),
                    steady: Boolean(a?.steady && b?.steady),
                    everywhere: Boolean(a?.everywhere && b?.everywhere),
                    often: Boolean(a?.often && b?.often) }];
            })) }];
    }));

/** @typedef {{ thread: string, site: string, made: Made }} Doubt */

/**
 * The sites a run can neither accuse nor clear: not listed, in most windows, and in one of them
 * in fewer samples than a step's has. A wait's are held as one sum and are none of these.
 * @param {Record<string, Measured>} measured @param {Record<string, Listed>} listed
 * @returns {Doubt[]}
 */
export const doubted = (measured, listed)=>Object.entries(measured).flatMap(([thread, { sites }])=>
    [...sites].filter(([site, { steady, often }])=>often && !steady && listed[thread]
        && listed[thread].sites[site] === undefined
        && listed[thread].sometimes?.[site] === undefined && !WAITED.test(site))
        .map(([site, made])=>({ thread, site, made })));

/**
 * Whether windows so many times longer show `SURE` samples of a site for each ordinary one: null
 * where they are within what chance does, two deviations, and longer ones are to come.
 * @param {Made | undefined} made @param {number} longer
 */
function isSure(made, longer){
    if (!made?.everywhere)
    {
        return false;
    }
    const wanted = SURE * WINDOWS * longer;
    const over = /** @type {number} */ (made.samples) - wanted;
    return longer !== LONGER.at(-1) && Math.abs(over) < 2 * Math.sqrt(wanted) ? null : over >= 0;
}

/**
 * What longer windows say of the sites in doubt, a line for each that is not cleared. A site
 * accused is so in two of the longer runs: V8 makes a small object in one run and does without it
 * in the next, and that is no one's change.
 * @param {Doubt[]} doubts
 * @param {(longer: number) => Promise<Record<string, Map<string, Made>>>} measureLonger
 *     each thread's sites, by how many times longer the windows are
 */
export async function decide(doubts, measureLonger){
    /** @type {Doubt[]} */
    let sure = [];
    let left = doubts;
    for (const longer of LONGER)
    {
        if (left.length === 0)
        {
            break;
        }
        const sites = await measureLonger(longer);
        /** @type {Doubt[]} */
        const still = [];
        for (const doubt of left)
        {
            const { thread, site } = doubt;
            const made = sites[thread]?.get(site);
            const is = sites[thread] ? isSure(made, longer) : null;
            if (is)
            {
                sure.push({ ...doubt, made: /** @type {Made} */ (made) });
            }
            else if (is === null)
            {
                still.push({ ...doubt, made: made ?? doubt.made });
            }
        }
        left = still;
    }
    if (sure.length > 0)
    {
        const again = await measureLonger(LONGER[0]);
        sure = sure.filter(({ thread, site })=>!again[thread]
            || isSure(again[thread].get(site), LONGER[0]) !== false);
    }
    return [...sure.map(({ thread, site, made })=>unlisted(thread, site, made)),
        ...left.map(({ thread, site, made })=>`${thread}: ${site}:${made.line} is not decided: ${
            shown(made.bytes)} bytes a step, not listed, and its thread was not there in the longer`
            + ' windows')];
}

/**
 * Several runs of a scenario as one: each site and each thread's numbers at the runs' median, a
 * run without a site counted as none. One run is no measure to write: ten entries set by a low
 * reading each accused an ordinary run later.
 * @param {Record<string, Measured>[]} runs @returns {Record<string, Measured>}
 */
export function medianOf(runs){
    const middle = (/** @type {number[]} */ values)=>values.sort((a, b)=>a - b)[
        values.length >> 1];
    return Object.fromEntries(Object.keys(runs[0]).filter(thread=>runs.every(run=>run[thread]))
        .map(thread=>{
            const of = runs.map(run=>run[thread]);
            const names = new Set(of.flatMap(({ sites })=>[...sites.keys()]));
            const slept = (/** @type {'waits' | 'numbersWaits'} */ pass)=>{
                const waits = of.flatMap(one=>one[pass] ?? []);
                return waits.length > 0 ? { [pass]: middle(waits) } : {};
            };
            return [thread, { ...slept('waits'), ...slept('numbersWaits'),
                numbers: middle(of.map(({ numbers })=>numbers)),
                grain: of.reduce((sum, { grain })=>sum + grain, 0) / of.length ** 2,
                sites: new Map([...names].map(site=>{
                    const made = of.map(({ sites })=>sites.get(site));
                    return [site, { line: /** @type {Made} */ (made.find(Boolean)).line,
                        bytes: middle(made.map(one=>one?.bytes ?? 0)),
                        steady: made.every(one=>one?.steady) }];
                })) }];
        }));
}

/** The waits a list keeps, of a thread that has them. @param {Listed | Measured} of */
const waitsOf = ({ waits, numbersWaits })=>({
    ...waits ? { waits: Number(shown(waits)) } : {},
    ...numbersWaits ? { numbersWaits: Number(shown(numbersWaits)) } : {} });

/**
 * A list with the marks for owners of the one before it, where their entries stand still;
 * `numbers` is the thread's own.
 * @param {Listed} now @param {Listed | undefined} before @returns {Listed}
 */
const marked = (now, before)=>{
    const left = Object.entries(before?.unread ?? {}).filter(([site])=>site === 'numbers'
        || now.sites[site] !== undefined || now.sometimes?.[site] !== undefined);
    return { ...now, ...left.length > 0 ? { unread: Object.fromEntries(left) } : {} };
};

/** The lines of a scenario's marks. @param {Record<string, Listed>} listed */
export const unreadLines = listed=>Object.entries(listed).flatMap(([thread, { unread }])=>
    Object.entries(unread ?? {}).map(([site, owner])=>`unread, ${thread}: ${site}: ${owner}`));

/** A list's `sometimes`, of a thread that has any. @param {[string, number][]} sites */
const sometimesOf = sites=>(sites.length > 0 ? { sometimes: Object.fromEntries(sites) } : {});

/**
 * The list with what is gone taken off and what fell lowered; nothing added, nothing raised.
 * @param {Record<string, Measured>} measured @param {Record<string, Listed>} listed
 * @returns {Record<string, Listed>}
 */
export function shrink(measured, listed){
    return Object.fromEntries(Object.entries(listed).map(([thread, list])=>{
        const now = measured[thread];
        return [thread, !now ? list : marked({
            sites: Object.fromEntries(Object.entries(list.sites)
                .filter(([site, bytes])=>!gone(site, bytes, now.sites, now.grain))
                .map(([site, bytes])=>{
                    const made = now.sites.get(site);
                    // Within what a run varies by, the larger stays: the least of many
                    // runs would accuse the next one, and so would none for a site seen
                    // now and then.
                    return [site, made?.bytes && bytes >
                        Math.max(GROWN * made.bytes, GONE * now.grain)
                        ? Number(shown(made.bytes)) : bytes];
                })),
            ...sometimesOf(Object.entries(list.sometimes ?? {})
                .filter(([site])=>now.sites.has(site))),
            numbers: list.numbers > GROWN * now.numbers ? Number(shown(now.numbers))
                : list.numbers,
            ...waitsOf(list) }, list)];
    }));
}

/**
 * The list made anew (`--anew`): what most of several runs have, each at the largest of them, and
 * beside it what fewer have in most of their windows (`sometimes`). A run past what a site may
 * grow by was a burst of its own, and the median stands. A merge brings others'
 * code, whose garbage was no part of the list before; from the new one on it only shrinks again.
 * @param {Record<string, Measured>[]} runs
 * @param {Record<string, Listed>} [before]  the list there is, whose marks stay
 * @returns {Record<string, Listed>}
 */
export function anew(runs, before = {}){
    return Object.fromEntries(Object.entries(medianOf(runs)).map(([thread, made])=>{
        const { sites } = made;
        const all = [...sites.keys()].map(site=>{
            const seen = runs.filter(run=>run[thread].sites.has(site));
            const read = seen.map(run=>/** @type {Made} */ (run[thread].sites.get(site)).bytes)
                .filter(bytes=>bytes > 0).sort((a, b)=>a - b);
            const [middle, largest] = [read[read.length >> 1] ?? 0, read.at(-1) ?? 0];
            return { site, most: seen.length >= runs.length * MOST,
                told: seen.some(run=>{
                    const { steady, often } = /** @type {Made} */ (run[thread].sites.get(site));
                    return steady || often;
                }), bytes: largest > GROWN * middle ? middle : largest };
        }).filter(({ bytes })=>bytes > 0).sort((a, b)=>(a.site < b.site ? -1 : 1));
        const listed = (/** @type {typeof all} */ some)=>some.map(({ site, bytes })=>
            /** @type {[string, number]} */ ([site, Number(shown(bytes))]));
        return [thread, marked({ sites: Object.fromEntries(listed(all.filter(({ most })=>most))),
            ...sometimesOf(listed(all.filter(({ site, most, told })=>
                !most && told && !WAITED.test(site)))),
            numbers: Number(shown(Math.max(...runs.map(run=>run[thread].numbers)))),
            ...waitsOf(made) }, before[thread])];
    }));
}

/**
 * A site outside the tree and its packages is a folder of this machine: the list would name
 * nothing on another. @param {Record<string, Record<string, Listed>>} scenarios
 */
export function refuseOutside(scenarios){
    const outside = Object.values(scenarios).flatMap(threads=>Object.values(threads))
        .flatMap(({ sites, sometimes })=>Object.keys({ ...sites, ...sometimes }))
        .filter(site=>/ (\.\.\/|\/)/.test(site));
    if (outside.length > 0)
    {
        throw new Error(`the list is not written, it would name this machine's folders: ${
            outside.join(', ')}`);
    }
}

/** The engine's code as a player has it (`lib/shipped-form.mjs`). */
const SHIPPED = ['--import', new URL('../lib/shipped-form.mjs', import.meta.url).href];

/**
 * V8's flags of the pass that names an object's function: nothing inlined into another, and
 * a function optimised after a few hundred calls, not thousands, so that one called once a
 * frame settles in seconds, and in the same tier every run.
 */
const NAMED = ['--no-turbo-inlining', '--no-maglev-inlining', '--invocation-count-for-maglev=100',
    '--invocation-count-for-turbofan=400', '--invocation-count-for-osr=100'];

/**
 * One pass of a scenario, in a node of its own: each thread's windows.
 * @param {string} scenario @param {'objects' | 'numbers'} what
 * @param {Place} place @param {number} [longer]  how many times longer the windows are
 * @returns {Promise<Record<string, Window[]>>}
 */
export async function runOf(scenario, what, place, longer = 1){
    const run = [fileURLToPath(new URL(PLACES[place].run, import.meta.url)), scenario, what,
        String(longer)];
    const flags = what === 'objects' ? NAMED : [];
    return JSON.parse((await promisify(execFile)(process.execPath,
        place === 'chrome' ? [...run, ...flags] : [...SHIPPED, ...flags, ...run],
        { cwd: REPO_ROOT, maxBuffer: 1 << 28 })).stdout);
}

/**
 * A scenario measured, both passes, one after the other: they time nothing but would take
 * the processor from each other's executors.
 * @param {string} scenario @param {Place} [place] @returns {Promise<Record<string, Measured>>}
 */
export async function measure(scenario, place = 'node'){
    const objects = await runOf(scenario, 'objects', place);
    const numbers = await runOf(scenario, 'numbers', place);
    const waits = (/** @type {Window[] | undefined} */ windows)=>windows?.[0]?.waits === undefined
        ? undefined : windows.map(one=>one.waits ?? 0).sort((a, b)=>a - b)[windows.length >> 1];
    return Object.fromEntries(Object.keys(objects).map(thread=>[thread, {
        waits: waits(objects[thread]), numbersWaits: waits(numbers[thread]),
        sites: settled(objects[thread]), boxes: settled(numbers[thread] ?? []),
        grain: INTERVAL / objects[thread]
            .reduce((/** @type {number} */ sum, /** @type {Window} */ one)=>sum + one.steps, 0),
        numbers: [...settled(numbers[thread] ?? []).values()]
            .reduce((sum, { bytes, steady })=>sum + (steady ? bytes : 0), 0) }]));
}

/**
 * A scenario held to its list: measured, and where that accuses it, measured once more; what is
 * in doubt after that, by longer windows.
 * @param {string} scenario @param {Record<string, Listed>} listed @param {Place} [place]
 */
export async function check(scenario, listed, place = 'node'){
    const { measured, found } = await accused(scenario, listed, place);
    const decided = await decide(doubted(measured, listed), async longer=>
        Object.fromEntries(Object.entries(await runOf(scenario, 'objects', place, longer))
            .map(([thread, windows])=>[thread, settled(windows)])));
    const all = [...found, ...decided];
    return { measured, found: all.length === 0 ? all : whose(all, measured,
        place === 'chrome' ? await measure(scenario) : null) };
}

/**
 * What a run is accused of with the sites of the numbers a thread boxed, the largest, and of a
 * browser's each site with whether node makes it too: one that is not Chrome's alone is found by
 * node's own list, and hunted there.
 * @param {string[]} found @param {Record<string, Measured>} measured
 * @param {Record<string, Measured> | null} node  the same scene there, for a browser's
 */
export function whose(found, measured, node){
    /** @param {string} thread @param {string} site @param {'sites' | 'boxes'} what */
    const said = (thread, site, what)=>{
        const bytes = node?.[thread]?.[what]?.get(site)?.bytes ?? 0;
        return !node ? '' : bytes > 0 ? `; IN NODE TOO, ${shown(bytes)} bytes a step`
            : '; CHROME\'S ALONE';
    };
    return found.flatMap(line=>{
        const [, thread, site] = /^(.+?): (?:(.+):\d+ (?:allocates|is not decided))?/
            .exec(line) ?? [];
        if (site)
        {
            return [line + said(thread, site, 'sites')];
        }
        const boxes = line.includes(NUMBERS) ? measured[thread]?.boxes ?? [] : [];
        return [line, ...[...boxes].sort((a, b)=>b[1].bytes - a[1].bytes).slice(0, NAMED_BOXES)
            .map(([name, { bytes, line: at }])=>`    ${name}:${at} ${shown(bytes)}${
                said(thread, name, 'boxes')}`)];
    });
}

/** What two runs accuse a scenario of. @param {string} scenario
 * @param {Record<string, Listed>} listed @param {Place} place */
async function accused(scenario, listed, place){
    const measured = await measure(scenario, place);
    if (judge(measured, listed).length === 0)
    {
        return { measured, found: [] };
    }
    let both = agreed(measured, await measure(scenario, place));
    let found = judge(both, listed);
    for (let runs = 2; runs < NUMBERS_AGREED && found.length > 0
        && found.every(line=>line.includes(NUMBERS) || line.includes(GONE_SAID)); runs++)
    {
        both = agreed(both, await measure(scenario, place));
        found = judge(both, listed);
    }
    return { measured: both, found };
}

/** What `--write` goes by. @param {string} scenario @param {Place} place */
async function rewritten(scenario, place){
    /** @type {Record<string, Measured>[]} */
    const runs = [];
    for (let run = 0; run < WRITTEN_BY; run++)
    {
        runs.push(await measure(scenario, place));
    }
    return { measured: medianOf(runs), runs, found: /** @type {string[]} */ ([]) };
}

/** @param {Place} [place] @returns {Record<string, Record<string, Listed>>} */
export const baseline = (place = 'node')=>JSON.parse(readFileSync(
    new URL(PLACES[place].list, import.meta.url), 'utf8')).scenarios;

/**
 * A part of a list by its place, `2/4` the second of four: the parts together are the whole, each
 * of it once. All of it where no part is asked for.
 * @template T @param {T[]} all @param {string | undefined} part @returns {T[]}
 */
export function partOf(all, part){
    if (part === undefined)
    {
        return all;
    }
    const [, n, of] = (/^([1-9]\d*)\/([1-9]\d*)$/.exec(part) ?? []).map(Number);
    if (!(n <= of) || of > all.length)
    {
        throw new Error(`no part ${part} of ${all.length}: 1/4 is the first of four`);
    }
    return all.filter((_, at)=>at % of === n - 1);
}

/**
 * What the list is written on: the waits in it are Cellar's, and its version says less than the
 * commit of the tree linked in, where it is one. @param {Place} place
 */
async function madeOn(place){
    const at = dirname(fileURLToPath(import.meta.resolve('@bottlify/cellar')));
    const { version } = JSON.parse(readFileSync(join(at, '../package.json'), 'utf8'));
    // Installed from npm it has no commit: the version is its name.
    const by = { cellar: version, commit: commitHere(at), node: process.version };
    if (place === 'node')
    {
        return by;
    }
    const browser = await launch();
    await shutdown(browser);
    return { ...by, browser: browser.browser.replace(/ \(.*/, '') };
}

if (isMain(import.meta.url))
{
    const argv = process.argv.slice(2);
    const place = argv.includes('--chrome') ? 'chrome' : 'node';
    const listed = baseline(place);
    const writes = argv.includes('--write') || argv.includes('--anew');
    const part = option(argv, '--part', undefined);
    const named = argv.filter(arg=>!arg.startsWith('--') && arg !== part);
    for (const scenario of partOf(named.length > 0 ? named : Object.keys(listed), part))
    {
        if (!listed[scenario])
        {
            throw new Error(`no scenario ${scenario}: one of ${Object.keys(listed).join(', ')}`);
        }
        const { measured, runs, found: held } = writes ? await rewritten(scenario, place)
            : { runs: [], ...await check(scenario, listed[scenario], place) };
        // Against the list as it stood: of --anew's five runs, by their median.
        const grown = grownLines(measured, listed[scenario], writes ? undefined
            : 'this run, and five may not have it (--anew --list)');
        if (writes)
        {
            listed[scenario] = argv.includes('--anew') ? anew(runs, listed[scenario])
                : shrink(measured, listed[scenario]);
            refuseOutside(listed);
            writeFileSync(new URL(PLACES[place].list, import.meta.url),
                `${JSON.stringify({ on: await madeOn(place), scenarios: listed }, null, 1)}\n`);
        }
        const found = writes ? judge(measured, listed[scenario]) : held;
        process.exitCode = found.length > 0 ? 1 : process.exitCode;
        const sums = Object.entries(measured).map(([thread, { sites, numbers }])=>`${thread} ${
            shown([...sites.values()].reduce((sum, { bytes })=>sum + bytes, 0))} + ${
            shown(numbers)} in numbers`);
        console.log(`${scenario}: bytes a step: ${sums.join('; ')}`);
        if (argv.includes('--list'))
        {
            for (const [thread, { waits, numbersWaits }] of Object.entries(measured))
            {
                const each = runs.map(run=>shown(run[thread]?.numbers ?? 0));
                console.log(`  ${thread}: waits a step ${shown(waits ?? 0)}, in the numbers' pass ${
                    shown(numbersWaits ?? 0)}${each.length > 0
                    ? `; numbers of each run [${each.join(' ')}]` : ''}`);
            }
            for (const [thread, { sites }] of Object.entries(measured))
            {
                for (const [site, { bytes, line, steady }] of
                    [...sites].sort((a, b)=>b[1].bytes - a[1].bytes))
                {
                    // Of a list being written, each run's: which grew and which only scatters.
                    const each = runs.map(run=>shown(run[thread]?.sites.get(site)?.bytes ?? 0));
                    console.log(`${shown(bytes).padStart(9)}  ${thread} ${site}:${line}${
                        steady ? '' : ' (not in every window)'}${
                        each.length > 0 ? `  [${each.join(' ')}]` : ''}`);
                }
            }
        }
        for (const line of found)
        {
            console.error(`  ${line}`);
        }
        for (const line of [...grown, ...unreadLines(listed[scenario])])
        {
            console.log(`  ${line}`);
        }
    }
}
