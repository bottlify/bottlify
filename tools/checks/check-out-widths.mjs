#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Fails where a 64-bit process's export writes a pointer, a handle or a size through an out
 * argument as a dword: the place is filled with 0xCC, the export is called, and a place whose
 * low half changed has to have changed whole. A program keeps such a place on its stack, so what
 * was there before becomes the upper half of its pointer.
 *
 * Every export of every win32 library is called as the 64-bit layer has it built, whichever
 * helper made its handler: `check-pointer-outs.mjs` reads the same rule from the text and sees
 * only a handler written under its signature. What an argument is comes from the export's `sig`,
 * or the comment that names it; it is then given what a program gives it (a text, a SID, a
 * security descriptor, a key, a buffer's length), in several forms (`FORMS`), so that a call gets
 * as far as its answer.
 *
 * Two judgements of each call:
 *  - a place typed as holding a value of the pointer's width (`wideOuts`), by any value; and a
 *    predefined key or a pseudo-handle by its sign, which its upper half holds;
 *  - everywhere else in the buffers it was handed - a structure's field, an export with no
 *    signature to read - by a pointer into the layer's arena whose upper half is still 0xCC. The
 *    layer lies past 2 GiB, where no text read as a dword is an address of it.
 *
 * and one of its source, as the library holds it: a dword's write through the argument, or through
 * a helper of the library's folder it is handed to, which no call has to reach.
 *
 * A place no form reached is named: `out-widths-unreached.json` lists them and only shrinks, so
 * an export that is added is one the gate reaches or one a person has seen.
 *
 *     node tools/checks/check-out-widths.mjs [--list] [--only RE] [--write]
 */

import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from '../lib/common.mjs';
import { ORIGINAL_EXPORT } from '../../modules/core/src/layers/win32/msvcrt/invalid-parameter.js';
import {
    wholeAddresses, wholeNumbers,
} from '../../modules/core/src/layers/bridge/internal/arguments.js';
import {
    argBytesOf, kindOf, paramsOf, partsOf, shapeOf, wordsOf,
} from '../../modules/core/src/system/signature.js';
import { dwordHelpers, dwordsThrough, wideOuts } from './check-pointer-outs.mjs';
import { checkReturns } from './check-wide-arguments.mjs';
import { ARENA, ENDS, HIGH, layerAt } from './check-wide-addresses.mjs';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const LAYERS = join(ROOT, 'modules/core/src/layers');
const UNREACHED = new URL('./out-widths-unreached.json', import.meta.url);

/** What a place is filled with, and a dword of it. */
const FILL = 0xcc;
const FILLED = 0xcccccccc;
/** The filling read as an argument and handed back rounded to a page, by its own upper bits. */
const isFilling = (/** @type {number} */ low)=>low >>> 16 === 0xcccc;
/**
 * A predefined key or a pseudo-handle by its dword: HKEY_CLASSES_ROOT and on, INVALID_HANDLE_VALUE,
 * GetCurrentThread's and on. Each is a LONG widened by its sign, 0xFFFFFFFF_80000002.
 */
const isSigned = (/** @type {number} */ low)=>low >= 0x80000000 && low <= 0x80000060
    || low >= 0xfffffff0;
/** Each argument's own buffer, in the window under the arena, and its bytes. */
const BUFFERS = 0x10000;
const BUFFER = 0x400;
const SCALAR = 0x100;

/** Texts a program passes: a file, a SID, a descriptor, a key's path, a number, a library. */
const TEXTS = ['abc.txt', 'S-1-5-32-544', 'D:(A;;GA;;;WD)', 'SOFTWARE\\Out', '1', 'kernel32.dll',
    'SeDebugPrivilege', 'C:\\', ''];
/** What a count, a flag or an index is. */
const NUMBERS = [1, 0, 2, 0x10, 0x20019, 0x20000, -1];
/** What a handle is: a pseudo-handle, a predefined key, one the last calls opened. */
const HANDLES = ['process', 'thread', 'opened', 'none'];

/**
 * The forms every export is called in: each text with the first number, then each number and each
 * handle over the first texts, and the optional pointers left out once.
 *
 * @type {{ text: string, number: number, handle: string, optional: boolean }[]}
 */
const FORMS = [
    ...TEXTS.map(text=>({ text, number: 1, handle: 'process', optional: true })),
    ...HANDLES.flatMap(handle=>NUMBERS.map(number=>({ text: TEXTS[3], number, handle,
        optional: number !== 0x10 }))),
];

/** S-1-5-32-544: revision 1, two subauthorities, the NT authority. */
const SID = Uint8Array.of(1, 2, 0, 0, 0, 0, 0, 5, 32, 0, 0, 0, 0x20, 2, 0, 0);

/**
 * A self-relative SECURITY_DESCRIPTOR with every part: the owner and the group that SID, both
 * lists there and empty.
 */
const DESCRIPTOR = (()=>{
    const bytes = new Uint8Array(20 + 2 * SID.length + 2 * 8);
    const view = new DataView(bytes.buffer);
    const [owner, group, sacl, dacl] = [20, 36, 52, 60];
    // SE_SELF_RELATIVE, SE_SACL_PRESENT, SE_DACL_PRESENT.
    bytes.set([1, 0, 0x14, 0x80]);
    [owner, group, sacl, dacl].forEach((at, index)=>view.setUint32(4 + index * 4, at, true));
    [owner, group].forEach(at=>bytes.set(SID, at));
    // Each ACL_REVISION, eight bytes, no ACE.
    [sacl, dacl].forEach(at=>bytes.set([2, 0, 8], at));
    return bytes;
})();

/** A key's path as ntdll names it, right under a root: the calls before may have removed any other. */
const NT_NAME = '\\Registry\\Machine\\Out';

/**
 * An OBJECT_ATTRIBUTES of a 64-bit process, the UNICODE_STRING it names and that string's units
 * after it.
 *
 * @param {number} at  where it will lie
 */
function objectAttributes(at){
    const bytes = new Uint8Array(64 + NT_NAME.length * 2);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, 48, true);
    view.setBigUint64(16, BigInt(at + 48), true);
    view.setUint16(48, NT_NAME.length * 2, true);
    view.setUint16(50, NT_NAME.length * 2, true);
    view.setBigUint64(56, BigInt(at + 64), true);
    [...NT_NAME].forEach((c, index)=>view.setUint16(64 + index * 2, c.charCodeAt(0), true));
    return bytes;
}

