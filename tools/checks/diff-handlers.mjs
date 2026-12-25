/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Whether two checkouts' win32 handlers do the same for the same calls: every export's handler
 * called with seeded argument slots - each through its own checkout's decode, so a change of
 * the decode and of what the handlers do with it are held to each other - and its answer in
 * RAX or EAX, its fault and every byte it wrote compared.
 *
 * A 64-bit caller's slots have what a program leaves above a narrower argument in their high
 * halves; a 32-bit caller's are the dwords alone, read off a stack by the checkout's own
 * dispatcher. The old checkout is called twice, on two
 * layers of its own: a function whose two answers differ there (a clock's, a random number's)
 * says nothing and is counted apart.
 *
 *     node tools/checks/diff-handlers.mjs <old checkout> [--new CHECKOUT] [--bits 32|64]
 *         [--only REGEXP] [--calls N] [--seed N] [--methods] [--exact]
 *
 * The calls are made in a child process: one that does not come back is stopped, named and
 * passed over. What a handler does on a stand-in of the test host it does not reach further.
 *
 * `--methods` compares the COM methods instead, each published by its own checkout's vtable
 * (method-tables.mjs): what each is handed, its answer, its writes, and every call it makes on
 * the object, which is a stand-in; two values of one dword are one, a sign being no difference
 * there. Every export is called first, for the tables made with an object; one no export
 * made is not among them.
 *
 * A function is left at its first difference. With `--exact` it is called to the end, its slots
 * what a compiler leaves for each declared type - nothing above a narrower value, a pointer to
 * memory or null: what still differs is not of a slot's unused bits.
 */

import { fork } from 'node:child_process';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { REPO_ROOT, isMain, option } from '../lib/common.mjs';
import { methodsOf, watchMethods } from './method-tables.mjs';
import { DATA, ENDS, LOW, WINDOW, layerAt, outcome } from './check-wide-addresses.mjs';

/** How long one function's calls may take before the child is stopped. */
const PATIENCE_MS = 8000;

/** An address with no memory behind it: an answer Windows gives without reading it stays one. */
const NO_MEMORY = 0x7ffe8000;
/** The bytes from the window's start a call's arguments point into; the arena is past them. */
const ARGUMENTS = 0x40000;
/** Where a 32-bit call's stack lies, outside what a handler reaches. */
const STACK = 0x7ff00000;

/** @param {number} seed @returns {() => number} */
const random = seed=>()=>{
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
};

/** @template T @param {() => number} next @param {readonly T[]} from @returns {T} */
const pick = (next, from)=>from[Math.floor(next() * from.length)];

/**
 * One slot's two dwords: what a program passes for a value of the kind, and - above a dword or
 * less, from a 64-bit caller - anything.
 *
 * @param {() => number} next @param {string} kind  `address`, `size`, `number` or `dword`
 */
