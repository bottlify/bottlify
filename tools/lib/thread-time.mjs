/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a thread did with its time, by the samples of its CPU profile: worked, looked at a word
 * in a loop until it moved (a spin, which the system counts as work), slept, or had nothing to
 * do. A thread that spins shows as busy in every system monitor, and a profile's own length,
 * sleep with it, was printed as "busy" for months.
 */

/** Functions that sleep in `Atomics.wait`, by their file. */
export const SLEEPS = new Set(['sleepIn bell.js', 'sleepOnce bell.js', 'pause bell.js',
    'await claims.js']);
/** Functions that look at a word in a loop before they sleep, or instead. */
export const SPINS = new Set(['waitFor bell.js']);

/** @typedef {'work' | 'spin' | 'asleep' | 'idle' | 'gc'} Kind */
/** @typedef {{ kinds: Record<Kind, number>, waits: { kind: Kind, by: string, ms: number }[],
 *     named: boolean }} ThreadTime  ms by kind; of a spin and a sleep who asked for them, the most
 *     first; `named`: the waits' own file is in it, as it is not where the page is built */

/** @param {any} frame */
const fileOf = frame=>String(frame.url ?? '').split('/').pop()?.replace(/\?.*$/, '') ?? '';

/** @param {any} frame @returns {Kind} */
export function kindOf(frame){
    const name = String(frame.functionName ?? '');
    const at = `${name} ${fileOf(frame)}`;
    return name === '(idle)' ? 'idle' : name === '(garbage collector)' ? 'gc'
        : SLEEPS.has(at) ? 'asleep' : SPINS.has(at) ? 'spin' : 'work';
}

/**
 * @param {any} profile  Profiler's Profile
 * @returns {ThreadTime}
 */
