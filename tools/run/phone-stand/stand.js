/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * One run of the stand on the phone. The page asks the server which run is next and goes to that
 * run's own address, starts it, tells it a line a second, and at its end asks for the next. After
 * a fall the browser opens the address again, and the server knows a run that had no end.
 */

import { formatsOf, ledgerOf, readSince, sumOf } from './ledger.js';
import { settingsOf } from '../play/modes.js';
import { listenToTicks } from '../../lib/thread-ticks.mjs';
import { openingOf } from '../../lib/run-opening.mjs';
import { openFrameClock } from '../../../modules/core/src/host/frame-clock.js';

const SECOND = 1000;
/** Between two runs, for the browser to give back what the last one held. */
const REST_S = 5;
/** How long a second's line waits for the engine to say what it holds. */
const ANSWER_MS = 300;
/** Seconds between two tellings of the textures by format. */
const FORMATS_S = 10;
/** Different things gone wrong that are each said. */
const WRONG_MOST = 20;
const canvas = /** @type {HTMLCanvasElement} */ (document.getElementById('screen'));
const said = /** @type {HTMLElement} */ (document.getElementById('said'));
const began = performance.now();
const run = Number(/^\/run\/(\d+)/.exec(location.pathname)?.[1] ?? -1);
const sleep = (/** @type {number} */ ms)=>new Promise(done=>setTimeout(done, ms));
const show = (/** @type {string} */ text)=>{
    said.textContent = text;
};

/** @param {string} path @param {unknown} body */
const post = (path, body)=>fetch(path, { method: 'POST', body: JSON.stringify(body) });
/** Lines the server did not take, told with the next that it does. */
let unsent = 0;

let stage = 'page';
/** Before a worker is opened, so that its first tick is heard. */
const ticks = listenToTicks();
/** @type {any} */
let app = null;
let over = false;
/** @param {Record<string, unknown>} what */
const line = async what=>{
    try
    {
        // Not `keepalive`: a browser lets a page have 64 KB of those, and refuses the rest.
        const answer = await post(`/line/${run}`, { t: Math.round(performance.now() - began), stage,
            ...unsent > 0 ? { unsent } : {}, ...what });
        // Read to its end, or the browser holds it.
        await answer.text();
        unsent = 0;
    }
    catch {
        unsent++;
        show(`${document.title}\n${unsent} lines did not reach the server`);
    }
};
/** @param {string} name */
const enter = name=>{
    stage = name;
    show(`${document.title}\n${name}`);
    line({ enter: name });
};
/** What went wrong, each said when it is first met and counted in the second's line after: a lost
 * device says the same thing hundreds of times a second. @type {Map<string, number>} */
const wrong = new Map();
/** @param {string} text */
const note = text=>{
    const seen = wrong.get(text) ?? 0;
    wrong.set(text, seen + 1);
    seen === 0 && wrong.size <= WRONG_MOST && line({ wrong: text });
};
/** The run's last line, once. @param {string} end @param {Record<string, unknown>} [what] */
const finish = (end, what = {})=>{
    if (over)
    {
        return Promise.resolve();
    }
    over = true;
    return line({ end, ...what });
};

/** What the phone is, for the first line of a run. */
async function phone(){
    const adapter = await /** @type {any} */ (navigator).gpu?.requestAdapter().catch(()=>null);
    /** @type {Record<string, number>} */
    const limits = {};
    for (const name in adapter?.limits)
    {
        limits[name] = /** @type {any} */ (adapter.limits)[name];
    }
    const stored = await navigator.storage?.estimate?.().catch(()=>null);
    return { agent: navigator.userAgent, isolated: globalThis.crossOriginIsolated,
        cores: navigator.hardwareConcurrency, screen: [screen.width, screen.height,
            devicePixelRatio], features: adapter ? [...adapter.features] : null, limits,
        stored: stored?.usage ?? null, storedMost: stored?.quota ?? null };
}