export function slotOf(next, kind){
    if (kind === 'address')
    {
        const at = pick(next, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
        return { low: at === 0 ? 0 : at === 8 ? 0xffffffff : at === 9 ? NO_MEMORY
            : at === 1 ? Math.floor(next() * 0x10000)
                : LOW + DATA + Math.floor(next() * 0x40) * 0x10, high: 0 };
    }
    const low = pick(next, [0, 1, 2, 4, 8, 16, 255, 0x8001, 0xffff, 0x80000000, 0xffffffff,
        Math.floor(next() * 0x400), Math.floor(next() * 2 ** 32)]);
    if (kind === 'number')
    {
        return { low, high: (low | 0) < 0 ? 0xffffffff : 0 };
    }
    return { low, high: kind === 'size' ? pick(next, [0, 0, 0, 1, 0xffffffff])
        : pick(next, [0, 1, 0xffffffff, Math.floor(next() * 2 ** 32)]) };
}

/** What a compiler leaves above a value of each kind, and of its own bits. */
const EXTENDED = /** @type {Record<string, (low: number) => { low: number, high: number }>} */ ({
    u32: low=>({ low, high: 0 }),
    handle: low=>({ low, high: 0 }),
    size: low=>({ low, high: 0 }),
    u16: low=>({ low: low & 0xffff, high: 0 }),
    u8: low=>({ low: low & 0xff, high: 0 }),
    i16: low=>EXTENDED.i32(low << 16 >> 16),
    i8: low=>EXTENDED.i32(low << 24 >> 24),
    i32: low=>({ low: low >>> 0, high: (low | 0) < 0 ? 0xffffffff : 0 }),
});

/**
 * The same as a compiler leaves it. @param {() => number} next @param {string} kind  of the
 * declaration: `address`, or one of `EXTENDED`
 */
export function exactSlotOf(next, kind){
    return kind === 'address'
        ? { low: next() < 0.2 ? 0 : LOW + DATA + Math.floor(next() * 0x40) * 0x10, high: 0 }
        : (EXTENDED[kind] ?? EXTENDED.i32)(slotOf(next, 'dword').low);
}

/**
 * What a checkout's dispatcher hands the handler of a 32-bit call: the slots pushed on a stack
 * (and the first of a thiscall or fastcall in its registers), the stub crossed.
 *
 * @param {{ createDispatcher: (deps: any) => any, parking: any }} own  the checkout's
 * @param {any} spec @param {string} name
 * @param {{ low: number }[]} slots
 * @returns {any[]}
 */
function crossed({ createDispatcher, parking }, spec, name, slots){
    const { convention = 'stdcall' } = spec;
    const inRegisters = convention === 'thiscall' ? 1 : convention === 'fastcall' ? 2 : 0;
    // Fastcall's EDX is pushed by the stub, below the return address.
    const saved = inRegisters === 2 ? 1 : 0;
    const words = [...saved ? [slots[1]?.low ?? 0] : [], 0x401234,
        ...slots.slice(inRegisters).map(({ low })=>low)];
    const word = (/** @type {number} */ at)=>words[(at - STACK) / 4] ?? 0;
    /** @type {any[]} */
    let handed = [];
    const dispatcher = createDispatcher({
        cpu: { bits: ()=>32, writeReg32: ()=>{}, readReg32: (/** @type {string} */ reg)=>(
            reg === 'esp' ? STACK : reg === 'ecx' ? slots[0]?.low ?? 0 : 0) },
        memory: { writer: ()=>-1, readU32: word, writeU32: ()=>{},
            /**
             * @param {number} at @param {number} count @param {number[]} into
             * @param {number} [first]
             */
            readU32sInto(at, count, into, first = 0){
                for (let i = 0; i < count; i++)
                {
                    into[first + i] = word(at + i * 4) | 0;
                }
            } },
        parking, suspend: ()=>{},
    });
    dispatcher.register(1, { ...spec, convention, name, saved: saved * 4,
        handler: (/** @type {any[]} */ args)=>{
            handed = [...args];
            return 0;
        } });
    dispatcher.dispatch(1);
    return handed;
}

/**
 * A checkout's side of the comparison: how it decodes a call and places the answer.
 *
 * @param {string} root @param {32 | 64} bits
 * @param {{ calls: (key: string) => boolean, shapes?: (library: string, name: string) => any }
 *     | null} prime  for its methods: whether to call an export first, and the shape both
 *     checkouts are given it by
 */
async function sideOf(root, bits, prime){
    /** @param {string} path */
    const load = path=>import(pathToFileURL(join(root, 'modules/core/src', path)).href);
    const { shapeOf } = await load('system/signature.js');
    const decode = await load('layers/bridge/internal/arguments.js');
    const { createDispatcher } = await load('layers/bridge/internal/dispatch.js');
    const { createParking } = await load('layers/bridge/internal/parking.js');
    const parking = createParking({
        kernel: { currentThread: ()=>({ id: 1 }), parkThread: ()=>{} } });
    const { ORIGINAL_EXPORT } = await load('layers/win32/msvcrt/invalid-parameter.js');
    const make = ()=>layerAt(LOW, { bits, root });
    let layer = await make();
    /** @type {Record<string, Record<string, any>>} */
    let libraries = layer.libraries;
    /** @param {string} library @param {string} name */
    const specOf = (library, name)=>{
        const entry = libraries[library]?.[name];
        return entry?.[ORIGINAL_EXPORT] ?? entry;
    };
    /** The exports, where `libraries` has become the methods. */
    const exported = ()=>({ ...layer.libraries, ...above });
    /** @type {Record<string, any>} */
    let above = {};
    const side = {
        specOf,
        /** @param {string} library @param {string} name */
        exportShape: (library, name)=>{
            const entry = exported()[library]?.[name];
            const spec = entry?.[ORIGINAL_EXPORT] ?? entry;
            return spec && side.shape(spec, name);
        },
        libraries: ()=>libraries,
        window: ()=>layer.window,
        again: async()=>{
            if (prime === null)
            {
                await layer.dispose();
                layer = await make();
                libraries = layer.libraries;
            }
        },
        /** @param {any} spec @param {string} name */
        shape: (spec, name)=>shapeOf(spec, { thiscall: spec.convention === 'thiscall', name }),
        /**
         * @param {string} library @param {string} name
         * @param {{ low: number, high: number }[]} slots
         */
        async call(library, name, slots){
            const spec = specOf(library, name);
            const thiscall = spec.convention === 'thiscall';
            const shape = shapeOf(spec, { thiscall, name });
            const count = (shape.argBytes ?? 0) >>> 2;
            const plan = decode.argumentPlan(count, shape);
            /** @type {any} */
            let args = new Array(count).fill(0);
            if (bits === 64)
            {
                const at = (/** @type {number} */ slot)=>slots[slot] ?? { low: 0, high: 0 };
                const view = new DataView(layer.window.buffer);
                args.high = new Array(count).fill(0);
                decode.readLongArguments(plan, {
                    readRegHalf: (/** @type {string} */ reg, /** @type {boolean} */ upper)=>{
                        const { low, high } = at(['rcx', 'r11', 'r8', 'r9'].indexOf(reg));
                        return (upper ? high : low) | 0;
                    },
                    readXmm: (/** @type {number} */ slot)=>[at(slot).low | 0, at(slot).high | 0],
                }, { readU32: (/** @type {number} */ address)=>(address < 0
                    ? (address % 8 === 0 ? at(address / 8 + 0x1000).low
                        : at((address - 4) / 8 + 0x1000).high)
                    : address >= LOW && address < LOW + WINDOW - 4
                        ? view.getUint32(address - LOW, true) : 0),
                }, -0x8000 - 8, args, args.high);
            }
            else
            {
                args = crossed({ createDispatcher, parking }, { ...spec, ...shape }, name, slots);
            }
            const { answer, threw } = await outcome(spec.handler, args);
            const number = typeof answer === 'number' || typeof answer === 'bigint';
            // A fraction no register holds is told as it is.
            const fraction = typeof answer === 'number' && !Number.isInteger(answer);
            const calls = spec.trace?.length > 0 ? `, made ${spec.trace.join(' ')}` : '';
            return calls + (threw !== undefined ? `threw ${threw}` : !number ? `${typeof answer}`
                : fraction ? `${answer}`
                    : bits === 64 ? decode.longAnswer(answer, null, decode.zeroExtendsOf(shape))
                        .toString(16) : BigInt.asUintN(32, BigInt(answer)).toString(16));
        },
    };
    if (prime !== null)
    {
        above = { ...await layer.above('graphics/module.js', 'graphicsModule'),
            ...await layer.above('audio/module.js', 'audioModule'),
            ...await layer.above('input/module.js', 'inputModule') };
        libraries = exported();
        const pristine = Uint8Array.from(layer.window.subarray(0, ARGUMENTS));
        for (const [library, name] of Object.entries(libraries).flatMap(([from, table])=>
            Object.keys(table ?? {}).map(one=>[from, one])))
        {
            const spec = specOf(library, name);
            if (typeof spec?.handler !== 'function' || ENDS.test(name)
                || !prime.calls(`${library}!${name}`))
            {
                continue;
            }
            const next = random(name.length);
            const shape = prime.shapes?.(library, name) ?? side.shape(spec, name);
            for (let n = 0; n < 3; n++)
            {
                layer.window.set(pristine);
                await side.call(library, name, Array.from({ length: (shape.argBytes ?? 0) >>> 2 },
                    (_, at)=>exactSlotOf(next, kindAt(at, shape)))).catch(()=>{});
            }
        }
        layer.window.set(pristine);
        const { createVtables } = await load('layers/bridge/internal/vtable.js');
        libraries = methodsOf(pathToFileURL(join(root, 'modules/core/src/layers/')).href,
            createVtables, bits === 64);
    }
    return side;
}

/** @param {number} at @param {any} shape */
const kindAt = (at, shape, exact = false)=>(exact && shape.dwords?.[at] ? shape.dwords[at]
    : shape.addresses?.includes(at) ? 'address'
        : shape.sizes?.includes(at) ? 'size' : shape.numbers?.[at] ? 'number' : 'dword');

/** The child: every function's calls, from the one after the last that did not come back. */
async function child(){
    const { root, bits, only, calls, seed, after, methods, exact, skipped, latest } =
        JSON.parse(process.argv[3]);
    if (methods)
    {
        watchMethods();
    }
    const say = (/** @type {any} */ message)=>/** @type {any} */ (process).send(message);
    const goes = (/** @type {string} */ key)=>{
        say({ priming: key });
        return !skipped.includes(key);
    };
    const is = await sideOf(latest, bits, methods ? { calls: goes } : null);
    const was = await sideOf(root, bits, methods
        ? { calls: goes, shapes: is.exportShape } : null);
    // A method's state is its library's, made once: both are called as often.
    const sides = methods ? [was, was, is, is] : [was, await sideOf(root, bits, null), is];
    const [first, second, now] = sides;
    process.on('unhandledRejection', ()=>{});
    const wanted = only ? new RegExp(only) : null;
    const pristine = Uint8Array.from(now.window());
    // Past the arguments' data lies the arena, where two checkouts' layers were not made alike.
    const compared = methods ? ARGUMENTS : pristine.length;
    /** @type {Set<Function>} */
    const seen = new Set();
    let started = after === null;
    for (const [library, table] of Object.entries(now.libraries()))
    {
        for (const name of Object.keys(table ?? {}))
        {
            const key = `${library}!${name}`;
            const spec = now.specOf(library, name);
            if (typeof spec?.handler !== 'function' || seen.has(spec.handler) || ENDS.test(name)
                || typeof first.specOf(library, name)?.handler !== 'function'
                || (wanted && !wanted.test(key)))
            {
                continue;
            }
            seen.add(spec.handler);
            if (!started)
            {
                started = key === after;
                continue;
            }
            say({ key });
            const shape = now.shape(spec, name);
            const slots = (shape.argBytes ?? 0) >>> 2;
            const next = random(seed ^ [...name].reduce((h, c)=>
                Math.imul(h, 31) + c.charCodeAt(0), 7));
            for (let n = 0; n < calls; n++)
            {
                // The slots of the layout the function has now, by what each holds.
                /** @type {string[]} */
                const kinds = [];
                for (let word = 0; word < slots; word++)
                {
                    kinds.push(kindAt(word, shape, exact));
                    word += bits === 64 && (shape.quadwords?.includes(word)
                        || shape.floats?.[word] === 'f64') ? 1 : 0;
                }
                const given = kinds.map(kind=>(exact ? exactSlotOf : slotOf)(next, kind));
                /** @type {string[]} */
                const said = [];
                for (const side of sides)
                {
                    side.window().set(pristine.subarray(0, ARGUMENTS));
                    said.push(await side.call(library, name, given));
                }
                const same = (/** @type {typeof first} */ a, /** @type {typeof first} */ b)=>
                    Buffer.compare(a.window().subarray(0, compared),
                        b.window().subarray(0, compared)) === 0;
                const steady = said[0] === said[1] && same(first, second);
                const agree = said[0] === said[2] && same(first, now);
                if (!steady || !agree)
                {
                    say(steady ? { differs: key, detail: `${said[0]} was, ${said[2]} is${
                        same(first, now) ? '' : ', memory differs'}: ${given.map(({ low, high })=>
                        `${high ? `${high.toString(16)}:` : ''}${low.toString(16)}`).join(' ')}` }
                        : { unsteady: key });
                    await Promise.all(sides.map(side=>side.again()));
                    if (!exact || !steady)
                    {
                        break;
                    }
                }
            }
        }
    }
    say({ done: seen.size });
}

/** Runs the child to its end, past every function that holds it. */
async function main(){
    const { argv } = process;
    const root = resolve(argv[2] ?? '');
    const asked = { root, latest: resolve(option(argv, '--new') ?? REPO_ROOT),
        bits: Number(option(argv, '--bits', '64')),
        only: option(argv, '--only') ?? null, calls: Number(option(argv, '--calls', '12')),
        seed: Number(option(argv, '--seed', '1')), methods: argv.includes('--methods'),
        exact: argv.includes('--exact') };
    /** @type {{ differs: string, detail: string }[]} */
    const differs = [];
    /** @type {string[]} */
    const unsteady = [];
    /** @type {string[]} */
    const held = [];
    /** The exports the priming of `--methods` does not come back from. @type {string[]} */
    const skipped = [];
    let handlers = 0;
    /** @type {string | null} */
    let after = null;
    for (let done = false; !done;)
    {
        const run = fork(fileURLToPath(import.meta.url),
            ['--child', JSON.stringify({ ...asked, after, skipped })], { stdio: ['ignore', 'ignore',
                'inherit', 'ipc'] });
        await new Promise(settle=>{
            /** @type {ReturnType<typeof setTimeout>} */
            let timer;
            /** @type {string | null} */
            let priming = null;
            const lost = ()=>void (priming !== null ? skipped.push(priming)
                : held.push(String(after)));
            const wait = (/** @type {number} */ ms)=>{
                clearTimeout(timer);
                timer = setTimeout(()=>{
                    lost();
                    run.kill('SIGKILL');
                }, ms);
            };
            wait(PATIENCE_MS * 8);
            run.on('message', (/** @type {any} */ message)=>{
                if (message.priming)
                {
                    priming = message.priming;
                    wait(PATIENCE_MS);
                }
                else if (message.key)
                {
                    priming = null;
                    after = message.key;
                    wait(PATIENCE_MS);
                }
                else if (message.done !== undefined)
                {
                    handlers = message.done;
                    done = true;
                    run.kill();
                }
                else
                {
                    message.differs ? differs.push(message) : unsteady.push(message.unsteady);
                }
            });
            run.on('exit', code=>{
                clearTimeout(timer);
                if (!done && code !== null)
                {
                    lost();
                }
                settle(undefined);
            });
        });
    }
    differs.forEach(one=>console.log(`${one.differs}: ${one.detail}`));
    const functions = new Set(differs.map(one=>one.differs)).size;
    console.log(`diff-handlers: ${handlers} ${asked.methods ? 'methods' : 'handlers'} at ${
        asked.bits} bits, ${asked.calls} calls`
        + ` each: ${functions} differ, ${unsteady.length} not steady (${
            unsteady.join(', ')}), ${held.length} did not come back (${held.join(', ')})`);
    process.exitCode = differs.length > 0 ? 1 : 0;
}

if (isMain(import.meta.url))
{
    await (process.argv[2] === '--child' ? child() : main());
}
