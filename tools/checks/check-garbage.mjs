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
 * A thread that sleeps several times a step by how fast it is has the price of one sleep and the
 * most of them a step on the list (`sleep`): what it made is held to as many sleeps as a run of
 * their own counts, which is told at every run, and the count to its ceiling. It is a debt too.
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
 * What came anew or grew and is let in before it is cured is a debt (`debts`): what it may make,
 * what it made before (`was`, 0 for a new one) and who is to cure it, a name written by hand. It is
 * told at every run, fails past twice what it is listed with, however little of its thread that
 * is, and is a site again only at what it was. `--anew
 * --before <tree>` finds them by five runs of the other tree too, turn about: a site has grown
 * where its median has and no run of either tree reads as one of the other's, and its file with it:
 * a function taken out of another is no growth. A list says nothing of it, as small sites read tens
 * of times over from run to run.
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
 * The amounts are held loosely, as the turns a machine idles through a step vary, and what a
 * run is accused of has to stand in a second one.
 *
 * `--chrome` holds the same scenes on a page of a headless browser to a list of its own
 * (`garbage-chrome-baseline.json`), by hand and before main: 10 minutes. It says
 * of each site it accuses whether node makes it too or it is Chrome's alone.
 *
 * The translator is a player's too, the Rust's on workers of its own (`lib/garbage-scene.mjs`), and
 * a program it has made nothing of by the first window is not measured. A settled step asks it for
 * nothing: what translating itself makes is `bench/region-garbage.mjs`'s to say.
 *
 * `--part 2/4`: a quarter of the scenarios, each run of its own: the four together are all of them,
 * once. A list being written is written after each scenario, so one cut short keeps what it did.
 *
 * `--sleeps` prints beside the bytes how often each thread slept on its event loop in a step
 * (`Atomics.waitAsync`), on a ring of records' bell and elsewhere, and the records the graphics
 * thread had for each such sleep: a wait that costs more is told so from more waits, and a ring
 * rung for each record from one rung for a batch. Counted in a run of its own, in node alone.
 *
 *     node tools/checks/check-garbage.mjs [scenario...] [--part N/OF] [--chrome]
 *         [--write | --anew] [--list] [--sleeps] [--before <tree>]
 */

import { execFile } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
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
/** And a debt, which is to go and not to grow: the bytes are the largest of five runs already. */
const DEBT_GROWN = 2;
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
/** How far past its price a sleep may read: the sleeps are counted in a run of their own. */
const SLEEP_GROWN = 1.5;
/**
 * What a sleep a step makes, in bytes (gl's graphics thread, 0.8 to 1.1 of them), allowed to a
 * thread whose waits are not counted: one that is behind sleeps in a step in twenty or in two, as
 * the machine has it. What a sleep costs is held where a thread sleeps at every step.
 */
const ONE_SLEEP = 400;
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
/** Bytes a step a site has to have grown by to be a debt: a few samples a window. */
const DEBT_FROM = 20;
/** A debt's owner till somebody is named. */
const NOBODY = 'nobody yet';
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
 * @typedef {{ bytes: number, was: number, owner: string }} Debt
 * @typedef {{ sites: Record<string, number>, sometimes?: Record<string, number>,
 *     debts?: Record<string, Debt>, numbers: number, waits?: number,
 *     numbersWaits?: number, sleep?: { bytes: number, most: number, owner: string } }} Listed
 *     bytes a step, and the engine's waits a step they were read at: the sites' in the one pass,
 *     the numbers' in the other; `sleep`: what one of the thread's sleeps may make, and how many
 *     a step may have
 * @typedef {{ bytes: number, line: number, steady: boolean, everywhere?: boolean,
 *     often?: boolean, samples?: number }} Made  `everywhere`: in every window, in however few
 *     samples, `often`: in most; `steady`: in enough of them; `samples`: of all the windows
 * @typedef {{ sites: Map<string, Made>, numbers: number, grain: number, waits?: number,
 *     numbersWaits?: number, sleeps?: number, boxes?: Map<string, Made> }} Measured  `sleeps` a
 *     step, where the list has their price; `boxes`: the numbers by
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

