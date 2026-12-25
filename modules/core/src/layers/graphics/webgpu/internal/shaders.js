/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Shader modules, and asking the compiler what it thought of them.
 *
 * `getCompilationInfo()` never throws and is never consulted by accident, so a
 * module that was rejected -- or quietly degraded -- is invisible until the
 * frame comes out wrong. It is called after every build here, and what it said
 * is kept in a de-duplicating ring: the same warning from a shader rebuilt
 * hundreds of times is one row with a count, not hundreds of rows.
 *
 * An error-severity message fails the build. A module the compiler rejected
 * still exists as an object and still binds, and drawing with it produces a
 * wrong picture rather than a complaint -- far more expensive to chase than a
 * rejected promise at the point of the mistake.
 */

import { contentName } from '../../../../system/hash.js';

/**
 * The modules in the making at once. The GPU process parses each on its main thread, where every
 * write to a buffer waits its turn, while pipelines are built beside it: a level that asked for
 * hundreds of modules in one go held a program's writes until the last was parsed. Two, so that
 * one lies ready while the answer to the other is on its way.
 */
const AT_ONCE = 2;

/**
 * A module is held while something builds from it, and weakly after: alive, one costs
 * the GPU process 340 KB to 1.1 MB, and is made again in a tenth of a pipeline's time.
 * @param {Object} options
 * @param {import('../contract.js').GpuDeviceLike} options.device
 * @param {{ of: <T>(asked: Promise<T>, what: string) => Promise<T> }} [options.answers]
 * @param {number} [options.ringSize]
 * @param {() => number} [options.now]
 * @returns {any}
 */
export function createShaderCache(options){
    const ringSize = options.ringSize === undefined ? 64 : options.ringSize;
    /** @type {Map<string, any>} */
    const ring = new Map();
    let dropped = 0;
    let errors = 0;
    let warnings = 0;
    let builds = 0;
    let reused = 0;
    let making = 0;
    /** What lets each that waits for its turn begin, the first first. @type {(() => void)[]} */
    const waiting = [];
    let waitedMost = 0;
    /** Milliseconds from a module's creation until the compiler answered, summed. */
    let buildMs = 0;
    const now = options.now ?? (()=>performance.now());
    /** Each shader's module by its code's name: its build, then the module held weakly.
     * @type {Map<string, Promise<any> | WeakRef<any>>} */
    const built = new Map();
    const collected = new FinalizationRegistry((/** @type {string} */ name)=>{
        const held = built.get(name);
        if (held instanceof WeakRef && held.deref() === undefined)
        {
            built.delete(name);
        }
    });

    /** @param {any} message */
    const record = message=>{
        const key = `${message.label}|${message.type}|${message.lineNum}`
            + `|${message.linePos}|${message.message}`;
        const seen = ring.get(key);
        if (seen)
        {
            seen.count++;
            return;
        }
        if (ring.size >= ringSize)
        {
            const oldest = ring.keys().next().value;
            ring.delete(/** @type {string} */ (oldest));
            dropped++;
        }
        ring.set(key, { ...message, count: 1 });
    };

    return {
        /**
         * @param {{ label?: string, code?: string,
         *     text?: import('./shader-text.js').ShaderText }} request  the code, or a text
         *     let go of here, which is asked for where no module lives
         * @returns {Promise<any>}
         */
        build(request){
            const label = request.label === undefined ? 'shader' : request.label;
            // One module for one shader's code, however many pipelines or
            // shader objects take it: a draw state is a pipeline, and a
            // program may make one shader again.
            // By the code alone: the label names the first shader that had it.
            const { text } = request;
            const given = request.code ?? '';
            const held = built.get(text ? text.name : contentName(given));
            const found = held instanceof WeakRef ? held.deref() : held;
            if (found !== undefined)
            {
                reused++;
                text?.letGo();
                return Promise.resolve(found);
            }
            // Read now and not at its turn: another asking for the same text lets go of it
            // meanwhile, and a shader released by then cannot make it again.
            const code = text ? text.read() : given;
            text?.letGo();
            const name = text ? text.name : contentName(given);
            const building = inTurn(label, code);
            built.set(name, building);
            building.then(module=>{
                built.set(name, new WeakRef(module));
                collected.register(module, name);
            }, ()=>built.delete(name));
            return building;
        },

        /** @returns {any[]} oldest distinct message first. */
        messages(){
            return [...ring.values()];
        },

        stats(){
            return { builds, reused, buildMs: Math.round(buildMs), errors, warnings, dropped,
                distinct: ring.size, waitedMost };
        },
    };

    /**
     * @param {string} label @param {string} code
     * @returns {Promise<any>}
     */
    async function inTurn(label, code){
        if (making === AT_ONCE)
        {
            await new Promise(begin=>{
                waiting.push(()=>begin(undefined));
                waitedMost = Math.max(waitedMost, waiting.length);
            });
        }
        else
        {
            making++;
        }
        try
        {
            return await compile(label, code);
        }
        finally
        {
            // Its place goes to the next, or is free.
            const next = waiting.shift();
            if (next)
            {
                next();
            }
            else
            {
                making--;
            }
        }
    }

    /**
     * @param {string} label @param {string} code
     * @returns {Promise<any>}
     */
    async function compile(label, code){
        const request = { label, code };
        const began = now();
        const module = options.device.createShaderModule({ label, code: request.code });
        builds++;
        const asked = module.getCompilationInfo();
        const info = await (options.answers?.of(asked, `the messages of the shader ${label}`)
            ?? asked);
        buildMs += now() - began;
        const messages = (info && info.messages) || [];
        /** @type {string[]} */
        const fatal = [];
        for (const message of messages)
        {
            record({
                label,
                type: message.type,
                message: message.message,
                lineNum: message.lineNum,
                linePos: message.linePos,
            });
            if (message.type === 'error')
            {
                errors++;
                // The line it names, so that a report says what was refused.
                const line = request.code.split('\n')[message.lineNum - 1]?.trim() ?? '';
                fatal.push(`${message.lineNum}:${message.linePos} ${message.message}`
                    + (line ? ` in \`${line.slice(0, 160)}\`` : ''));
            }
            else if (message.type === 'warning')
            {
                warnings++;
            }
        }
        if (fatal.length > 0)
        {
            throw new Error(`Shader "${label}" was rejected: ${fatal.join('; ')}`);
        }
        return module;
    }
}
