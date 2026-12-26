/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The WebAssembly.Module and Instance objects each thread of a page holds, and the bytes of the
 * wasm they were compiled from, as a run leaves them and once each thread collected: the
 * difference is what was let go of and not collected yet. The browser counts such objects only
 * by collecting first (`Runtime.queryObjects`), so before that a probe in every thread counts
 * them: each made there, each that came in a message, and each the collector took.
 *
 * Machine code is not here: Chrome tells it of no module and no thread. The private memory of the
 * page's process is told at both moments instead, with all the garbage that went between them.
 * On only for a run under observation (`game.mjs --modules`).
 */

import { footprintNow } from './memory-dump.mjs';
import { probeRealms, realmName } from './realm-probe.mjs';

/**
 * In each thread. A module that came from another thread has no length to ask, so each is compiled
 * with one more custom section at its end, which runs nothing and goes wherever the module does:
 * its number, one for every module of the run, and the length it had without it.
 */
const PROBE = `(()=>{
    if (globalThis.__bottlifyModules || typeof WebAssembly !== 'object') return;
    const Native = { Module: WebAssembly.Module, Instance: WebAssembly.Instance };
    const { compile, instantiate, compileStreaming, instantiateStreaming } = WebAssembly;
    const alive = new Map();
    const counts = { modules: 0, instances: 0, made: 0, came: 0, unsized: 0 };
    const known = new WeakSet();
    const taken = new FinalizationRegistry(number=>{
        if (number === null) { counts.instances--; return; }
        counts.modules--;
        if (number === '') counts.unsized--;
        else if (alive.get(number).objects-- === 1) alive.delete(number);
    });
    const SECTION = 'bottlify.probe';
    const thread = Math.random().toString(36).slice(2, 10);
    const text = new TextEncoder();
    const leb = value=>{
        const out = [];
        do { out.push(value > 127 ? value & 127 | 128 : value); value >>>= 7; } while (value > 0);
        return out;
    };
    // Its bytes with that section; what is no module goes as it is, for the browser to refuse.
    const marked = source=>{
        const bytes = ArrayBuffer.isView(source)
            ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength)
            : new Uint8Array(source);
        const name = text.encode(SECTION);
        const said = text.encode(thread + '.' + counts.made + ' ' + bytes.length);
        const body = [...leb(name.length), ...name, ...said];
        const section = [0, ...leb(body.length), ...body];
        const out = new Uint8Array(bytes.length + section.length);
        out.set(bytes);
        out.set(section, bytes.length);
        return out;
    };
    const isBytes = source=>ArrayBuffer.isView(source) || source instanceof ArrayBuffer
        || typeof SharedArrayBuffer === 'function' && source instanceof SharedArrayBuffer;
    const note = (module, here)=>{
        if (known.has(module)) return module;
        known.add(module);
        const [section] = Native.Module.customSections(module, SECTION);
        const [number, length] = section ? new TextDecoder().decode(section).split(' ') : [''];
        if (section) {
            const one = alive.get(number);
            if (one) one.objects++;
            else alive.set(number, { objects: 1, bytes: Number(length) });
        } else counts.unsized++;
        counts.modules++;
        counts[here ? 'made' : 'came']++;
        taken.register(module, number);
        return module;
    };
    const noteInstance = (instance, module)=>{
        note(module, false);
        if (!known.has(instance)) {
            known.add(instance);
            counts.instances++;
            taken.register(instance, null);
        }
        return instance;
    };
    const wrapped = (name, construct)=>{
        WebAssembly[name] = new Proxy(Native[name], { construct });
        // What an object says made it is what the program names.
        Native[name].prototype.constructor = WebAssembly[name];
    };
    wrapped('Module', (target, [source, ...rest])=>
        note(new target(isBytes(source) ? marked(source) : source, ...rest), true));
    wrapped('Instance', (target, args)=>noteInstance(new target(...args), args[0]));
    WebAssembly.compile = async(source, ...rest)=>note(await compile.call(WebAssembly,
        isBytes(source) ? marked(source) : source, ...rest), true);
    WebAssembly.instantiate = async(source, ...rest)=>{
        const made = await instantiate.call(WebAssembly,
            isBytes(source) ? marked(source) : source, ...rest);
        if (made instanceof Native.Instance) return noteInstance(made, source);
        noteInstance(made.instance, note(made.module, true));
        return made;
    };
    if (compileStreaming) WebAssembly.compileStreaming = async(...args)=>
        note(await compileStreaming.apply(WebAssembly, args), true);
    if (instantiateStreaming) WebAssembly.instantiateStreaming = async(...args)=>{
        const made = await instantiateStreaming.apply(WebAssembly, args);
        noteInstance(made.instance, note(made.module, true));
        return made;
    };
    // Those that come in a message, wherever in it they lie, as it is read.
    const read = new WeakSet();
    const walk = (value, depth)=>{
        if (value === null || typeof value !== 'object' || ArrayBuffer.isView(value)) return;
        if (value instanceof Native.Module) { note(value, false); return; }
        if (depth === 0 || read.has(value)) return;
        read.add(value);
        if (value instanceof Map) for (const one of value.values()) walk(one, depth - 1);
        else if (Array.isArray(value) || Object.getPrototypeOf(value) === Object.prototype)
            for (const key in value) walk(value[key], depth - 1);
    };
    const data = Object.getOwnPropertyDescriptor(MessageEvent.prototype, 'data');
    Object.defineProperty(MessageEvent.prototype, 'data', { ...data, get(){
        const value = data.get.call(this);
        walk(value, 6);
        return value;
    } });
    globalThis.__bottlifyModules = { Native,
        read: ()=>JSON.stringify({ ...counts, alive: [...alive].map(([number, one])=>
            [number, one.bytes, one.objects]) }) };
})()`;

