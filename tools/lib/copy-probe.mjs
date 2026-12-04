/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Every copy of the guest's memory a run makes, by the line that makes it: in
 * each worker, before its script runs, the typed arrays' `slice`, `set`, `from`
 * and constructors and `SharedArrayBuffer.prototype.slice` are wrapped, and a
 * call whose source lies in shared memory - the guest's, the one shared memory
 * a run has - is counted with its bytes under its caller. `set-in` is the other
 * way: bytes a buffer of our own held, written into shared memory. On only for
 * a run under observation (`game.mjs --copies`); the program sees nothing.
 *
 * With `allocations` (`game.mjs --allocations`) every buffer made is counted
 * too, wherever its bytes come from: an ArrayBuffer or a typed array of its
 * own memory, a slice, `from`/`of`, a text encoded, a body read whole
 * (`arrayBuffer()`) - each as `made <how>` under the line that made it.
 */

/**
 * Installed in a worker's realm before its script, by `Runtime.evaluate`.
 *
 * @param {boolean} allocations  whether every buffer made is counted too
 */
const probe = allocations=>`(()=>{
    if (globalThis.__bottlifyCopies) return;
    // A worker held at its start may not have SharedArrayBuffer yet: the probe
    // goes in all the same and names it at each use.
    const Shared = ()=>globalThis.SharedArrayBuffer ?? function NoShared(){};
    const made = ${allocations ? 'true' : 'false'};
    Error.stackTraceLimit = Math.max(Error.stackTraceLimit, 8);
    const sites = new Map();
    const shared = buffer=>buffer instanceof Shared();
    // The copying line and the two that called it: the probe's own frames are this
    // script's, which has no URL.
    const caller = ()=>{
        const lines = String(new Error().stack).split('\\n').slice(1)
            .filter(line=>!line.includes('<anonymous>'))
            .map(line=>line.trim().replace(/^at /, ''));
        return lines.length === 0 ? 'unknown' : lines.slice(0, 3).join(' <- ');
    };
    const note = (kind, bytes)=>{
        // A small buffer made is counted by its kind alone: a stack taken for
        // each of them slowed a run tenfold.
        const key = made && bytes < 1024 && kind.startsWith('made ')
            ? kind + ' (under 1 KiB, each site together)' : kind + ' ' + caller();
        const one = sites.get(key);
        if (one) { one.count++; one.bytes += bytes; }
        else sites.set(key, { count: 1, bytes });
    };
    const typed = Object.getPrototypeOf(Uint8Array);
    const slice = typed.prototype.slice;
    typed.prototype.slice = function copyProbeSlice(...args){
        const out = slice.apply(this, args);
        if (shared(this.buffer)) note('slice', out.byteLength);
        else if (made) note('made slice', out.byteLength);
        return out;
    };
    const set = typed.prototype.set;
    typed.prototype.set = function copyProbeSet(source, offset){
        const from = source?.buffer;
        if (from !== undefined && shared(from) !== shared(this.buffer))
        {
            note(shared(from) ? 'set-out' : 'set-in', source.byteLength ?? 0);
        }
        return set.call(this, source, offset);
    };
    const from = typed.from;
    typed.from = function copyProbeFrom(source, ...rest){
        if (ArrayBuffer.isView(source) && shared(source.buffer)) note('from', source.byteLength);
        const out = from.call(this, source, ...rest);
        if (made) note('made from', out.byteLength);
        return out;
    };
    if (made)
    {
        const of = typed.of;
        typed.of = function copyProbeOf(...items){
            const out = of.apply(this, items);
            note('made of', out.byteLength);
            return out;
        };
        const bufferSlice = ArrayBuffer.prototype.slice;
        ArrayBuffer.prototype.slice = function copyProbeArrayBufferSlice(...args){
            const out = bufferSlice.apply(this, args);
            note('made buffer-slice', out.byteLength);
            return out;
        };
        globalThis.ArrayBuffer = new Proxy(ArrayBuffer, {
            construct(target, args, newTarget){
                const out = Reflect.construct(target, args, newTarget);
                note('made ArrayBuffer', out.byteLength);
                return out;
            },
        });
        const encode = TextEncoder.prototype.encode;
        TextEncoder.prototype.encode = function copyProbeEncode(...args){
            const out = encode.apply(this, args);
            note('made encode', out.byteLength);
            return out;
        };
        // Read whole by the platform: the bytes land in a buffer of its making.
        for (const owner of [globalThis.Response, globalThis.Blob, globalThis.Request])
        {
            const read = owner?.prototype?.arrayBuffer;
            if (typeof read === 'function')
            {
                owner.prototype.arrayBuffer = function copyProbeArrayBuffer(...args){
                    const at = caller();
                    return read.apply(this, args).then(out=>{
                        const key = 'made arrayBuffer() ' + at;
                        const one = sites.get(key);
                        if (one) { one.count++; one.bytes += out.byteLength; }
                        else sites.set(key, { count: 1, bytes: out.byteLength });
                        return out;
                    });
                };
            }
        }
    }
    const sharedSlice = Shared().prototype.slice;
    Shared().prototype.slice = function copyProbeBufferSlice(...args){
        const out = sharedSlice.apply(this, args);
        note('buffer-slice', out.byteLength);
        return out;
    };
    for (const name of ['Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array',
        'Uint16Array', 'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array',
        'BigInt64Array', 'BigUint64Array'])
    {
        globalThis[name] = new Proxy(globalThis[name], {
            construct(target, args, newTarget){
                const source = args[0];
                if (ArrayBuffer.isView(source) && shared(source.buffer))
                {
                    note('new ' + name, source.byteLength);
                }
                const out = Reflect.construct(target, args, newTarget);
                // Memory of its own: not a view over a buffer it was given.
                if (made && !(source instanceof ArrayBuffer || source instanceof Shared()))
                {
                    note('made ' + name, out.byteLength);
                }
                return out;
            },
        });
    }
    globalThis.__bottlifyCopies = { sites, since: performance.now() };
})()`;

