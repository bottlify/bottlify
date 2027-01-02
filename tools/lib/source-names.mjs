/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Our functions by the name JavaScriptCore gives them in its dumps: `e#C0yvTU` in a minified
 * build says nothing, but the six characters are a hash of the function's own text. The same
 * build made with source maps inside has the same text, so each function there is hashed and its
 * place in our sources is read off the map.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { parse } from 'acorn';

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const MAP = '//# sourceMappingURL=data:application/json;base64,';

/** CodeBlockHash of WebKit: of the text, called or constructed. @param {string} text */
export function codeHash(text, constructed = false){
    let number = createHash('sha1').update(text).digest().readUInt32LE(0);
    number = number < 2 ? number + 0x2d5a93d0 : number;
    number = (number ^ (constructed ? 1 : 0)) >>> 0;
    let out = '';
    for (let at = 0; at < 6; at++)
    {
        out = LETTERS[number % 62] + out;
        number = Math.floor(number / 62);
    }
    return out;
}

/** The segments of a map's lines: [column, source, line, column there]. @param {string} mappings */
export function segmentsOf(mappings){
    let [source, line, column] = [0, 0, 0];
    return mappings.split(';').map(row=>{
        let from = 0;
        return row.split(',').filter(Boolean).flatMap(text=>{
            /** @type {number[]} */
            const values = [];
            let [value, shift] = [0, 0];
            for (const letter of text)
            {
                const digit = BASE64.indexOf(letter);
                value |= (digit & 31) << shift;
                shift += 5;
                if (!(digit & 32))
                {
                    values.push(value & 1 ? -(value >>> 1) : value >>> 1);
                    [value, shift] = [0, 0];
                }
            }
            from += values[0];
            if (values.length < 4)
            {
                return [];
            }
            source += values[1];
            line += values[2];
            column += values[3];
            return [[from, source, line, column]];
        });
    });
}

/**
 * The functions of a text, with the name each is known by where it stands.
 *
 * @param {string} text
 * @returns {{ start: number, end: number, name: string, code: string }[]}  `code`: what the
 *     engine hashes, from the parameters to the end
 */
export function functionsOf(text){
    /** @type {{ start: number, end: number, name: string, code: string }[]} */
    const found = [];
    /** @type {[any, string][]} */
    const left = [[parse(text, { ecmaVersion: 'latest', sourceType: 'module' }), '']];
    while (left.length > 0)
    {
        const [node, given] = /** @type {[any, string]} */ (left.pop());
        if (/Function/.test(node.type))
        {
            const from = node.type === 'ArrowFunctionExpression'
                ? node.start + (node.async ? /^async\s*/.exec(text.slice(node.start))?.[0].length ?? 0
                    : 0)
                : text.indexOf('(', node.id?.end ?? node.start);
            found.push({ start: node.start, end: node.end, name: node.id?.name ?? given,
                code: text.slice(from, node.end) });
        }
        for (const [key, value] of Object.entries(node))
        {
            const name = key === 'init' ? node.id?.name
                : key === 'value' ? node.key?.name ?? node.key?.value
                    : key === 'right' ? node.left?.property?.name ?? node.left?.name : undefined;
            for (const child of Array.isArray(value) ? value : [value])
            {
                if (child && typeof child.type === 'string')
                {
                    left.push([child, String(name ?? '')]);
                }
            }
        }
    }
    return found;
}

/**
 * A source's file. A build may write its output lower than the bundler was told, and the map's
 * paths are then from the folder above.
 *
 * @param {string} from @param {string} source
 */
function placeOfSource(from, source){
    const near = resolve(from, source);
    const above = resolve(from, '..', source);
    return existsSync(near) || !existsSync(above) ? near : above;
}

/**
 * @param {string} dist  a build with its source maps inside
 * @param {string} root  what the paths are told from
 * @returns {Map<string, string>}  by hash, `name file:line`; two places of one text by both
 */
export function sourceNames(dist, root){
    /** @type {Map<string, string>} */
    const names = new Map();
    /** By source file, its functions by their lines. @type {Map<string, any[]>} */
    const sources = new Map();
    const ofSource = (/** @type {string} */ path)=>{
        let known = sources.get(path);
        if (known === undefined)
        {
            const text = existsSync(path) ? readFileSync(path, 'utf8') : '';
            const starts = [0, ...[...text.matchAll(/\n/g)].map(({ index })=>index + 1)];
            known = functionsOf(text).map(one=>({ ...one, starts }));
            sources.set(path, known);
        }
        return known;
    };
    let mapped = 0;
    for (const file of readdirSync(dist, { recursive: true, encoding: 'utf8' }))
    {
        const whole = file.endsWith('.js') ? readFileSync(join(dist, file), 'utf8') : '';
        const cut = whole.lastIndexOf(MAP);
        if (cut < 0)
        {
            continue;
        }
        mapped++;
        const map = JSON.parse(Buffer.from(whole.slice(cut + MAP.length).trim(), 'base64')
            .toString('utf8'));
        const lines = segmentsOf(map.mappings);
        const text = whole.slice(0, cut);
        const starts = [0, ...[...text.matchAll(/\n/g)].map(({ index })=>index + 1)];
        for (const { start, name, code } of functionsOf(text))
        {
            const line = starts.findLastIndex(from=>from <= start);
            const segment = lines[line]?.findLast(([column])=>column <= start - starts[line]);
            if (!segment)
            {
                continue;
            }
            const path = placeOfSource(dirname(join(dist, file)), map.sources[segment[1]]);
            const known = ofSource(path);
            const at = (known[0]?.starts[segment[2]] ?? 0) + segment[3];
            const inner = known.filter(one=>one.start <= at + 1 && at < one.end).reduce(
                (best, one)=>(!best || one.end - one.start < best.end - best.start ? one : best),
                /** @type {any} */ (null));
            const told = `${inner?.name || name || '(no name)'} ${relative(root, path)}:${
                segment[2] + 1}`;
            for (const constructed of [false, true])
            {
                const hash = codeHash(code, constructed);
                const before = names.get(hash);
                names.set(hash, before && !before.includes(told) ? `${before} or ${told}` : told);
            }
        }
    }
    if (mapped === 0)
    {
        throw new Error(`${dist} holds no source maps: build it with BOTTLIFY_SOURCE_MAPS=1`);
    }
    return names;
}
