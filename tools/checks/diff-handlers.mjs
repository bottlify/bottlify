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
 * halves; a 32-bit caller's are the dwords alone. The old checkout is called twice, on two
 * layers of its own: a function whose two answers differ there (a clock's, a random number's)
 * says nothing and is counted apart.
 *
 *     node tools/checks/diff-handlers.mjs <old checkout> [--bits 32|64] [--only REGEXP]
 *         [--calls N] [--seed N]
 *
 * The calls are made in a child process: one that does not come back is stopped, named and
 * passed over. What a handler does on a stand-in of the test host it does not reach further.
 */

import { fork } from 'node:child_process';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { REPO_ROOT, isMain, option } from '../lib/common.mjs';
import { DATA, ENDS, LOW, WINDOW, layerAt, outcome } from './check-wide-addresses.mjs';

/** How long one function's calls may take before the child is stopped. */
const PATIENCE_MS = 8000;
/** Where a variadic call's arguments after the declared ones lie, and how many are given. */
const LIST = LOW + 0x30000;
const TAIL = 16;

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
function slotOf(next, kind){
    if (kind === 'address')
    {
        const at = pick(next, [0, 1, 2, 3, 4, 5, 6, 7]);
        return { low: at === 0 ? 0 : at === 1 ? Math.floor(next() * 0x10000)
            : LOW + DATA + Math.floor(next() * 0x40) * 0x10, high: 0 };
    }
    const low = pick(next, [0, 1, 2, 4, 8, 16, 255, 0x8001, 0xffff, 0x80000000, 0xffffffff,
        Math.floor(next() * 0x400), Math.floor(next() * 2 ** 32)]);
    return { low, high: kind === 'size' ? 0 : kind === 'number' ? (low | 0) < 0 ? 0xffffffff : 0
        : pick(next, [0, 1, 0xffffffff, Math.floor(next() * 2 ** 32)]) };
}

/**
 * A checkout's side of the comparison: how it decodes a call and places the answer.
 *
 * @param {string} root @param {32 | 64} bits
 */
async function sideOf(root, bits){
    /** @param {string} path */
    const load = path=>import(pathToFileURL(join(root, 'modules/core/src', path)).href);
    const { shapeOf, signatureIn } = await load('system/signature.js');
    const decode = await load('layers/bridge/internal/arguments.js');
    const { ORIGINAL_EXPORT } = await load('layers/win32/msvcrt/invalid-parameter.js');
    const make = ()=>layerAt(LOW, { bits, root });
    let layer = await make();
    /** @param {any} layer @param {string} library @param {string} name */
    const specOf = (library, name)=>{
        const entry = layer.libraries[library]?.[name];
        return entry?.[ORIGINAL_EXPORT] ?? entry;
    };
    return {
        specOf,
        libraries: ()=>layer.libraries,
        window: ()=>layer.window,
        again: async()=>{
            await layer.dispose();
            layer = await make();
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
            const args = new Array(count).fill(0);
            if (bits === 64)
            {
                const at = (/** @type {number} */ slot)=>slots[slot] ?? { low: 0, high: 0 };
                const view = new DataView(layer.window.buffer);
                args.high = new Array(count).fill(0);
                decode.readLongArguments(plan, {
                    readReg64: (/** @type {string} */ reg)=>{
                        const { low, high } = at(['rcx', 'r11', 'r8', 'r9'].indexOf(reg));
                        return BigInt(high) << 32n | BigInt(low);
                    },
                    readXmm: (/** @type {number} */ slot)=>[at(slot).low | 0, at(slot).high | 0],
                }, { readU32: (/** @type {number} */ address)=>(address < 0
                    ? (address % 8 === 0 ? at(address / 8 + 0x1000).low
                        : at((address - 4) / 8 + 0x1000).high)
                    : address >= LOW && address < LOW + WINDOW - 4
                        ? view.getUint32(address - LOW, true) : 0),
                writeU32: ()=>{} }, -0x8000 - 8, args, args.high);
            }
            else
            {
                slots.slice(0, count).forEach(({ low }, i)=>{
                    args[i] = low | 0;
                });
                decode.typedArguments?.(plan, args);
            }
            // A variadic's arguments lie in memory too, for a side that hands their address.
            const sig = signatureIn(spec, { thiscall, name });
            if (sig?.includes('...'))
            {
                const fixed = (shapeOf({ sig }, { thiscall }).argBytes ?? 0) >>> 2;
                const view = new DataView(layer.window.buffer);
                slots.slice(fixed).forEach(({ low, high }, i)=>{
                    const slot = LIST - LOW + i * (bits >>> 3);
                    view.setUint32(slot, low, true);
                    if (bits === 64)
                    {
                        view.setUint32(slot + 4, high, true);
                    }
                });
                if (shape.list)
                {
                    args[fixed] = LIST;
                }
            }
            const { answer, threw } = await outcome(spec.handler, args);
            const number = typeof answer === 'number' || typeof answer === 'bigint';
            return threw !== undefined ? `threw ${threw}` : !number ? `${typeof answer}`
                // A double or a float goes to a register of its own.
                : typeof answer === 'number' && !Number.isInteger(answer) ? `real ${answer}`
                    : bits === 64 ? decode.longAnswer(answer, null, decode.zeroExtendsOf(shape))
                        .toString(16) : BigInt.asUintN(32, BigInt(answer)).toString(16);
        },
    };
}