/**
 * The parameter list of each function a signature comment names, where every
 * comment of that name agrees.
 *
 * @param {string} dir
 * @returns {Map<string, string>}
 */
export function parameterLists(dir = LAYERS){
    /** @type {Map<string, string | null>} */
    const lists = new Map();
    /** @param {string} from */
    const walk = from=>{
        for (const name of readdirSync(from))
        {
            const path = join(from, name);
            if (statSync(path).isDirectory())
            {
                walk(path);
            }
            else if (name.endsWith('.js') && !/\.(i?test|fixture|x86|x64)\.js$/.test(name))
            {
                for (const one of checkReturns(readFileSync(path, 'utf8'), { exported: true }))
                {
                    for (const key of new Set([one.name, one.key ?? one.name]))
                    {
                        const list = one.params ?? null;
                        const had = lists.get(key);
                        lists.set(key, had === undefined || had === list
                            || (had && list && paramsOf(had).length === paramsOf(list).length)
                            ? had ?? list : null);
                    }
                }
            }
        }
    };
    walk(dir);
    return new Map([...lists].flatMap(([name, list])=>(
        list === null ? [] : [([name, list])])));
}

/**
 * The parameter list of a comment that names the other spelling or a maker of both
 * (`GetTimeFormat` over GetTimeFormatA and GetTimeFormatW).
 *
 * @param {Map<string, string>} lists @param {string} name
 */
const listOf = (lists, name)=>lists.get(name)
    ?? (/[a-z]\w*[AW]$/.test(name) ? lists.get(name.slice(0, -1))
        ?? lists.get(name.slice(0, -1) + (name.endsWith('A') ? 'W' : 'A')) : undefined);

/** The files of a folder that are not a test's. @param {string} dir @returns {string[]} */
const sourcesIn = dir=>readdirSync(dir).filter(name=>/(?<!\.(?:i?test|fixture|x86|x64))\.js$/.test(name))
    .map(name=>join(dir, name));

