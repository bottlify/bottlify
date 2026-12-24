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
 * way: bytes a buffer of our own held, written into shared memory; `set-within` and
 * `within` (`copyWithin`) lie on both sides in it. Not seen: a copy by a loop of single
 * values, by the program's own code, or by the GPU's queue. On only for a run under
 * observation (`game.mjs --copies`); the program sees nothing.
 * `posted` is what a `postMessage` hands the browser to clone, by the message's `type` and
 * its sender: the bytes of its values, not of what it transfers or shares, estimated by a
 * walk of the message.
 * With `same` (`--copies-same`) a copy into shared memory is compared first with what lies
 * there: `same` of a site's copies, and their bytes, changed nothing.
 *
 * `restart` forgets what was counted, so that a window of play is counted without its load
 * (`--copies-from`); divided by the frames presented in it, it is a frame's.
 *
 * With `allocations` (`game.mjs --allocations`) every buffer made is counted
 * too, wherever its bytes come from: an ArrayBuffer or a typed array of its
 * own memory, a slice, `from`/`of`, a text encoded, a body read whole
 * (`arrayBuffer()`), a stream chunk. The sampled peak counts the distinct
 * stores seen on delivery, still attached and not collected at each sample.
 */

/**
 * Installed in a worker's realm before its script, by `Runtime.evaluate`.
 *
 * @param {boolean} allocations  whether every buffer made is counted too
 * @param {boolean} same  whether a copy is compared with what it writes over
 */
