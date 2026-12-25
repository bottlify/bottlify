#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a road to the guest's memory costs a program that lives in its heap: at a constant, where
 * the bottle's memory is one run (`oneRun`), or by the frame table at every access. Each arm is a
 * bottle size, and the last the largest with the run off (`flatSpace: false`): what a size gives
 * by its road alone, that arm takes away again.
 *
 *     node tools/bench/memory-road.mjs [--memory 512,1024] [--heap 200] [--stretch 32]
 *         [--repeats 16] [--passes 6] [--rounds 6] [--walk scattered,ordered] [--page]
 *
 * Sizes in MB, the stretch in KB. The walks are two answers: in order the translator looks at a
 * loop's addresses together and the road costs little, scattered it is paid at each access, and a
 * game is somewhere between. `--page` runs the arms in a worker of a headless page, a browser
 * each. The arms go by turns, their order turned round every other round, and are judged by the
 * rounds won against the first: a machine that swings by half shows a tenth so and not by a
 * median. An arm whose program exits with another sum fails the run, and one that is not on the
 * road it was given is not measured.
 */

import { join } from 'node:path';
import { heapInstructions, heapProgram, NO_HEAP } from '../fixtures/heap-program.mjs';
import { REPO_ROOT, isMain, median } from '../lib/common.mjs';
import { runArm } from '../lib/memory-road-arm.mjs';

/** @typedef {{ name: string, options: any, road?: boolean }} Way  `road`: the oneRun it must have */
/** @typedef {{ way: string, rate: number, oneRun: boolean | null }} Row */

const MIB = 2 ** 20;

/** The arms of the sizes named, in MB. @param {number[]} sizes @returns {Way[]} */
export const waysOf = sizes=>[
    ...sizes.map(mb=>({ name: `${mb} MB`, options: { memorySize: mb * MIB } })),
    { name: `${Math.max(...sizes)} MB, run off`, road: false, options: {
        memorySize: Math.max(...sizes) * MIB, cork: { config: { flatSpace: false } } } },
];

/**
 * Each arm's median, its spread and the rounds it was faster in than the first.
 *
 * @param {Row[][]} rounds  every round's rows, in the arms' order
 * @returns {string[]}
 */
export function verdict(rounds){
    return rounds[0].map(({ way }, at)=>{
        const rates = rounds.map(round=>round[at].rate);
        const roads = new Set(rounds.map(round=>round[at].oneRun));
        const won = rounds.filter(round=>round[at].rate > round[0].rate).length;
        return `${way.padEnd(20)} oneRun ${[...roads].join(' and ')}`
            + `  ${median(rates).toFixed(2)} G/s (${Math.min(...rates).toFixed(2)}-${
                Math.max(...rates).toFixed(2)})`
            + (at === 0 ? '' : `  x${median(rounds.map(round=>round[at].rate / round[0].rate))
                .toFixed(2)} of the first, faster in ${won} of ${rounds.length}`);
    });
}

/** Whether an arm's answer stands, or why it does not. @param {Way} way
 * @param {Awaited<ReturnType<typeof runArm>>} answer @param {number[] | null} codes */
export function refusal(way, { codes: got, oneRun }, codes){
    return got.includes(NO_HEAP) ? 'the program got no heap: a larger bottle or a smaller --heap'
        : codes && got.join() !== codes.join() ? `another sum: ${got} for ${codes}`
            : oneRun === null || way.road !== undefined && way.road !== oneRun
                ? `not measured: oneRun is ${oneRun}` : null;
}

/** The arm run in a worker of a page of its own. @param {any} options @param {number[]} passes
 * @param {any} shape */
