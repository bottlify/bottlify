#!/usr/bin/env node
/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * WinINet's and WinHTTP's requests from a program in a real browser, the engine in its worker:
 * `win32.http` names `docs/core/examples/fetch-http.js`, and a server of this tool's answers. By a
 * proxy of the page's origin and straight, where the server allows the page or does not; a body
 * posted, a redirect, a server that is not there, and a child process in a worker of its own. What
 * the program read is its exit code, and what reached the server is checked beside it. Then the
 * player page with `--http`, its button pressed, in Chrome.
 *
 *     node tools/gates/http-gate.mjs [--browser chrome | webkit]
 *
 * From the engine's build (`npm run build`). Exits 1 where one went otherwise, 3 where the browser
 * is not here.
 */

import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { httpProgram } from '../fixtures/http-program.mjs';
import { waitingParent } from '../fixtures/spawn-program.mjs';
import { launchWithGpu, shutdown } from '../lib/browser.mjs';
import { CdpEndpoint, openPage as openTab } from '../lib/cdp.mjs';
import { REPO_ROOT, isMain, option } from '../lib/common.mjs';
import { httpProxy } from '../lib/http-proxy.mjs';
import { serveStatic } from '../lib/server.mjs';
import { servePlayer } from '../run/play.mjs';
import { openPage, wordsOf } from '../run/webkit.mjs';
import { packBottle } from './player-gate.mjs';

const PROXY = '/program-http';
const CANNOT_CONNECT = 12029;
const BODY = 'a launcher says hello';
/** What the server answers, as the program reads it: a dword. */
const word = (/** @type {string} */ text)=>Buffer.from(text).readUInt32LE();

/**
 * @typedef {{ name: string, bits: 32 | 64, library: 'winhttp' | 'wininet', path: string,
 *     body?: string, by: 'proxy' | 'fetch', child?: boolean, gone?: boolean,
 *     code: number, asked: string[] }} Case  `gone`: no server is at its port; `asked`: what
 *     reaches the server, in order
 */
/** @type {Case[]} */
export const CASES = [
    ...(/** @type {const} */ ([32, 64])).flatMap(bits=>/** @type {Case[]} */ ([
        { name: 'WinHTTP gets', bits, library: 'winhttp', path: '/in', by: 'proxy',
            code: word('here'), asked: ['GET /in'] },
        { name: 'WinHTTP posts a body', bits, library: 'winhttp', path: '/echo', body: BODY,
            by: 'proxy', code: word(BODY), asked: [`POST /echo ${BODY}`] },
        { name: 'WinHTTP is led to another address', bits, library: 'winhttp', path: '/moved',
            by: 'proxy', code: word('here'), asked: ['GET /moved', 'GET /in'] },
        { name: 'WinINet gets', bits, library: 'wininet', path: '/in', by: 'proxy',
            code: word('here'), asked: ['GET /in'] },
        { name: 'WinINet is led to another address', bits, library: 'wininet', path: '/moved',
            by: 'proxy', code: word('here'), asked: ['GET /moved', 'GET /in'] },
        { name: 'no server is there', bits, library: 'winhttp', path: '/in', by: 'proxy',
            gone: true, code: CANNOT_CONNECT, asked: [] },
    ])),
    { name: 'straight, a server that allows the page', bits: 32, library: 'winhttp',
        path: '/open/echo', body: BODY, by: 'fetch', code: word(BODY),
        asked: [`POST /open/echo ${BODY}`] },
    { name: 'straight, a redirect the browser follows', bits: 32, library: 'wininet',
        path: '/open/moved', by: 'fetch', code: word('here'),
        asked: ['GET /open/moved', 'GET /open/in'] },
    { name: 'straight, a server that does not allow the page', bits: 32, library: 'winhttp',
        path: '/in', by: 'fetch', code: CANNOT_CONNECT, asked: ['GET /in'] },
    { name: 'a child in a worker of its own', bits: 32, library: 'winhttp', path: '/echo',
        body: BODY, by: 'proxy', child: true, code: word(BODY), asked: [`POST /echo ${BODY}`] },
];

/** @typedef {{ at: number, code?: number, error?: string, losses?: string[] }} Ran */

/** The page: each program in turn, and last a function given to an engine in a worker.
 * @param {{ child: boolean, http: object }[]} cases */
