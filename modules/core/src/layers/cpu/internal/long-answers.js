/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An executor's long waits for the process, by what it asked: `answerWaits` counts how many there
 * were, and these say of what. Only a wait that came out long is noted, so a short one pays the
 * comparison alone. The executor knows a host call by its trap's number; the process, which gave
 * the numbers out, names them as it reads the account (`namedAnswers`).
 */

/** Longer than this a wait is noted: the last bound `answerWaits` counts by. */
export const LONG_ANSWER_MS = 5;
/** The last of them are kept with when they began: a beat among them is a timer's. */
const RECENT = 32;

/** @typedef {{ what: string | number, count: number, ms: number, most: number }} LongAnswer */
/** @typedef {{ rows: LongAnswer[], recent: { at: number, ms: number, what: string | number }[] }}
 *     LongAnswers */

export function createLongAnswers(){
    /** @type {Map<string | number, LongAnswer>} */
    const rows = new Map();
    /** @type {LongAnswers['recent']} */
    const recent = [];
    let noted = 0;
    return {
        /**
         * @param {string | number} what  a host call's number, or what else was asked
         * @param {number} ms  how long it took, past `LONG_ANSWER_MS`
         * @param {number} at  when it was asked, on this thread's clock
         */
        note(what, ms, at){
            let row = rows.get(what);
            if (row === undefined)
            {
                row = { what, count: 0, ms: 0, most: 0 };
                rows.set(what, row);
            }
            row.count++;
            row.ms += ms;
            row.most = Math.max(row.most, ms);
            recent[noted++ % RECENT] = { at, ms, what };
        },
        /** @returns {LongAnswers}  the last ones oldest first */
        figures: ()=>({ rows: [...rows.values()],
            recent: [...recent].sort((one, two)=>one.at - two.at) }),
    };
}

/** @param {string | number} what @param {ArrayLike<string | undefined>} names  by trap */
const named = (what, names)=>(typeof what === 'number' ? names[what] ?? `trap ${what}` : what);

/** @param {LongAnswers} answers @param {ArrayLike<string | undefined>} names @returns {LongAnswers} */
const allNamed = ({ rows, recent }, names)=>({
    rows: rows.map(row=>({ ...row, what: named(row.what, names) }))
        .sort((one, two)=>two.ms - one.ms),
    recent: recent.map(one=>({ ...one, what: named(one.what, names) })) });

/**
 * Those of an account with the host calls named, the longest in all first.
 *
 * @param {LongAnswers | undefined} answers @param {ArrayLike<string | undefined>} names  by trap
 */
export const namedAnswers = (answers, names)=>(answers === undefined ? null
    : allNamed(answers, names));