/**
 * The helpers of a library's folder that write a dword through a parameter (`dwordHelpers`).
 *
 * @param {string} library  `ADVAPI32.dll`
 */
function helpersOf(library){
    const dir = join(LAYERS, 'win32', library.toLowerCase().replace(/(?:_\d+)?\.\w+$/, ''));
    return new Map(existsSync(dir)
        ? sourcesIn(dir).flatMap(path=>[...dwordHelpers(readFileSync(path, 'utf8'))]) : []);
}

/** What an argument is given, by its type. @param {string} param */
export function roleOf(param){
    const type = param.replace(/\b(IN|OUT|OPTIONAL|const|CONST|struct)\b|_In\w*_|_Out\w*_/g, ' ')
        .trim();
    const named = type.split(/[\s*]+/)[0];
    const stars = (type.match(/\*/g) ?? []).length;
    if (/^(LPC?WSTR|PC?WSTR|PCWCH|LPCOLESTR|LPOLESTR|BSTR|LPCWCH)$/.test(named) && stars === 0
        || /^(WCHAR|wchar_t|OLECHAR)$/.test(named) && stars === 1)
    {
        return 'wide';
    }
    if (/^(LPC?STR|PC?STR|LPCCH|PCCH|PCSZ)$/.test(named) && stars === 0
        || /^(char|CHAR)$/.test(named) && stars === 1)
    {
        return 'narrow';
    }
    if (named === 'PSID' && stars === 0)
    {
        return 'sid';
    }
    if (named === 'PSECURITY_DESCRIPTOR' && stars === 0)
    {
        return 'descriptor';
    }
    if (/^P?(?:LSA_)?OBJECT_ATTRIBUTES$/.test(named))
    {
        return 'attributes';
    }
    if (/^(LPDWORD|PDWORD|PULONG|LPUINT|PUINT|LPLONG|PLONG|LPINT|PINT)$/.test(named) && stars === 0
        || /^(DWORD|ULONG|UINT|LONG|INT|int|unsigned)$/.test(named) && stars === 1)
    {
        return 'length';
    }
    if (named === 'HKEY' && stars === 0)
    {
        return 'key';
    }
    const kind = kindOf(param);
    return kind === 'ptr' ? 'buffer' : kind === 'handle' || /HANDLE$/.test(named) ? 'handle'
        : 'number';
}

/**
 * A parameter list as its dwords in the 32-bit layout: what each is given, and which hold the
 * address of a place of the pointer's width.
 *
 * @param {string} list
 * @param {string} [name]  the function's: a W form is under its A form's comment
 */
export function rolesOf(list, name = ''){
    /** @type {string[]} */
    const roles = [];
    for (const param of paramsOf(list))
    {
        if (param === '...' || /^void$/i.test(param))
        {
            break;
        }
        const role = roleOf(param);
        roles.push(role === 'narrow' && /[a-z]\w*W$/.test(name) ? 'wide' : role, ...Array(wordsOf(param) - 1).fill('number'));
    }
    const outs = wideOuts(list);
    outs.forEach(at=>{
        roles[at] = 'out';
    });
    return { roles, outs };
}

/**
 * The places of one call that kept their upper half: each typed out whose low half changed, and
 * any quadword of a buffer whose low half is now an address of the arena.
 *
 * @param {DataView} view  the window @param {number} buffers  the first one's offset
 * @param {number} count  how many buffers were handed @param {number[]} outs
 * @param {(value: number) => boolean} isAddress
 * @returns {{ written: number[], cut: number[] }}  arguments, by their place
 */
export function judge(view, buffers, count, outs, isAddress){
    /** @type {number[]} */
    const written = [];
    /** @type {number[]} */
    const cut = [];
    for (let place = 0; place < count; place++)
    {
        const at = buffers + place * BUFFER;
        const low = view.getUint32(at, true);
        const high = view.getUint32(at + 4, true);
        if (outs.includes(place) && (low !== FILLED || high !== FILLED))
        {
            written.push(place);
            if (high === FILLED && !isFilling(low) || high === 0 && isSigned(low))
            {
                cut.push(place);
                continue;
            }
        }
        for (let offset = 0; offset + 8 <= BUFFER; offset += 8)
        {
            if (view.getUint32(at + offset + 4, true) === FILLED
                && isAddress(view.getUint32(at + offset, true)))
            {
                cut.push(place);
                break;
            }
        }
    }
    return { written, cut };
}

