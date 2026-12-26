/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * When a program had loaded and began to play, by its own signs and no title's name: it stops
 * opening files, and its frames come each second. Frames of a whole run say nothing of speed
 * where a load is in it: a loading screen drawn oftener made a tree twice as fast by "frames in
 * 100 s" that was the slower in its load and in its level.
 */

/** @typedef {{ at: number, frames: number, files?: number | null }} Second  counted so far, at a
 *     time in ms: frames shown, and files opened, none from an engine that does not publish them */
/** @typedef {{ at: number, by: string, before: number, after: number, seconds: number }}
 *     Opening  `at` ms; frames a second before it and after, over so many seconds after */

/** The least seconds of play that tell a load is over. */
const PLAYS = 10;
/** A second is of a load that has more than this share of all the files opened in it. */
const LOADS = 0.001;
/**
 * Frames in each second of play of a run that opened no file, where files tell of no load: a
 * loading screen draws one now and then, and a burst.
 */
const SHOWS = 5;
/** The share of a stretch's seconds that may be otherwise: a file opened in play, a long frame. */
const OTHERWISE = 0.2;

/** Whether the engine said how many files were opened. @param {Second[]} seconds */
const publishes = seconds=>typeof seconds.at(-1)?.files === 'number';

/** Frames a second between two seconds. @param {Second} from @param {Second} to */
const rate = (from, to)=>(to.at > from.at
    ? 1000 * (to.frames - from.frames) / (to.at - from.at) : 0);

/**
 * The last time the program began to play, or null where no stretch of the run is told for one.
 * @param {Second[]} seconds @param {{ at: number, line: string } | null} [named]  a line of the
 *     program's own that the one who runs it says it opens by
 * @returns {Opening | null}
 */
export function openingOf(seconds, named = null){
    const last = seconds.at(-1);
    if (!last || seconds.length < 2)
    {
        return null;
    }
    let from = -1;
    if (named)
    {
        from = seconds.findIndex(({ at })=>at >= named.at);
    }
    else if (publishes(seconds))
    {
        const files = seconds.map(second=>second.files ?? 0);
        const opened = files[files.length - 1] - files[0];
        const plays = seconds.map((now, n)=>n > 0
            && files[n] - files[n - 1] <= opened * LOADS
            && now.frames - seconds[n - 1].frames >= (opened > 0 ? 1 : SHOWS));
        // The longest run of seconds up to the end that is play all but for a few.
        let otherwise = 0;
        for (let n = plays.length - 1; n > 0; n--)
        {
            otherwise += plays[n] ? 0 : 1;
            const length = plays.length - n;
            if (plays[n] && length >= PLAYS && otherwise <= length * OTHERWISE
                && !(plays.slice(n, n + PLAYS).filter(Boolean).length < PLAYS * (1 - OTHERWISE)))
            {
                from = n;
            }
        }
    }
    const start = from < 0 ? undefined : seconds[from];
    return !start || start === last ? null : { at: start.at, by: named
        ? `the program's line "${named.line}"` : 'files no longer opened, a frame each second',
    before: rate(seconds[0], start), after: rate(start, last),
    seconds: (last.at - start.at) / 1000 };
}

/**
 * The opening in a line. @param {Second[]} seconds @param {Opening | null} opening
 */
export function describeOpening(seconds, opening){
    if (seconds.length < 2)
    {
        return 'when the program began to play: not measured';
    }
    if (opening === null && !publishes(seconds))
    {
        return 'when the program began to play: not measured: this engine does not publish the'
            + ' files opened (filesystem\'s counters, "opened")';
    }
    return opening === null ? 'when the program began to play: NOT TOLD, it may not have: frames'
        + ' of this run are its load\'s too, and no speed of it'
        : `THE PROGRAM BEGAN TO PLAY at ${(opening.at / 1000).toFixed(0)} s (${opening.by}):`
            + ` ${opening.after.toFixed(1)} frames a second over the ${opening.seconds.toFixed(0)}`
            + ` s after; ${opening.before.toFixed(1)} before, of its load and no speed`;
}

/**
 * Whether a profile that ended when the load was told to be over holds the load: a loading screen
 * may look like play for a while, and the whole run says so.
 *
 * @param {number | null} endedAt  the opening it ended by, ms @param {Opening | null} opening  the
 *     whole run's
 */
export function describeLoadWindow(endedAt, opening){
    if (endedAt === null)
    {
        return 'the profile: NOT THE LOAD, the end of which was not told while it ran';
    }
    const told = `${(endedAt / 1000).toFixed(0)} s`;
    return opening !== null && Math.abs(opening.at - endedAt) <= 2000
        ? `the profile: the whole load, to ${told}, and the ${PLAYS} s of play that told its end`
        : `the profile: NOT THE LOAD, it ended by ${told}, and the program began to play at ${
            opening === null ? 'no time told' : `${(opening.at / 1000).toFixed(0)} s`}`;
}