export function threadTime(profile){
    /** @type {Map<number, any>} */
    const nodes = new Map(profile.nodes.map((/** @type {any} */ node)=>[node.id, node]));
    /** @type {Map<number, number>} */
    const above = new Map(profile.nodes.flatMap((/** @type {any} */ node)=>
        (node.children ?? []).map((/** @type {number} */ child)=>[child, node.id])));
    /** Who asked for a wait: the first above it that is not Cellar's. @param {number} id */
    const asker = id=>{
        let at = above.get(id);
        while (at !== undefined && /\/cellar\/src\//.test(nodes.get(at).callFrame.url ?? ''))
        {
            at = above.get(at);
        }
        const frame = at === undefined ? null : nodes.get(at).callFrame;
        return !frame || frame.functionName === '(root)' ? 'the event loop'
            : `${frame.functionName || '(anonymous)'} ${fileOf(frame)}:${frame.lineNumber + 1}`;
    };
    /** @type {Record<Kind, number>} */
    const kinds = { work: 0, spin: 0, asleep: 0, idle: 0, gc: 0 };
    /** @type {Map<string, { kind: Kind, by: string, ms: number }>} */
    const waits = new Map();
    (profile.samples ?? []).forEach((/** @type {number} */ id, /** @type {number} */ n)=>{
        const ms = (profile.timeDeltas?.[n] ?? 0) / 1000;
        const kind = kindOf(nodes.get(id)?.callFrame ?? {});
        kinds[kind] += ms;
        if (kind === 'spin' || kind === 'asleep')
        {
            const by = asker(id);
            const one = waits.get(kind + by) ?? { kind, by, ms: 0 };
            one.ms += ms;
            waits.set(kind + by, one);
        }
    });
    return { kinds, waits: [...waits.values()].sort((a, b)=>b.ms - a.ms),
        named: [...nodes.values()].some(({ callFrame })=>fileOf(callFrame) === 'bell.js') };
}

/** Askers of waits named in a line. */
const ASKERS = 3;

/** One thread's time in a line, as shares of it. @param {ThreadTime} time */
export function describeThreadTime({ kinds, waits, named }){
    const all = Object.values(kinds).reduce((sum, ms)=>sum + ms, 0);
    if (!(all > 0))
    {
        return 'not measured: no samples';
    }
    const share = (/** @type {number} */ ms)=>`${(100 * ms / all).toFixed(1)} %`;
    /** @param {Kind} kind @param {string} name */
    const waited = (kind, name)=>{
        const by = waits.filter(one=>one.kind === kind && one.ms >= all / 1000).slice(0, ASKERS)
            .map(one=>`${one.by} ${share(one.ms)}`);
        return `${name} ${share(kinds[kind])}${by.length > 0 ? ` (${by.join(', ')})` : ''}`;
    };
    const unnamed = named ? '' : '; no wait of ours is in it: it made none, or the page is built'
        + ' and its spins and sleeps are under WORK';
    return `WORK ${share(kinds.work)}, garbage collector ${share(kinds.gc)}, ${
        waited('spin', 'waiting in a spin')}, ${waited('asleep', 'asleep in a wait')}, idle ${
        share(kinds.idle)}${unnamed}`;
}

/**
 * What a thread's work was made of. `ours`, the JavaScript of the project with the language's own
 * functions it called (a typed array's `set`, a map's `get`); `crossing`, V8's own way between wasm
 * and JavaScript; `api`, what a browser gives to
 * JavaScript alone; `standIn`, a test's in its place; `unknown`, native functions of no list here;
 * `native`, the browser's own code outside any call, V8's `(program)`.
 *
 * @typedef {'wasm' | 'ours' | 'crossing' | 'api' | 'standIn' | 'unknown' | 'native'} Part
 * @typedef {{ parts: Record<Part, number>, apis: Record<string, number>,
 *     ours: { site: string, ms: number }[], unknown: { site: string, ms: number }[],
 *     built: boolean }} Work  ms; the lists with the most first; `built`: the page's files are
 *     bundles, whose names and lines are not the sources'
 */

/** The names of the functions an object and its prototypes have. @param {any[]} of */
const namesOf = of=>of.flatMap(one=>Object.getOwnPropertyNames(one).flatMap(name=>{
    const held = Object.getOwnPropertyDescriptor(one, name);
    return typeof held?.value === 'function' ? [name]
        : held?.get ? [name, `get ${name}`] : [];
}));
const TYPED = Object.getPrototypeOf(Uint8Array);
/** The language's own. */
const LANGUAGE = new Set([...namesOf([Array, Object, Map, Set, WeakMap, WeakSet, Promise, String,
    Number, BigInt, RegExp, Date, JSON, Math, Reflect, ArrayBuffer, SharedArrayBuffer, DataView,
    TYPED, Function, Symbol, Error, Iterator, WeakRef].flatMap(one=>
    /** @type {any} */ (one).prototype ? [one, /** @type {any} */ (one).prototype] : [one])),
...Object.getOwnPropertyNames(globalThis).filter(name=>/^[A-Z]\w*(Array|Error|Buffer|Map|Set)$/
    .test(name)), 'next', 'values', 'entries', 'keys', 'Proxy', 'DataView', 'Object', 'BigInt',
'Number', 'String', 'Promise', 'get buffer', 'get byteLength', 'get length', 'get size']);
/** What a browser gives alone, by the thing: a name two have is the first's. */
const APIS = Object.freeze({
    Atomics: new Set(['load', 'store', 'compareExchange', 'exchange', 'sub', 'notify', 'wait',
        'waitAsync', 'isLockFree', 'pause']),
    WebGPU: new Set(['writeBuffer', 'writeTexture', 'submit', 'copyExternalImageToTexture',
        'onSubmittedWorkDone', 'createBuffer', 'createTexture', 'createSampler', 'createView',
        'createBindGroup', 'createBindGroupLayout', 'createPipelineLayout', 'createShaderModule',
        'createRenderPipeline', 'createRenderPipelineAsync', 'createComputePipeline',
        'createComputePipelineAsync', 'createCommandEncoder', 'createRenderBundleEncoder',
        'createQuerySet', 'beginRenderPass', 'beginComputePass', 'copyBufferToBuffer',
        'copyBufferToTexture', 'copyTextureToBuffer', 'copyTextureToTexture', 'clearBuffer',
        'resolveQuerySet', 'finish', 'setPipeline', 'setBindGroup', 'setVertexBuffer',
        'setIndexBuffer', 'setViewport', 'setScissorRect', 'setBlendConstant',
        'setStencilReference', 'draw', 'drawIndexed', 'drawIndirect', 'drawIndexedIndirect',
        'executeBundles', 'dispatchWorkgroups', 'dispatchWorkgroupsIndirect', 'mapAsync',
        'getMappedRange', 'unmap', 'destroy', 'getCurrentTexture', 'beginOcclusionQuery',
        'endOcclusionQuery', 'pushErrorScope', 'popErrorScope', 'getCompilationInfo']),
    OPFS: new Set(['createSyncAccessHandle', 'getFileHandle', 'getDirectoryHandle', 'removeEntry',
        'getDirectory', 'read', 'write', 'flush', 'truncate', 'getSize']),
    WebAudio: new Set(['process', 'addModule', 'createGain', 'getOutputTimestamp', 'decode',
        'decodeAudioData', 'copyToChannel', 'getChannelData']),
    'the event loop': new Set(['postMessage', 'setTimeout', 'clearTimeout', 'setInterval',
        'requestAnimationFrame', 'queueMicrotask', 'now', 'get now', 'dispatchEvent',
        'addEventListener', 'close', 'transferToImageBitmap', 'transferFromImageBitmap']),
    'wasm modules': new Set(['compile', 'instantiate', 'Instance', 'Module', 'WebAssembly.Instance',
        'WebAssembly.Module', 'grow', 'Memory', 'get exports']),
});
const API_NAMES = Object.entries(APIS);

/** Code of a test's or a tool's in the place of what a browser has. */
const STAND_IN = /\[worker eval\]|fake-device|fake-graphics|\.fixture\.|\/tools\/|\/test\/page\//;

/**
 * @param {any} profile  Profiler's Profile
 * @returns {Work}
 */
export function workOf(profile){
    /** @type {Map<number, any>} */
    const nodes = new Map(profile.nodes.map((/** @type {any} */ node)=>[node.id, node]));
    /** @type {Map<number, number>} */
    const above = new Map(profile.nodes.flatMap((/** @type {any} */ node)=>
        (node.children ?? []).map((/** @type {number} */ child)=>[child, node.id])));
    /** @type {Record<Part, number>} */
    const parts = { wasm: 0, ours: 0, crossing: 0, api: 0, standIn: 0, unknown: 0, native: 0 };
    /** @type {Record<string, number>} */
    const apis = {};
    /** @type {Record<'ours' | 'unknown', Map<string, number>>} */
    const sites = { ours: new Map(), unknown: new Map() };
    /** @param {'ours' | 'unknown'} of @param {string} site @param {number} ms */
    const add = (of, site, ms)=>void sites[of].set(site, (sites[of].get(site) ?? 0) + ms);
    /** @param {any} frame */
    const siteOf = frame=>`${frame.functionName || '(anonymous)'} ${
        String(frame.url).replace(/\?.*$/, '').replace(/^.*?\/(?=modules\/|cellar\/src\/)/, '')
            .replace(/^.*\/(?=[^/]*$)/, all=>
                (/modules\/|cellar\/src\//.test(all) ? all : ''))}:${
        frame.lineNumber + 1}`;
    (profile.samples ?? []).forEach((/** @type {number} */ id, /** @type {number} */ n)=>{
        const ms = (profile.timeDeltas?.[n] ?? 0) / 1000;
        let frame = nodes.get(id)?.callFrame ?? {};
        if (kindOf(frame) !== 'work')
        {
            return;
        }
        const name = String(frame.functionName ?? '');
        if (name === '(program)' || name === '(root)')
        {
            parts.native += ms;
            return;
        }
        if (/^(wasm-to-js|js-to-wasm)/.test(name))
        {
            parts.crossing += ms;
            return;
        }
        if (!frame.url)
        {
            const api = API_NAMES.find(([, names])=>names.has(name))?.[0];
            if (api !== undefined && !(LANGUAGE.has(name) && api !== 'Atomics'))
            {
                parts.api += ms;
                apis[api] = (apis[api] ?? 0) + ms;
                return;
            }
            if (!LANGUAGE.has(name))
            {
                parts.unknown += ms;
                add('unknown', name || '(no name)', ms);
                return;
            }
            // The language's: its caller's.
            for (let at = above.get(id); at !== undefined && !frame.url; at = above.get(at))
            {
                frame = nodes.get(at).callFrame;
            }
            if (!frame.url)
            {
                parts.unknown += ms;
                add('unknown', `${name}, called by nobody`, ms);
                return;
            }
        }
        const url = String(frame.url);
        // One compiled as it was fetched goes by its file's address, not by V8's own.
        if (url.startsWith('wasm://') || /\.wasm(?:$|[?#:])/.test(url))
        {
            parts.wasm += ms;
            return;
        }
        if (STAND_IN.test(url) || url.startsWith('node:'))
        {
            parts.standIn += ms;
            return;
        }
        parts.ours += ms;
        add('ours', siteOf(frame), ms);
    });
    /** @param {Map<string, number>} of */
    const listed = of=>[...of].map(([site, ms])=>({ site, ms })).sort((a, b)=>b.ms - a.ms);
    return { parts, apis, ours: listed(sites.ours), unknown: listed(sites.unknown),
        built: ![...nodes.values()].some(({ callFrame })=>/\/src\//.test(callFrame.url ?? '')) };
}

/** The share of a thread's own JavaScript its functions are listed up to. */
const LISTED = 0.95;

/**
 * A thread's work in lines: the parts as shares of all its time, and its own functions from the
 * costliest until they are `LISTED` of theirs.
 *
 * @param {any} profile @param {number} [most]  functions listed at the most
 * @returns {string[]}
 */
export function describeWork(profile, most = Infinity){
    const { kinds } = threadTime(profile);
    const all = Object.values(kinds).reduce((sum, ms)=>sum + ms, 0);
    if (!(all > 0))
    {
        return ['not measured: no samples'];
    }
    const { parts, apis, ours, unknown, built } = workOf(profile);
    const share = (/** @type {number} */ ms)=>`${(100 * ms / all).toFixed(1)} %`;
    const by = Object.entries(apis).sort(([, a], [, b])=>b - a)
        .map(([name, ms])=>`${name} ${share(ms)}`).join(', ');
    const lines = [`OUR JAVASCRIPT ${share(parts.ours)}, wasm ${share(parts.wasm)}, the way between`
        + ` them ${share(parts.crossing)}, calls of the`
        + ` browser's ${share(parts.api)}${by ? ` (${by})` : ''}, garbage collector ${
            share(kinds.gc)}, asleep or idle ${share(kinds.asleep + kinds.idle)}, a spin ${
            share(kinds.spin)}, the browser's own code ${share(parts.native)}, a stand-in's ${
            share(parts.standIn)}, not told apart ${share(parts.unknown)}`];
    if (unknown.length > 0)
    {
        lines.push(`  not told apart: ${unknown.slice(0, 8).map(({ site, ms })=>
            `${site} ${share(ms)}`).join(', ')}`);
    }
    if (built)
    {
        lines.push('  built files: a wait of ours is in our JavaScript, a name is the build\'s');
    }
    let told = 0;
    for (const { site, ms } of ours)
    {
        if (told >= LISTED * parts.ours || lines.length > most)
        {
            break;
        }
        told += ms;
        lines.push(`  ${share(ms).padStart(7)} ${site}`);
    }
    return lines;
}
