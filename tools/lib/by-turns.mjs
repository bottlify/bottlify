/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The time of one program under two trees, by turns: both stand in memory at once, each a
 * process of its own on the guest's clock, and one runs a stretch of some 100 million
 * instructions while the other stands still, the order turned about every pair. A machine that
 * slows for a second slows both, so 40 pairs tell a per cent apart where two whole runs one
 * after another part by a tenth.
 *
 * One launch parts from the next by about a per cent, more than its own pairs say (where the
 * processes' code and memory fell), and the arm started second came out a little faster:
 * a figure is of several launches, the arms changing places.
 */

import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/** Trips to the event loop in a stretch: 2 million instructions each. */
const TRIPS = 50;
const ARM = fileURLToPath(new URL('./by-turns-arm.mjs', import.meta.url));
/** How far two arms' instructions may part and still be the same work. */
export const SAME_WORK = 0.001;

/** @param {number[]} values */
export const median = values=>{
    const sorted = [...values].sort((a, b)=>a - b);
    const middle = sorted.length >> 1;
    return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

/** @typedef {{ root: string, cork: object }} Arm */
/** @typedef {{ exe: (root: string) => string, args: string, file?: string, app: object }} Program */

/** @param {Arm} arm @param {Program} program */
function started({ root, cork }, { exe, args, file, app }){
    const child = fork(ARM, [JSON.stringify({ root, cork, exe: exe(root), args, file, app })],
        { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    let said = '';
    child.stderr?.on('data', chunk=>{
        said += chunk;
    });
    /** @type {any[]} */
    const queue = [];
    /** @type {((message: any) => void) | null} */
    let taker = null;
    const put = (/** @type {any} */ message)=>{
        if (taker === null)
        {
            queue.push(message);
            return;
        }
        const take = taker;
        taker = null;
        take(message);
    };
    child.on('message', put);
    child.on('exit', ()=>put({ gone: said.slice(-600) }));
    const next = async()=>{
        const message = queue.shift() ?? await new Promise(resolve=>{
            taker = resolve;
        });
        if (message.gone !== undefined || message.ended === true)
        {
            throw new Error(`by turns: ${args} on ${root} ${message.ended
                ? 'ended before its last stretch' : `went: ${message.gone}`}`);
        }
        return message;
    };
    return { next, stop: ()=>child.kill('SIGKILL'),
        ask: (/** @type {object} */ order)=>{
            child.send(order);
            return next();
        } };
}

/**
 * One launch: the time of `second` over that of `first`, the median of its pairs.
 *
 * @param {Arm} first  started first @param {Arm} second
 * @param {Program} program @param {{ settle: number, pairs: number }} stretches
 * @returns {Promise<number>}
 */
export async function launch(first, second, program, { settle, pairs }){
    const one = started(first, program);
    const other = started(second, program);
    try
    {
        await one.next();
        await other.next();
        const order = { trips: TRIPS };
        /** @type {number[]} */
        const ratios = [];
        for (let k = 0; k < settle + pairs; k++)
        {
            /** @type {[typeof one, typeof one]} */
            const [a, b] = k % 2 === 0 ? [one, other] : [other, one];
            const { ms: before } = await a.ask(order);
            const { ms: after } = await b.ask(order);
            if (k >= settle)
            {
                ratios.push(a === one ? after / before : before / after);
            }
        }
        const { instructions: mine } = await one.ask({});
        const { instructions: its } = await other.ask({});
        if (Math.abs(mine / its - 1) > SAME_WORK)
        {
            throw new Error(`by turns: ${program.args}: the arms did other work, ${mine} and ${
                its} instructions`);
        }
        return median(ratios);
    }
    finally
    {
        one.stop();
        other.stop();
    }
}