/**
 * @typedef {{ worker: string, seconds: number,
 *     sites: { kind: string, at: string, count: number, bytes: number }[] }} WorkerCopies
 */

/**
 * Installs the probe in every worker the page starts from now on, each before
 * its script runs.
 *
 * @param {import('./cdp.mjs').CdpEndpoint} cdp @param {string} pageSessionId
 * @param {{ allocations?: boolean }} [options]  `allocations`: every buffer made, too
 * @returns {Promise<{ collect: () => Promise<WorkerCopies[]> }>}
 */
export async function watchCopies(cdp, pageSessionId, { allocations = false } = {}){
    const PROBE = probe(allocations);
    /** @type {Map<string, string>} */
    const workers = new Map();
    /** The last count each worker answered, kept when it goes away. @type {Map<string, WorkerCopies>} */
    const last = new Map();
    /** Workers the probe could not be put in, and why. @type {Map<string, string>} */
    const unprobed = new Map();
    const attach = (/** @type {string} */ sessionId)=>cdp.send('Target.setAutoAttach',
        { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sessionId);
    cdp.on('Target.attachedToTarget', async params=>{
        const info = params.targetInfo ?? {};
        const worker = params.sessionId;
        if (info.type !== 'worker' || typeof worker !== 'string')
        {
            return;
        }
        workers.set(worker, String(info.url ?? ''));
        /** @type {string | null} */
        let failed = 'not installed';
        /** Puts the probe in: null, or why it did not go in. @returns {Promise<string | null>} */
        const install = async()=>{
            const answer = await cdp.send('Runtime.evaluate', { expression: PROBE }, worker)
                .catch((/** @type {any} */ e)=>({ exceptionDetails: { text: e?.message ?? e } }));
            const thrown = answer?.exceptionDetails;
            return thrown ? String(thrown.exception?.description ?? thrown.text) : null;
        };
        try
        {
            await attach(worker);
            failed = await install();
        }
        catch {
            // A worker that went away meanwhile: nothing of it to count.
        }
        finally
        {
            await cdp.send('Runtime.runIfWaitingForDebugger', {}, worker).catch(()=>{});
        }
        // A worker paused before its realm is made answers nothing: tried again
        // once it runs, and one the probe never reached is said, not left out.
        for (let attempt = 0; attempt < 10 && failed !== null; attempt++)
        {
            await new Promise(done=>setTimeout(done, 100));
            failed = await install();
        }
        if (failed !== null)
        {
            unprobed.set(worker, `${String(info.url ?? '').split('/').pop()}: ${failed}`);
        }
    });
    cdp.on('Target.detachedFromTarget', params=>{
        workers.delete(String(params.sessionId));
    });
    // A cross-origin-isolated page answers "Internal error" while it moves to its
    // own process: asked again once it has settled, as `profileWorkers` does.
    for (let attempt = 0; ; attempt++)
    {
        try
        {
            await attach(pageSessionId);
            break;
        }
        catch (e){
            if (attempt >= 20)
            {
                throw e;
            }
            await new Promise(done=>setTimeout(done, 250));
        }
    }
    // The page too: without --worker the engine runs in it, before it is started.
    await cdp.send('Runtime.evaluate', { expression: PROBE }, pageSessionId);
    workers.set(pageSessionId, 'page');
    const read = `JSON.stringify(globalThis.__bottlifyCopies ? { seconds: (performance.now()
        - globalThis.__bottlifyCopies.since) / 1000, sites: [...globalThis.__bottlifyCopies.sites] }
        : null)`;
    const readAll = async()=>{
        for (const [session, url] of workers)
        {
            const answer = await cdp.send('Runtime.evaluate', { expression: read,
                returnByValue: true }, session).catch(()=>null);
            const value = answer?.result?.value ? JSON.parse(answer.result.value) : null;
            if (answer?.result?.value === 'null' && !last.has(session))
            {
                unprobed.set(session, `${url.split('/').pop() ?? url}: no probe in its realm`);
            }
            if (value !== null)
            {
                unprobed.delete(session);
                const named = `${url.split('/').pop() ?? url} (${session.slice(0, 6)})`;
                last.set(session, { worker: named,
                    seconds: value.seconds,
                    sites: value.sites.map((/** @type {[string, { count: number, bytes: number }]} */
                        [key, one])=>{
                        // `made <how>` is two words, a copy's kind one.
                        const cut = key.indexOf(' ', key.startsWith('made ') ? 5 : 0);
                        return { kind: key.slice(0, cut), at: key.slice(cut + 1), ...one };
                    }) });
            }
        }
    };
    // Read every few seconds: a worker that ends (an executor, at the run's close)
    // keeps what it counted until then.
    const timer = setInterval(()=>{
        readAll().catch(()=>{});
    }, 10_000);
    timer.unref?.();
    return {
        collect: async()=>{
            clearInterval(timer);
            await readAll();
            return [...[...last.values()].filter(one=>one.sites.length > 0),
                ...[...unprobed.values()].map(why=>({ worker: why, seconds: 0, sites: [],
                    unprobed: true }))];
        },
    };
}

/**
 * The report's lines: by worker, the sites that copied most, bytes first.
 *
 * @param {WorkerCopies[]} copies @param {number} [top]
 */
export function copyLines(copies, top = 25){
    const lines = [];
    for (const one of copies)
    {
        if (/** @type {any} */ (one).unprobed)
        {
            lines.push(`${one.worker} - not measured: the probe is not in this worker`);
            continue;
        }
        const bytes = one.sites.reduce((sum, site)=>sum + site.bytes, 0);
        const count = one.sites.reduce((sum, site)=>sum + site.count, 0);
        lines.push(`${one.worker}: ${count} copies and buffers made,`
            + ` ${(bytes / 1048576).toFixed(1)} MB in ${one.seconds.toFixed(0)} s,`
            + ` ${one.sites.length} sites`);
        for (const site of [...one.sites].sort((a, b)=>b.bytes - a.bytes).slice(0, top))
        {
            lines.push(`  ${(site.bytes / 1048576).toFixed(2).padStart(9)} MB`
                + ` ${String(site.count).padStart(8)} x  ${site.kind.padEnd(24)} ${site.at}`);
        }
    }
    return lines;
}