/** Keeps the screen lit where the browser lets a page. */
async function light(){
    const ask = ()=>/** @type {any} */ (navigator).wakeLock?.request('screen')
        .then(()=>'held', (/** @type {Error} */ e)=>`refused: ${e.message}`) ?? 'not there';
    document.addEventListener('visibilitychange', ()=>{
        line({ visible: document.visibilityState === 'visible' });
        document.visibilityState === 'visible' && ask();
    });
    return ask();
}

/**
 * A line a second, whatever the engine is doing: what it holds is asked of it one answer at a
 * time, and a line says how old the last one is.
 * @param {() => Promise<{ frames: number, files?: number }>} seen
 */
function follow(seen){
    /** @type {Record<string, number> | null} */
    let ledger = null;
    /** The files read between the last two answers, and what each had been read by then. */
    let read = {};
    /** @type {Map<string, number>} */
    const readBefore = new Map();
    /** @type {string[] | undefined} */
    let formats;
    /** @type {any} */
    let emitters;
    let answeredAt = 0;
    let asking = false;
    const ask = async()=>{
        if (asking || over)
        {
            return;
        }
        asking = true;
        try
        {
            // Asked for each time: the memory's buffer is another once it has grown.
            const { memory } = app.log.memory()?.journal.dictionary ?? {};
            const told = await app.diagnostics();
            ledger = ledgerOf(told, memory?.buffer.byteLength ?? null);
            read = readSince(told, readBefore);
            formats = formatsOf(told);
            answeredAt = performance.now();
            // Of every process, a launcher's game among them.
            emitters = (await app.debug.accounts()).sum.emitters;
        }
        catch (e){
            note(`the engine did not say what it holds: ${/** @type {any} */ (e)?.message ?? e}`);
        }
        asking = false;
    };
    /** @type {{ at: number, frames: number, files?: number }[]} */
    const seconds = [];
    /** @type {number | null} */
    let playsFrom = null;
    setInterval(async()=>{
        if (over)
        {
            return;
        }
        // An answer that comes at once goes with this second: a fall is told by the last line.
        await Promise.race([ask(), sleep(ANSWER_MS)]);
        const now = { at: performance.now() - began, ...await seen() };
        seconds.push(now);
        // Told anew each second: a loading screen may look like play till the load goes on.
        const opening = openingOf(seconds);
        if ((opening === null) !== (playsFrom === null))
        {
            enter(opening ? 'level' : 'load again');
            // The run's seconds are counted from the line that says so, not from ten before it.
            playsFrom = opening ? performance.now() : null;
        }
        const age = ledger ? Math.round(performance.now() - answeredAt) : null;
        line({ second: seconds.length, frames: now.frames, files: now.files ?? null, ledger,
            ledgerAge: age, read, ticks: ticks.read(), emitters,
            ...formats && seconds.length % FORMATS_S === 0
                ? { formats } : {}, wrong: [...wrong.values()].reduce((sum, one)=>sum + one, 0) });
        show(`${document.title}\n${stage}, ${seconds.length} s, ${now.frames} frames\n${
            ledger ? `${(sumOf(ledger) / 1048576).toFixed(0)} MB told, ${age} ms ago` : ''}`);
    }, SECOND);
    return { level: ()=>playsFrom };
}

