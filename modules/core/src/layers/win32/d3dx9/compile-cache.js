/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The shader compiles D3DX has done, a program's own and an effect's alike, kept in the run's
 * cache (the `cache` layer's space handed in) and on its disk for the next run: asked for
 * again - every frame, as some do after a refusal; by another process; at the next start -
 * the earlier answer is given, once the files it included are found the same.
 *
 * A compile is named by a digest of what went into it, the compiler's own version among it
 * (`compiler-version.js`): an answer of another compiler is a miss. The body carries the whole
 * key too, so two compiles whose digests meet are told apart. The body:
 *
 *     u32 CRC-32 of the rest | u32 header bytes | header (UTF-8 JSON) | tokens | constant table
 *
 * the header holding the key, the files the compile asked for (null for one that was not
 * there), whether it compiled, its messages, and the bytes of the tokens and of the table
 * (null for none). A shader whose bytes went bad on the disk would be drawn with, so a body
 * whose sum is another is compiled again.
 */

import { COMPILER } from './compiler-version.js';
import { compileShader } from './hlsl-compile.js';
import { contentName, crc32 } from '../../../system/hash.js';
import { utf8 } from '../../../system/text.js';

/** @typedef {import('../../cache/module.js').CacheSpace} CacheSpace */

/** @typedef {{ name: string, system: boolean, parent: string, text: string | null }} Included */

/**
 * What a compile answered, as far as a program sees it.
 *
 * @typedef {{ ok: boolean, messages: string, tokens: Uint32Array | null,
 *     constantTable: Uint8Array | null }} KeptResult
 */

/**
 * A compile's name in the cache, by its key's text: the body's key is what
 * tells two keys that share a name apart.
 *
 * @param {string} text @returns {string}
 */
export const compileName = text=>contentName(text);

/**
 * A compile as the body the cache keeps.
 *
 * @param {string} key @param {Included[]} included @param {KeptResult} result
 * @returns {Uint8Array}
 */
function encodeCompile(key, included, result){
    const tokens = result.tokens
        ? new Uint8Array(result.tokens.buffer, result.tokens.byteOffset, result.tokens.byteLength)
        : null;
    const table = result.constantTable;
    const header = utf8.encode(JSON.stringify({ key, included, ok: result.ok,
        messages: result.messages, tokens: tokens?.length ?? null, table: table?.length ?? null }));
    const body = new Uint8Array(8 + header.length + (tokens?.length ?? 0) + (table?.length ?? 0));
    const view = new DataView(body.buffer);
    view.setUint32(4, header.length, true);
    body.set(header, 8);
    let at = 8 + header.length;
    if (tokens)
    {
        body.set(tokens, at);
        at += tokens.length;
    }
    if (table)
    {
        body.set(table, at);
    }
    view.setUint32(0, crc32(body.subarray(4)), true);
    return body;
}

/**
 * The compile a body holds, copied out of it, or null where it holds another
 * key's or is not one.
 *
 * @param {Uint8Array} body @param {string} key
 * @returns {{ included: Included[], result: KeptResult } | null}
 */
function decodeCompile(body, key){
    if (body.length < 8)
    {
        return null;
    }
    const view = new DataView(body.buffer, body.byteOffset, 8);
    const length = view.getUint32(4, true);
    if (8 + length > body.length || view.getUint32(0, true) !== crc32(body.subarray(4)))
    {
        return null;
    }
    // The body is the cache's shared memory, which TextDecoder will not read.
    const header = JSON.parse(utf8.decode(body.slice(8, 8 + length)));
    if (header.key !== key)
    {
        return null;
    }
    let at = 8 + length;
    const tokensBytes = header.tokens;
    const tableBytes = header.table;
    if (at + (tokensBytes ?? 0) + (tableBytes ?? 0) !== body.length)
    {
        return null;
    }
    const tokens = tokensBytes === null ? null
        : new Uint32Array(body.slice(at, at + tokensBytes).buffer);
    at += tokensBytes ?? 0;
    const constantTable = tableBytes === null ? null : body.slice(at, at + tableBytes);
    return { included: header.included,
        result: { ok: header.ok, messages: header.messages, tokens, constantTable } };
}

/** A number JSON has no word for, as one no value of the program's is. @param {string} _ @param {any} value */
const exactly = (_, value)=>(typeof value === 'number'
    && (!Number.isFinite(value) || Object.is(value, -0)) ? { number: String(value) } : value);

/**
 * What tells a compile from every other.
 *
 * @param {string} source @param {import('./hlsl-compile.js').CompileOptions} options
 * @returns {string}
 */
export const compileKey = (source, options)=>JSON.stringify([COMPILER, source,
    options.entry ?? 'main', options.profile, options.flags ?? 0, options.defines ?? [],
    options.include !== undefined, options.arguments ?? []], exactly);

/**
 * The run's compiles, kept for the next run too.
 *
 * @param {{ space: (name: string, options: { disk: 'kept' }) => CacheSpace }} cache
 */
export const compileSpace = cache=>cache.space('d3dx-compiles', { disk: 'kept' });

/** A read of a compile, one gone to the disk brought back for it. */
const WAIT = Object.freeze({ wait: true });

/**
 * @typedef {(source: string, options: import('./hlsl-compile.js').CompileOptions)
 *     => Promise<KeptResult & { included: Included[] }>} Compile
 *     `included`: the files the compile asked for, in their order
 */

/**
 * `compileShader` answered from `space` where it was done before.
 *
 * @param {CacheSpace} space
 * @returns {Compile}
 */
export const createCompile = space=>async(source, options)=>{
    const key = compileKey(source, options);
    const name = compileName(key);
    /** @type {Included[]} */
    const included = [];
    const { include } = options;
    /** @param {string} file @param {boolean} system @param {string} parent */
    const asked = async(file, system, parent)=>{
        const text = await /** @type {NonNullable<typeof include>} */ (include)(file, system,
            parent);
        included.push({ name: file, system, parent, text });
        return text;
    };
    const known = space.with(name, body=>decodeCompile(body, key), WAIT) ?? null;
    let same = known !== null;
    try
    {
        for (const file of known?.included ?? [])
        {
            same &&= await asked(file.name, file.system, file.parent) === file.text;
            if (!same)
            {
                break;
            }
        }
    }
    catch {
        // The compile asks for the file again, and says what is wrong with it.
        same = false;
    }
    if (known && same)
    {
        return { ...known.result, included };
    }
    included.length = 0;
    const { ok, messages, tokens, constantTable, brokeOff } = await compileShader(source,
        { ...options, include: include && asked });
    if (!brokeOff)
    {
        // Kept where the cache has room; one it has none for is done again when asked for again.
        space.put(name, encodeCompile(key, included, { ok, messages, tokens, constantTable }));
    }
    return { ok, messages, tokens, constantTable, included };
};
