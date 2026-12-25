/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An executor's long waits for the process, by what it asked and by what the process's executor
 * was at then: `answerWaits` counts how many there were, and these say of what. Only a wait that
 * came out long is noted, so a short one pays one load and the comparison. The executor knows a
 * host call by its trap's number and a thread by its id; the process, which gave them out, names
 * them as it reads the account (`namedAnswers`).
 */

import { Doing, doingOf } from '../../../system/doing.js';

/** Longer than this a wait is noted: the last bound `answerWaits` counts by. */
export const LONG_ANSWER_MS = 5;
/** The last of them are kept with when they began: a beat among them is a timer's. */
const RECENT = 32;

/** @typedef {{ what: string | number, count: number, ms: number, most: number }} LongAnswer */
/** @typedef {{ rows: LongAnswer[], during: LongAnswer[],
 *     recent: { at: number, ms: number, what: string | number, during: string | number }[] }}
 *     LongAnswers  `during`: the same waits, by what the process's executor was at (`doingWord`) */

/** One wait more of `what`. @param {Map<string | number, LongAnswer>} rows
 * @param {string | number} what @param {number} ms */
function add(rows, what, ms){
    let row = rows.get(what);
    if (row === undefined)
    {
        row = { what, count: 0, ms: 0, most: 0 };
        rows.set(what, row);
    }
    row.count++;
    row.ms += ms;
    row.most = Math.max(row.most, ms);
}

export function createLongAnswers(){
    /** @type {Map<string | number, LongAnswer>} */
    const rows = new Map();
    /** @type {Map<string | number, LongAnswer>} */
    const during = new Map();
    /** @type {LongAnswers['recent']} */
    const recent = [];
    let noted = 0;
    return {
        /**
         * @param {string | number} what  a host call's number, or what else was asked
         * @param {number} ms  how long it took, past `LONG_ANSWER_MS`
         * @param {number} at  when it was asked, on this thread's clock
         * @param {number} doing  what the process's executor was at then (`Bell.DOING`)
         */
        note(what, ms, at, doing){
            add(rows, what, ms);
            add(during, doing, ms);
            recent[noted++ % RECENT] = { at, ms, what, during: doing };
        },
        /** @returns {LongAnswers}  the last ones oldest first */
        figures: ()=>({ rows: [...rows.values()], during: [...during.values()],
            recent: [...recent].sort((one, two)=>one.at - two.at) }),
    };
}

/** @typedef {{ traps: ArrayLike<string | undefined>, threads: Map<number, string> }} Names */

/** @param {string | number} what @param {Names} names */
const named = (what, { traps })=>(typeof what === 'number' ? traps[what] ?? `trap ${what}` : what);

/** What the process's executor was at, in words. @param {number} word @param {Names} names */
const doingNamed = (word, names)=>{
    const { kind, of } = doingOf(word);
    switch (kind)
    {
        case Doing.LOOP: return 'the event loop';
        case Doing.GUEST: return `the program's code on ${names.threads.get(of) ?? `thread ${of}`}`;
        case Doing.CALL: return `${named(of, names)} of its own thread`;
        case Doing.ANSWER: return `an answer to executor ${of}`;
        case Doing.FORM: return 'making code';
        case Doing.CHOOSE: return 'between two turns';
        case Doing.SLEEP: return 'asleep';
        case Doing.BUNDLE: return 'the bundle\'s bytes as they came';
        default: return `not known (${word})`;
    }
};

/** @param {LongAnswer} one @param {LongAnswer} two */
const longerFirst = (one, two)=>two.ms - one.ms;

/** @param {LongAnswers} answers @param {Names} names @returns {LongAnswers} */
const allNamed = ({ rows, during, recent }, names)=>({
    rows: rows.map(row=>({ ...row, what: named(row.what, names) })).sort(longerFirst),
    during: during.map(row=>({ ...row, what: doingNamed(Number(row.what), names) }))
        .sort(longerFirst),
    recent: recent.map(one=>({ ...one, what: named(one.what, names),
        during: doingNamed(Number(one.during), names) })) });

/**
 * Those of an account with the host calls and the threads named, the longest in all first.
 *
 * @param {LongAnswers | undefined} answers @param {Names} names
 */
export const namedAnswers = (answers, names)=>(answers === undefined ? null
    : allNamed(answers, names));