/** @param {any} asked  the run, as the queue has it */
async function play(asked){
    if (asked.fresh)
    {
        enter('storage emptied');
        const root = await navigator.storage.getDirectory();
        for await (const name of /** @type {any} */ (root).keys())
        {
            await root.removeEntry(name, { recursive: true });
        }
    }
    const base = `/bundles/${encodeURIComponent(asked.bundle)}`;
    enter('program fetched');
    const manifest = await (await fetch(`${base}/manifest.json`)).json();
    const executable = new Uint8Array(await (await fetch(`${base}/entry`)).arrayBuffer());
    enter('engine loaded');
    const build = `/build/${asked.build}`;
    const { createApp, openSpeaker } = await import(`${build}/core.js`);
    const root = /^c:\\(.*)$/i.exec(manifest.root ?? '');
    const prefix = root ? root[1].replace(/\\+$/, '') : 'App';
    const imagePath = `C:\\${prefix ? `${prefix}\\` : ''}${manifest.entry}`;
    enter('app made');
    const { cork, options, mount, sound, network } = settingsOf(
        new URLSearchParams(location.search));
    // A phone starts it at a touch of this very page: with nobody there the run says it had none.
    const speaker = sound ? openSpeaker({ worklet: `${build}/worklet.js` }) : null;
    const { running = false, reason = '' } = await speaker?.ready() ?? {};
    speaker && !running && note(`no sound: ${reason}`);
    // No relay is behind it: the program has a network and nobody on it.
    const relay = network ? { network: { room: 'stand',
        module: new URL('/modules/networking/src/client/index.js', location.href).href,
        url: `${location.origin.replace(/^http/, 'ws')}/relay` } } : {};
    const settings = { ...options, ...relay,
        ...running ? { audio: speaker.audioOptions() } : {}, ...asked.app,
        cork: { config: { ...cork, ...asked.cork } } };
    line({ settings, mount: { ...mount, ...asked.mount } });
    app = await createApp({ canvas, executable, transfer: [executable.buffer], imagePath,
        bundle: { url: `${base}/bundle.btl`, id: asked.bundle, prefix,
            indexSha256: manifest.bundle?.indexSha256, ...mount,
            ...asked.mount },
        storage: 'opfs', id: asked.bundle,
        ...asked.args ? { commandLine: `"${imagePath}" ${asked.args}` } : {},
        ...settings });
    running && speaker.connect(app);
    app.on('message-box', (/** @type {any} */ box)=>app.answerMessageBox(box.id,
        box.defaultButton));
    app.on('loss', (/** @type {any} */ { api, detail })=>note(`${api}: ${detail}`));
    app.on('frame', ()=>{
        stage === 'run' && enter('first frame');
    });
    enter('run');
    const ran = app.run();
    // The clock each frame is written into; there is none before a program has started.
    const range = await app.frameClock();
    const clock = range && openFrameClock(range);
    const { level } = follow(async()=>({ frames: clock?.read(0, []) ?? 0,
        // Of the process on the screen, which with several at once is not the first one's log.
        files: (await Promise.race([app.log.counters('filesystem'),
            sleep(ANSWER_MS)]))?.opened }));
    ran.then((/** @type {number} */ code)=>finish('exited', { code }),
        (/** @type {any} */ e)=>finish('failed', { why: String(e?.message ?? e) }));
    for (;;)
    {
        await sleep(SECOND / 4);
        if (over)
        {
            return;
        }
        const at = level();
        if (at !== null && performance.now() - at >= asked.seconds * SECOND)
        {
            await finish('done');
        }
        else if (at === null && performance.now() - began >= asked.loadMost * SECOND)
        {
            await finish('no level');
        }
    }
}

addEventListener('pagehide', ()=>{
    over || run < 0 || navigator.sendBeacon(`/line/${run}`, JSON.stringify({
        t: Math.round(performance.now() - began), stage, end: 'left' }));
});
addEventListener('error', event=>note(event.message));
addEventListener('unhandledrejection', event=>note(String(event.reason)));

const next = await (await post('/next', {})).json();
if (next.run === null)
{
    show(`The stand is done.\n${next.said}`);
}
else if (next.run !== run)
{
    // An address of its own each: a browser that opened one again after a fall counts them by it.
    show(`next: ${next.name}`);
    await sleep(run < 0 ? 0 : REST_S * SECOND);
    location.replace(`/run/${next.run}${next.address ? `?${next.address}` : ''}`);
}
else
{
    document.title = `${next.name}, ${next.time} of ${next.times}`;
    await line({ begin: next, lit: await light(), phone: await phone() });
    await play(next).catch(e=>finish('failed', { why: String(e?.stack ?? e) }));
    await app?.dispose().catch(()=>{});
    location.replace('/');
}