async function inPage(options, passes, shape){
    const { launchWithGpu, shutdown } = await import('../lib/browser.mjs');
    const { CdpEndpoint, openPage } = await import('../lib/cdp.mjs');
    const { serveStatic } = await import('../lib/server.mjs');
    const modules = join(REPO_ROOT, 'modules');
    const server = await serveStatic({ sandboxDir: join(REPO_ROOT, 'tools'),
        srcDir: join(modules, 'core/src'), coi: true,
        extra: [{ prefix: '/core/', root: join(modules, 'core') },
            { prefix: '/cork/', root: join(modules, 'cork') },
            { prefix: '/networking/', root: join(modules, 'networking/src') }] });
    const browser = await launchWithGpu();
    const cdp = new CdpEndpoint(browser.browserWs);
    try
    {
        await cdp.open();
        const { sessionId } = await openPage(cdp,
            `http://127.0.0.1:${server.port}/sandbox/gates/shader-gate.html`);
        const programs = passes.map(count=>
            Buffer.from(heapProgram({ ...shape, passes: count })).toString('base64'));
        const arm = JSON.stringify({ short: programs[0], long: programs[1], options });
        const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', {
            expression: `new Promise(done=>{
                const worker = new Worker('/sandbox/lib/memory-road.worker.mjs', { type: 'module' });
                worker.onmessage = ({ data })=>done(data);
                worker.onerror = event=>done({ error: event.message ?? 'the worker failed' });
                worker.postMessage({ core: location.origin + '/core/src/app.js', ...${arm} });
            })`,
            awaitPromise: true, returnByValue: true }, sessionId, 600_000);
        const error = exceptionDetails?.exception?.description ?? result?.value?.error;
        if (error)
        {
            throw new Error(`the page: ${error}`);
        }
        return result.value.answer;
    }
    finally
    {
        cdp.close();
        await shutdown(browser);
        await server.close();
    }
}

if (isMain(import.meta.url))
{
    const args = process.argv.slice(2);
    /** @param {string} name @param {string} fallback */
    const option = (name, fallback)=>(args.includes(`--${name}`)
        ? args[args.indexOf(`--${name}`) + 1] : fallback);
    const ways = waysOf(option('memory', '512,1024').split(',').map(Number));
    const base = { heap: Number(option('heap', '200')) * MIB,
        stretch: Number(option('stretch', '32')) * 1024, repeats: Number(option('repeats', '16')) };
    const most = Number(option('passes', '6'));
    const passes = [1, 1 + most];
    const page = args.includes('--page');
    if (!page)
    {
        await import('../lib/chromium-v8.mjs');
        await import('../../modules/cork/src/testing/workspace.preload.js');
    }
    const core = new URL('../../modules/core/src/app.js', import.meta.url).href;
    console.log(`${page ? 'a page\'s worker' : `node ${process.version}`}: a heap of ${
        base.heap / MIB} MB, ${base.stretch / 1024} KB ${base.repeats} times and on`);
    for (const walk of option('walk', 'scattered,ordered').split(','))
    {
        if (!['scattered', 'ordered'].includes(walk))
        {
            throw new Error(`--walk ${walk}: scattered, ordered or both`);
        }
        const shape = { ...base, scattered: walk === 'scattered' };
        const giga = heapInstructions({ ...shape, passes: most }) / 1e9;
        const [short, long] = passes.map(count=>heapProgram({ ...shape, passes: count }));
        console.log(`${walk}, ${giga.toFixed(1)} G instructions an arm:`);
        /** @type {number[] | null} */
        let codes = null;
        /** @type {Row[][]} */
        const rounds = [];
        for (let round = 0; round < Number(option('rounds', '6')); round++)
        {
            /** @type {Row[]} */
            const rows = [];
            const order = [...ways.keys()];
            for (const at of round % 2 === 0 ? order : order.reverse())
            {
                const way = ways[at];
                const answer = page ? await inPage(way.options, passes, shape)
                    : await runArm({ core, short: short.slice(), long: long.slice(),
                        options: way.options });
                const refused = refusal(way, answer, codes);
                if (refused)
                {
                    console.error(`${way.name}: ${refused}`);
                    process.exit(1);
                }
                codes = answer.codes;
                rows[at] = { way: way.name, rate: giga / (answer.ms / 1000),
                    oneRun: answer.oneRun };
            }
            rounds.push(rows);
            console.log(`  round ${round + 1}: ${rows.map(({ way, rate, oneRun })=>
                `${way} ${rate.toFixed(2)} (oneRun ${oneRun})`).join('  ')}`);
        }
        verdict(rounds).forEach(line=>console.log(line));
    }
    process.exit(0);
}
