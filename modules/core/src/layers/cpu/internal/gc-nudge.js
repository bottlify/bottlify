/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Brings a full collection forward when the translator lets its code go, and
 * says whether a thread runs on JavaScriptCore.
 */

/**
 * Whether this thread runs on JavaScriptCore: by its mark, an error that carries `sourceURL`,
 * which no other engine gives one, or by the agent string: WebKit's, and none of the browsers
 * that name Chrome (Blink's, which carry "AppleWebKit" too). Chrome and the others on iOS run
 * WebKit and name themselves otherwise (CriOS, EdgiOS, FxiOS).
 *
 * @param {string} [agent] @param {Error} [error]
 */
export function runsJavaScriptCore(agent = globalThis.navigator?.userAgent ?? '',
    error = new Error())
{
    return 'sourceURL' in error
        || /AppleWebKit\//.test(agent) && !/(Chrome|Chromium|Edg|OPR)\//.test(agent);
}

/**
 * Whether this thread is known to run on V8: Blink's browsers, by the names they carry and those
 * on iOS do not, and node. An engine not known is not V8.
 *
 * @param {string} [agent]
 */
export function runsV8(agent = globalThis.navigator?.userAgent ?? ''){
    return /(Chrome|Chromium|Edg|OPR)\//.test(agent) || /^Node\.js\//.test(agent);
}

/**
 * How much of the translator's code let go brings a collection forward, and
 * what is made to bring it.
 *
 * V8 keeps a module's compiled code until a full collection finds the module
 * unreachable, and a thread whose JavaScript heap is small runs one rarely: a
 * minor collection frees none of it. 1 500 region modules of clr.dll compiled
 * by TurboFan (18 MiB of wasm, node 26.13.1) held 199 MiB after they were
 * dropped, through 5 s idle and a minor collection, and 103 MiB after a full
 * one; an untouched 64 MiB buffer made and dropped once started that full
 * collection (77 MiB given back). The installer of the .NET Framework under
 * the engine let go of a run's worth of code a process at a time, and the tab
 * held the old code beside the new until it was killed. 32 MiB of wasm is
 * roughly 200 MiB of optimised code; a collection of the engine's heap costs
 * milliseconds against that. The buffer is never touched, so never resident:
 * it is the external memory V8 weighs (its soft limit is 64 MiB), and smaller
 * ones did not start the collection every time (16 MiB missed once in two,
 * 1 500 dropped modules, node 26, 2026-12-04).
 */
const CODE_NUDGE = Object.freeze({ afterBytes: 32 * 1024 * 1024, bytes: 64 * 1024 * 1024 });

/**
 * JavaScriptCore counts the bottle's whole length as alive on every thread that holds it, and
 * lets about as much garbage stand before it collects: in Safari 26.6 a worker beside a bottle
 * of 512 MB grew to 960 MB in a minute, and stood at 44 asking once a second. What asks is an
 * untouched buffer, let go at once: one the collection still finds is counted alive as well.
 * In a load up to `times` in a row, till one took as long as only a collection does
 * (`collectedMs`), as one is small beside a bottle counted at each length it has had. In play
 * one, that no frame waits for more.
 * `loadMs` between two asks while code is made (`loadBytes` of wasm since the last).
 */
const ASK = Object.freeze({ bytes: 2 ** 31 - 65536, times: 4, collectedMs: 1, loadMs: 2000,
    loadBytes: 1 << 20 });

/** This thread's asking: its period (0: never asks), what it waits on and what it cost. */
const often = { everyMs: 0, at: 0, gathered: 0, framed: false, frames: 0, due: false,
    /** @type {unknown} */ timer: null, refused: 0,
    load: { asked: 0, ms: 0, longestMs: 0 }, play: { asked: 0, ms: 0, longestMs: 0 } };
/** The runtimes of this thread, whose translators are asked with it: held weakly, as one that
 * ended is nobody's to tell of.
 * @type {Set<WeakRef<{ collectTranslators?: (times: number) => void }>>} */
const beside = new Set();

/** What this thread let go since its last nudge, and the nudges made for it. */
let codeLetGo = 0;
let codeNudges = 0;

/**
 * Counts `bytes` of translated code this thread no longer reaches, and once
 * `CODE_NUDGE.afterBytes` have gathered makes and drops one buffer, which
 * brings the engine's full collection forward. A refused buffer is no
 * failure: the hint is skipped.
 *
 * @param {number} bytes  wasm bytes of the modules let go
 */