/** What each site of a list may make, a debt as any other. @param {Listed} list
 * @returns {Record<string, number>} */
const heldOf = ({ sites, debts = {} })=>({ ...sites, ...Object.fromEntries(
    Object.entries(debts).map(([site, { bytes }])=>[site, bytes])) });

/** What is said of a site that is not listed. @param {string} thread @param {string} site
 * @param {{ bytes: number, line: number }} made */
const unlisted = (thread, site, { bytes, line })=>
    `${thread}: ${site}:${line} allocates ${shown(bytes)} bytes a step and is not listed`;

/** By how much a step waited more often than the list's, one where it did not or none is known.
 * @param {number | undefined} waits @param {number | undefined} listed */
const more = (waits, listed)=>(waits && listed ? Math.max(1, waits / listed) : 1);

/**
 * What is wrong with a thread's sleeps by the price of one and their ceiling.
 * @param {string} thread @param {number} bytes  a step, of them all
 * @param {number | undefined} times  a step @param {{ bytes: number, most: number }} price
 * @returns {string[]}
 */
function overSlept(thread, bytes, times, price){
    if (times === undefined)
    {
        return [`${thread}: its sleeps were not counted, and their price is on the list`];
    }
    return [
        ...times > price.most ? [`${thread}: sleeps ${shown(times)} times a step, ${
            price.most} at most`] : [],
        ...bytes > SLEEP_GROWN * price.bytes * times ? [`${thread}: a sleep allocates ${
            shown(bytes / times)} bytes, ${price.bytes} listed`] : [],
    ];
}

/**
 * What a scenario's threads made that its list does not allow, a line each.
 * @param {Record<string, Measured>} measured @param {Record<string, Listed>} listed
 * @returns {string[]}
 */
