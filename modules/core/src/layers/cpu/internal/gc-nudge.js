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
 * Whether this thread runs on JavaScriptCore, by its agent string: WebKit's,
 * and none of the browsers that name Chrome (Blink's, which carry
 * "AppleWebKit" too). Chrome and the others on iOS run WebKit and name
 * themselves otherwise (CriOS, EdgiOS, FxiOS).
 *
 * @param {string} [agent]
 */
export function runsJavaScriptCore(agent = globalThis.navigator?.userAgent ?? ''){
    return /AppleWebKit\//.test(agent) && !/(Chrome|Chromium|Edg|OPR)\//.test(agent);
}

/**
 * Whether the engine pays for a WebAssembly memory's whole length, written or not: JavaScriptCore
 * makes every page a memory grew by resident, and beside one made long at once it keeps some 400
 * MB more garbage (`roadmap/negative-results.md`, `wholeBottle`); V8 pays for a page as it is
 * written. The one place that says so, for whoever chooses by it.
 *
 * @param {string} [agent]
 */
export const paysForLength = agent=>runsJavaScriptCore(agent);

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
