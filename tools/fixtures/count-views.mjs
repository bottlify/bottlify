/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Imported before the engine (`--import`), it notes each view made over shared memory on this
 * thread, by who made it: Safari weighs each as the whole of the memory it is over
 * (`run/shared-views.mjs`). Constructors and `subarray` answer as they did.
 */

/** Where a stack's line lies: its function, file and line. */
const LINE = /at (?:async )?(?:new )?(?:(.+?) \()?(?:file:\/\/)?(\/[^)]*?):(\d+):\d+\)?$/;

/** So many files up a site is told. */
const DEPTH = Number(process.env.VIEW_DEPTH ?? 3);

/** What the counting itself puts on a stack. */
const OURS = /^(siteOf|note|.*\.construct|construct|.*\.subarray)$/;

/** @type {{ on: boolean, made: Map<string, number>, live: { site: string, view: WeakRef<object> }[] }} */
const seen = { on: false, made: new Map(), live: [] };
let noting = false;

/** Who made a view, and who called that from another file, so far up. */
function siteOf(){
    const lines = (new Error().stack ?? '').split('\n').slice(1).map(line=>LINE.exec(line.trim()))
        .filter(found=>found && !OURS.test(found[1] ?? '') && !found[2].startsWith('node:'))
        .map(found=>{
            const [, name, file, at] = /** @type {RegExpExecArray} */ (found);
            const path = file.replace(/^.*?\/(modules|tools)\//, '$1/')
                .replace(/^\/.*\/(src\/[^/]*)$/, 'cellar/$1');
            return { path, text: `${name?.replace(/^.*\./, '') ?? '(anonymous)'} ${path}:${at}` };
        });
    const files = new Set();
    const chain = lines.filter(({ path })=>{
        const file = path.split(':')[0];
        return !files.has(file) && files.add(file);
    });
    return chain.slice(0, DEPTH).map(({ text })=>text).join(' < ') || '(outside our code)';
}

/** @template {object} V @param {V} view @returns {V} */
function note(view){
    if (!noting && /** @type {any} */ (view).buffer instanceof SharedArrayBuffer)
    {
        noting = true;
        const site = siteOf();
        noting = false;
        if (seen.on)
        {
            seen.made.set(site, (seen.made.get(site) ?? 0) + 1);
        }
        seen.live.push({ site, view: new WeakRef(view) });
    }
    return view;
}

Error.stackTraceLimit = 24;
for (const name of ['Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array',
    'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array',
    'DataView'])
{
    const host = /** @type {any} */ (globalThis);
    const made = host[name];
    host[name] = new Proxy(made, { construct: (target, args, as)=>
        note(Reflect.construct(target, args, as === host[name] ? target : as)) });
    made.prototype.constructor = host[name];
}
const typed = Object.getPrototypeOf(Object.getPrototypeOf(new Uint8Array(0)));
const { subarray } = typed;
typed.subarray = function(/** @type {any[]} */ ...args){
    // The species it makes its answer by is the patched one: noted once, there.
    return subarray.apply(this, args);
};

/** So many views made on purpose, half by a constructor and half by `subarray`, for a count to
 * find or say that it is blind. @param {number} count */
export function makeKnownViews(count){
    const over = new Uint8Array(new SharedArrayBuffer(8));
    for (let n = 0; n < count / 2; n++)
    {
        void new Int32Array(over.buffer, 0, 1);
        void over.subarray(1, 2);
    }
}

/** Notes begin. */
export function beginViews(){
    seen.made.clear();
    seen.on = true;
}

/** What was made since `beginViews`, by site. */
export function endViews(){
    seen.on = false;
    return new Map(seen.made);
}

/** Those alive after a collection, by site: run with `--expose-gc`. */
export async function liveViews(){
    const collect = /** @type {any} */ (globalThis).gc;
    if (!collect)
    {
        throw new Error('liveViews: run with --expose-gc');
    }
    // A WeakRef holds its object to the end of the job that made it.
    for (let round = 0; round < 3; round++)
    {
        await new Promise(resolve=>setTimeout(resolve, 5));
        collect();
    }
    seen.live = seen.live.filter(({ view })=>view.deref() !== undefined);
    /** @type {Map<string, number>} */
    const by = new Map();
    seen.live.forEach(({ site })=>by.set(site, (by.get(site) ?? 0) + 1));
    return by;
}