/** @param {number} at @param {any} shape */
const kindAt = (at, shape)=>(shape.addresses?.includes(at) ? 'address'
    : shape.sizes?.includes(at) ? 'size' : shape.numbers?.[at] ? 'number' : 'dword');

/** The child: every function's calls, from the one after the last that did not come back. */
async function child(){
    const { root, bits, only, calls, seed, after } = JSON.parse(process.argv[3]);
    const sides = [await sideOf(root, bits), await sideOf(root, bits),
        await sideOf(REPO_ROOT, bits)];
    const [first, second, now] = sides;
    const say = (/** @type {any} */ message)=>/** @type {any} */ (process).send(message);
    process.on('unhandledRejection', ()=>{});
    const wanted = only ? new RegExp(only) : null;
    const pristine = Uint8Array.from(now.window());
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
                    kinds.push(kindAt(word, shape));
                    word += bits === 64 && (shape.quadwords?.includes(word)
                        || shape.floats?.[word] === 'f64') ? 1 : 0;
                }
                kinds.push(...Array.from({ length: shape.list ? TAIL : 0 },
                    ()=>pick(next, ['address', 'dword'])));
                const given = kinds.map(kind=>slotOf(next, kind));
                /** @type {string[]} */
                const said = [];
                for (const side of sides)
                {
                    side.window().set(pristine.subarray(0, 0x40000));
                    said.push(await side.call(library, name, given));
                }
                const same = (/** @type {typeof first} */ a, /** @type {typeof first} */ b)=>
                    Buffer.compare(a.window(), b.window()) === 0;
                const steady = said[0] === said[1] && same(first, second);
                const agree = said[0] === said[2] && same(first, now);
                if (!steady || !agree)
                {
                    say(steady ? { differs: key, detail: `${said[0]} was, ${said[2]} is${
                        same(first, now) ? '' : ', memory differs'}: ${given.map(({ low, high })=>
                        `${high ? `${high.toString(16)}:` : ''}${low.toString(16)}`).join(' ')}` }
                        : { unsteady: key });
                    await Promise.all(sides.map(side=>side.again()));
                    break;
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
    const asked = { root, bits: Number(option(argv, '--bits', '64')),
        only: option(argv, '--only') ?? null, calls: Number(option(argv, '--calls', '12')),
        seed: Number(option(argv, '--seed', '1')) };
    /** @type {{ differs: string, detail: string }[]} */
    const differs = [];
    /** @type {string[]} */
    const unsteady = [];
    /** @type {string[]} */
    const held = [];
    let handlers = 0;
    /** @type {string | null} */
    let after = null;
    for (let done = false; !done;)
    {
        const run = fork(fileURLToPath(import.meta.url),
            ['--child', JSON.stringify({ ...asked, after })], { stdio: ['ignore', 'ignore',
                'inherit', 'ipc'] });
        await new Promise(settle=>{
            /** @type {ReturnType<typeof setTimeout>} */
            let timer;
            const wait = (/** @type {number} */ ms)=>{
                clearTimeout(timer);
                timer = setTimeout(()=>{
                    held.push(String(after));
                    run.kill('SIGKILL');
                }, ms);
            };
            wait(PATIENCE_MS * 8);
            run.on('message', (/** @type {any} */ message)=>{
                if (message.key)
                {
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
                    held.push(String(after));
                }
                settle(undefined);
            });
        });
    }
    differs.forEach(one=>console.log(`${one.differs}: ${one.detail}`));
    console.log(`diff-handlers: ${handlers} handlers at ${asked.bits} bits, ${asked.calls} calls`
        + ` each: ${differs.length} differ, ${unsteady.length} not steady (${
            unsteady.join(', ')}), ${held.length} did not come back (${held.join(', ')})`);
    process.exitCode = differs.length > 0 ? 1 : 0;
}

if (isMain(import.meta.url))
{
    await (process.argv[2] === '--child' ? child() : main());
}