const probe = (allocations, same)=>`(()=>{
    if (globalThis.__bottlifyCopies) return;
    // A worker held at its start may not have SharedArrayBuffer yet: the probe
    // goes in all the same and names it at each use.
    const Shared = ()=>globalThis.SharedArrayBuffer ?? function NoShared(){};
    const made = ${allocations ? 'true' : 'false'};
    const comparing = ${same ? 'true' : 'false'};
    const bytesOf = view=>new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
    // Whether the \`length\` bytes from \`at\` in \`to\` are those from \`start\` in \`from\`.
    const alike = (to, at, from, start, length)=>{
        for (let index = 0; index < length; index++)
            if (to[at + index] !== from[start + index]) return false;
        return true;
    };
    Error.stackTraceLimit = Math.max(Error.stackTraceLimit, 16);
    const sites = new Map();
    const origins = new WeakMap();
    const platform = { count: 0, bytes: 0, largest: 0, sampledPeak: 0 };
    const pending = new Set();
    const sample = ()=>{
        let bytes = 0;
        for (const ref of pending) {
            const size = ref.deref()?.byteLength;
            if (size) bytes += size;
            else pending.delete(ref);
        }
        platform.sampledPeak = Math.max(platform.sampledPeak, bytes);
        return platform;
    };
    const seen = new WeakSet();
    const shared = buffer=>buffer instanceof Shared();
    // The copying line and the five that asked for it, past the port's and the memory's own
    // hands, which every copy goes through. The probe's own frames have no URL.
    const HANDS = new RegExp('^(?:Object[.])?(?:guarded|readInto|writeInto|snapshot|readBytes'
        + '|writeBytes|writeRange|putBytes|copyWithinRun)[ ]');
    const caller = ()=>{
        const lines = String(new Error().stack).split('\\n').slice(1)
            .filter(line=>!line.includes('<anonymous>'))
            .map(line=>line.trim().replace(/^at /, ''));
        return lines.length === 0 ? 'unknown' : lines.filter((line, index)=>index === 0
            || !HANDS.test(line)).slice(0, 6).join(' <- ');
    };
    const note = (kind, bytes, buffer, at, unchanged = false)=>{
        if (made && buffer && origins.has(buffer) && kind.startsWith('made ')) return;
        // A small buffer made is counted by its kind alone: a stack taken for
        // each of them slowed a run tenfold.
        const key = made && bytes < 1024 && kind.startsWith('made ')
            ? kind + ' (under 1 KiB, each site together)' : kind + ' ' + (at ?? caller());
        if (made && buffer && !origins.has(buffer)) origins.set(buffer, key);
        const one = sites.get(key);
        if (one) {
            one.count++;
            one.bytes += bytes;
            one.largest = Math.max(one.largest, bytes);
            if (unchanged)
            {
                one.same++;
                one.sameBytes += bytes;
            }
        } else sites.set(key, { count: 1, bytes, largest: bytes, same: unchanged ? 1 : 0,
            sameBytes: unchanged ? bytes : 0 });
    };
    const typed = Object.getPrototypeOf(Uint8Array);
    const slice = typed.prototype.slice;
    typed.prototype.slice = function copyProbeSlice(...args){
        const out = slice.apply(this, args);
        if (shared(this.buffer)) note('slice', out.byteLength, out.buffer);
        else if (made) note('made slice', out.byteLength, out.buffer);
        return out;
    };
    const set = typed.prototype.set;
    typed.prototype.set = function copyProbeSet(source, offset){
        const from = source?.buffer;
        // Of one type only: another's values are converted on the way.
        const unchanged = comparing && from !== undefined && shared(this.buffer)
            && source.constructor === this.constructor && alike(bytesOf(this),
                (offset ?? 0) * this.BYTES_PER_ELEMENT, bytesOf(source), 0, source.byteLength);
        if (from !== undefined && shared(from) !== shared(this.buffer))
        {
            note(shared(from) ? 'set-out' : 'set-in', source.byteLength ?? 0, undefined,
                undefined, unchanged);
        }
        else if (from !== undefined && shared(from)) note('set-within',
            source.byteLength ?? 0, undefined, undefined, unchanged);
        return set.call(this, source, offset);
    };
    const copyWithin = typed.prototype.copyWithin;
    typed.prototype.copyWithin = function copyProbeWithin(target, start, end = this.length){
        if (shared(this.buffer))
        {
            const at = value=>value < 0 ? Math.max(this.length + value, 0)
                : Math.min(value, this.length);
            const length = Math.min(at(end) - at(start), this.length - at(target));
            const size = this.BYTES_PER_ELEMENT;
            if (length > 0) note('within', length * size, undefined, undefined, comparing
                && alike(bytesOf(this), at(target) * size, bytesOf(this), at(start) * size,
                    length * size));
        }
        return copyWithin.call(this, target, start, end);
    };
    const from = typed.from;
    typed.from = function copyProbeFrom(source, ...rest){
        if (ArrayBuffer.isView(source) && shared(source.buffer)) note('from', source.byteLength);
        const out = from.call(this, source, ...rest);
        if (made) note('made from', out.byteLength, out.buffer);
        return out;
    };
    if (made)
    {
        const of = typed.of;
        typed.of = function copyProbeOf(...items){
            const out = of.apply(this, items);
            note('made of', out.byteLength, out.buffer);
            return out;
        };
        const bufferSlice = ArrayBuffer.prototype.slice;
        ArrayBuffer.prototype.slice = function copyProbeArrayBufferSlice(...args){
            const out = bufferSlice.apply(this, args);
            note('made buffer-slice', out.byteLength, out);
            return out;
        };
        globalThis.ArrayBuffer = new Proxy(ArrayBuffer, {
            construct(target, args, newTarget){
                const out = Reflect.construct(target, args, newTarget);
                note('made ArrayBuffer', out.byteLength, out);
                return out;
            },
        });
        const encode = TextEncoder.prototype.encode;
        TextEncoder.prototype.encode = function copyProbeEncode(...args){
            const out = encode.apply(this, args);
            note('made encode', out.byteLength, out.buffer);
            return out;
        };
        // Stream readers can deliver several views of a single backing store.
        // Count its capacity once, without retaining it or treating a BYOB read as new.
        const watch = (owner, method, chunk)=>{
            const read = owner?.prototype?.[method];
            if (typeof read !== 'function') return;
            owner.prototype[method] = function copyProbeRead(...args){
                const at = caller();
                return read.apply(this, args).then(out=>{
                    const value = chunk ? out?.value : out;
                    const buffer = ArrayBuffer.isView(value) ? value.buffer : value;
                    if (buffer instanceof ArrayBuffer && !seen.has(buffer)) {
                        seen.add(buffer);
                        const bytes = buffer.byteLength;
                        pending.add(new WeakRef(buffer));
                        platform.count++;
                        platform.bytes += bytes;
                        platform.largest = Math.max(platform.largest, bytes);
                        note('made ' + owner.name + '.' + method, bytes, buffer, at);
                    }
                    return out;
                });
            };
        };
        for (const owner of [globalThis.Response, globalThis.Blob, globalThis.Request]) {
            watch(owner, 'arrayBuffer', false);
            watch(owner, 'bytes', false);
        }
        watch(globalThis.ReadableStreamDefaultReader, 'read', true);
    }
    // What a structured clone of value copies: 8 bytes a value and a name, a string's
    // characters, a buffer whole, whichever part of it a view shows.
    const cloned = (value, moved, met)=>{
        if (typeof value === 'string') return value.length + 8;
        if (value === null || typeof value !== 'object' || met.has(value)) return 8;
        met.add(value);
        const buffer = ArrayBuffer.isView(value) ? value.buffer : value;
        if (shared(buffer) || moved.includes(value) || moved.includes(buffer)) return 8;
        if (buffer instanceof Platform)
        {
            met.add(buffer);
            return buffer.byteLength + 8;
        }
        let bytes = 8;
        const entries = value instanceof Map ? [...value].flat()
            : value instanceof Set ? [...value] : Object.values(value);
        for (const one of entries) bytes += cloned(one, moved, met);
        if (!Array.isArray(value)) for (const name of Object.keys(value)) bytes += name.length;
        return bytes;
    };
    const Platform = ArrayBuffer;
    for (const owner of [globalThis.MessagePort?.prototype, globalThis.Worker?.prototype,
        globalThis.DedicatedWorkerGlobalScope ? globalThis : undefined])
    {
        const post = owner?.postMessage;
        if (typeof post !== 'function') continue;
        owner.postMessage = function copyProbePost(message, options){
            const moved = Array.isArray(options) ? options : options?.transfer ?? [];
            note('posted', cloned(message, moved, new Set()), undefined,
                (message?.type ?? message?.kind ?? 'untyped') + ' ' + caller());
            return post.apply(this, arguments);
        };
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
                    note('made ' + name, out.byteLength, out.buffer);
                }
                return out;
            },
        });
    }
    const timer = made ? setInterval(sample, 500) : null;
    const restart = ()=>{
        sites.clear();
        pending.clear();
        Object.assign(platform, { count: 0, bytes: 0, largest: 0, sampledPeak: 0 });
        globalThis.__bottlifyCopies.since = performance.now();
    };
    globalThis.__bottlifyCopies = { sites, origins, sample, timer, restart,
        since: performance.now() };
})()`;

