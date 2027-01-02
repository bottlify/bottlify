/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Fails when a handler cuts back to a dword an address its signature has the bridge hand it
 * whole, or when a spec names beside its signature a place the signature does not have.
 *
 * Every handler is written in the 32-bit stdcall layout, and what an x86-64 caller passes is
 * made into it by the spec's signature (`sig`, or the one `signed(sig, spec)` gives it): a
 * quadword, a float, a structure by value, an address past 4 GiB. So each handler written in
 * the layers is read with its own signature (`signedHandlers`): `p >>> 0` on an address of it
 * is a cut (`addressCuts`) unless it only asks whether the pointer is null, and `quadwords`,
 * `floats`, `structs` or `addresses` written by hand must be the signature's (`handFields`).
 *
 * What it cannot read it counts as not measured: a handler with no signature beside it, or with
 * one put together as the module runs. What a handler hands a helper of its own is not followed;
 * `check-wide-addresses.mjs` calls them. A run that reads no signature at all, or none with an
 * address, is red: for a while every signature had moved out of the comments this read, and it
 * passed on nothing.
 *
 * Nor is a routine of the program's called at its low dword (`routineCuts`), wherever the
 * call is made: a helper's, or a handler's own.
 *
 * Nor is memory reached, or a place in it answered, by an address's low dword (`reachCuts`):
 * StrChr answered the low half of where a 64-bit image's own string has the character. The C++
 * library's files (`REACH_LATER`) are left out until they are written for both widths.
 *
 * And a method of the program's called with an integer of eight bytes or a POINT by value (by
 * the headers, com-interfaces.fixture.json) has it as the width passes it: spread out of
 * `quadword` or `pair`, never two dwords in the list (`wideCalls`). A 64-bit stream was sought
 * by its origin so. A slot given as a bare number names no method and is counted, not measured.
 *
 *     node tools/checks/check-wide-arguments.mjs [src]
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { isMain } from '../lib/common.mjs';
import { bare, handlersOf, sourceOf } from './handler-parameters.mjs';
import {
    ADDRESS_HANDLES, declarationOf, namesOf, partsOf, pointersOf, resultOf,
} from '../../modules/core/src/system/signature.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

/** The interfaces' headers, each method's parameters a letter: `q` an integer of eight bytes by
 * value, `s2` a structure of them. */
const INTERFACES = new URL('../../modules/core/src/layers/win32/common/com-interfaces.fixture.json',
    import.meta.url);
/** Methods of interfaces with no header here, named as a wide one is, by file and slot. */
const NARROW = new Set(['modules/core/src/layers/win32/d3dx10/pump.js Process']);
/** Visual C++ 6's library, whose objects are still laid out at 32 bits alone. */
const REACH_LATER = /msvcrt[\\/]msvcp60/;
/** A name in no case and with no underscores: `DRAG_ENTER` and `DragEnter` are one. */
const plain = (/** @type {string} */ name)=>name.replace(/_/g, '').toLowerCase();

/**
 * The methods passed eight bytes by value, as a slot's name ends: by the method alone where every
 * interface with one passes it so, else with its interface's name before it (`DROPTARGET_DROP`).
 *
 * @returns {string[]}
 */
export function wideMethods(){
    /** @type {Map<string, boolean>} */
    const methods = new Map();
    /** @type {string[]} */
    const named = [];
    /** @type {{ name: string, methods: string[] }[]} */
    const interfaces = Object.values(JSON.parse(readFileSync(INTERFACES, 'utf8')));
    for (const { name: owner, methods: lists } of interfaces)
    {
        for (const [, name, params] of lists.join(' ').matchAll(/(\w+):(\w*)/g))
        {
            const wide = /q|s2(?!\d)/.test(params);
            methods.set(plain(name), wide && (methods.get(plain(name)) ?? true));
            if (wide)
            {
                named.push(plain(owner.replace(/^I/, '') + name));
            }
        }
    }
    return [...[...methods].filter(([, wide])=>wide).map(([name])=>name), ...named];
}

