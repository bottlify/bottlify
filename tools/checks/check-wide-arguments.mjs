/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Fails when a host function or COM method that takes an argument other than
 * a dword by value does not say so to the bridge, or that answers an address
 * does not say that (`returns: 'pointer'`, `checkReturns`).
 *
 * Every handler here is written in the 32-bit stdcall layout: an __int64, a
 * REFERENCE_TIME, a LARGE_INTEGER, a POINT or a double by value is two of its
 * dwords, a GUID or a VARIANT four, a float one. An x86-64 caller passes each
 * such argument in one slot -- a structure wider than eight bytes as a
 * pointer to a copy -- and a float or a double among the first four in an XMM
 * register; the bridge reads them back into the 32-bit layout only for the
 * arguments the spec declares (`quadwords`, `floats`, `structs`). Undeclared,
 * every argument after the first wide one comes early, and a float is read
 * from a general register that never held it: IAudioClient::Initialize took
 * its format pointer from the period's high half and answered E_POINTER to a
 * 64-bit game.
 *
 * What it reads: each `/** RET Name(params) *\/` signature a spec is written
 * under, its parameters classified by type, and the spec's text that follows
 * up to the next comment. A COM method (a spec with `invoke` or `name: '...'`)
 * counts the interface pointer as dword 0. A declaration written as a literal
 * (`quadwords: [3, 5]`, `floats: { 1: 'f32' }`, `structs: { 1: 4 }`) or as a
 * constant of the same file must name exactly the dwords the signature has; a
 * float past the fourth slot needs none (it is its stack slot's low dword).
 * One built some other way is taken on trust and listed with `--verbose`.
 *
 * What it cannot see: a function or method with no signature comment right
 * above its spec -- a spec made by a helper (`controlAs(...)`), a slot table of
 * `[name, dwords]` pairs (quartz, dmusic, the graphics seams), a signature
 * whose types are typedefs it does not know -- and whether a handler reads the
 * dwords it declared. KNOWN lists the signatures left as they are, with why.
 *
 * It also fails a handler that cuts back to a dword (`>>> 0`, `| 0`) an
 * address the bridge hands it whole: one its spec lists (`addresses`) or one
 * the signature table declares it (`checkTableCuts`, for a spec under its
 * comment, in every layer). KNOWN_CUTS lists those left, with why.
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
 *     node tools/checks/check-wide-arguments.mjs [src] [--verbose]
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from '../lib/common.mjs';
import {
    ADDRESS_HANDLES, layoutOf, namesOf, pointersOf, resultOf,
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

/**
 * Signatures left as they are, by `file :: name`, with why: the list only
 * shrinks -- one that is fixed fails until it is taken off.
 *
 * @type {Map<string, string>}
 */
export const KNOWN = new Map([
    ['modules/core/src/layers/win32/advapi32/eventlog.js :: TraceMessage',
        'variadic, argBytes 0: it reads no argument and answers ERROR_INVALID_HANDLE'],
    ...['_allmul', '_alldiv', '_allrem', '_aulldiv', '_aullrem'].map(name=>[
        `modules/core/src/layers/win32/ntdll/integer.js :: ${name}`,
        'the 32-bit compiler\'s helpers: a 64-bit ntdll exports none of them']),
]);

/**
 * Handlers left cutting an address the signature table hands them whole
 * (`checkTableCuts`), by `file :: name`, with why: the list only shrinks.
 *
 * @type {Map<string, string>}
 */
export const KNOWN_CUTS = new Map([]);


/**
 * A declaration's literal: itself when it is one, the file's constant of that
 * name when it is a name, null when it is built some other way.
 *
 * @param {string} text  The whole file.
 * @param {string} value  What follows `quadwords:`, `floats:` or `structs:`.
 * @returns {string | null}
 */
function literalOf(text, value){
    if (value.startsWith('[') || value.startsWith('{'))
    {
        return balanced(value, 0);
    }
    const name = /^(\w+)/.exec(value)?.[1];
    if (!name)
    {
        return null;
    }
    const defined = new RegExp(String.raw`const\s+${name}\s*=\s*(?:Object\.freeze\()?\s*(?=[[{])`)
        .exec(text);
    return defined ? balanced(text, defined.index + defined[0].length) : null;
}

/**
 * The bracketed text that opens at `at`, its inner brackets -- a JSDoc cast's
 * braces among them -- kept whole.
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

/** @param {string} literal @returns {Record<number, string>} by first dword */
const entriesOf = literal=>(literal.startsWith('[')
    ? Object.fromEntries([...literal.matchAll(/\d+/g)].map(match=>[Number(match[0]), 'q']))
    : Object.fromEntries([...literal.matchAll(/(\d+)\s*:(?:\s*(\d+)|[^,]*?['"](f32|f64)['"])/g)]
        .map(match=>[Number(match[1]), match[2] ?? match[3]])));

/**
 * Whether a declaration says what the signature has: every entry it must
 * name, and none the signature does not have.
 *
 * @param {string} text  The whole file.
 * @param {string | undefined} value  The declaration's text, if there is one.
 * @param {Record<number, string>} want  What it must name.
 * @param {Record<number, string>} all  What it may name.
 * @param {string} key
 * @returns {{ problem: string | null, trusted: boolean }}
 */
function compare(text, value, want, all, key){
    if (value === undefined)
    {
        return Object.keys(want).length === 0 ? { problem: null, trusted: false }
            : { problem: `${key} ${JSON.stringify(want)} not declared`, trusted: false };
    }
    const literal = literalOf(text, value.trim());
    if (literal === null)
    {
        return { problem: null, trusted: true };
    }
    const declared = entriesOf(literal);
    const missing = Object.entries(want)
        .some(([word, kind])=>String(declared[Number(word)]) !== kind);
    const wrong = Object.entries(declared).some(([word, kind])=>String(all[Number(word)]) !== kind);
    return missing || wrong
        ? { problem: `${key} ${literal.replace(/\s+/g, ' ')} where the signature has ${
            JSON.stringify(all)}`, trusted: false }
        : { problem: null, trusted: false };
}

/**
 * The floats a `returningDouble(fpu, bytes, compute, floats)` or
 * `returningSingle(...)` spec names: its call's fourth argument, when it has one.
 *
 * @param {string} spec
 * @returns {string | undefined}
 */
function lastArgumentOf(spec){
    const call = /returning(?:Double|Single)\(/.exec(spec);
    if (!call)
    {
        return undefined;
    }
    /** @type {string[]} */
    const args = [];
    let depth = 0;
    let from = call.index + call[0].length;
    for (let i = from; i < spec.length; i++)
    {
        const c = spec[i];
        if ('([{'.includes(c))
        {
            depth++;
        }
        else if (')]}'.includes(c) && depth-- === 0)
        {
            args.push(spec.slice(from, i));
            break;
        }
        else if (c === ',' && depth === 0)
        {
            args.push(spec.slice(from, i));
            from = i + 1;
        }
    }
    return args.length >= 4 ? args[3].trim() : undefined;
}

/**
 * The body of a helper `const name = (...)=>(...)` of the same file, or ''.
 *
 * @param {string} text @param {string} name
 * @returns {string}
 */
function helperBody(text, name){
    const defined = new RegExp(String.raw`const\s+${name}\s*=\s*(?:\([^)]*\)|\w+)\s*=>\s*`)
        .exec(text);
    if (!defined)
    {
        return '';
    }
    const at = defined.index + defined[0].length;
    return /[([{]/.test(text[at]) ? balanced(text, at) ?? '' : text.slice(at, at + 400);
}

/**
 * Each signature of `text` that has a wide argument, with what its spec says.
 *
 * @param {string} text
 * @returns {{ name: string, line: number, problem: string | null, trusted: boolean }[]}
 */
/** A spec that has its `sig` (an object that begins with it, or `signed(...)`). */
const SIGNED_SPEC = /^\s*[\w$'"#]+\s*:\s*(?:signed\w*\(|\{\s*sig\s*:)/;

export function checkText(text){
    const found = [];
    const comment = /\/\*\*\s*(?:\r?\n\s*\*)?\s*(?:[A-Za-z_]\w*\s+)+?\**\s*(\w+(?:\/\w+)*)\s*\(/g;
    for (const match of text.matchAll(comment))
    {
        const open = (match.index ?? 0) + match[0].length - 1;
        const end = text.indexOf('*/', open);
        let depth = 0;
        let close = -1;
        for (let i = open; i < end; i++)
        {
            if (text[i] === '(')
            {
                depth++;
            }
            else if (text[i] === ')' && --depth === 0)
            {
                close = i;
                break;
            }
        }
        if (close < 0)
        {
            continue;
        }
        const layout = layoutOf(text.slice(open + 1, close).replace(/\r?\n\s*\*/g, ' '));
        if (layout.quad.length === 0 && Object.keys(layout.floats).length === 0
            && Object.keys(layout.structs).length === 0)
        {
            continue;
        }
        const next = text.indexOf('/**', end);
        const spec = text.slice(end + 2, next < 0 ? text.length : next);
        // A spec that has its `sig` is declared by it: the bridge derives what a comment said.
        if (SIGNED_SPEC.test(spec))
        {
            continue;
        }
        // A spec a helper makes is the line right under the comment
        // (`Name: toBstr(20, ...)`, `...both('Name', ...)`): what it is told
        // of its wide arguments is passed to it, and read here.
        const helper = /^\s*(?:\w+\s*:|\.\.\.)\s*(?!async\b|function\b)(\w+)\(/.exec(spec)?.[1];
        // A comment over no spec -- a helper, a typedef, an implementation a
        // slot table describes -- declares nothing.
        if (!/argBytes|returning(Double|Single)|invoke\s*:|handler\s*:/.test(spec) && !helper)
        {
            continue;
        }
        const shift = /invoke\s*:|name\s*:\s*['"]/.test(spec) ? 1 : 0;
        /** @param {Record<number, string>} map */
        const shifted = map=>Object.fromEntries(Object.entries(map)
            .map(([word, kind])=>[Number(word) + shift, String(kind)]));
        const quads = shifted(Object.fromEntries(layout.quad.map(word=>[word, 'q'])));
        // A double anywhere is two dwords here and one slot there; a float
        // among the first four slots is in an XMM register there. A float
        // past them is its stack slot's low dword, and needs no word.
        const allFloats = shifted(layout.floats);
        const wantFloats = shifted(Object.fromEntries(Object.entries(layout.floats)
            .filter(([word, kind])=>kind === 'f64' || layout.slots[Number(word)] + shift < 4)));
        const structs = shifted(layout.structs);
        // A spec a helper makes may carry its declaration in the helper's own
        // body (`controlAs`); one guestEntry makes declares its floats from
        // the compiled function's own parameters, and is taken as it is.
        if (helper === 'guestEntry')
        {
            found.push({ name: match[1], line: text.slice(0, match.index).split('\n').length,
                trusted: true, problem: null });
            continue;
        }
        const body = helper ? helperBody(text, helper) : '';
        /** @param {string} key @returns {string | undefined} */
        const declared = key=>{
            const own = new RegExp(String.raw`${key}\s*:\s*([^\n]*)`).exec(spec)?.[1];
            if (own !== undefined)
            {
                return own;
            }
            // In the helper's body only a literal or a constant: a parameter
            // it forwards (`...marshal`) is the call's to say.
            const inBody = new RegExp(String.raw`${key}\s*:\s*(?=[[{]|[A-Z][A-Z0-9_]*\b)`)
                .exec(body);
            return inBody ? body.slice(inBody.index + inBody[0].length) : undefined;
        };
        const floatText = declared('floats') ?? lastArgumentOf(spec);
        const checks = [
            compare(text, declared('quadwords'), quads, quads, 'quadwords'),
            compare(text, floatText, wantFloats, allFloats, 'floats'),
            compare(text, declared('structs'), structs, structs, 'structs'),
        ];
        const problems = checks.map(check=>check.problem).filter(Boolean);
        found.push({
            name: match[1],
            line: text.slice(0, match.index).split('\n').length,
            trusted: checks.some(check=>check.trusted),
            problem: problems.length > 0 ? problems.join('; ') : null,
        });
    }
    return found;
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
 * Each spec of `text` that declares arguments taken whole (`addresses: [..]`,
 * the bridge's `readLongCall`), with whether each dword it names is one the
 * signature above it has an address in (`pointersOf`): a dword that is none -
 * an int, a handle, half of a quadword - would be handed over joined to
 * whatever the caller left in its register's upper half.
 *
 * @param {string} text
 * @returns {{ name: string, line: number, problem: string | null }[]}
 */
export function checkAddresses(text){
    const found = [];
    const comment = /\/\*\*\s*(?:\r?\n\s*\*)?\s*(?:[A-Za-z_]\w*\s+)+?\**\s*(\w+(?:\/\w+)*)\s*\(/g;
    for (const match of text.matchAll(comment))
    {
        const end = text.indexOf('*/', match.index);
        const next = text.indexOf('/**', end);
        const spec = text.slice(end + 2, next < 0 ? text.length : next);
        const declared = /\baddresses\s*:\s*\[([^\]]*)\]/.exec(spec);
        const sized = /\bsizes\s*:\s*\[([^\]]*)\]/.exec(spec);
        if (end < 0 || (!declared && !sized))
        {
            continue;
        }
        const params = paramsAfter(text,
            Object.assign([match[0], '', match[1]], { index: match.index }));
        if (sized)
        {
            // A dword declared a size (`sizes`, made the largest dword past one):
            // one the signature has a size_t or a SIZE_T in.
            const are = params === null ? null : new Set(pointersOf(params, { sizes: true }));
            const asked = sized[1].split(',').map(each=>each.trim()).filter(Boolean).map(Number);
            const off = are === null ? asked : asked.filter(word=>!are.has(word));
            if (off.length > 0)
            {
                found.push({ name: match[1], line: line0(text, match.index) + 1,
                    problem: `sizes names dword ${off.join(', ')}, which the signature has no`
                        + ' size_t or SIZE_T in' });
            }
        }
        if (!declared)
        {
            continue;
        }
        const shift = /invoke\s*:|name\s*:\s*['"]/.test(spec) ? 1 : 0;
        const has = params === null ? null
            : new Set(pointersOf(params, { addresses: true }).map(word=>word + shift));
        const named = declared[1].split(',').map(each=>each.trim()).filter(Boolean).map(Number);
        const stray = has === null ? named : named.filter(word=>!has.has(word));
        const cut = cutAddresses(spec, named);
        found.push({ name: match[1], line: line0(text, match.index) + 1,
            problem: has === null ? 'declares addresses under a signature that does not close'
                : stray.length > 0 ? `addresses names dword ${stray.join(', ')}, which the`
                    + ` signature has no address in (it has them in ${[...has].join(', ')})`
                    : cut.length > 0
                        ? `cuts the address it takes whole to a dword: ${cut.join(', ')}`
                            + ' (keep it with wholeAddress)'
                        : null });
    }
    return found;
}

/**
 * Each spec of `text` that declares no addresses of its own but whose
 * signature comment the table (the places the comments name, by function)
 * names, with the places its handler cuts back to a dword (`cutAddresses`):
 * the bridge hands it those arguments whole as surely as a literal list. A COM
 * method (`invoke`, `name: '...'`), a hook and a call site are declared no
 * places by the table and are not read.
 *
 * @param {string} text @param {Readonly<Record<string, readonly number[]>>} table
 * @returns {{ name: string, line: number, problem: string }[]}
 */
export function checkTableCuts(text, table){
    const found = [];
    const comment = /\/\*\*\s*(?:\r?\n\s*\*)?\s*(?:[A-Za-z_]\w*\s+)+?\**\s*(\w+(?:\/\w+)*)\s*\(/g;
    for (const match of text.matchAll(comment))
    {
        const end = text.indexOf('*/', match.index);
        if (end < 0)
        {
            continue;
        }
        // The object the comment is over, and nothing after it: a spec
        // (`Name: {`) or the one a helper makes (`const make = wide=>({`).
        const open = text.indexOf('{', end);
        const gap = open < 0 ? '' : text.slice(end + 2, open);
        const spec = open < 0 || /[;},]|\*\//.test(gap) || gap.length > 200 ? null
            : balanced(text, open);
        if (spec === null
            || /\baddresses\s*:|\binvoke\s*:|\bname\s*:\s*['"]|\bhook\s*:|\bsite\s*:/.test(spec))
        {
            continue;
        }
        const places = [...new Set(namesOf(match[1])
            .flatMap(name=>(Object.hasOwn(table, name) ? table[name] : [])))];
        const cut = places.length > 0 ? cutAddresses(spec, places) : [];
        if (cut.length > 0)
        {
            found.push({ name: match[1], line: line0(text, match.index) + 1,
                problem: `cuts an address the signature table hands it whole to a dword: ${
                    cut.join(', ')} (keep it with wholeAddress)` });
        }
    }
    return found;
}


/**
 * Where a spec's own handler cuts an argument it declared whole back to a
 * dword (`name >>> 0`, `name | 0`): the address past 4 GiB the bridge joined
 * is its low half again. The spec's text is read from its `handler:` on.
 *
 * @param {string} spec  the spec's text @param {number[]} named  the dwords declared
 * @returns {string[]}  each cut as written
 */
export function cutAddresses(spec, named){
    const at = /\bhandler\s*:\s*/.exec(spec);
    return at ? cutsIn(spec.slice(at.index + at[0].length), named) : [];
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
    const verbose = args.includes('--verbose');
    const src = resolve(args.find(arg=>!arg.startsWith('--'))
        ?? join(ROOT, 'modules', 'core', 'src', 'layers'));
    const failures = [];
    let checked = 0;
    for (const file of sources(src))
    {
        const where = relative(ROOT, file).replace(/\\/g, '/');
        for (const one of checkText(readFileSync(file, 'utf8')))
        {
            checked++;
            const key = `${where} :: ${one.name}`;
            if (one.problem && !KNOWN.has(key))
            {
                failures.push(`${where}:${one.line} ${one.name}: ${one.problem}`);
            }
            else if (!one.problem && KNOWN.has(key))
            {
                failures.push(`${key} is declared now: take it off KNOWN`);
            }
            else if (verbose && one.trusted)
            {
                console.log(`trusted ${where}:${one.line} ${one.name}`);
            }
        }
    }
    for (const file of sources(src))
    {
        const where = relative(ROOT, file).replace(/\\/g, '/');
        for (const { line, call } of routineCuts(readFileSync(file, 'utf8')))
        {
            failures.push(`${where}:${line} ${call}: a routine called at its low dword`);
        }
    }
    let results = 0;
    let addresses = 0;
    for (const file of sources(src))
    {
        const where = relative(ROOT, file).replace(/\\/g, '/');
        for (const one of checkReturns(readFileSync(file, 'utf8')))
        {
            results++;
            addresses += one.pointer ? 1 : 0;
            if (one.problem)
            {
                failures.push(`${where}:${one.line} ${one.name}: ${one.problem}`);
            }
        }
    }
    let whole = 0;
    for (const file of sources(src))
    {
        const where = relative(ROOT, file).replace(/\\/g, '/');
        for (const one of checkAddresses(readFileSync(file, 'utf8')))
        {
            whole++;
            if (one.problem)
            {
                failures.push(`${where}:${one.line} ${one.name}: ${one.problem}`);
            }
        }
    }
    // The places the signature comments left name, by function: what the comments say once
    // read (a spec that has its `sig` is read by the bridge, not by this table).
    /** @type {Map<string, string | null>} */
    const named = new Map();
    for (const file of sources(src))
    {
        for (const one of checkReturns(readFileSync(file, 'utf8'), { exported: true }))
        {
            const list = one.params == null ? null
                : pointersOf(one.params, { addresses: true }).join(',');
            for (const each of one.key ? [one.name, one.key] : [one.name])
            {
                named.set(each, named.has(each) && named.get(each) !== list ? null : list);
            }
        }
    }
    const POINTER_ARGUMENTS = Object.fromEntries([...named].filter(([, list])=>list !== null)
        .map(([name, list])=>[name, list ? String(list).split(',').map(Number) : []]));
    /** @type {Set<string>} */
    const cutNow = new Set();
    for (const file of sources(src))
    {
        const where = relative(ROOT, file).replace(/\\/g, '/');
        for (const one of checkTableCuts(readFileSync(file, 'utf8'), POINTER_ARGUMENTS))
        {
            cutNow.add(`${where} :: ${one.name}`);
            if (!KNOWN_CUTS.has(`${where} :: ${one.name}`))
            {
                failures.push(`${where}:${one.line} ${one.name}: ${one.problem}`);
            }
        }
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
    for (const key of KNOWN_CUTS.keys())
    {
        if (!cutNow.has(key) && !args.some(arg=>!arg.startsWith('--')))
        {
            failures.push(`${key} no longer cuts an address: take it off KNOWN_CUTS`);
        }
    }
    if (failures.length > 0)
    {
        console.error(`check-wide-arguments: ${failures.length} of ${checked} signatures with a`
            + ' wide argument are not as the bridge must be told:');
        for (const line of failures)
        {
            console.error(`  ${line}`);
        }
        process.exit(1);
    }
    console.log(`check-wide-arguments: ${checked} signatures with a wide argument, each declared;`
        + ` ${results} results, the ${addresses} addresses among them declared;`
        + ` ${whole} specs take arguments whole, each an address of its signature;`
        + ` ${KNOWN_CUTS.size} handlers known to cut an address the table hands them whole;`
        + ` ${wide.length} methods take eight bytes by value, none called with two dwords, not`
        + ` measured ${unnamed} calls by a slot's number`);
}
