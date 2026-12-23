/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Where the engine's thread spends the play of a Direct3D 8 or 9 command ring: what asked for
 * each play and what it took, and of a run its objects found, its calls made and the rest, which
 * is the recording of it for the graphics worker. Told a window at a time, so a report made in
 * play is of play and not of the load before it.
 */

/** A window's length, and how a report names the last whole one. */
export const WINDOW_MS = 30000;

/** @typedef {{ plays: number, calls: number, ms: number }} Asked  plays of the ring, their calls */

const blank = ()=>({ began: 0, lasted: 0, runs: 0, objectsMs: 0, commandsMs: 0,
    /** What asked, by name: a method of the host's, a Release, the drain between turns. */
    asked: /** @type {Record<string, Asked>} */ ({}),
    /** The command set's own counts at the window's start (`CommandSet.played`). */
    before: /** @type {Played | null} */ (null),
    played: /** @type {Played | null} */ (null) });

/**
 * @typedef {import('../d3d8/commands.js').Played} Played
 */

/**
 * @param {() => Played} played  the command set's counts since the run began
 * @param {() => number} [now]
 */
export function createRingTally(played, now = ()=>performance.now()){
    let current = blank();
    /** @type {ReturnType<typeof blank> | null} */
    let whole = null;
    /** Begins a window where none runs, and closes one that is over. @param {number} at */
    const turn = at=>{
        if (current.before !== null && at - current.began < WINDOW_MS)
        {
            return;
        }
        if (current.before !== null)
        {
            current.lasted = at - current.began;
            current.played = played();
            whole = current;
            current = blank();
        }
        current.began = at;
        current.before = played();
    };
    return {
        now,
        /** Before a play of the ring; answers when it began. */
        begin(){
            const at = now();
            turn(at);
            return at;
        },
        /**
         * The ring played, since `began`.
         * @param {string} why @param {number} calls @param {number} began
         */
        end(why, calls, began){
            const asked = current.asked[why] ??= { plays: 0, calls: 0, ms: 0 };
            asked.plays++;
            asked.calls += calls;
            asked.ms += now() - began;
        },
        /**
         * A run handed to the device: when it began, its objects were found, and it ended.
         * @param {number} began @param {number} found @param {number} ended
         */
        run(began, found, ended){
            current.runs++;
            current.objectsMs += found - began;
            current.commandsMs += ended - found;
        },
        /** The last whole window's figures, or null while none is over. */
        figures(){
            if (whole === null || whole.before === null || whole.played === null)
            {
                return null;
            }
            const { before, played: after } = whole;
            const kinds = Object.entries(after.kinds).map(([name, kind])=>{
                const was = before.kinds[name];
                return { name, calls: kind.calls - was.calls, timed: kind.timed - was.timed,
                    timedMs: kind.timedMs - was.timedMs };
            }).filter(kind=>kind.calls > 0);
            const playMs = after.ms - before.ms;
            return { ms: whole.lasted, runs: whole.runs, objectsMs: whole.objectsMs, playMs,
                recordMs: whole.commandsMs - playMs, asked: whole.asked, kinds };
        },
    };
}

/**
 * The figures as a report's lines: per second, and each kind's time from the runs timed.
 * @param {NonNullable<ReturnType<ReturnType<typeof createRingTally>['figures']>>} figures
 */
export function ringLines({ ms, runs, objectsMs, playMs, recordMs, asked, kinds }){
    const perSecond = (/** @type {number} */ total)=>(total * 1000 / ms).toFixed(1);
    const lines = [`command ring over ${(ms / 1000).toFixed(1)} s, a second: ${perSecond(runs)}`
        + ` runs, objects found ${perSecond(objectsMs)} ms, calls made ${perSecond(playMs)} ms,`
        + ` recorded for the worker ${perSecond(recordMs)} ms`];
    for (const [why, one] of Object.entries(asked).sort((a, b)=>b[1].ms - a[1].ms))
    {
        lines.push(`  played for ${why}: ${perSecond(one.plays)} plays, ${perSecond(one.calls)}`
            + ` calls, ${perSecond(one.ms)} ms`);
    }
    // The timed runs' share, laid over all of the kind's calls.
    const costs = kinds.map(kind=>({ ...kind,
        us: kind.timed > 0 ? kind.timedMs * 1000 / kind.timed : null }));
    for (const kind of costs.sort((a, b)=>(b.us ?? 0) * b.calls - (a.us ?? 0) * a.calls))
    {
        lines.push(`  ${kind.name}: ${perSecond(kind.calls)} calls, ${kind.us === null
            ? 'time not measured' : `${kind.us.toFixed(2)} us each (${kind.timed} timed),`
                + ` ${perSecond(kind.us * kind.calls / 1000)} ms`}`);
    }
    return lines;
}