/**
 * @typedef {{ modules: number, instances: number, made: number, came: number, unsized: number,
 *     alive: [string, number, number][] }} Told  what a thread's probe says; `alive`: each
 *     module's number, length and how many objects of it there are
 * @typedef {{ modules: number, instances: number, bytes: number, unsized: number }} Held
 *     `bytes` of wasm, of all but the `unsized`, which were compiled past the probe
 * @typedef {{ thread: string, made: number, came: number, before: Held | null,
 *     after: Held | null, walked: { modules: number, instances: number } | null,
 *     why?: string }} ThreadModules  `walked`: as the browser counts them itself, collected;
 *     `why`: not measured, wholly or after the collection
 * @typedef {{ threads: ThreadModules[], before: { modules: number, bytes: number },
 *     after: { modules: number, bytes: number }, privateBefore: number | null,
 *     privateAfter: number | null }} RunModules  `before`, `after`: of every thread together,
 *     one that several hold counted once; the private memory of the page's process
 */

/** @param {Told} told @returns {Held} */
export const heldOf = ({ modules, instances, unsized, alive })=>({ modules, instances,
    bytes: alive.reduce((sum, [, bytes, objects])=>sum + bytes * objects, 0), unsized });

/** @param {Iterable<Told>} told */
export function heldByAll(told){
    const one = new Map([...told].flatMap(({ alive })=>
        alive.map(([number, bytes])=>/** @type {const} */ ([number, bytes]))));
    return { modules: one.size, bytes: [...one.values()].reduce((sum, bytes)=>sum + bytes, 0) };
}

/**
 * Counts from now on, in every thread the page starts.
 *
 * @param {import('./cdp.mjs').CdpEndpoint} cdp @param {string} pageSessionId
 */
export async function watchModules(cdp, pageSessionId){
    const { realms, unprobed } = await probeRealms(cdp, pageSessionId, PROBE);
    /** @type {Map<string, Told>} */
    const last = new Map();
    const read = async()=>{
        // One that ended holds nothing.
        last.forEach((_, session)=>realms.has(session) || last.delete(session));
        await Promise.all([...realms].map(async([session])=>{
            const answer = await cdp.send('Runtime.evaluate', { returnByValue: true,
                expression: 'globalThis.__bottlifyModules?.read() ?? null' }, session, 30_000)
                .catch(()=>null);
            const value = answer?.result?.value;
            value ? last.set(session, JSON.parse(value)) : last.delete(session);
        }));
    };
    return {
        /** Every thread there is, as it stands and once it collected: which the look makes it do.
         * @returns {Promise<RunModules>} */
        async look(){
            const threads = [...realms];
            const privateBefore = await rendererNow(cdp);
            await read();
            const before = new Map(last);
            const walked = new Map();
            for (const [session] of threads)
            {
                walked.set(session, await collected(cdp, session)
                    .catch(e=>(!realms.has(session) ? 'it ended meanwhile'
                        : e instanceof Error ? e.message : String(e))));
            }
            await read();
            // The browser gives the pages back a little after.
            await new Promise(done=>setTimeout(done, 1000));
            const privateAfter = await rendererNow(cdp);
            const rows = threads.map(([session, url])=>{
                const thread = realmName(url, session);
                const was = before.get(session);
                const now = last.get(session);
                const own = walked.get(session);
                const failed = typeof own === 'string' ? own : undefined;
                return { thread, made: was?.made ?? 0, came: was?.came ?? 0,
                    before: was ? heldOf(was) : null,
                    after: now && !failed ? heldOf(now) : null, walked: failed ? null : own,
                    ...was ? {} : { why: unprobed.get(session) ?? 'it did not answer' },
                    ...failed ? { why: failed } : {} };
            });
            return { threads: rows, before: heldByAll(before.values()),
                after: heldByAll(last.values()), privateBefore, privateAfter };
        },
    };
}

