/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * It tells a difference of more than 4 % in the speed of the guest's code, and of nothing else:
 * not the engine's own part of a frame, not the card's, not less.
 *
 * Is one tree faster than another in a game, on a machine whose own speed is not steady? A cloud
 * machine drifts by a fifth and more over minutes, a run with it, and its quickest frames too: six
 * runs of one tree differed by 12 % at their best. Here two browsers play the bundle side by side
 * and take turns, one stopped (SIGSTOP) while the other goes on, so both meet the same minutes;
 * on the guest's own clock, which a stop does not move. Compared is the guest's time an
 * instruction in each one's quickest tenth and quarter of frames: what disturbs a run only adds.
 *
 *     BOTTLIFY_BUNDLES=<folder> node tools/run/speed-pair.mjs <bundle-id> --a TREE --b TREE
 *         [--rounds 1] [--from 150] [--for 120] [--turn 1500] [--b-cork JSON] [--json]
 *         [-- FLAG... of game.mjs]
 *
 * TREE is a checkout with its packages linked, played from its sources; the same one twice says
 * what a pair cannot tell apart. `--b-cork`: settings of the translator for B alone. `--from`:
 * seconds until the program is where it is measured, two of them loading at once. A round is
 * `--from` and `--for` and half a minute; each begins with the other tree. Linux and macOS: a
 * stop is a signal. Frames are drawn by the stand-in GPU, so this says nothing of a card's time.
 */

