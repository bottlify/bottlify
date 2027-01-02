/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Which threads met at which mutex, and why it took long: a row for each mutex,
 * waiter and owner, of the waits for one object that queued, read by a report. A
 * waiter that waits because its owner was off the processor, or that runs late
 * once the mutex is its own, is the scheduler's doing and not the program's.
 */

/**
 * @typedef {Object} Meeting
 * @property {string} waiter
 * @property {string} owner
 * @property {number} times
 * @property {number} idle    of them, the owner was not running as the wait began
 * @property {number} waited  host ms from the wait to the mutex handed over
 * @property {number} late    host ms from that to the waiter's first instruction
 */

/** How many rows a report names, and how many mutexes are kept apart; the rest are counted. */
const NAMED = 8;
const KEPT = 256;

/** @param {() => number} now  host time in ms */
export function createContention(now){
    /** @type {{ label: string, rows: Meeting[] }[]} */
    const mutexes = [];
    /** Waits for mutexes past `KEPT`. */
    let uncounted = 0;
    return {
        /** `thread` queues on a mutex. @param {any} mutex @param {any} thread
         * @param {any} owner  who had it a moment ago, or null: on another executor it may be
         *     given up between any two looks, and who waits then is queued all the same */
        met(mutex, thread, owner){
            if (owner === null)
            {
                return;
            }
            if (mutex.meetings === undefined)
            {
                if (mutexes.length === KEPT)
                {
                    uncounted++;
                    return;
                }
                mutex.meetings = [];
                // Numbered as they are first met over: most mutexes have no name.
                mutexes.push({ label: `${mutex.name}#${mutexes.length + 1}`,
                    rows: mutex.meetings });
            }
            const rows = /** @type {Meeting[]} */ (mutex.meetings);
            let row = rows.find(one=>one.waiter === thread.name && one.owner === owner.name);
            if (row === undefined)
            {
                row = { waiter: thread.name, owner: owner.name, times: 0, idle: 0, waited: 0,
                    late: 0 };
                rows.push(row);
            }
            row.times++;
            row.idle += owner.state === 'running' ? 0 : 1;
            thread.meeting = { row, since: now(), handed: false };
        },
        /** The mutex a queued thread waited for is its own. @param {any} thread */
        handed(thread){
            const { meeting } = thread;
            if (meeting && !meeting.handed)
            {
                const at = now();
                meeting.row.waited += at - meeting.since;
                meeting.since = at;
                meeting.handed = true;
            }
        },
        /** The thread begins a slice; its wait may have run out instead. @param {any} thread */
        runs(thread){
            const { meeting } = thread;
            meeting.row.late += meeting.handed ? now() - meeting.since : 0;
            thread.meeting = null;
        },
        /** The heaviest, one line: what waited for whom. */
        report: ()=>mutexes.flatMap(({ label, rows })=>rows.map(row=>({ label, row })))
            .sort((a, b)=>b.row.waited + b.row.late - a.row.waited - a.row.late).slice(0, NAMED)
            .map(({ label, row })=>`${label} ${row.waiter} for ${row.owner} x${row.times}`
                + ` ${row.waited.toFixed(1)} ms, owner idle ${row.idle},`
                + ` then late ${row.late.toFixed(1)} ms`).join(' | ')
            + (uncounted === 0 ? '' : ` | and ${uncounted} waits for mutexes past ${KEPT}`),
    };
}