/** The page's process's private memory, null where the browser does not say.
 * @param {import('./cdp.mjs').CdpEndpoint} cdp */
const rendererNow = cdp=>footprintNow(cdp).then(one=>one.renderer, ()=>null);

/**
 * A thread's garbage collected, and what it holds by the browser's own count.
 * @param {import('./cdp.mjs').CdpEndpoint} cdp @param {string} session
 */
async function collected(cdp, session){
    const objectGroup = 'bottlify-modules';
    try
    {
        await cdp.send('HeapProfiler.collectGarbage', {}, session, 60_000);
        /** @type {{ modules: number, instances: number }} */
        const found = { modules: 0, instances: 0 };
        for (const [kind, name] of /** @type {const} */ ([['modules', 'Module'],
            ['instances', 'Instance']]))
        {
            const prototype = await cdp.send('Runtime.evaluate', { objectGroup,
                expression: `globalThis.WebAssembly.${name}.prototype` }, session, 30_000);
            const { objects } = await cdp.send('Runtime.queryObjects', { objectGroup,
                prototypeObjectId: prototype.result.objectId }, session, 120_000);
            const length = await cdp.send('Runtime.callFunctionOn', { returnByValue: true,
                functionDeclaration: 'function(){ return this.length; }',
                objectId: objects.objectId }, session, 30_000);
            found[kind] = length.result.value;
        }
        // The registry's callbacks run as tasks of the thread.
        await new Promise(done=>setTimeout(done, 200));
        return found;
    }
    finally
    {
        await cdp.send('Runtime.releaseObjectGroup', { objectGroup }, session).catch(()=>{});
    }
}

/** @param {number} bytes */
const megabytes = bytes=>`${(bytes / 1048576).toFixed(1)} MB of wasm`;

/** The report's lines. @param {RunModules | undefined} run @returns {string[]} */
export function describeModules(run){
    if (!run)
    {
        return ['wasm modules by thread: not measured (--modules)'];
    }
    /** @param {Held | null} held */
    const said = held=>(held === null ? 'not measured' : [`${held.modules} modules`,
        megabytes(held.bytes) + (held.unsized > 0 ? ` and ${held.unsized} of unknown length` : ''),
        `${held.instances} instances`].join(', '));
    const { threads, before, after, privateBefore, privateAfter } = run;
    const privately = (/** @type {number | null} */ bytes)=>(bytes === null ? 'not measured'
        : `${(bytes / 1048576).toFixed(0)} MB`);
    const missed = threads.filter(one=>one.after === null).length;
    return ['wasm modules by thread, as it stood | once collected (their machine code: not'
        + ' measured, Chrome does not tell it):',
    ...threads.flatMap(one=>[`  ${one.thread}: ${one.before === null
        ? `not measured (${one.why})` : `${said(one.before)} | ${said(one.after)}${
            one.why ? ` (${one.why})` : ''}; ${one.made} made here, ${one.came} came`}`,
    ...one.walked && one.after && (one.walked.modules !== one.after.modules
        || one.walked.instances !== one.after.instances) ? [`    by the browser's own count ${
            one.walked.modules} modules, ${one.walked.instances} instances: it goes on between the`
            + ' two, or the probe missed some'] : []]),
    `  in all, one that several hold counted once: ${before.modules} modules, ${
        megabytes(before.bytes)} | ${after.modules} modules, ${megabytes(after.bytes)}${
        missed > 0 ? `, less ${missed} threads not measured` : ''}`,
    `  the page's process, private memory: ${privately(privateBefore)} | ${
        privately(privateAfter)} (the difference: its wasm code and all other garbage)`];
}
