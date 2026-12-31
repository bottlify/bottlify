/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** Offline test of the instruction stream against the unmodified D3D9 JS parser. */
import { deepStrictEqual } from 'node:assert';
import { makeReader } from '../../modules/core/src/layers/graphics/d3d9-core/bytecode-reader.mjs';
import { readFileSync } from 'node:fs';
import { parseShader, ShaderRoom, versionOf }
    from '../../modules/core/src/layers/graphics/d3d9/shader.js';

/** @param {any} op */
function register(op){
    return op ? (op.type << 27 | op.index << 16 | (op.relative ? 4096 : 0)
        | op.modifier << 8 | op.swizzle) >>> 0 : 0;
}

/** One reusable input and output window per comparison. No shader data goes to the report. */
export function createDecoderCheck(){
    const file = new URL('../../modules/core/src/layers/graphics/d3d9-core/bytecode-probe.wasm',
        import.meta.url);
    const wasm = /** @type {any} */ (new WebAssembly.Instance(new WebAssembly.Module(readFileSync(file))).exports);
    const input = new Uint32Array(wasm.memory.buffer, wasm.input(), wasm.limit());
    const rows = new Uint32Array(wasm.memory.buffer, wasm.output(), wasm.limit()*wasm.width());
    const room = new ShaderRoom();
    const bridgeRoom = new ShaderRoom();
    /** @type {any[]} */
    const info = [];
    const read = makeReader(wasm, versionOf, info);
    const expected = new Uint32Array(19);
    /** @param {any} words */
    const decode = words=>{
        if (words.length > input.length)
        {
            throw new RangeError('D3D9 bytecode probe capacity exceeded');
        }
        input.set(words);
        return wasm.decode(words.length);
    };
    /** @param {any} words @param {any} [observe] */
    const compare = (words, observe)=>{
        const count = decode(words);
        const shader = parseShader(words, room);
        if (count < 0 || shader.error || count !== shader.instructions.length)
        {
            throw new Error('D3D9 instruction count mismatch, Rust ' + count
                + ', JS ' + (shader.error || shader.instructions.length));
        }
        /** @param {number} k @param {any} op */
        const operand = (k, op)=>{
            expected[k] = register(op);
            expected[k+1] = register(op?.relative);
        };
        for (let i = 0; i < count; i++)
        {
            const op = shader.instructions[i];
            info[op.opcode] ??= { name: op.name };
            const at = i*wasm.width();
            expected.fill(0);
            expected[0] = op.opcode | (op.control << 16) | (op.predicated ? 1<<28 : 0)
                | (op.coissue ? 1<<30 : 0);
            expected[1] = op.sources.length | ((op.literals?.length ?? 0)<<8)
                | (op.dest ? 65536 : 0);
            operand(2, op.dest);
            operand(4, op.predicate);
            for (let j = 0; j < op.sources.length; j++)
            {
                operand(6+2*j, op.sources[j]);
            }
            if (op.literals)
            {
                expected.set(op.literals, 14);
            }
            const d = op.declaration;
            if (d)
            {
                expected[18] = 'samplerType' in d ? 0x80000000 | d.samplerType
                    : d.usage | d.usageIndex<<8;
            }
            for (let k = 0; k < expected.length; k++)
            {
                if (rows[at+k] !== expected[k])
                {
                    throw new Error('D3D9 mismatch at instruction ' + i + ', token '
                        + rows[at+19] + ', opcode ' + op.name + ', field ' + k);
                }
            }
            observe?.(op);
        }
        const result = read(words, bridgeRoom);
        deepStrictEqual(result.version, shader.version);
        deepStrictEqual(result.error, null);
        for (let i = 0; i < count; i++)
        {
            // The private scratch lists include stale references from previous shaders.
            /** @type {any} */
            const left = { ...result.instructions[i], lists: undefined };
            const right = { ...shader.instructions[i], lists: undefined };
            deepStrictEqual(left, right);
        }
        return count;
    };
    return { compare, decode };
}
