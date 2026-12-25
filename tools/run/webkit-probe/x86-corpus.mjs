/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The hardware corpora for a browser: a folder with the page `x86-corpus.html`, its worker with
 * this tree's cork in one file, the corpora, and what node makes of every case. The page runs them
 * in the browser's own engine and says where it computes otherwise.
 *
 *     node tools/run/webkit-probe/x86-corpus.mjs [--out DIR] [--serve [PORT]] [--jobs N]
 *
 * `--serve` keeps the folder on http://localhost:PORT/x86-corpus.html (8123) with the headers
 * the engine's shared memory needs, and keeps what the page says there in `answer.txt`. Node's own
 * answers take some minutes, by `--jobs` at once (half the processors), and are kept in the folder
 * while its files are the same.
 */

import { fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync }
    from 'node:fs';
import { createServer } from 'node:http';
import { availableParallelism, tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadX86Corpus } from '../../../modules/cork/src/testing/x86-corpus.js';
import { commitHere } from '../../lib/commit.mjs';
import { REPO_ROOT, isMain, number, option } from '../../lib/common.mjs';
import { WAYS, joined, runPart } from './x86-corpus.part.js';

const CORPORA = /** @type {const} */ (['x86-corpus', 'x86-floats']);
const HERE = fileURLToPath(new URL('.', import.meta.url));

/** The worker and all it imports in one file: a worker takes no import map. @param {string} out */
async function bundled(out){
    // Asked for here: a tree with no esbuild has the rest of the tools.
    const { build } = await import('esbuild');
    await build({ entryPoints: [join(HERE, 'x86-corpus.worker.js')], bundle: true, format: 'esm',
        target: 'es2022', outfile: join(out, 'x86-corpus.worker.js'), logLevel: 'error' });
}

/** One part in this process, for the parent. @param {any} asked */
async function answer({ corpus, way, part, of }){
    await import('../../../modules/cork/src/testing/workspace.preload.js');
    const cases = loadX86Corpus(corpus, index=>index % of === part);
    return runPart(cases, way, { calls: 0, known: corpus === 'x86-corpus' ? undefined : [],
        progress: ()=>{} });
}

/** What node makes of every case, `jobs` parts of each at once. @param {number} jobs */
async function nodeAnswers(jobs){
    /** @type {Record<string, Record<string, ReturnType<typeof joined>>>} */
    const answers = {};
    for (const corpus of CORPORA)
    {
        answers[corpus] = {};
        for (const way of WAYS)
        {
            const parts = await Promise.all(Array.from({ length: jobs }, (_, part)=>
                new Promise((done, lost)=>{
                    const child = fork(fileURLToPath(import.meta.url), ['--part'],
                        { serialization: 'advanced' });
                    child.on('message', done);
                    child.on('error', lost);
                    child.on('exit', code=>code && lost(new Error(`a part ended with ${code}`)));
                    child.send({ corpus, way, part, of: jobs });
                })));
            const told = joined(/** @type {any} */ (parts));
            answers[corpus][way] = told;
            console.log(`node, ${corpus}, ${way}: ${told.cases} cases, ${told.judged} judged,`
                + ` ${told.diverged.length} diverged${way === 'game' && told.diverged.length > 0
                    ? ' (code as a game runs it is not held to all the processor does)' : ''}`);
        }
    }
    return answers;
}

const TYPES = /** @type {Record<string, string>} */ ({ '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8', '.json': 'application/json' });

/** @param {string} out @param {number} port */
export function served(out, port){
    return createServer((request, response)=>{
        if (request.method === 'POST' && request.url === '/answer')
        {
            // What the page has to say so far, over what it said before.
            request.pipe(createWriteStream(join(out, 'answer.txt')))
                .on('finish', ()=>response.writeHead(200).end());
            return;
        }
        const name = new URL(request.url ?? '/', 'http://localhost').pathname.slice(1)
            || 'x86-corpus.html';
        const file = join(out, name);
        if (!/^[\w.-]+$/.test(name) || !existsSync(file))
        {
            response.writeHead(404).end();
            return;
        }
        response.writeHead(200, { 'content-type': TYPES[extname(name)]
            ?? 'application/octet-stream', 'cache-control': 'no-store',
        'cross-origin-opener-policy': 'same-origin',
        'cross-origin-embedder-policy': 'require-corp' });
        response.end(readFileSync(file));
    }).listen(port, 'localhost');
}

if (isMain(import.meta.url))
{
    const argv = process.argv.slice(2);
    if (argv.includes('--part'))
    {
        process.once('message', async asked=>{
            const told = await answer(asked);
            /** @type {any} */ (process).send(told, ()=>process.exit(0));
        });
    }
    else
    {
        const out = resolve(option(argv, '--out') ?? join(tmpdir(), 'bottlify-x86-corpus'));
        mkdirSync(out, { recursive: true });
        await bundled(out);
        copyFileSync(join(HERE, 'x86-corpus.html'), join(out, 'x86-corpus.html'));
        for (const corpus of CORPORA)
        {
            copyFileSync(join(REPO_ROOT, `modules/cork/src/${corpus}.json.gz`),
                join(out, `${corpus}.json.gz`));
        }
        const tree = commitHere(REPO_ROOT);
        const kept = join(out, 'node.json');
        // Of these files' bytes, not of the commit's name: a tree may stand with changes.
        const of = createHash('sha256').update(readFileSync(join(out, 'x86-corpus.worker.js')));
        CORPORA.forEach(corpus=>of.update(readFileSync(join(out, `${corpus}.json.gz`))));
        const made = of.digest('hex');
        if (!existsSync(kept) || JSON.parse(readFileSync(kept, 'utf8')).made !== made)
        {
            const jobs = number(argv, '--jobs', Math.max(1, availableParallelism() >> 1));
            writeFileSync(kept, JSON.stringify({ tree, made, version: process.version,
                answers: await nodeAnswers(jobs) }));
        }
        console.log(`${out}: x86-corpus.html of ${tree}`);
        if (argv.includes('--serve'))
        {
            const port = number(argv, '--serve', 8123) || 8123;
            served(out, port);
            console.log(`open http://localhost:${port}/x86-corpus.html`);
        }
    }
}