export function judge(measured, listed){
    const found = [];
    for (const [thread, { sites, numbers, grain, waits, numbersWaits, sleeps: times }] of
        Object.entries(measured))
    {
        const list = listed[thread];
        if (!list)
        {
            found.push(`${thread}: a thread that is not listed`);
            continue;
        }
        const held = heldOf(list);
        const whole = Object.values(held).reduce((sum, bytes)=>sum + bytes, 0);
        // A wait's own are one figure: which of them makes its garbage is how it was woken.
        const slept = Object.entries(held).reduce((sum, [site, bytes])=>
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
            const allowed = held[site] ?? list.sometimes?.[site];
            if (steady && allowed === undefined)
            {
                found.push(unlisted(thread, site, { bytes, line }));
            }
            else if (steady && (list.debts?.[site] ? bytes > DEBT_GROWN * allowed
                : bytes > GROWN * allowed && bytes - allowed > WEIGHS * whole))
            {
                found.push(`${thread}: ${site}:${line} allocates ${shown(bytes)} bytes a step, `
                    + `${allowed} listed`);
            }
        }
        if (list.sleep)
        {
            found.push(...overSlept(thread, sleeping, times, list.sleep));
        }
        else if (sleeping > Math.max(WAITS_GROWN * slept, waits === undefined ? ONE_SLEEP : 0)
            && sleeping - slept > WEIGHS * whole)
        {
            found.push(`${thread}: its waits allocate ${shown(sleeping)} bytes a step, `
                + `${shown(slept)} listed for as many`);
        }
        for (const [site, bytes] of Object.entries(held))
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
            const list = listed[thread] ? heldOf(listed[thread]) : {};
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
    .map(([thread, { sites, boxes, numbers, grain, waits, numbersWaits, sleeps }])=>{
        const there = other[thread];
        return [thread, { ...least('waits', waits, there.waits),
            ...least('numbersWaits', numbersWaits, there.numbersWaits),
            ...sleeps === undefined || there.sleeps === undefined ? {}
                : { sleeps: Math.max(sleeps, there.sleeps) },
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
        && heldOf(listed[thread])[site] === undefined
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
            const slept = (/** @type {'waits' | 'numbersWaits' | 'sleeps'} */ pass)=>{
                const waits = of.flatMap(one=>one[pass] ?? []);
                return waits.length > 0 ? { [pass]: middle(waits) } : {};
            };
            return [thread, { ...slept('waits'), ...slept('numbersWaits'), ...slept('sleeps'),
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

/** A list's `sometimes`, of a thread that has any. @param {[string, number][]} sites */
const sometimesOf = sites=>(sites.length > 0 ? { sometimes: Object.fromEntries(sites) } : {});

/** What the sites `of` picks made of a step in each run, the least first.
 * @param {Record<string, Measured>[]} runs @param {string} thread
 * @param {(site: string) => boolean} of */
const readings = (runs, thread, of)=>runs.map(run=>[...run[thread]?.sites ?? []]
    .reduce((sum, [site, { bytes }])=>sum + (of(site) ? bytes : 0), 0)).sort((a, b)=>a - b);
/** A site's file. @param {string} site */
const fileOf = site=>site.slice(site.lastIndexOf(' ') + 1);

/**
 * The sites that grew from one tree's runs to another's: every reading past all of the former, by
 * more than could be told from chance, and the same of all its file makes. `was` is the former
 * median.
 * @param {Record<string, Measured>[]} before @param {Record<string, Measured>[]} now
 * @returns {Record<string, Record<string, number>>}  by thread, what each site was
 */
export function grown(before, now){
    const middle = (/** @type {number[]} */ values)=>values[values.length >> 1];
    /** @type {Record<string, Record<string, number>>} */
    const found = {};
    for (const thread of new Set(now.flatMap(run=>Object.keys(run))))
    {
        /** @param {(site: string) => boolean} of  the former median, or null where none grew */
        const wasOf = of=>{
            const was = readings(before, thread, of), is = readings(now, thread, of);
            return is[0] > /** @type {number} */ (was.at(-1)) && middle(is) - middle(was) > DEBT_FROM
                ? middle(was) : null;
        };
        for (const site of new Set(now.flatMap(run=>[...run[thread]?.sites.keys() ?? []])))
        {
            const was = wasOf(one=>one === site);
            if (was !== null && wasOf(one=>fileOf(one) === fileOf(site)) !== null)
            {
                (found[thread] ??= {})[site] = Number(shown(was));
            }
        }
    }
    return found;
}

/**
 * A list with what grew among its debts, the owner of each to be named by hand, and every debt it
 * had that did not grow a site again.
 * @param {Record<string, Listed>} listed @param {ReturnType<typeof grown>} by
 * @returns {Record<string, Listed>}
 */
export const inDebt = (listed, by)=>Object.fromEntries(Object.entries(listed)
    .map(([thread, { sites, sometimes = {}, debts = {}, ...rest }])=>{
        const grew = by[thread] ?? {};
        const all = { ...sometimes, ...heldOf({ sites, debts, numbers: 0 }) };
        const owes = Object.keys(grew).filter(site=>all[site] !== undefined).sort();
        const debtOf = (/** @type {string} */ site)=>[site, { bytes: all[site], was: grew[site],
            owner: debts[site]?.owner ?? NOBODY }];
        const without = (/** @type {string[]} */ names)=>Object.fromEntries(names
            .filter(site=>!owes.includes(site)).sort().map(site=>[site, all[site]]));
        return [thread, { sites: without(Object.keys({ ...sites, ...debts })),
            ...sometimesOf(Object.entries(without(Object.keys(sometimes)))),
            ...owes.length > 0 ? { debts: Object.fromEntries(owes.map(debtOf)) } : {}, ...rest }];
    }));

/**
 * A thread's sites, those that were debts apart from the rest: one no more than it was is paid.
 * @param {[string, number][]} sites @param {Record<string, Debt>} [debts]
 */
const debtsApart = (sites, debts = {})=>{
    const unpaid = sites.filter(([site, bytes])=>bytes > (debts[site]?.was ?? Infinity));
    return { sites: Object.fromEntries(sites.filter(one=>!unpaid.includes(one))),
        ...unpaid.length > 0 ? { debts: Object.fromEntries(unpaid.map(([site, bytes])=>
            [site, { ...debts[site], bytes }])) } : {} };
};

/**
 * What a list owes, a line for each owner. @param {Record<string, Listed>} listed
 * @returns {string[]}
 */
export function owed(listed){
    /** @type {Map<string, string[]>} */
    const by = new Map();
    for (const [thread, { debts = {}, sleep }] of Object.entries(listed))
    {
        sleep && by.set(sleep.owner, [...by.get(sleep.owner) ?? [],
            `${thread}, a sleep ${sleep.bytes}, ${sleep.most} a step at most`]);
        for (const [site, { bytes, was, owner }] of Object.entries(debts))
        {
            by.set(owner, [...by.get(owner) ?? [],
                `${thread} ${site.replace(/ .*\//, ' ')} ${bytes}, was ${was}`]);
        }
    }
    return [...by].map(([owner, sites])=>`owed by ${owner}: ${sites.join('; ')}`);
}

/**
 * The list with what is gone taken off and what fell lowered; nothing added, nothing raised.
 * @param {Record<string, Measured>} measured @param {Record<string, Listed>} listed
 * @returns {Record<string, Listed>}
 */
export function shrink(measured, listed){
    return Object.fromEntries(Object.entries(listed).map(([thread, list])=>{
        const now = measured[thread];
        return [thread, !now ? list : {
            ...debtsApart(Object.entries(heldOf(list))
                .filter(([site, bytes])=>!gone(site, bytes, now.sites, now.grain))
                .map(([site, bytes])=>{
                    const made = now.sites.get(site);
                    // Within what a run varies by, the larger stays: the least of many
                    // runs would accuse the next one, and so would none for a site seen
                    // now and then.
                    return [site, made?.bytes && bytes >
                        Math.max(GROWN * made.bytes, GONE * now.grain)
                        ? Number(shown(made.bytes)) : bytes];
                }), list.debts),
            ...sometimesOf(Object.entries(list.sometimes ?? {})
                .filter(([site])=>now.sites.has(site))),
            numbers: list.numbers > GROWN * now.numbers ? Number(shown(now.numbers))
                : list.numbers,
            ...waitsOf(list), ...list.sleep ? { sleep: list.sleep } : {} }];
    }));
}

/**
 * The list made anew (`--anew`): what most of several runs have, each at the largest of them, and
 * beside it what fewer have in most of their windows (`sometimes`). A run past what a site may
 * grow by was a burst of its own, and the median stands. A merge brings others'
 * code, whose garbage was no part of the list before; from the new one on it only shrinks again.
 * A debt stays one, by the list before (`listed`).
 * @param {Record<string, Measured>[]} runs @param {Record<string, Listed>} [listed]
 * @returns {Record<string, Listed>}
 */
export function anew(runs, listed = {}){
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
        const figures = (/** @type {typeof all} */ some)=>some.map(({ site, bytes })=>
            /** @type {[string, number]} */ ([site, Number(shown(bytes))]));
        return [thread, { ...debtsApart(figures(all.filter(({ most })=>most)),
            listed[thread]?.debts),
        ...sometimesOf(figures(all.filter(({ site, most, told })=>
            !most && told && !WAITED.test(site)))),
        numbers: Number(shown(Math.max(...runs.map(run=>run[thread].numbers)))),
        ...waitsOf(made), ...listed[thread]?.sleep ? { sleep: listed[thread].sleep } : {} }];
    }));
}

/**
 * A site outside the tree and its packages is a folder of this machine: the list would name
 * nothing on another. @param {Record<string, Record<string, Listed>>} scenarios
 */
export function refuseOutside(scenarios){
    const outside = Object.values(scenarios).flatMap(threads=>Object.values(threads))
        .flatMap(({ sites, sometimes, debts })=>Object.keys({ ...sites, ...sometimes, ...debts }))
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
 * frame settles in seconds, and in the same tier every run. An export of a wasm module is compiled
 * its entry at once: V8's common one makes 60 bytes a call for the first thousand calls.
 */
const NAMED = ['--no-turbo-inlining', '--no-maglev-inlining', '--invocation-count-for-maglev=100',
    '--invocation-count-for-turbofan=400', '--invocation-count-for-osr=100',
    '--no-wasm-generic-wrapper'];

/**
 * One pass of a scenario, in a node of its own: each thread's windows.
 * @param {string} scenario @param {'objects' | 'numbers'} what
 * @param {Place} place @param {number} [longer]  how many times longer the windows are
 * @param {string} [tree]  whose engine and scene run: this one's
 * @returns {Promise<Record<string, Window[]>>}
 */
export async function runOf(scenario, what, place, longer = 1, tree = REPO_ROOT){
    const run = [join(tree, 'tools/checks', PLACES[place].run), scenario, what,
        String(longer)];
    const flags = what === 'objects' ? NAMED : [];
    return JSON.parse((await promisify(execFile)(process.execPath,
        place === 'chrome' ? [...run, ...flags] : [...SHIPPED, ...flags, ...run],
        { cwd: tree, maxBuffer: 1 << 28 })).stdout);
}

/**
 * How often each thread slept in a step over all the windows, a line each: on a ring's bell
 * apart, and of the graphics thread the records it had for each such sleep.
 * @param {{ steps: number, records: number,
 *     threads: Record<string, import('./garbage-windows.mjs').Sleeps> }[]} windows
 * @returns {string[]}
 */
export function sleepLines(windows){
    const whole = (/** @type {(one: typeof windows[0]) => number} */ of)=>
        windows.reduce((sum, one)=>sum + of(one), 0);
    const steps = whole(one=>one.steps), records = whole(one=>one.records);
    const names = new Set(windows.flatMap(({ threads })=>Object.keys(threads)));
    return [...names].map(name=>{
        const [asked, slept, rings] = /** @type {const} */ (['asked', 'slept', 'rings'])
            .map(what=>whole(({ threads })=>threads[name]?.[what] ?? 0));
        return `sleeps a step: ${name} ${shown(slept / steps)} (${shown(asked / steps)} asked), ${
            shown(rings / steps)} on a ring's bell, ${shown((slept - rings) / steps)} elsewhere`
            + (name === 'graphics' && rings > 0 ? `; ${shown(records / steps)} records, ${
                shown(records / rings)} for each sleep on the bell` : '');
    });
}

/** The sleeps of a scenario's windows, compiled as the pass that names the objects is.
 * @param {string} scenario @returns {Promise<any[]>} */
const sleepsOf = async scenario=>JSON.parse((await promisify(execFile)(process.execPath,
    [...SHIPPED, ...NAMED, '--import', new URL('../fixtures/count-sleeps.mjs', import.meta.url).href,
        fileURLToPath(new URL(PLACES.node.run, import.meta.url)), scenario, 'sleeps'],
    { cwd: REPO_ROOT })).stdout);
/** How many a thread has a step. @param {any[]} windows @param {string} thread */
const timesSlept = (windows, thread)=>{
    const sum = (/** @type {(one: any) => number} */ of)=>
        windows.reduce((all, one)=>all + of(one), 0);
    return sum(one=>one.threads[thread]?.slept ?? 0) / sum(one=>one.steps);
};

/**
 * A scenario measured, both passes, one after the other: they time nothing but would take
 * the processor from each other's executors.
 * @param {string} scenario @param {Place} [place] @param {string} [tree]
 * @param {Record<string, Listed>} [listed]  whose threads' sleeps are counted, where it has a
 *     price for them
 * @returns {Promise<Record<string, Measured>>}
 */
export async function measure(scenario, place = 'node', tree = undefined, listed = {}){
    const objects = await runOf(scenario, 'objects', place, 1, tree);
    const numbers = await runOf(scenario, 'numbers', place, 1, tree);
    const sleeps = place === 'node' && Object.values(listed).some(({ sleep })=>sleep)
        ? await sleepsOf(scenario) : null;
    const waits = (/** @type {Window[] | undefined} */ windows)=>windows?.[0]?.waits === undefined
        ? undefined : windows.map(one=>one.waits ?? 0).sort((a, b)=>a - b)[windows.length >> 1];
    return Object.fromEntries(Object.keys(objects).map(thread=>[thread, {
        waits: waits(objects[thread]), numbersWaits: waits(numbers[thread]),
        ...sleeps && listed[thread]?.sleep ? { sleeps: timesSlept(sleeps, thread) } : {},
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
    const measured = await measure(scenario, place, undefined, listed);
    if (judge(measured, listed).length === 0)
    {
        return { measured, found: [] };
    }
    let both = agreed(measured, await measure(scenario, place, undefined, listed));
    let found = judge(both, listed);
    for (let runs = 2; runs < NUMBERS_AGREED && found.length > 0
        && found.every(line=>line.includes(NUMBERS) || line.includes(GONE_SAID)); runs++)
    {
        both = agreed(both, await measure(scenario, place, undefined, listed));
        found = judge(both, listed);
    }
    return { measured: both, found };
}

/** What `--write` goes by; of the tree before too, turn about, where one is named.
 * @param {string} scenario @param {Place} place @param {string | null} before
 * @param {Record<string, Listed>} listed */
async function rewritten(scenario, place, before, listed){
    /** @type {Record<string, Measured>[]} */
    const runs = [];
    /** @type {Record<string, Measured>[]} */
    const former = [];
    for (let run = 0; run < WRITTEN_BY; run++)
    {
        if (before !== null)
        {
            former.push(await measure(scenario, place, before));
        }
        runs.push(await measure(scenario, place, undefined, listed));
    }
    return { measured: medianOf(runs), runs, former, found: /** @type {string[]} */ ([]) };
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
    const asked = argv.indexOf('--before');
    const before = asked < 0 ? null : resolve(argv.splice(asked, 2)[1] ?? '');
    if (before !== null && !argv.includes('--anew'))
    {
        throw new Error('--before <tree> is for --anew');
    }
    const part = option(argv, '--part', undefined);
    const named = argv.filter(arg=>!arg.startsWith('--') && arg !== part);
    for (const scenario of partOf(named.length > 0 ? named : Object.keys(listed), part))
    {
        if (!listed[scenario])
        {
            throw new Error(`no scenario ${scenario}: one of ${Object.keys(listed).join(', ')}`);
        }
        const { measured, runs, former, found: held } = writes
            ? await rewritten(scenario, place, before, listed[scenario])
            : { runs: [], former: [], ...await check(scenario, listed[scenario], place) };
        // Against the list as it stood: of --anew's five runs, by their median.
        const higher = grownLines(measured, listed[scenario], writes ? undefined
            : 'this run, and five may not have it (--anew --list)');
        if (writes)
        {
            listed[scenario] = argv.includes('--anew') ? anew(runs, listed[scenario])
                : shrink(measured, listed[scenario]);
            if (before !== null)
            {
                listed[scenario] = inDebt(listed[scenario], grown(former, runs));
            }
            refuseOutside(listed);
            writeFileSync(new URL(PLACES[place].list, import.meta.url),
                `${JSON.stringify({ on: await madeOn(place), scenarios: listed }, null, 1)}\n`);
        }
        const found = writes ? judge(measured, listed[scenario]) : held;
        process.exitCode = found.length > 0 ? 1 : process.exitCode;
        const sums = Object.entries(measured).map(([thread, { sites, numbers }])=>`${thread} ${
            shown([...sites.values()].reduce((sum, { bytes })=>sum + bytes, 0))} + ${
            shown(numbers)} in numbers`);
        const slept = Object.entries(measured).flatMap(([thread, { sleeps }])=>(sleeps === undefined
            ? [] : [`${thread} sleeps ${shown(sleeps)} times a step`]));
        console.log([`${scenario}: bytes a step: ${sums.join('; ')}`, ...slept,
            ...owed(listed[scenario])].join('\n  '));
        if (argv.includes('--sleeps') && place === 'node')
        {
            console.log(`  ${sleepLines(await sleepsOf(scenario)).join('\n  ')}`);
        }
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
        for (const line of higher)
        {
            console.log(`  ${line}`);
        }
    }
}
