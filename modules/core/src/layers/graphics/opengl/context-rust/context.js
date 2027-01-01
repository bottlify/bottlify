/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** Cold placement and the host ABI. The numeric exports can also be imported directly by wasm. */

import { rustModule } from '../../../../system/rust-module.js';
import { GL_CONTEXT_32, GL_CONTEXT_64 } from './context.bytes.js';

/** @typedef {Record<string, (...args: number[]) => number>} Kernel */
/** @typedef {{ memory: WebAssembly.Memory, place: (bytes: number, options: { name: string }) =>
 *     number, give: (at: number) => void }} Run */

/** @type {Record<number, string>} */
const REASONS = {
    [-1]: 'invalid context', [-2]: 'invalid output or input span', [-3]: 'unsupported call',
};

/** @param {number} answer  negative for a host refusal, GL errors stay in the context */
export function checked(answer){
    if (answer < 0)
    {
        const reason = REASONS[answer] ?? `need ${-answer} input bytes`;
        throw new Error(`OpenGL context ${reason} (${answer})`);
    }
    return answer;
}

/** @param {number} value */
const count = value=>Number.isInteger(value) && value >= 0 && value <= 0x7fffffff;

/** Both signed and unsigned spellings of a word are valid. @param {number} value */
const isAddressWord = value=>Number.isInteger(value) && value >= -0x80000000 && value <= 0xffffffff;

/** @param {Run} run @param {number} bytes */
function place(run, bytes){
    const at = run.place(bytes, { name: 'gl' });
    if (!Number.isInteger(at) || at <= 0 || at % 4 !== 0 || at / 4 > 0xffffffff
        || at > run.memory.buffer.byteLength - bytes)
    {
        throw new RangeError('OpenGL context outside the word address space');
    }
    return at / 4;
}

/**
 * One instance per engine thread. Rust owns the live context numbers and their places.
 *
 * @param {Run} run
 * @param {(operation: number, status: number) => void} [report]  the run's loss reporter
 */
export function openGlContexts(run, report){
    const raw = /** @type {Kernel} */ (/** @type {unknown} */ (
        rustModule(run.memory, GL_CONTEXT_32, GL_CONTEXT_64)));
    const bytes = raw.contextBytes();
    const length = raw.directoryBytes();
    let root = place(run, length);
    checked(raw.start(root, length));
    // These samples distinguish hosts that round ordinary and large angles differently.
    checked(raw.probeRotation(root, Math.cos(55.43773247860372 * Math.PI / 180),
        Math.cos(-420.7405660673976 * Math.PI / 180),
        Math.sin(11311962.003819644 * Math.PI / 180)));
    const rotation = raw.rotationOperation();

    /** @param {number} operation @param {number} status */
    function refused(operation, status){
        report?.(operation, status);
        return checked(status);
    }

    // Reject malformed host arguments before wasm truncates them. No argument arrays
    // are made on a call. A retained function sees root zero once the owner has closed.
    /** @type {Kernel} */
    const kernel = {};
    for (const [name, entry] of Object.entries(raw))
    {
        if (/^gl(Get)?(Light|Material)[fi]v$/.test(name))
        {
            kernel[name] = (id, object, q, lo, hi, room)=>{
                if (!count(id) || !root)
                {
                    return -1;
                }
                return isAddressWord(lo) && isAddressWord(hi) && count(room)
                    ? entry(root, id, object, q, lo, hi, room) : -2;
            };
        }
        else if ((name.startsWith('glGet') && name !== 'glGetError')
            || /^gl(ClipPlane|(Fog|LightModel)[fi]v)$/.test(name))
        {
            kernel[name] = (id, q, lo, hi, room)=>{
                if (!count(id) || !root)
                {
                    return -1;
                }
                if (!isAddressWord(lo) || !isAddressWord(hi) || !count(room))
                {
                    return -2;
                }
                const answer = entry(root, id, q, lo, hi, room);
                return answer === -3 ? refused(q, answer) : answer;
            };
        }
        else if (/^gl(Load|Mult)(Transpose)?Matrix[fd]$/.test(name)
            || /^gl((Translate|Rotate|Scale)fv|Orthov|Frustumv)$/.test(name))
        {
            kernel[name] = (id, lo, hi, room)=>{
                if (!count(id) || !root)
                {
                    return -1;
                }
                if (!isAddressWord(lo) || !isAddressWord(hi) || !count(room))
                {
                    return -2;
                }
                const answer = entry(root, id, lo, hi, room);
                return answer === -3 ? refused(rotation, answer) : answer;
            };
        }
        else if (name.startsWith('glRotate'))
        {
            kernel[name] = (id, angle, x, y, z)=>{
                const status = count(id) && root ? entry(root, id, angle, x, y, z) : -1;
                return status === -3 ? refused(rotation, status) : status;
            };
        }
        else if (name.startsWith('gl'))
        {
            kernel[name] = (id, a, b, c, d, e, f)=>count(id) && root
                ? entry(root, id, a, b, c, d, e, f) : -1;
        }
    }
    kernel.matrixVersion = id=>count(id) && root ? raw.matrixVersion(root, id) : -1;
    kernel.attach = (id, width, height, double, depth)=>
        root && count(id) && count(width) && count(height) && count(double) && count(depth)
            ? raw.attach(root, id, width, height, double, depth) : -1;
    // cold: one context owner per engine thread, created at setup and kept until close().
    return {
        kernel,
        bytes,
        layout: raw.contextLayout(),
        /** @param {number} operation  a missing entry point's number */
        unsupported(operation){
            return refused(operation, raw.unsupported());
        },
        /**
         * @param {number} major @param {number} minor @param {number} profile
         * @param {number} flags @param {number} extensions  before filtering by profile
         * @param {number} compatibility  1 if GL_ARB_compatibility is among them, else 0
         */
        create(major, minor, profile, flags, extensions, compatibility){
            if (!root || !count(major) || !count(minor) || !count(profile) || !count(flags)
                || !count(extensions) || !count(compatibility))
            {
                return checked(-1);
            }
            const head = place(run, bytes);
            try
            {
                return checked(raw.init(root, head, bytes, major, minor, profile, flags,
                    extensions, compatibility));
            }
            catch (e){
                run.give(head * 4);
                throw e;
            }
        },
        /** @param {number} id  diagnostic placement, zero when gone */
        word(id){
            return root && count(id) ? raw.contextWord(root, id) >>> 0 : 0;
        },
        /** @param {number} id */
        give(id){
            if (root && count(id))
            {
                const head = raw.release(root, id) >>> 0;
                if (head)
                {
                    run.give(head * 4);
                }
            }
        },
        close(){
            if (root)
            {
                checked(raw.finish(root));
                const at = root * 4;
                root = 0;
                run.give(at);
            }
        },
    };
}