/**
 * One argument of one call, its buffer in the window filled with what its role reads there.
 *
 * @param {{ window: Uint8Array, base: number }} layer @param {string} role
 * @param {number} place @param {typeof FORMS[number]} form
 * @param {number} opened  the last handle a call made
 * @param {boolean} pointer  what an argument of no known type is: a pointer or a number
 * @returns {number}
 */
function argumentFor({ window, base }, role, place, form, opened, pointer){
    const offset = BUFFERS + place * BUFFER;
    const address = base + offset;
    /** @param {Uint8Array} bytes */
    const holding = bytes=>{
        window.set(bytes, offset);
        return address;
    };
    switch (role)
    {
        case 'wide':
            return holding(new Uint8Array(Uint16Array.from([...`${form.text}\0`],
                c=>c.charCodeAt(0)).buffer));
        case 'narrow': return holding(new TextEncoder().encode(`${form.text}\0`));
        case 'sid': return holding(SID);
        case 'descriptor': return holding(DESCRIPTOR);
        case 'attributes': return holding(objectAttributes(address));
        case 'length':
            holding(Uint8Array.of(SCALAR & 0xff, SCALAR >>> 8, 0, 0));
            return form.optional ? address : 0;
        case 'out': return address;
        case 'buffer': return form.optional ? address : 0;
        case 'key': return 0x80000002;
        case 'handle':
            return form.handle === 'opened' ? opened
                : form.handle === 'process' ? -1 : form.handle === 'thread' ? -2 : 0;
        case 'unknown': return pointer ? address : form.number;
        default: return form.number;
    }
}

/**
 * Every export called in every form.
 *
 * @param {Awaited<ReturnType<typeof layerAt>>} layer @param {RegExp | null} [only]
 */