export function releasedCode(bytes){
    codeLetGo += bytes > 0 ? bytes : 0;
    if (codeLetGo < CODE_NUDGE.afterBytes)
    {
        return;
    }
    codeLetGo = 0;
    if (often.everyMs > 0)
    {
        // This thread asks by itself, and this is a load.
        often.gathered = Infinity;
        return;
    }
    try
    {
        new ArrayBuffer(CODE_NUDGE.bytes);
        codeNudges++;
    }
    catch {
        // Near the browser's limit: the next let-go asks again.
    }
}

/** The nudges this thread made for code let go. */
export const codeNudgesMade = ()=>codeNudges;

/**
 * Asks JavaScriptCore for a collection now, the thread's translators with it.
 * @param {'load' | 'play'} when
 */
function askNow(when){
    const counts = often[when];
    const times = when === 'load' ? ASK.times : 1;
    const from = performance.now();
    Object.assign(often, { at: from, gathered: 0, due: false });
    try
    {
        let made = from;
        for (let time = 0; time < times; time++)
        {
            /** @type {any} */ (new ArrayBuffer(ASK.bytes)).transfer(0);
            const now = performance.now();
            if (now - made >= ASK.collectedMs)
            {
                break;
            }
            made = now;
        }
        counts.asked++;
    }
    catch {
        often.refused++;
    }
    const took = performance.now() - from;
    counts.ms += took;
    counts.longestMs = Math.max(counts.longestMs, took);
    for (const one of beside)
    {
        const runtime = one.deref();
        if (runtime === undefined)
        {
            beside.delete(one);
        }
        else
        {
            runtime.collectTranslators?.(times);
        }
    }
}

/** A look at whether it is time: every `ASK.loadMs`. */
function lookOften(){
    const drew = often.framed && often.frames > 0;
    often.frames = 0;
    // Code being made is a load, and so is a thread that draws and showed nothing meanwhile.
    const loads = often.gathered >= ASK.loadBytes;
    if (often.everyMs === 0 || (!loads
        && performance.now() - often.at < often.everyMs))
    {
        return;
    }
    // A thread that draws asks after its next frame.
    if (drew)
    {
        often.due = true;
        return;
    }
    askNow(loads || often.framed ? 'load' : 'play');
}

/**
 * Has this thread ask JavaScriptCore for a collection every `everyMs`, and every `ASK.loadMs`
 * while a program's code is made; 0 never. On any other engine nothing is asked and no timer
 * made. Called again it changes the period.
 *
 * @param {number} [everyMs]
 * @param {{ framed?: boolean, needed?: boolean,
 *     every?: (work: () => void, ms: number) => unknown }} [thread]
 *     framed: the thread draws, and asks right after a frame (`frameShown`)
 */
export function collectOften(everyMs = 10_000, { framed = false, needed = runsJavaScriptCore(),
    every = setInterval } = {})
{
    if (!needed)
    {
        return;
    }
    often.everyMs = everyMs;
    often.framed = framed;
    if (everyMs > 0 && often.timer === null)
    {
        often.at = performance.now();
        const timer = /** @type {any} */ (every(lookOften, ASK.loadMs));
        often.timer = timer;
        // No reason for a node process or Bun's to go on.
        timer?.unref?.();
    }
}

/** A frame was shown by this thread: the collection that waited for it is asked. */
export function frameShown(){
    often.frames++;
    if (often.due)
    {
        askNow('play');
    }
}

/** Counts wasm this thread took on, by which a load is told. @param {number} bytes */
export function madeCode(bytes){
    often.gathered += bytes;
}

/**
 * Has `runtime`'s translators asked with each of this thread's asks.
 * @param {{ collectTranslators?: (times: number) => void }} runtime
 */
export function askedBeside(runtime){
    beside.add(new WeakRef(runtime));
}

/** How often this thread asked, and how long it stood for it, in loads and in play. */
export const collectionsAsked = ()=>{
    const said = (/** @type {typeof often.load} */ { asked, ms, longestMs })=>({ asked,
        ms: Math.round(ms * 10) / 10, longestMs: Math.round(longestMs * 10) / 10 });
    return { everyMs: often.everyMs, refused: often.refused, load: said(often.load),
        play: said(often.play) };
};