/**
 * Where a source calls one of `methods` by its slot's name with a list that spreads nothing, and
 * how many methods it calls by a bare number.
 *
 * @param {string} text @param {string[]} methods
 * @returns {{ wrong: { line: number, name: string }[], unnamed: number }}
 */
export function wideCalls(text, methods){
    /** @type {{ line: number, name: string }[]} */
    const wrong = [];
    let unnamed = 0;
    for (const match of text.matchAll(/,\s*([\w.]+),\s*\[([^\]]*)\]/g))
    {
        const name = /** @type {string} */ (match[1].split('.').at(-1));
        if (/^\d+$/.test(name))
        {
            unnamed += Number(name) > 2 ? 1 : 0;
        }
        else if (!/\.\.\./.test(match[2])
            && !text.startsWith('.flatMap(quad)', match.index + match[0].length)
            && methods.some(method=>plain(name).endsWith(method)))
        {
            wrong.push({ line: text.slice(0, match.index).split('\n').length, name });
        }
    }
    return { wrong, unnamed };
}

/** A spec that has its `sig` (an object that begins with it, or `signed(...)`). */
const SIGNED_SPEC = /^\s*[\w$'"#]+\s*:\s*(?:signed\w*\(|\{\s*sig\s*:)/;

/**
 * The bracketed text that opens at `at`, its inner brackets - a JSDoc cast's
 * braces among them - kept whole.
 *
 * @param {string} text @param {number} at
 * @returns {string | null}
 */
function balanced(text, at){
    let depth = 0;
    for (let i = at; i < text.length; i++)
    {
        if (text[i] === '[' || text[i] === '{')
        {
            depth++;
        }
        else if ((text[i] === ']' || text[i] === '}') && --depth === 0)
        {
            return text.slice(at, i + 1);
        }
    }
    return null;
}

/** The text an expression is, pieces added included; null for one made as the module runs.
 * @param {ts.Node} node @returns {string | null} */
const writtenText = node=>{
    const value = bare(node);
    if (ts.isStringLiteralLike(value))
    {
        return value.text;
    }
    if (!ts.isBinaryExpression(value) || value.operatorToken.kind !== ts.SyntaxKind.PlusToken)
    {
        return null;
    }
    const [left, right] = [writtenText(value.left), writtenText(value.right)];
    return left === null || right === null ? null : left + right;
};

/**
 * Every handler a source writes, with the signature its spec has: null where it has none beside
 * it, or one that is not written out.
 *
 * @param {ts.SourceFile} source
 * @returns {(import('./handler-parameters.mjs').Handler & { sig: string | null })[]}
 */
export const signedHandlers = source=>handlersOf(source).map(one=>{
    const own = one.spec.properties.find(each=>each.name?.getText(source) === 'sig');
    const around = one.spec.parent;
    const given = own && ts.isPropertyAssignment(own) ? own.initializer
        : ts.isCallExpression(around) && /^signed/.test(around.expression.getText(source))
            ? around.arguments[0] : undefined;
    return { ...one, sig: given ? writtenText(given) : null };
});

/** Whether a cut only asks if the pointer is null: `(p >>> 0) === 0`, `!(p >>> 0)`, a test of
 * an `if` or a `?`. @param {ts.Node} node @returns {boolean} */
const asksNull = node=>{
    const around = node.parent;
    if (ts.isParenthesizedExpression(around))
    {
        return asksNull(around);
    }
    if (ts.isBinaryExpression(around))
    {
        const sign = around.operatorToken.getText();
        return around.left === node && (sign === '&&' || sign === '||'
            || (/^[!=]==?$/.test(sign) && around.right.getText() === '0'));
    }
    return ts.isPrefixUnaryExpression(around) || ts.isIfStatement(around)
        || (ts.isConditionalExpression(around) && around.condition === node);
};

/** @param {ts.ObjectLiteralExpression} spec */
const isThiscall = spec=>spec.properties.some(each=>ts.isPropertyAssignment(each)
    && each.name.getText() === 'convention' && /thiscall/.test(each.initializer.getText()));

/**
 * Where a handler makes a dword of an address its signature hands it whole.
 *
 * @param {ReturnType<typeof signedHandlers>[number]} one
 * @returns {ts.Node[]}
 */
export function addressCuts({ sig, sites, spec }){
    // A C++ method's `this` is a dword of its handler's own, before the signature's.
    const first = isThiscall(spec) ? 1 : 0;
    const places = new Set(sig === null ? []
        : pointersOf(partsOf(sig).params, { addresses: true }).map(place=>place + first));
    return sites.filter(({ patch, place, node })=>(patch === '>>> 0' || patch === '| 0')
        && places.has(place) && !asksNull(node)).map(({ node })=>node);
}

/**
 * The places a spec names by hand beside its signature that are not the signature's.
 *
 * @param {ReturnType<typeof signedHandlers>[number]} one @param {ts.SourceFile} source
 * @returns {string[]}
 */
export function handFields({ sig, spec, key }, source){
    if (sig === null)
    {
        return [];
    }
    const shape = /** @type {Record<string, any>} */ (declarationOf(sig,
        { method: key === 'invoke', thiscall: isThiscall(spec) }));
    return spec.properties.flatMap(each=>{
        const name = each.name?.getText(source) ?? '';
        if (!['quadwords', 'floats', 'structs', 'addresses'].includes(name)
            || !ts.isPropertyAssignment(each))
        {
            return [];
        }
        const written = each.initializer.getText(source);
        const plainly = (/** @type {string} */ text)=>text.replace(/[\s"']/g, '');
        const has = JSON.stringify(shape[name] ?? (written.startsWith('[') ? [] : {}));
        return plainly(written) === plainly(has) ? []
            : [`${name} ${written} where the signature has ${has}`];
    });
}

/**
 * What is wrong with a spec's `returns` for its result: an address must be
 * declared `'pointer'`, a value must not, a pointer-sized integer may be either.
 *
 * @param {string} written  The return type as the comment writes it.
 * @param {string} name @param {string | undefined} declared
 * @returns {{ pointer: boolean, problem: string | null, result: string }}
 */
function resultProblem(written, name, declared){
    const kind = ADDRESS_HANDLES.has(name) ? 'address' : resultOf(written);
    const pointer = kind === 'address' || (kind === 'either' && declared === 'pointer');
    const problem = kind === 'address' && declared !== 'pointer'
        ? `returns ${written.trim()}, an address, without returns: 'pointer'`
        : kind === 'value' && declared !== undefined
            ? `returns: '${declared}' over ${written.trim()}, which is no address` : null;
    return { pointer, problem, result: written.trim() };
}

/**
 * Each signature of `text` over a spec, with whether its result is an address
 * and whether the spec says so (`returns: 'pointer'`): one that returns an
 * address and does not say so is widened by its sign in a 64-bit process -- a
 * VirtualAlloc above 2 GiB answered 0xFFFFFFFF_9xxxxxxx -- and one that says
 * so and returns no address would make INVALID_HANDLE_VALUE 0x00000000_FFFFFFFF.
 * A spec a helper makes says so where it is made: `Name: { ...make(...),
 * returns: 'pointer' }`, or the helper's call passes it (`...both(name, n,
 * body, { returns: 'pointer' })`).
 *
 * With `exported`, every signature comment counts - over a key whose body is
 * made elsewhere (`GetFileAttributesA: getFileAttributes.ansi,`), over the
 * helper that makes it (`const openKeyExWith = ...`) - not only one over an
 * object a host function is made of: what the signature says of the function
 * it names.
 *
 * @param {string} text
 * @param {{ exported?: boolean }} [options]
 * @returns {{ name: string, key?: string, line: number, pointer: boolean,
 *     problem: string | null, params?: string | null, result: string }[]}
 */
export function checkReturns(text, { exported = false } = {}){
    const found = [];
    const comment = /\/\*\*\s*(?:\r?\n\s*\*)?\s*((?:[A-Za-z_]\w*\s*\**\s+)+?\**)\s*(\w+(?:\/\w+)*)\s*\(/g;
    // A signature on a later line of its comment, after the prose that says why:
    // taken only where the spec under the comment has its name.
    const block = /\/\*\*((?:(?!\*\/)[^])*)\*\/\s*['"]?([\w$]+)['"]?\s*:/g;
    const sigLine = /^\s*\*\s*((?:[A-Za-z_]\w*\s*\**\s+)+?\**)\s*(\w+(?:\/\w+)*)\s*\(/;
    /** @type {Map<number | undefined, RegExpMatchArray>} */
    const blocks = new Map([...text.matchAll(block)].map(b=>[b.index, b]));
    /** @param {RegExpMatchArray} b */
    const signed = b=>{
        for (const one of b[1].split('\n').slice(1))
        {
            const sig = sigLine.exec(one);
            if (sig && namesOf(sig[2]).includes(b[2]))
            {
                return Object.assign([sig[0], sig[1], sig[2]], { index: b.index, later: true });
            }
        }
        return null;
    };
    /** @type {RegExpMatchArray[]} */
    const matches = [];
    const starts = new Set();
    for (const m of text.matchAll(comment))
    {
        starts.add(m.index);
        const b = blocks.get(m.index);
        // The first line read as a signature where it is prose: the spec's own
        // name on a later line wins.
        matches.push((b && !namesOf(m[2]).includes(b[2]) && signed(b)) || m);
    }
    for (const [index, b] of blocks)
    {
        const sig = starts.has(index) ? null : signed(b);
        if (sig)
        {
            matches.push(sig);
        }
    }
    for (const match of matches)
    {
        const end = text.indexOf('*/', (match.index ?? 0) + 3);
        if (end < 0 || (!('later' in match) && end < (match.index ?? 0) + match[0].length))
        {
            continue;
        }
        const next = text.indexOf('/**', end);
        const spec = text.slice(end + 2, next < 0 ? text.length : next);
        // A spec that has its `sig` is declared by it, whatever the comment says.
        if (SIGNED_SPEC.test(spec))
        {
            continue;
        }
        const helper = /^\s*(?:\w+\s*:|\.\.\.)\s*(?!async\b|function\b)(\w+)\(/.exec(spec)?.[1];
        // A spec named by a constant of the file (`malloc: allocator,`) is
        // that constant's object.
        const named = /^\s*\w+\s*:\s*([A-Za-z_]\w*)\s*,/.exec(spec)?.[1];
        const defined = named
            ? new RegExp(String.raw`const\s+${named}\s*=\s*(?=\{)`).exec(text) : null;
        // The spec itself, not what follows it up to the next comment: a spec
        // without a comment of its own sits after this one.
        const brace = /^\s*(?:'[^'\n]+'|"[^"\n]+"|[\w$.]+)\s*:\s*(?=\{)/.exec(spec);
        const object = defined ? balanced(text, defined.index + defined[0].length) ?? ''
            : brace ? (balanced(spec, brace[0].length) ?? spec) : spec;
        // Only a spec right under its comment: an object with what a host
        // function is made of, or the line a helper makes one with.
        const made = /^\s*(?:(?:'[^'\n]+'|"[^"\n]+"|[\w$.]+)\s*:\s*)?\{(?:\s*\.\.\.\w+\(|[^]*?\b(argBytes|invoke|handler)\s*:)/;
        if (!made.test(object) && !helper && !exported)
        {
            continue;
        }
        const own = /\breturns\s*:\s*['"](\w+)['"]/.exec(object)?.[1];
        const line = text.slice(0, match.index).split('\n').length;
        // The key the spec is exported by, where it is not the C name (`'#71'`
        // for Alloc, a C++ name, `CreateFileA` under `CreateFile`'s comment):
        // the gate meets a handler by its key.
        const keyed = /^\s*(?:['"]([^'"\n]+)['"]|([A-Za-z_$][\w$]*))\s*:/.exec(spec);
        const key = keyed?.[1] ?? keyed?.[2];
        const own0 = text.slice(match.index ?? 0, end);
        const nextSigned = text.slice(end).search(/\/\*\*\s*(?:\r?\n\s*\*)?\s*[A-Za-z_]\w*[\s*]+\w+(?:\/\w+)*\s*\(/);
        const reach = text.slice(end, nextSigned < 0 ? text.length : end + nextSigned);
        /**
         * A function the comment names whose spec is not the one right under
         * it, read in its own object, found by its name before the next
         * signature comment. With `exported`, a spec a helper makes counts
         * (`UpdateResourceA: update(false),`), and so does one further on
         * that has no comment of its own (`GetDllDirectoryA` after
         * SetDefaultDllDirectories's): the comment that names it is its only one.
         *
         * @param {string[]} sig  the signature's return type and name in 1 and 2
         * @param {string} name
         */
        const after = (sig, name)=>{
            const keyAt = new RegExp(String.raw`\n\s*['"]?${name}['"]?\s*:\s*`, 'g');
            const rest = text.slice(end);
            const at = [...reach.matchAll(keyAt)][0] ?? (exported
                ? [...rest.matchAll(keyAt)].find(one=>!/\*\/\s*$/.test(rest.slice(0, one.index)))
                : undefined);
            const start = at ? (at.index ?? 0) + at[0].length : -1;
            const body = rest[start] === '{' ? balanced(rest, start) ?? '' : '';
            if (!at || (!exported && !/\b(argBytes|invoke|handler)\s*:/.test(body)))
            {
                return;
            }
            const params = paramsAfter(text,
                Object.assign([own0, sig[1], sig[2]], { index: match.index }));
            // `BOOL ModifyMenuW(...)` under ModifyMenuA's: the same, not said again.
            if (exported && params === '...')
            {
                return;
            }
            const declared = /\breturns\s*:\s*['"](\w+)['"]/.exec(body)?.[1];
            found.push({ name, line: line0(text, match.index) + 1, params,
                ...resultProblem(sig[1], name, declared) });
        };
        // A comment written for several functions (`EnumSystemLocalesA/W`) is
        // each one's: the spec under it is the one its key names, or the first.
        const forms = namesOf(match[2]);
        const under = key !== undefined && forms.includes(key) ? key : forms[0];
        for (const name of forms)
        {
            if (name !== under)
            {
                after(match, name);
                continue;
            }
            found.push({ name, key: key !== name ? key : undefined, line,
                ...resultProblem(match[1], name, own), params: paramsAfter(text, match) });
        }
        // The comment's other signatures, one per spec written after it
        // (`GetSidSubAuthority` under GetSidIdentifierAuthority's).
        for (const one of own0.split('\n').slice(1))
        {
            const sig = sigLine.exec(one);
            if (sig && sig[2] !== match[2])
            {
                for (const name of namesOf(sig[2]))
                {
                    after(sig, name);
                }
            }
        }
    }
    if (exported)
    {
        found.push(...helperSignatures(text, found, sigLine));
    }
    return found;
}

/**
 * The signatures a helper's comment gives on a later line, after the prose
 * (`whenFormat`'s `int GetDateFormatA/W(...)`, `calendarInfo`'s
 * `BOOL EnumCalendarInfo(...)`): each the signature of the specs of the file
 * the helper makes under that name, at either width (`GetDateFormatA:
 * whenFormat(false, true)`), where no comment of their own said one.
 *
 * @param {string} text @param {{ name: string }[]} found  what was read already
 * @param {RegExp} sigLine
 */
function helperSignatures(text, found, sigLine){
    const named = new Set(found.map(one=>one.name));
    const out = [];
    for (const h of text.matchAll(/\/\*\*((?:(?!\*\/)[^])*)\*\/\s*(?:export\s+)?(?:const|function)\s+(\w+)/g))
    {
        for (const one of h[1].split('\n').slice(1))
        {
            const sig = sigLine.exec(one);
            if (!sig)
            {
                continue;
            }
            for (const name of namesOf(sig[2]))
            {
                const made = new RegExp(
                    String.raw`\n\s*['"]?(${name}[AW]?)['"]?\s*:\s*${h[2]}\(`, 'g');
                for (const [, key] of text.matchAll(made))
                {
                    if (named.has(key))
                    {
                        continue;
                    }
                    named.add(key);
                    out.push({ name: key, line: line0(text, h.index) + 1,
                        params: paramsAfter(text, Object.assign([h[0], sig[1], sig[2]],
                            { index: h.index })),
                        ...resultProblem(sig[1], key, undefined) });
                }
            }
        }
    }
    return out;
}

/**
 * Where a routine of the program's is called at its low dword (`call(proc >>> 0, ...)`,
 * `callGuest({ entry: proc >>> 0 })`): one in an image kept past 4 GiB lies elsewhere, and
 * the program ran zeros there. It is passed on as it came: the bridge makes it whole, once.
 *
 * @param {string} text  a source file's
 * @returns {{ line: number, call: string }[]}
 */
export function routineCuts(text){
    const cut = /\b(?:call|callGuest)\(\s*(?:\{[^}]*?\bentry:\s*)?[\w$.[\]]+\s*(?:>>>|\|)\s*0\b/g;
    return [...text.matchAll(cut)].map(one=>({
        line: text.slice(0, one.index).split('\n').length, call: one[0].replace(/\s+/g, ' ') }));
}

/**
 * Each place of a source that reaches memory at an address's low dword, answers a place past one
 * from it, or keeps only the low dword of an address another handler answered.
 *
 * @param {string} text
 * @returns {{ line: number, cut: string }[]}
 */
export function reachCuts(text){
    const shapes = [
        // guest.u32(at >>> 0), text.write(out >>> 0, ...), writeDwordIf(size >>> 0, ...)
        /\b(?:guest\.\w+|(?:text|width)\.(?:read|write)\w*|write\w*If|statusBlock)\(\(?[\w.]+ >>> 0[,)]/g,
        // (pointer >>> 0) + at * width.unit
        /\([\w.]+ >>> 0\) \+ [^;\n]*\bunit\b/g,
        /\b(?:GetModuleHandle[AW]|GetProcAddress|LoadLibrary[AW]|GetEnvironmentStringsW|(?:Heap|Local|Global)Alloc|MapViewOfFile|malloc|SafeArrayCreateVector|SysAllocString\w*)\??\.?\s*\.?handler\(\[[^\][;{}]*\]\)+ >>> 0/g,
    ];
    return shapes.flatMap(shape=>[...text.matchAll(shape)].map(found=>({
        line: line0(text, found.index) + 1, cut: found[0].replace(/\s+/g, ' ') })));
}

/**
 * Where a handler, by its own source (`spec.handler.toString()`, or the text
 * after `handler:`), cuts one of the dwords `named` back to a dword: each read
 * by its parameter's name where it destructures its arguments
 * (`([type, proc])=>`), as `args[n]` where it takes them whole. A cut that only
 * asks whether the argument is null - `(name >>> 0) === 0`, `!== 0`,
 * `!(name >>> 0)`, `if (name >>> 0)`, `(name >>> 0) ? ...` - keeps the answer
 * and is let be. What the handler hands a helper of its own is not read here.
 *
 * @param {string} source @param {readonly number[]} named
 * @returns {string[]}  each cut as written
 */
export function cutsIn(source, named){
    const text = source.replace(/\/\*[\s\S]*?\*\//g,
        ' ').replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1 ');
    const head = text.trimStart().replace(/^async\b\s*/, '').replace(/^function\b\s*\w*\s*/, '')
        .replace(/^\w+\s*(?=\()/, '');
    const listed = /^\(\s*\[([^\]]*)\]/.exec(head);
    const whole = listed ? null
        : /^\(?\s*(?:\.\.\.)?(\w+)\s*(?:=\s*\[\s*\])?\s*\)?\s*(?:=>|\{)/.exec(head);
    /** @type {string[]} */
    const names = [];
    for (const word of named)
    {
        const name = listed?.[1].split(',')[word]?.trim().replace(/\s*=[\s\S]*$/, '');
        if (name && /^[\w$]+$/.test(name))
        {
            names.push(name.replace(/[$]/g, '\\$&'));
        }
        if (whole)
        {
            names.push(`${whole[1]}\\[${word}\\]`);
            // Named in the body: `const [callback] = args`.
            const inside = new RegExp(String.raw`\bconst \[([^\]]*)\] = ${whole[1]};`, 'g');
            for (const [, list] of text.matchAll(inside))
            {
                const one = list.split(',')[word]?.trim().replace(/\s*=[\s\S]*$/, '');
                if (one && /^[\w$]+$/.test(one))
                {
                    names.push(one.replace(/[$]/g, '\\$&'));
                }
            }
        }
    }
    /** @type {string[]} */
    const cuts = [];
    for (const name of names)
    {
        const cut = new RegExp(String.raw`(?<![\w.$])${name}\s*(?:>>>|\|)\s*0\b`, 'g');
        for (const one of text.matchAll(cut))
        {
            const before = text.slice(0, one.index).trimEnd();
            const after = text.slice((one.index ?? 0) + one[0].length).trimStart();
            const asked = /^[!=]==?\s*0\b/.test(after)
                || (before.endsWith('(') && (/^\)\s*(?:[!=]==?\s*0\b|\?|&&|\|\|)/.test(after)
                    || (/^\)/.test(after) && /(?:\bif\s*|!\s*)\($/.test(before))));
            if (!asked)
            {
                cuts.push(one[0].replace(/\s+/g, ' '));
            }
        }
    }
    // Every argument at once: `args.map(value=>value >>> 0)` hands the body the
    // low dword of each, the addresses among them too.
    const items = listed?.[1].split(',').map(each=>each.trim()) ?? [];
    const rest = items.findIndex(each=>each.startsWith('...'));
    const spread = whole?.[1] ?? (rest < 0 ? undefined : items[rest].slice(3));
    if (spread && named.some(word=>word >= Math.max(rest, 0)))
    {
        const all = new RegExp(String.raw`(?<![\w.$])${spread}\s*\.map\(\s*\(?(\w+)\)?\s*=>\s*\1`
            + String.raw`\s*(?:>>>|\|)\s*0\s*\)`, 'g');
        for (const one of text.matchAll(all))
        {
            cuts.push(one[0].replace(/\s+/g, ' '));
        }
    }
    return cuts;
}

/** @param {string} text @param {number | undefined} at */
const line0 =(text, at)=>text.slice(0, at).split('\n').length - 1;

/**
 * A signature's parameter list, as its comment writes it - across lines, the
 * comment's leading stars taken out - or null where it does not close.
 *
 * @param {string} text @param {RegExpMatchArray} match  the signature's name in match[2]
 * @returns {string | null}
 */
function paramsAfter(text, match){
    const end = text.indexOf('*/', (match.index ?? 0) + 3);
    const head = new RegExp(String.raw`\b${match[2]}\s*\(`).exec(text.slice(match.index, end));
    if (!head)
    {
        return null;
    }
    const open = (match.index ?? 0) + head.index + head[0].length;
    let depth = 1;
    for (let i = open; i < end; i++)
    {
        depth += text[i] === '(' ? 1 : text[i] === ')' ? -1 : 0;
        if (depth === 0)
        {
            return text.slice(open, i).replace(/\n\s*\*/g, ' ').replace(/\s+/g, ' ').trim();
        }
    }
    return null;
}

/** @param {string} dir @returns {string[]} */
function sources(dir){
    /** @type {string[]} */
    const out = [];
    for (const name of readdirSync(dir))
    {
        const path = join(dir, name);
        if (statSync(path).isDirectory())
        {
            out.push(...sources(path));
        }
        else if (name.endsWith('.js') && !/\.(i?test|fixture|x86|x64)\.js$/.test(name))
        {
            out.push(path);
        }
    }
    return out;
}

if (isMain(import.meta.url))
{
    const args = process.argv.slice(2);
    const src = resolve(args.find(arg=>!arg.startsWith('--'))
        ?? join(ROOT, 'modules', 'core', 'src', 'layers'));
    /** @type {string[]} */
    const failures = [];
    const counts = { signatures: 0, addresses: 0, unread: 0 };
    for (const file of sources(src))
    {
        const where = relative(ROOT, file).replace(/\\/g, '/');
        const text = readFileSync(file, 'utf8');
        const source = sourceOf(file, text);
        /** @param {ts.Node} node */
        const lineOf = node=>line0(text, node.getStart(source)) + 1;
        for (const one of signedHandlers(source))
        {
            if (one.sig === null)
            {
                counts.unread++;
                continue;
            }
            const { name, params } = partsOf(one.sig);
            counts.signatures++;
            counts.addresses += pointersOf(params, { addresses: true }).length > 0 ? 1 : 0;
            failures.push(
                ...addressCuts(one).map(node=>`${where}:${lineOf(node)} ${name}: ${
                    node.getText(source)} cuts an address it is handed whole`),
                ...handFields(one, source).map(problem=>
                    `${where}:${lineOf(one.spec)} ${name}: ${problem}`));
        }
        failures.push(...routineCuts(text).map(({ line, call })=>
            `${where}:${line} ${call}: a routine called at its low dword`));
    }
    if (counts.signatures === 0 || counts.addresses === 0)
    {
        failures.push(`${counts.signatures} signatures read, ${counts.addresses} with an address:`
            + ' nothing was checked');
    }
    const wide = wideMethods();
    let unnamed = 0;
    for (const file of sources(src))
    {
        if (!REACH_LATER.test(file))
        {
            failures.push(...reachCuts(readFileSync(file, 'utf8')).map(({ line, cut })=>
                `${relative(ROOT, file)}:${line} ${cut}: an address is used whole`));
        }
        const calls = wideCalls(readFileSync(file, 'utf8'), wide);
        unnamed += calls.unnamed;
        const where = relative(ROOT, file).replace(/\\/g, '/');
        failures.push(...calls.wrong.filter(({ name })=>!NARROW.has(`${where} ${name}`))
            .map(({ line, name })=>`${where}:${line} ${name}:`
                + ' eight bytes by value go through pointerWidth\'s quadword or pair'));
    }
    if (wide.length === 0)
    {
        failures.push('no method with eight bytes by value read of the headers');
    }
    if (failures.length > 0)
    {
        console.error(`check-wide-arguments: ${failures.length} found:`);
        for (const line of failures)
        {
            console.error(`  ${line}`);
        }
        process.exit(1);
    }
    console.log(`check-wide-arguments: ${counts.signatures} handlers read with their signature, ${
        counts.addresses} of them handed an address and none cutting it; not measured ${
        counts.unread} with no signature written beside them; ${wide.length} methods take eight`
        + ` bytes by value, none called with two dwords, not measured ${unnamed} calls by a`
        + ' slot\'s number');
}
