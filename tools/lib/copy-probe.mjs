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
 */

/** Installed in a worker's realm before its script, by `Runtime.evaluate`. */
const PROBE = `(()=>{
    if (globalThis.__bottlifyCopies || typeof SharedArrayBuffer === 'undefined') return;
    Error.stackTraceLimit = Math.max(Error.stackTraceLimit, 16);
    const sites = new Map();
    const shared = buffer=>buffer instanceof SharedArrayBuffer;
    // The copying line and the two that called it: the probe's own frames are this
    // script's, which has no URL.
    const caller = ()=>{
        const lines = String(new Error().stack).split('\\n').slice(1)
            .filter(line=>!line.includes('<anonymous>'))
            .map(line=>line.trim().replace(/^at /, ''));
        return lines.length === 0 ? 'unknown' : lines.slice(0, 3).join(' <- ');
    };
    const note = (kind, bytes)=>{
        const key = kind + ' ' + caller();
        const one = sites.get(key);
        if (one) { one.count++; one.bytes += bytes; }
        else sites.set(key, { count: 1, bytes });
    };
    const typed = Object.getPrototypeOf(Uint8Array);
    const slice = typed.prototype.slice;
    typed.prototype.slice = function copyProbeSlice(...args){
        const out = slice.apply(this, args);
        if (shared(this.buffer)) note('slice', out.byteLength);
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
        return from.call(this, source, ...rest);
    };
    const sharedSlice = SharedArrayBuffer.prototype.slice;
    SharedArrayBuffer.prototype.slice = function copyProbeBufferSlice(...args){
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
                return Reflect.construct(target, args, newTarget);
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
 * @returns {Promise<{ collect: () => Promise<WorkerCopies[]> }>}
 */
export async function watchCopies(cdp, pageSessionId){
    /** @type {Map<string, string>} */
    const workers = new Map();
    /** The last count each worker answered, kept when it goes away. @type {Map<string, WorkerCopies>} */
    const last = new Map();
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
        try
        {
            await attach(worker);
            await cdp.send('Runtime.evaluate', { expression: PROBE }, worker);
        }
        catch {
            // A worker that went away meanwhile: nothing of it to count.
        }
        finally
        {
            await cdp.send('Runtime.runIfWaitingForDebugger', {}, worker).catch(()=>{});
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
            if (value !== null)
            {
                const named = `${url.split('/').pop() ?? url} (${session.slice(0, 6)})`;
                last.set(session, { worker: named,
                    seconds: value.seconds,
                    sites: value.sites.map((/** @type {[string, { count: number, bytes: number }]} */
                        [key, one])=>({ kind: key.slice(0, key.indexOf(' ')),
                        at: key.slice(key.indexOf(' ') + 1), ...one })) });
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
            return [...last.values()].filter(one=>one.sites.length > 0);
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
        const bytes = one.sites.reduce((sum, site)=>sum + site.bytes, 0);
        const count = one.sites.reduce((sum, site)=>sum + site.count, 0);
        lines.push(`${one.worker}: ${count} copies, ${(bytes / 1048576).toFixed(1)} MB in`
            + ` ${one.seconds.toFixed(0)} s, ${one.sites.length} sites`);
        for (const site of [...one.sites].sort((a, b)=>b.bytes - a.bytes).slice(0, top))
        {
            lines.push(`  ${(site.bytes / 1048576).toFixed(2).padStart(9)} MB`
                + ` ${String(site.count).padStart(8)} x  ${site.kind.padEnd(16)} ${site.at}`);
        }
    }
    return lines;
}