export async function sweep(layer, only = null){
    const { window, base, libraries } = layer;
    const view = new DataView(window.buffer, window.byteOffset, window.length);
    const lists = parameterLists();
    const pristine = window.slice(0, ARENA.offset);
    /** @type {Map<string, Set<string>>} */
    const cut = new Map();
    /** @type {Set<string>} */
    const reached = new Set();
    /** @type {Set<string>} */
    const places = new Set();
    /**
     * The handlers called, by name and source: one library's versions (`d3dx9_24` to `_43`) are the
     * same code made once for each.
     *
     * @type {Set<string>}
     */
    const seen = new Set();
    let [handlers, unsigned, calls] = [0, 0, 0];
    // What a handler leaves to fail after it answered is not this gate's.
    const hearLate = ()=>{};
    process.on('unhandledRejection', hearLate);
    const isAddress = (/** @type {number} */ value)=>value >= base + ARENA.offset
        && value < base + ARENA.offset + ARENA.size;
    let opened = 0;
    for (const [library, table] of Object.entries(libraries))
    {
        const helpers = helpersOf(library);
        for (const [name, entry] of Object.entries(table ?? {}))
        {
            const spec = entry?.[ORIGINAL_EXPORT] ?? entry;
            const key = `${library}!${name}`;
            if (typeof spec?.handler !== 'function' || ENDS.test(name) || (only && !only.test(key)))
            {
                continue;
            }
            const code = `${name} ${spec.handler}`;
            if (seen.has(code))
            {
                continue;
            }
            seen.add(code);
            handlers++;
            const list = spec.sig === undefined ? listOf(lists, name) : partsOf(spec.sig).params;
            const shape = shapeOf(spec, { thiscall: spec.convention === 'thiscall', name });
            const words = Math.max(list === undefined ? 0 : rolesOf(list).roles.length,
                (argBytesOf(spec) ?? 0) >>> 2);
            const { roles, outs } = list === undefined
                ? { roles: Array(words).fill('unknown'), outs: [] } : rolesOf(list, name);
            unsigned += list === undefined ? 1 : 0;
            const named = outs.map(at=>`${key} ${at + 1}`);
            named.forEach(one=>places.add(one));
            const said = new Set(dwordsThrough(`handler: ${spec.handler}`, outs, helpers)
                .map(one=>one.write));
            /** @type {Set<string>} the forms that differ for this export */
            const tried = new Set();
            for (const form of FORMS)
            {
                /** @param {string[]} of */
                const has = (...of)=>roles.some(role=>of.includes(role));
                const differs = [has('wide', 'narrow') && form.text,
                    has('number', 'unknown') && form.number, has('handle') && form.handle,
                    has('buffer', 'length') && form.optional, has('unknown') && calls % 2].join();
                if (tried.has(differs))
                {
                    continue;
                }
                tried.add(differs);
                calls++;
                window.set(pristine);
                window.fill(FILL, BUFFERS, BUFFERS + words * BUFFER);
                const given = roles.map((role, place)=>argumentFor(layer, role, place, form,
                    opened, place % 2 === calls % 2));
                /** @type {any} */
                const args = given.map(value=>Number(value) | 0);
                args.high = given.map(value=>(Number(value) < 0 ? 0xffffffff : 0));
                wholeAddresses(shape.addresses ?? null, args, args.high);
                wholeNumbers(shape.numbers, args, args.high);
                try
                {
                    const answer = spec.handler(args);
                    if (typeof answer?.then === 'function')
                    {
                        answer.then(()=>{}, ()=>{});
                        await new Promise(settle=>setImmediate(settle));
                    }
                }
                catch {
                    // A stand-in reached, or a fault: what it wrote before counts all the same.
                }
                const found = judge(view, BUFFERS, words, outs, isAddress);
                for (const place of found.written)
                {
                    reached.add(`${key} ${place + 1}`);
                    const value = view.getUint32(BUFFERS + place * BUFFER, true);
                    opened = value > 0 && value < base ? value : opened;
                }
                for (const place of found.cut)
                {
                    said.add(`argument ${place + 1}`
                        + (outs.includes(place) ? '' : ', a pointer in it'));
                }
            }
            if (said.size > 0)
            {
                cut.set(key, said);
            }
        }
    }
    window.set(pristine);
    process.off('unhandledRejection', hearLate);
    return { handlers, unsigned, calls, cut, reached,
        places, unreached: [...places].filter(one=>!reached.has(one)).sort() };
}

async function main(){
    const args = process.argv.slice(2);
    const only = args.includes('--only') ? new RegExp(args[args.indexOf('--only') + 1]) : null;
    const { handlers, unsigned, calls, cut, reached, places, unreached }
        = await sweep(await layerAt(HIGH), only);
    if (args.includes('--write'))
    {
        writeFileSync(UNREACHED, `${JSON.stringify({
            about: 'Places of the pointer\'s width that no call of check-out-widths.mjs gets'
                + ' written, by export and argument. Only shrinks.',
            unreached }, null, 1)}\n`);
    }
    /** @type {string[]} */
    const known = JSON.parse(readFileSync(UNREACHED, 'utf8')).unreached;
    const fresh = unreached.filter(one=>!known.includes(one));
    const stale = known.filter(one=>!unreached.includes(one) && (!only || only.test(one)));
    if (args.includes('--list'))
    {
        console.log([...reached].sort().join('\n'));
    }
    for (const [key, where] of cut)
    {
        console.error(`${key} writes a dword where the pointer's width is held: `
            + `${[...where].join(', ')} (setPtr, setIptr)`);
    }
    fresh.forEach(one=>console.error(`${one} is written by no form of the call: give it what it`
        + ' answers to, or list it (--write)'));
    stale.forEach(one=>console.error(`${one} is reached now: take it off with --write`));
    console.log(`out widths: ${handlers} exports called ${calls} times, ${reached.size} of ${
        places.size} places of the pointer's width written, ${cut.size} exports cut one;`
        + ` ${unsigned} exports have no signature, judged by the pointers they write`);
    process.exit(cut.size + fresh.length + stale.length > 0 ? 1 : 0);
}

if (isMain(import.meta.url))
{
    await main();
}