import { execFileSync, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { REPO_ROOT, isMain, number, option } from '../lib/common.mjs';
import { parseSettings, settingsText } from '../lib/settings-option.mjs';

/** Frames with fewer instructions wait for something, and are no measure of the code's speed. */
const WORKING = 2e6;
/** The least frames a measure is made of. */
const ENOUGH = 300;
/** What a round cannot tell of the guest's time an instruction. */
export const BLUR = 0.04;

/** @typedef {{ startedAt: number, ms: number, byKind: { guest: number, host: number },
 *     sampled?: { guest: number, host: number },
 *     notes: { instructions?: number } }} Frame */
/**
 * @typedef {object} Speed
 * @property {number} tenth  guest ms a million instructions, in the quickest tenth of frames
 * @property {number} quarter  and in the quickest quarter
 * @property {number} frameMs  the median frame, its host's part with it
 * @property {number} work  the median frame's instructions, in millions
 * @property {number} frames  measured
 */

/** @param {number[]} values @param {number} part */
const at = (values, part)=>values.sort((a, b)=>a - b)[Math.floor(part * (values.length - 1))];

/**
 * How fast a run was past `from` ms. Throws where it has too few frames to say.
 * @param {Frame[]} frames @param {number} from @returns {Speed}
 */
export function speedOf(frames, from){
    const measured = frames.filter(frame=>frame.startedAt > from
        && (frame.notes.instructions ?? 0) > WORKING);
    if (measured.length < ENOUGH)
    {
        throw new Error(`not measured: ${measured.length} working frames past ${from / 1000} s`);
    }
    const work = (/** @type {Frame} */ frame)=>Number(frame.notes.instructions) / 1e6;
    // Less what the crossings nobody timed are estimated to have cost: the guest's clock has it.
    const cost = ()=>measured.map(frame=>
        (frame.byKind.guest + (frame.sampled?.guest ?? 0)) / work(frame));
    return { tenth: at(cost(), 0.1), quarter: at(cost(), 0.25), work: at(measured.map(work), 0.5),
        frameMs: at(measured.map(frame=>frame.ms), 0.5), frames: measured.length };
}

/** What each measure cannot tell: past the most six rounds of one tree against itself gave. */
const BLURS = { tenth: BLUR, quarter: BLUR, frameMs: 0.06, work: 0.01 };
/** @type {[keyof typeof BLURS, string][]} */
const MEASURES = [['tenth', 'guest time an instruction, quickest tenth of frames'],
    ['quarter', 'the same, quickest quarter'], ['frameMs', 'median frame'],
    ['work', 'instructions of the median frame']];

/**
 * What rounds say of B against A, in lines. A difference a pair cannot tell is given in words
 * and by no number, which would be taken for one.
 * @param {{ a: Speed, b: Speed }[]} rounds @returns {string[]}
 */
export function verdict(rounds){
    /** @param {keyof typeof BLURS} of */
    const by = of=>rounds.map(({ a, b })=>b[of] / a[of] - 1);
    /** @param {number} part @param {number} blur */
    const said = (part, blur)=>(Math.abs(part) <= blur ? 'not told apart'
        : `${part > 0 ? '+' : ''}${(part * 100).toFixed(0)} %`);
    const lines = MEASURES.map(([of, name])=>`${name}, B against A: ${
        by(of).map(part=>said(part, BLURS[of])).join(', ')}`);
    const all = [...by('tenth'), ...by('quarter')];
    const middle = said(at(by('tenth'), 0.5), BLUR);
    return [...lines, all.every(part=>part > BLUR)
        ? `B's CODE IS SLOWER, ${middle} an instruction`
        : all.every(part=>part < -BLUR) ? `B's CODE IS FASTER, ${middle} an instruction`
            : `NOT TOLD APART: a difference in the guest's code under ${BLUR * 100} %, or rounds`
                + ' that do not agree. Less than that is for a machine of steady speed'];
}

/** A process and all under it. @param {number} root @returns {number[]} */
function treeOf(root){
    const all = execFileSync('ps', ['-eo', 'pid,ppid'], { encoding: 'utf8' }).trim().split('\n')
        .slice(1).map(line=>line.trim().split(/\s+/).map(Number));
    const found = [root];
    for (let n = 0; n < found.length; n++)
    {
        found.push(...all.filter(([, parent])=>parent === found[n]).map(([pid])=>pid));
    }
    return found.slice(1);
}

/** `flag JSON` of a list of arguments with `more` laid under what it says.
 * @param {string[]} flags @param {string} flag @param {object} more */
function withJson(flags, flag, more){
    const said = parseSettings(option(flags, flag, '{}') ?? '{}');
    const where = flags.indexOf(flag);
    return [...where < 0 ? flags : flags.toSpliced(where, 2), flag,
        settingsText({ ...more, ...said })];
}

/** What a run needs to go on by the guest's own clock, whatever the stops.
 * @param {string[]} flags @param {object} cork */
export const repeatable = (flags, cork)=>withJson(withJson(withJson(flags, '--cork-config',
    { clock: 'virtual', ...cork }), '--audio-config', { drained: false }),
'--graphics-config', { maxFrameLatency: 0 });

/**
 * @param {string} tree @param {string[]} flags
 * @returns {{ pid: number, over: Promise<Frame[]>, ended: () => boolean }}
 */
function play(tree, flags){
    const child = spawn(process.execPath, [join('tools', 'run', 'game.mjs'), ...flags],
        { cwd: tree, stdio: ['ignore', 'pipe', 'pipe'] });
    let said = '';
    for (const stream of [child.stdout, child.stderr])
    {
        stream.on('data', chunk=>{
            said += chunk;
        });
    }
    let ended = false;
    const over = new Promise((done, fail)=>child.once('exit', ()=>{
        ended = true;
        const report = /^report: +(\S+)\.txt$/m.exec(said)?.[1];
        try
        {
            done(JSON.parse(readFileSync(`${report}-frames.json`, 'utf8')));
        }
        catch {
            fail(new Error(`not measured: ${tree} gave no frames\n${said.slice(-1500)}`));
        }
    }));
    // Said when it is waited for, not as it happens.
    over.catch(()=>{});
    return { pid: Number(child.pid), over, ended: ()=>ended };
}

/**
 * One round: both arms loaded, then turn by turn.
 * @param {[string, string[]][]} arms  each a tree and its flags, the first to go first
 * @param {{ from: number, length: number, turn: number }} times  in ms
 * @returns {Promise<Speed[]>}
 */
async function round(arms, { from, length, turn }){
    const runs = arms.map(([tree, flags])=>play(tree, flags));
    /** @type {number[][]} */
    let trees = [[], []];
    const signal = (/** @type {number} */ arm, /** @type {'SIGSTOP' | 'SIGCONT'} */ how)=>{
        for (const pid of trees[arm])
        {
            try
            {
                process.kill(pid, how);
            }
            catch {
                // It ended meanwhile.
            }
        }
    };
    const free = ()=>[0, 1].forEach(arm=>signal(arm, 'SIGCONT'));
    process.once('exit', free);
    try
    {
        await sleep(from);
        trees = runs.map(({ pid })=>treeOf(pid));
        signal(1, 'SIGSTOP');
        const until = Date.now() + length;
        for (let arm = 0; Date.now() < until && !runs.some(run=>run.ended()); arm = 1 - arm)
        {
            await sleep(turn);
            signal(arm, 'SIGSTOP');
            signal(1 - arm, 'SIGCONT');
        }
    }
    finally
    {
        free();
        process.removeListener('exit', free);
    }
    return (await Promise.all(runs.map(run=>run.over))).map(frames=>speedOf(frames, from + 5000));
}

if (isMain(import.meta.url))
{
    const argv = process.argv.slice(2);
    const cut = argv.indexOf('--');
    const own = cut < 0 ? argv : argv.slice(0, cut);
    const more = cut < 0 ? [] : argv.slice(cut + 1);
    const bundle = own[0];
    if (!bundle || bundle.startsWith('--') || process.platform === 'win32')
    {
        console.error('usage, not on Windows: node tools/run/speed-pair.mjs <bundle-id> --a TREE'
            + ' --b TREE [--rounds 1] [-- FLAG... of game.mjs]');
        process.exit(2);
    }
    const times = { from: number(own, '--from', 150) * 1000,
        length: number(own, '--for', 120) * 1000, turn: number(own, '--turn', 1500) };
    const seconds = Math.ceil((times.from + times.length) / 1000) + 10;
    /** @param {string} name @param {object} cork @returns {[string, string[]]} */
    const arm = (name, cork)=>[resolve(option(own, name, REPO_ROOT) ?? REPO_ROOT),
        repeatable([bundle, '--coi', '--worker', '--graphics-worker', '--fake-gpu', '--headless',
            '--executors', '1', '--run-seconds', String(seconds), ...more], cork)];
    const a = arm('--a', {});
    const b = arm('--b', JSON.parse(option(own, '--b-cork', '{}') ?? '{}'));
    const rounds = [];
    for (let n = 0; n < number(own, '--rounds', 1); n++)
    {
        const speeds = await round(n % 2 === 0 ? [a, b] : [b, a], times);
        const [first, second] = n % 2 === 0 ? speeds : speeds.reverse();
        rounds.push({ a: first, b: second });
        own.includes('--json') || console.log(`round ${n + 1}: ${first.frames} working frames of A,`
            + ` ${second.frames} of B`);
    }
    console.log(own.includes('--json') ? JSON.stringify(rounds) : verdict(rounds).join('\n'));
}