async function runAll(cases){
    const tell = (/** @type {object} */ said)=>fetch('/said',
        { method: 'POST', body: `${JSON.stringify(said)}\n` });
    // By a variable: the page's own, and nothing a check of this file's imports can follow.
    const entry = '/dist/core.js';
    const { createApp } = await import(entry);
    const fileOf = async(/** @type {string} */ name)=>new Uint8Array(
        await (await fetch(`/sandbox/${name}.exe`)).arrayBuffer());
    for (const [at, { child, http }] of cases.entries())
    {
        let app;
        try
        {
            const program = await fileOf(`case${at}`);
            app = await createApp({ executable: child ? await fileOf('parent') : program,
                windows: 'win7', win32: { http }, exitNotice: false,
                ...child ? { concurrency: 2, files: [{ path: 'a.exe', bytes: program }] } : {} });
            /** @type {string[]} */
            const losses = [];
            app.on('loss', (/** @type {any} */ loss)=>losses.push(loss.detail));
            const code = await app.run({ timeoutMs: 30_000 });
            await tell({ at, code: code >>> 0, losses });
        }
        catch (e){
            await tell({ at, error: String(e) });
        }
        await app?.dispose();
    }
    const refused = await createApp({ executable: await fileOf('case0'),
        win32: { http: async()=>({ status: 200 }) } }).then(()=>'it started', String);
    await tell({ refused });
}

/** What is wrong with a run, or null.
 * @param {Case} asked @param {Ran | undefined} ran @param {string[]} reached */
export function wrongWith({ code, asked }, ran, reached){
    return !ran ? 'did not run' : ran.error
        ?? (ran.code !== code ? `exited with ${ran.code}, not ${code}`
            : JSON.stringify(reached) !== JSON.stringify(asked)
                ? `the server was asked ${JSON.stringify(reached)}, not ${JSON.stringify(asked)}`
                : code === CANNOT_CONNECT && !ran.losses?.some(loss=>/HTTP transport/.test(loss))
                    ? 'a request that failed was no loss' : null);
}

/** The server the programs ask. What is under `/open` allows any page. @param {string[]} reached */
const answering = reached=>createServer(async(req, res)=>{
    const path = String(req.url);
    const open = path.startsWith('/open');
    if (open)
    {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Headers', '*');
    }
    if (req.method === 'OPTIONS')
    {
        res.writeHead(open ? 204 : 403).end();
        return;
    }
    let body = '';
    for await (const part of req)
    {
        body += part;
    }
    reached.push(`${req.method} ${path}${body && ` ${body}`}`);
    path.endsWith('/moved') ? res.writeHead(302, { Location: path.replace('moved', 'in') }).end()
        : res.writeHead(200).end(body || 'here');
});

/** @param {import('node:http').Server} server @returns {Promise<number>} */
const portOf = server=>new Promise(resolve=>{
    server.listen(0, '127.0.0.1', ()=>resolve(
        /** @type {import('node:net').AddressInfo} */ (server.address()).port));
});