/**
 * @typedef {{ worker: string, seconds: number,
 *     platform?: { count: number, bytes: number, largest: number, sampledPeak: number },
 *     sites: { kind: string, at: string, count: number, bytes: number,
 *     largest?: number, same?: number, sameBytes?: number }[] }} WorkerCopies
 */

/**
 * Installs the probe in every worker the page starts from now on, each before
 * its script runs.
 *
 * @param {import('./cdp.mjs').CdpEndpoint} cdp @param {string} pageSessionId
 * @param {{ allocations?: boolean, same?: boolean }} [options]  `allocations`: every buffer
 *     made, too; `same`: each copy compared with what it writes over
 * @returns {Promise<{ collect: () => Promise<WorkerCopies[]>, walk: () => Promise<any[]>,
 *     restart: () => Promise<void> }>}
 */
export async function watchCopies(cdp, pageSessionId, { allocations = false, same = false } = {}){
    const PROBE = probe(allocations, same);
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
        - globalThis.__bottlifyCopies.since) / 1000, sites: [...globalThis.__bottlifyCopies.sites],
        platform: globalThis.__bottlifyCopies.sample() }
        : null)`;
    const readAll = async(final = false)=>{
        for (const [session, url] of workers)
        {
            const expression = final
                ? `clearInterval(globalThis.__bottlifyCopies?.timer); ${read}` : read;
            const answer = await cdp.send('Runtime.evaluate', { expression,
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
                    seconds: value.seconds, platform: allocations ? value.platform : undefined,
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
        /** Counts anew from here, in every worker there is; one that ended is left out. */
        async restart(){
            last.clear();
            await Promise.all([...workers.keys()].map(session=>cdp.send('Runtime.evaluate',
                { expression: 'globalThis.__bottlifyCopies?.restart()' }, session)
                .catch(()=>null)));
        },
        async walk(){
            const rows = [];
            for (const [session, url] of [...workers])
            {
                const worker = `${url.split('/').pop()} (${session.slice(0, 6)})`;
                try
                {
                    rows.push({ worker, ...await walkBuffers(cdp, session) });
                }
                catch (e){
                    rows.push({ worker, unavailable: String(e) });
                }
            }
            return rows;
        },
        collect: async()=>{
            clearInterval(timer);
            await readAll(true);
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
 * @param {number} [frames]  presented while they were counted: each site's bytes a frame, too
 * @param {boolean} [same]  the copies were compared with what they wrote over
 */
export function copyLines(copies, top = 25, frames = 0, same = false){
    const each = (/** @type {number} */ bytes)=>frames > 0
        ? ` ${(bytes / frames / 1024).toFixed(1).padStart(8)} KiB a frame` : '';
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
            + ` ${one.sites.length} sites${frames > 0 ? `, ${frames} frames,${each(bytes)}` : ''}`);
        if (one.platform)
        {
            const { bytes: total, largest, count: delivered, sampledPeak } = one.platform;
            lines.push(`  platform delivered ${delivered} buffers, ${total} bytes,`
                + ` largest ${largest}, sampled peak ${sampledPeak}`);
        }
        for (const site of [...one.sites].sort((a, b)=>b.bytes - a.bytes).slice(0, top))
        {
            lines.push(`  ${(site.bytes / 1048576).toFixed(2).padStart(9)} MB${each(site.bytes)}`
                + ` ${String(site.count).padStart(8)} x  ${site.kind.padEnd(24)} ${site.at}`
                + (site.largest === undefined ? '' : ` (largest ${site.largest})`)
                + (same && /^(?:set-in|set-within|within)$/.test(site.kind)
                    ? ` (${site.same} changed nothing, ${site.sameBytes} bytes)` : ''));
        }
    }
    return lines;
}

/**
 * Counts ordinary ArrayBuffers still reachable in one realm, including the ones
 * the platform allocated behind the probe. Do not sum shared stores over realms.
 * The object group lasts only for the walk. No bytes leave the target realm.
 *
 * @param {import('./cdp.mjs').CdpEndpoint} cdp @param {string} session
 */
async function walkBuffers(cdp, session){
    const objectGroup = 'bottlify-heap-walk';
    const usage = async()=>(await cdp.send('Runtime.getHeapUsage', {}, session)
        .catch(()=>null))?.backingStorageSize ?? null;
    const before = await usage();
    try
    {
        const prototype = await cdp.send('Runtime.evaluate',
            { expression: 'ArrayBuffer.prototype', objectGroup }, session);
        const prototypeObjectId = prototype.result?.objectId;
        if (!prototypeObjectId)
        {
            throw new Error('ArrayBuffer prototype unavailable');
        }
        const found = await cdp.send('Runtime.queryObjects', { prototypeObjectId, objectGroup },
            session, 120000);
        if (!found.objects?.objectId)
        {
            throw new Error('ArrayBuffer walk unavailable');
        }
        const answer = await cdp.send('Runtime.callFunctionOn', {
            objectId: found.objects.objectId, returnByValue: true,
            functionDeclaration: `function(){
                const origins = globalThis.__bottlifyCopies?.origins;
                const sizes = new Map();
                const length = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype,
                    'byteLength').get;
                let count = 0, bytes = 0;
                for (const buffer of this) {
                    let size;
                    try { size = length.call(buffer); } catch { continue; }
                    if (!size) continue;
                    count++;
                    bytes += size;
                    if (size < 65536) continue;
                    const site = origins?.get(buffer) ?? 'unattributed';
                    const key = size + ' ' + site;
                    const row = sizes.get(key);
                    if (row) row.count++;
                    else sizes.set(key, { size, site, count: 1 });
                }
                return { bytes, count, largest: [...sizes.values()]
                    .sort((a, b)=>b.size - a.size).slice(0, 40) };
            }`,
        }, session, 120000);
        if (!answer.result?.value || answer.exceptionDetails)
        {
            throw new Error('ArrayBuffer aggregation failed');
        }
        return { before, after: await usage(), ...answer.result.value };
    }
    finally
    {
        await cdp.send('Runtime.releaseObjectGroup', { objectGroup }, session).catch(()=>{});
    }
}
