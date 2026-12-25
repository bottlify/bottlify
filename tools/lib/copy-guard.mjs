/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A test run's copy guard, loaded before anything else (`node --import`) and
 * so in every test process and worker: the memories core marks as holding the
 * program's bytes (`markGuest` in system/buffers.js - guest memory, the run's
 * cache, a test's guest bytes) are registered here, and every typed-array copy
 * out of them or write of host bytes into them is counted by the core function
 * that made it. A copy a test makes to check what memory holds is not counted;
 * nor is the port's own copy (`snapshot`, `readBytes`), which is counted at its
 * caller.
 *
 * At exit each thread writes its sites to `$BOTTLIFY_COPY_GUARD_OUT/<pid>-<thread>.json`
 * as `[{ site, kind, count, bytes }]`; tools/run/copy-guard.mjs runs the tests
 * and adds them up.
 */

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { threadId } from 'node:worker_threads';

const OUT = process.env.BOTTLIFY_COPY_GUARD_OUT;
const GUEST = Symbol.for('bottlify.guest');

if (OUT && !(/** @type {any} */ (globalThis))[GUEST])
{
    /** @type {WeakRef<WebAssembly.Memory>[]} */
    const memories = [];
    /** The memories in `memories`, so one marked again is not added twice. */
    const marked = new WeakSet();
    /** Every buffer seen behind a marked memory, its grown ones included. */
    const buffers = new WeakSet();
    /** @type {Map<string, { count: number, bytes: number }>} */
    const sites = new Map();

    /** @param {unknown} buffer */
    const isGuest = buffer=>{
        if (typeof buffer !== 'object' || buffer === null)
        {
            return false;
        }
        if (buffers.has(buffer))
        {
            return true;
        }
        for (const ref of memories)
        {
            const memory = ref.deref();
            if (memory && memory.buffer === buffer)
            {
                buffers.add(buffer);
                return true;
            }
        }
        return false;
    };

    /** Files and functions that copy on their caller's behalf: the caller is the site. */
    const ON_BEHALF = new RegExp('[/\\\\](?:system[/\\\\]port\\.js|system[/\\\\]buffers\\.js'
        + '|layers[/\\\\]memory[/\\\\]internal[/\\\\]accessors\\.js|layers[/\\\\]memory[/\\\\]module\\.js'
        + '|layers[/\\\\]memory[/\\\\]pointers\\.fixture\\.js)'
        + '|^at (?:async )?(?:\\S+\\.)?(?:copyIn|copyAround|writePhysical|readPhysical) '
        // The engine's own data write and byte read, which every memory write
        // and read reaches: the site is who asked for them.
        + '|^at (?:\\S+\\.)?(?:writeData|fillData|readBytes|writeBlock|framePieces'
        + '|copyPiece|fillPiece|outsideEngine|guarded) (?:\\[as \\w+\\] )?'
        + '\\(.*cpu.(?:module|internal.cork-host)\\.js:');
    Error.stackTraceLimit = Math.max(Error.stackTraceLimit, 40);
    const OURS = /[/\\]modules[/\\](?:core|cork)[/\\]src[/\\]/;
    const TESTS = /\.(?:test|itest|fixture)\.m?js|[/\\]testing[/\\.]/;

    /** The core function a copy is made for, or null where a test made it. */
    const siteOf = ()=>{
        const frames = String(new Error().stack ?? '').split('\n').slice(1)
            .map(line=>line.trim())
            .filter(line=>line.startsWith('at ') && !line.includes('copy-guard.mjs'));
        for (const frame of frames)
        {
            if (ON_BEHALF.test(frame))
            {
                continue;
            }
            if (!OURS.test(frame) || TESTS.test(frame))
            {
                return null;
            }
            const match = /^at (?:async )?(?:(.+?) \()?(?:file:\/\/\/?)?(.+?):\d+:\d+\)?$/.exec(frame);
            const file = (match?.[2] ?? frame).replaceAll('\\', '/')
                .replace(/^.*\/modules\/(core|cork)\/src\//, '$1/');
            const fn = (match?.[1] ?? '').replace(/^Object\./, '');
            return `${file} ${fn}`;
        }
        return null;
    };

    /** Small copies noted so far: past the first ones, a stack is read for one in SAMPLE. */
    let noted = 0;
    const FIRST = 4096;
    const SAMPLE = 256;
    const LARGE = 4096;
    /** @param {string} kind @param {number} bytes */
    const note = (kind, bytes)=>{
        // A stack per copy made a hot site's test ten times slower: past the thread's first
        // small copies one in SAMPLE is counted, scaled. A large one is always counted whole:
        // one of 1 MiB met by a sample was said as 256.
        const whole = bytes >= LARGE || ++noted <= FIRST;
        if (!whole && noted % SAMPLE !== 0)
        {
            return;
        }
        const weight = whole ? 1 : SAMPLE;
        bytes *= weight;
        const site = siteOf();
        if (site === null)
        {
            return;
        }
        const key = `${kind}\t${site}`;
        const one = sites.get(key);
        if (one)
        {
            one.count += weight;
            one.bytes += bytes;
        }
        else
        {
            sites.set(key, { count: weight, bytes });
        }
    };

    /** @type {any} */ (globalThis)[GUEST] = {
        /** @param {ArrayBufferLike | WebAssembly.Memory} made */
        mark(made){
            if (made instanceof WebAssembly.Memory)
            {
                // Every executor of a process marks the one memory again: kept once, or
                // each typed-array write would walk a list that grows with them.
                if (!marked.has(made))
                {
                    marked.add(made);
                    memories.push(new WeakRef(made));
                }
                buffers.add(made.buffer);
            }
            else
            {
                buffers.add(made);
            }
        },
    };

    const typed = Object.getPrototypeOf(Uint8Array);
    const slice = typed.prototype.slice;
    typed.prototype.slice = function guardSlice(/** @type {any[]} */ ...args){
        const out = slice.apply(this, args);
        if (isGuest(this.buffer))
        {
            note('out: slice', out.byteLength);
        }
        return out;
    };
    const set = typed.prototype.set;
    typed.prototype.set = function guardSet(/** @type {any} */ source, /** @type {number} */ offset){
        const from = source?.buffer;
        if (from !== undefined)
        {
            const inGuest = isGuest(this.buffer);
            const ofGuest = isGuest(from);
            if (ofGuest && !inGuest)
            {
                note('out: set into a host array', source.byteLength ?? 0);
            }
            else if (!ofGuest && inGuest)
            {
                note('in: host bytes written into the guest', source.byteLength ?? 0);
            }
        }
        return set.call(this, source, offset);
    };
    const from = typed.from;
    typed.from = function guardFrom(/** @type {any} */ source, /** @type {any[]} */ ...rest){
        if (ArrayBuffer.isView(source) && isGuest(source.buffer))
        {
            note('out: TypedArray.from', source.byteLength);
        }
        return from.call(this, source, ...rest);
    };
    const arrayFrom = Array.from;
    Array.from = function guardArrayFrom(/** @type {any} */ source, /** @type {any[]} */ ...rest){
        if (ArrayBuffer.isView(source) && isGuest(source.buffer))
        {
            note('out: Array.from', source.byteLength);
        }
        return /** @type {any} */ (arrayFrom).call(this, source, ...rest);
    };
    const clone = globalThis.structuredClone;
    globalThis.structuredClone = function guardClone(/** @type {any} */ value, /** @type {any} */ options){
        if (ArrayBuffer.isView(value) && isGuest(value.buffer))
        {
            note('out: structuredClone', value.byteLength);
        }
        return clone(value, options);
    };
    for (const name of ['Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array',
        'Uint16Array', 'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array',
        'BigInt64Array', 'BigUint64Array'])
    {
        const target = /** @type {any} */ (globalThis)[name];
        const wrapped = new Proxy(target, {
            construct(made, args, newTarget){
                const source = args[0];
                if (ArrayBuffer.isView(source) && isGuest(source.buffer))
                {
                    note(`out: new ${name}`, source.byteLength);
                }
                return Reflect.construct(made, args, newTarget);
            },
        });
        /** @type {any} */ (globalThis)[name] = wrapped;
        // An array's own constructor is the wrapper too: code that tells arrays by
        // `array.constructor` against the global (the graphics wire) sees one value.
        Object.defineProperty(target.prototype, 'constructor', { value: wrapped,
            writable: true, configurable: true, enumerable: false });
    }

    process.on('exit', ()=>{
        if (sites.size === 0)
        {
            return;
        }
        const list = [...sites].map(([key, one])=>{
            const [kind, site] = key.split('\t');
            return { site, kind, ...one };
        });
        writeFileSync(join(OUT, `${process.pid}-${threadId}.json`), JSON.stringify(list));
    });
}