/** @param {'chrome' | 'webkit'} browser @returns {Promise<(string | null)[]>} what is wrong */
async function wrongIn(browser){
    const home = mkdtempSync(join(tmpdir(), 'http-gate-'));
    const said = join(home, 'said');
    /** @type {string[]} */
    const reached = [];
    const asked = answering(reached);
    const port = await portOf(asked);
    // A port nobody is at: one that was had and given back.
    const shut = createServer();
    const gone = await portOf(shut);
    await new Promise(done=>shut.close(done));
    CASES.forEach((one, at)=>writeFileSync(join(home, `case${at}.exe`), httpProgram(one.bits,
        { library: one.library, port: one.gone ? gone : port, path: one.path, body: one.body })));
    writeFileSync(join(home, 'parent.exe'), waitingParent());
    const module = '/example/fetch-http.js';
    const given = CASES.map(({ child = false, by })=>({ child,
        http: { module, ...by === 'proxy' ? { proxy: PROXY } : {} } }));
    writeFileSync(join(home, 'index.html'), `<!doctype html><script type="module">
        const cases = ${JSON.stringify(given)};
        cases.forEach(({ http })=>{ http.module = new URL(http.module, location.href).href; });
        (${runAll})(cases)</script>`);
    /** How many requests had reached it as each run was told of: theirs are those between. */
    const ends = [0];
    const server = await serveStatic({ sandboxDir: home, coi: true,
        srcDir: join(REPO_ROOT, 'modules/core/src'),
        extra: [{ prefix: '/dist/', root: join(REPO_ROOT, 'modules/core/dist') },
            { prefix: '/example/', root: join(REPO_ROOT, 'docs/core/examples') }],
        receive: [{ path: '/said', file: said, pieces: true }],
        take: (req, res)=>{
            req.url === '/said' && ends.push(reached.length);
            return proxied(req, res);
        } });
    const proxied = httpProxy({ at: PROXY, allows: url=>url.hostname === '127.0.0.1' });
    const page = await openPage(`http://127.0.0.1:${server.port}/sandbox/index.html`, home, false,
        browser);
    try
    {
        for (let left = 1200; left > 0; left--)
        {
            const words = existsSync(said) ? wordsOf(said) : [];
            const last = words.find(one=>one.refused);
            if (last)
            {
                const wrong = CASES.map((one, at)=>wrongWith(one,
                    words.find(ran=>ran.at === at), reached.slice(ends[at], ends[at + 1])));
                wrong.push(/win32\.http = \{ module \}/.test(last.refused) ? null : last.refused);
                return wrong;
            }
            await sleep(250);
        }
        throw new Error(`the page did not end: ${page.log.slice(-3).join(' | ')}`);
    }
    finally
    {
        await page.close();
        await server.close();
        asked.closeAllConnections();
        asked.close();
        rmSync(home, { recursive: true, force: true });
    }
}

/** The player page (`tools/run/play.mjs --http`), its button pressed: what is wrong, or null. */
async function wrongInPlayer(){
    const home = mkdtempSync(join(tmpdir(), 'http-gate-play-'));
    /** @type {string[]} */
    const reached = [];
    const asked = answering(reached);
    const port = await portOf(asked);
    await packBottle(home, 'asks', httpProgram(32, { library: 'winhttp', port, path: '/in' }));
    const server = await servePlayer({ bundles: join(home, 'bundles'), http: ['127.0.0.1'] });
    const browser = await launchWithGpu();
    const cdp = new CdpEndpoint(browser.browserWs);
    try
    {
        await cdp.open();
        const { sessionId } = await openTab(cdp,
            `http://127.0.0.1:${server.port}/?bottle=asks&http=1`);
        let status = '';
        for (let left = 120; left > 0 && !/^(exited|failed)/.test(status); left--)
        {
            await sleep(250);
            const { result } = await cdp.send('Runtime.evaluate', { returnByValue: true,
                userGesture: true, expression: `(()=>{
                    const start = document.getElementById('start');
                    start && !start.hidden && start.click();
                    return document.getElementById('status')?.textContent ?? '';
                })()` }, sessionId);
            status = result.value ?? '';
        }
        return status === `exited with ${word('here')}` && reached.join() === 'GET /in' ? null
            : `"${status}", the server was asked ${JSON.stringify(reached)}`;
    }
    finally
    {
        cdp.close();
        await shutdown(browser);
        await server.close();
        asked.closeAllConnections();
        asked.close();
        rmSync(home, { recursive: true, force: true });
    }
}

if (isMain(import.meta.url))
{
    const browser = /** @type {'chrome' | 'webkit'} */ (
        option(process.argv, '--browser', 'chrome'));
    /** @type {(e: Error) => never} */
    const unmeasured = e=>{
        console.error(`not measured: ${e.message}`);
        process.exit(3);
    };
    const wrong = await wrongIn(browser).catch(unmeasured);
    const names = [...CASES.map(({ name, bits })=>`${bits} bits: ${name}`),
        'a function for an engine in a worker is refused'];
    if (browser === 'chrome')
    {
        wrong.push(await wrongInPlayer().catch(unmeasured));
        names.push('the player page, asked by play.mjs --http');
    }
    wrong.forEach((one, at)=>console.log(`${one === null ? 'ok ' : 'NO '} ${names[at]}${
        one === null ? '' : `: ${one}`}`));
    process.exit(wrong.every(one=>one === null) ? 0 : 1);
}
