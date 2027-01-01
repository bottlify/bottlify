/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bufferReaching, createMemory } from '@bottlify/cellar';
import { PARTS, sourceDigest } from '../../../../scripts/build-rust-bytes.mjs';
import { createDirectoryState, foldName, formatPath, matchName, parsePath,
    splitPattern } from '../internal/paths.js';
import { byBackslashes, endsInSeparator, hasDrive, hasWildcard, isAbsolute, isDriveRoot,
    isPlainPath, settledPath } from '../../win32/kernel32/path-text.js';
import { isNameInExpression, win32Expression } from '../../win32/kernel32/name-expression.js';
import { rustModule } from '../../../system/rust-module.js';
import { volumeName } from '../../win32/kernel32/drives.js';
import { createFileFunctions } from '../../win32/kernel32/files.js';
import { guestOver } from '../../win32/common/guest.fixture.js';
import { createPathFunctions } from '../../win32/ntdll/paths.js';
import { createShlwapiFunctions } from '../../win32/shlwapi/functions.js';
import { createFiles } from './files.js';
import { FILES_32, FILES_64, SOURCE_SHA256 } from './files.bytes.js';

const FOUR_GIB = 2 ** 32;
const SIZE = 1 << 19;
const A = 16;
const B = 0x11000;
const OUT = 0x22000;
const PART = 0x48000;

/** @param {Uint16Array} view @param {number} at @param {string} text */
function put(view, at, text){
    for (let i = 0; i < text.length; i++)
    {
        view[at / 2 + i] = text.charCodeAt(i);
    }
    view[at / 2 + text.length] = 0;
}

/** The actual wide handlers over a separate guest. Only stat and the current directory
 * come from the program being tested.
 * @param {4 | 8} width @param {ReturnType<typeof createDirectoryState>} dirs */
function handlers(width, dirs){
    const memory = new Uint8Array(SIZE);
    const units = new Uint16Array(memory.buffer);
    const guest = guestOver(memory, width);
    let error = 0;
    let exists = true;
    let parent = false;
    let asked = 0;
    const host = { guest, pointerSize: width,
        setLastError: (/** @type {number} */ value)=>{ error = value; },
        files: {
            currentDirectory: ()=>formatPath(dirs.drive(), dirs.directoryOf(dirs.drive())),
            stat: ()=>({ exists: exists || (parent && asked++ > 0), isDirectory: true }),
        } };
    const files = createFileFunctions(/** @type {Parameters<typeof createFileFunctions>[0]} */
        (/** @type {unknown} */ (host)));
    const shell = /** @type {Record<string, { handler: (args: number[]) => number }>} */
        (/** @type {unknown} */ (createShlwapiFunctions(host)));
    const native = createPathFunctions({ guest, kernel32: {
        GetFullPathNameW: files.GetFullPathNameW }, allocate: ()=>0, free: ()=>false });
    return {
        units,
        error: ()=>error,
        nullShort: ()=>files.GetShortPathNameW.handler([0, OUT, 260]),
        /** @param {string} name @param {number[]} args */
        invoke(name, args){
            error = 0;
            return shell[name].handler(args);
        },
        /** @param {string} a @param {string} b */
        prepare(a, b){
            put(units, A, a);
            put(units, B, b);
        },
        /** @param {string} name @param {number[]} args */
        shell(name, args){
            return shell[name].handler(args) ? guest.wstr(name === 'PathAppendW' ? A : OUT,
                1024) : null;
        },
        /** @param {number} count */
        shortName(count){
            guest.set16(PART, count * 2);
            guest.set16(PART + 2, count * 2);
            guest.setPtr(PART + width, A);
            guest.set8(PART + 20, 0);
            const legal = native.RtlIsNameLegalDOS8Dot3.handler([PART, 0, PART + 20]);
            return legal | guest.u8(PART + 20) << 1;
        },
        long: ()=>shell.PathIsLFNFileSpecW.handler([A]),
        /** @param {boolean} short @param {boolean} present @param {boolean} above */
        path(short, present, above){
            parent = above;
            asked = 0;
            exists = present;
            error = 0;
            guest.setPtr(PART, 0);
            const length = short ? files.GetShortPathNameW.handler([A, OUT, 4096])
                : files.GetFullPathNameW.handler([A, 4096, OUT, PART]);
            const part = guest.ptr(PART);
            const text = error ? null : guest.wstr(OUT, 8192);
            assert.equal(length, text?.length ?? 0);
            if (text !== null && length > 0)
            {
                guest.set16(OUT, 0xabab);
                guest.setPtr(PART, 0x1234);
                const need = short ? files.GetShortPathNameW.handler([A, OUT, length])
                    : files.GetFullPathNameW.handler([A, length, OUT, PART]);
                assert.equal(need, length + 1);
                assert.equal(guest.u16(OUT), 0xabab);
                assert.equal(guest.ptr(PART), 0x1234);
            }
            return { text, error, info: short ? 0 : part ? (part - OUT) / 2 : -1 };
        },
    };
}

test('the files module matches its single source and needs no stack or host calls', ()=>{
    assert.equal(sourceDigest(PARTS.files), SOURCE_SHA256);
    for (const bytes of [FILES_32, FILES_64])
    {
        const module = new WebAssembly.Module(bytes);
        assert.deepEqual(WebAssembly.Module.imports(module).map(({ name })=>name),
            ['memory', '__memory_base', '__table_base']);
    }
});

/** @param {number} seed */
function random(seed){
    return (/** @type {number} */ n)=>{
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return Math.floor(seed / FOUR_GIB * n);
    };
}

/** @param {string} address */
async function setup(address){
    const wide = address === 'i64';
    const reserve = wide ? FOUR_GIB : FOUR_GIB - (128 << 20);
    const run = await createMemory({ memory: { hot: 128 << 20, reserve }, threads: 4 });
    assert.equal(run.address, address);
    const files = createFiles(run);
    const { numbers: k, word } = files;
    const kernel = /** @type {Record<string, (...args: number[]) => number>} */ (
        /** @type {unknown} */ (rustModule(run.memory, FILES_32, FILES_64)));
    const place = run.place(reserve, { reaching: true, name: 'files' });
    const base = wide ? FOUR_GIB + 0x10000 : place;
    if (wide)
    {
        run.reach(place, FOUR_GIB - place - 0x10000, base - place + SIZE);
    }
    else
    {
        run.reach(place, 0, SIZE);
    }
    run.reach(place, reserve - 0x10000, reserve);
    const buffer = bufferReaching(run.memory, place + reserve);
    assert.equal(buffer.byteLength, place + reserve);
    const units = new Uint16Array(buffer, base, SIZE / 2);
    const state = new Uint8Array(buffer, word * 4, kernel.bytes());
    const high = wide ? 1 : 0;
    const dirs = createDirectoryState();
    const js = handlers(wide ? 8 : 4, dirs);
    /** @type {Set<number>} */
    const seen = new Set();
    let calls = 0;
    let retries = 0;
    let refused = 0;

    /** @param {number} op @param {string} a @param {string} b @param {string | number} expected
     * @param {number} [arg] @param {number} [info] @param {number} [device] */
    function check(op, a, b, expected, arg = 0, info = 0, device = 0){
        const label = JSON.stringify([op, arg, a, b]).slice(0, 200);
        const first = !seen.has(op);
        seen.add(op);
        calls++;
        const text = typeof expected === 'string';
        const cap = text ? expected.length + 1 : 128;
        const dest = calls % 4 === 1 ? A : calls % 4 === 2 ? B : calls % 4 === 3 ? A + 2 : OUT;
        const size = Math.max(a.length, b.length, cap, 128) + 8;
        const windows = [A, B, OUT].map(at=>units.subarray(at / 2 - 2, at / 2 + size));
        windows.forEach(view=>view.fill(0xabab));
        put(units, A, a);
        put(units, B, b);
        const before = windows.map(view=>view.slice());
        const snapshot = first || calls % 173 === 0 || size >= k.MASK_LIMIT
            ? state.slice() : null;
        /** @param {number} ar @param {number} br @param {number} capacity @param {number} room */
        const call = (ar, br, capacity, room)=>files.path(op, arg,
            (base + A) >>> 0, high, a.length, ar, (base + B) >>> 0, high, b.length, br,
            (base + dest) >>> 0, high, capacity, room);
        /** @param {number} result @param {number} wanted */
        const unchanged = (result, wanted)=>{
            assert.equal(result, wanted, label);
            assert.deepEqual(windows, before, label);
            if (snapshot)
            {
                assert.deepEqual(state, snapshot, label);
            }
        };
        if (a.length)
        {
            unchanged(call(a.length - 1, b.length, cap, cap), k.NEED_A);
            retries++;
        }
        if (b.length)
        {
            unchanged(call(a.length, 0, cap, cap), k.NEED_B);
            retries++;
        }
        if (text)
        {
            unchanged(call(a.length, b.length, cap, cap - 1), k.NEED_OUT);
            unchanged(call(a.length, b.length, cap - 1, cap - 1), cap);
            retries++;
        }
        const result = call(a.length, b.length, cap, cap);
        if (!text)
        {
            if (expected < 0)
            {
                refused++;
                if (op === k.COMBINE || op === k.RELATIVE)
                {
                    const index = dest === OUT ? 2 : dest === B ? 1 : 0;
                    put(before[index], dest === A + 2 ? 6 : 4, '');
                }
                unchanged(result, expected);
            }
            assert.equal(result, expected, label);
        }
        else
        {
            assert.equal(result, expected.length, label);
            assert.equal(files.info(), info, label);
            assert.equal(files.device(), device, label);
            const index = dest === OUT ? 2 : dest === B ? 1 : 0;
            put(before[index], dest === A + 2 ? 6 : 4, expected);
        }
        assert.deepEqual(windows, before, label);
        if (snapshot && op !== k.CHDIR)
        {
            if (text)
            {
                const expectedWords = new Int32Array(snapshot.buffer);
                expectedWords[k.INFO] = info;
                expectedWords[k.DEVICE] = device;
            }
            assert.deepEqual(state, snapshot, label);
        }
    }

    return { files, js, dirs, check, k, units, base, state, seen, kernel, run,
        counts: ()=>({ calls, retries, refused }),
        close(){
            run.give(place);
            files.dispose();
            run.close();
        } };
}

/** @typedef {Awaited<ReturnType<typeof setup>>} Trial */

/** @param {Trial} trial @param {string} a @param {string} b @param {number} turn */
function compare({ check, js, dirs, k }, a, b, turn){
    for (const op of [k.PARSE, k.RESOLVE])
    {
        try
        {
            const parsed = parsePath(a);
            const row = op === k.PARSE ? parsed : dirs.resolve(a);
            const { drive, components, device, wildcard } = row;
            const info = (drive?.charCodeAt(0) ?? 0) | (parsed.rooted ? k.ROOTED : 0)
                | (wildcard ? k.PATTERN : 0);
            const tag = [...device ?? ''].reduce((v, c, i)=>v | c.charCodeAt(0) << (8 * i), 0);
            check(op, a, '', op === k.PARSE ? components.join('\\')
                : formatPath(drive ?? '', components), 0, info, tag);
        }
        catch (e){
            if (!(e instanceof Error && 'code' in e && e.code === 'INVALID_PATH'))
            {
                throw e;
            }
            check(op, a, '', k.INVALID_PATH);
        }
    }
    const { directory, pattern } = splitPattern(a);
    const split = pattern === null ? directory : `${directory}\0${pattern}`;
    check(k.SPLIT, a, '', split, 0, pattern === null ? -1 : directory.length + 1);
    check(k.FOLD, a, '', foldName(a));
    check(k.SLASHES, a, '', byBackslashes(a));
    check(k.SETTLE, a, '', settledPath(a));
    check(k.CLASSIFY, a, '', (hasDrive(a) ? k.HAS_DRIVE : 0)
        | (isDriveRoot(a) ? k.DRIVE_ROOT : 0) | (isAbsolute(a) ? k.ABSOLUTE : 0)
        | (endsInSeparator(a) ? k.TRAILING : 0) | (hasWildcard(a) ? k.WILD : 0)
        | (isPlainPath(a) ? k.PLAIN : 0));
    check(k.EXPRESSION, a, '', win32Expression(a));
    check(k.MATCH, a, b, Number(matchName(a, b)));
    check(k.NATIVE, a, b, Number(isNameInExpression(a, b)));
    const expression = win32Expression(a);
    check(k.NATIVE, expression, b, Number(isNameInExpression(expression, b)));

    js.prepare(a, b);
    check(k.LEGAL_83, a, '', js.shortName(a.length));
    check(k.IS_LONG, a, '', js.long());
    for (const short of [false, true])
    {
        const exists = turn % 5 !== 0;
        const above = !exists && turn % 2 === 0;
        const { text, error, info } = js.path(short, exists, above);
        const failure = -error;
        if (text === null)
        {
            assert.ok([2, 3, 123].includes(error));
        }
        check(short ? k.SHORT : k.FULL, a, '', text ?? failure,
            short && exists ? k.EXISTS : short && above ? k.PARENT_EXISTS : 0, info);
    }
    check(k.CANONICAL, a, '', js.shell('PathCanonicalizeW', [OUT, A]) ?? k.INVALID_PATH);
    check(k.COMBINE, a, b, js.shell('PathCombineW', [OUT, A, B]) ?? k.INVALID_PATH);
    const flags = (turn & 1 ? k.FROM_DIR : 0) | (turn & 2 ? k.TO_DIR : 0);
    const relative = js.shell('PathRelativePathToW', [OUT, A, turn & 1 ? 16 : 0, B,
        turn & 2 ? 16 : 0]);
    check(k.RELATIVE, a, b, relative ?? k.INVALID_PATH, flags);
    check(k.APPEND, a, b, js.shell('PathAppendW', [A, B]) ?? k.INVALID_PATH);
}

const cases = [
    ['', ''], ['C:', 'foo'], ['c:/', 'C:\\foo'], ['\\a\\b', '\\..\\c'],
    ['C:\\a\\b', 'c:\\A\\file'], ['C:\\Ä\\b\\', 'c:\\ä\\c'],
    ['\\\\?\\c:\\a.\\nul ', 'b'], ['\\\\?\\d:', ''], ['\\\\?\\C:\\..', '*'],
    ['\\\\server\\share\\..\\x', '\\root'], ['..\\..\\..\\x. ', '.'],
    ['bad|\\nul.txt', 'x'], ['a/COM3:', 'z'], ['conout$', ''], ['.. ', ''],
    ['*.EXE', 'one.old.exe'], ['*.', 'a.b'], ['file?.txt', 'file.txt'],
    ['*.*', 'без'], ['*.*', '.'], ['??', '..'], ['*?*a*', 'z.a.b'],
    ['ß', 'ss'], ['ᾀ', 'ἈΙ'], ['ı', 'I'], ['ς', 'σ'], ['𐐨', '𐐀'], ['ﬃ', 'FFI'],
    ['é.*', 'É'], ['<"txt', 'x.txt'], ['?>', '..'], ['a b. c', ''],
    ['a.b.c', ''], ['a.', ''], ['X'.repeat(259), 'foo'], ['x'.repeat(260), ''],
    ['C:\\' + 'a\\'.repeat(125), 'D:\\'], ['aaa.', '...'], ['//?/a/../', '/'],
    ['//./x/..', ''], ['\\\\.\\', 'x'], ['\\', 'x'], ['//server', 'a'],
];

/** @param {Trial} trial */
function program(trial){
    const { k, dirs, check } = trial;
    const heads = ['', 'C:\\', 'd:', 'c:', '\\', '/', '//', '\\\\?\\C:\\', '\\\\.\\'];
    const names = ['abc', 'a', 'b', '.', '..', '...', ' ', '. ', 'ab.', ' .', '.. ', '',
        'a.b', 'd:', 'nul', 'com1', 'lPt9.txt', 'conin$', '?', '*', '*. ', '*.x', 'a??',
        'é', 'É', 'Ж', 'ß', '文', 'µ', 'ᾀ', 'ς', '😀', '\ud800', '\udfff', '">', '<', '\t'];
    for (const [i, [a, b]] of cases.entries())
    {
        compare(trial, a, b, i);
    }
    for (const seed of [7, 7919, 0x49ff0a, 0xfedcba])
    {
        const pick = random(seed);
        const path = ()=>{
            let a = heads[pick(heads.length)];
            for (let n = pick(6); n > 0; n--)
            {
                a += names[pick(names.length)] + ['', '', '/', '\\', '\\\\'][pick(5)];
            }
            return a;
        };
        for (let i = 0; i < 160; i++)
        {
            if (i % 9 === 0)
            {
                const drive = pick(2) ? 'C' : 'D';
                const parts = ['Ä', '目录', 'δοκιμή'].slice(0, pick(4));
                check(k.CHDIR, formatPath(drive, parts), '', 0);
                dirs.setCurrent(drive, parts);
            }
            compare(trial, path(), path(), i);
        }
    }
    assert.equal(trial.seen.size, k.NATIVE - k.PARSE + 1);
    assert.ok(trial.counts().refused > 100);
}

// Pairs observed on Unicode 18 hosts. The four BMP pairs round trip by UTF-16 unit.
const bmpPairs = [
    ['\u0277', '\ua7dd'], ['\u027c', '\ua7e2'], ['\uab4b', '\uab6c'], ['\uab4c', '\uab6d'],
];
const nativePairs = [
    [0x1df41, 0x1df40], [0x1df49, 0x1df48], [0x1df4b, 0x1df4a], [0x1df4e, 0x1df4d],
    [0x1df52, 0x1df51], [0x1df69, 0x1df68], [0x1df6b, 0x1df6a], [0x1df6d, 0x1df6c],
    [0x1df6f, 0x1df6e], [0x1df73, 0x1df72], [0x1df75, 0x1df74], [0x1df77, 0x1df76],
    [0x1df79, 0x1df78], [0x1df7b, 0x1df7a], [0x1df7d, 0x1df7c], [0x1df7f, 0x1df7e],
].map(([lower, upper])=>[String.fromCodePoint(lower), String.fromCodePoint(upper)]);
nativePairs.push(['\u{1df95}', 'SS']);

/** Test the actual host independently of the two fixed profiles.
 * @param {Trial} trial @param {17 | 18} [profile] */
function unicodeCases({ k, check, js, kernel, files }, profile){
    if (profile !== undefined)
    {
        const probe = profile === 18 ? 0xa7dd : 0x0277;
        assert.equal(kernel.start(files.word, k.VERSION, probe), 0);
    }
    for (const [small, capital] of [...bmpPairs, ...nativePairs])
    {
        const unitPair = profile === 18 && small.length === 1;
        const from = `C:\\base\\${small}`;
        const to = `c:\\base\\${capital}\\target`;
        const host = profile === undefined;
        const folded = host ? foldName(small) : unitPair ? capital : small;
        check(k.FOLD, small, '', folded);
        check(k.FOLD, capital, '', host ? foldName(capital) : capital);
        for (const [a, b] of [[small, capital], [capital, small]])
        {
            check(k.MATCH, a, b, Number(host ? matchName(a, b) : unitPair));
            check(k.MATCH, a + '*', b, Number(host ? matchName(a + '*', b) : unitPair));
            check(k.NATIVE, a, b, Number(host ? isNameInExpression(a, b) : profile === 18));
        }
        js.prepare(from, to);
        const relative = host ? js.shell('PathRelativePathToW', [OUT, A, 16, B, 16])
            : unitPair ? '.\\target' : `..\\${capital}\\target`;
        assert.ok(relative);
        check(k.RELATIVE, from, to, relative, k.FROM_DIR | k.TO_DIR);
    }
    const expanded = '\u{1df95}';
    for (const pattern of ['S', 'SS', '?S', 'S?', '??'])
    {
        const expected = profile === undefined ? isNameInExpression(pattern, expanded)
            : pattern === '??' || (profile === 18 && pattern !== 'S');
        check(k.NATIVE, pattern, expanded, Number(expected));
    }
    // Close neighbours with no mapping catch a range spanning a gap.
    for (const code of [0x1df43, 0x1df4d, 0x1df71, 0x1df81])
    {
        const a = String.fromCodePoint(code);
        const b = String.fromCodePoint(code - 1);
        check(k.NATIVE, a, b, profile === undefined ? Number(isNameInExpression(a, b)) : 0);
    }
}

for (const address of ['i32', 'i64'])
{
    for (const profile of /** @type {const} */ ([undefined, 17, 18]))
    {
        test(`Unicode ${profile ?? 'host'} path casing over ${address}`, async t=>{
            const trial = await setup(address);
            t.after(trial.close);
            unicodeCases(trial, profile);
        });
    }
    for (const exercise of [splitAliases, combineBuffers, relativeBuffers, nullInputs, volumes,
        spanGuards, release])
    {
        test(`${exercise.name} over ${address}`, async t=>{
            const trial = await setup(address);
            t.after(trial.close);
            exercise(trial);
        });
    }
    test('seeded path programs over ' + address, async t=>{
        const trial = await setup(address);
        t.after(trial.close);
        program(trial);
        boundaries(trial);
        t.diagnostic(JSON.stringify(trial.counts()));
    });
}

/** @param {Trial} trial */
function boundaries({ files, k, units, base, state, check, kernel }){
    const { word, path } = files;
    const high = Math.floor(base / FOUR_GIB);
    const input = (base + A) >>> 0;
    const output = (base + OUT) >>> 0;
    assert.equal(state.byteLength, kernel.bytes());
    assert.equal(new Int32Array(state.buffer, state.byteOffset, 1)[0], k.VERSION);
    assert.deepEqual([k.INVALID_NAME, k.NOT_FOUND, k.PATH_NOT_FOUND], [-123, -2, -3]);
    assert.equal(new Set(Object.values(k)).size, Object.keys(k).length);
    const memory = units.slice();
    const before = state.slice();
    assert.equal(kernel.path.length, 15);
    assert.equal(kernel.start.length, 3);
    assert.equal(kernel.start(word, k.VERSION + 1, k.CASE_PROBE), k.BAD_LAYOUT);
    assert.equal(kernel.start(0xffffffff, k.VERSION, k.CASE_PROBE), k.BAD_LAYOUT);
    assert.equal(kernel.start(word, k.VERSION, -1), k.UNSUPPORTED);
    assert.deepEqual(state, before);
    assert.equal(kernel.path(0, k.PARSE), k.BAD_LAYOUT);
    assert.equal(kernel.path(word, -1), k.UNSUPPORTED);
    /** @param {number} lo @param {number} hi @param {number} size @param {number} have */
    const read = (lo, hi, size, have)=>path(k.FOLD, 0, lo, hi, size, have,
        0, 0, 0, 0, output, high, 10, 10);
    for (const [lo, hi] of [[input, 2], [input + 1, high], [0xfffffffe, 0xffffffff],
        [0, 0], [word * 4, 0], [word * 4 - 2, 0], [output, high + 1],
        [state.byteOffset + state.byteLength - 2, 0]])
    {
        assert.equal(read(lo, hi, 3, 3), k.BAD_RANGE);
        assert.equal(path(k.COMBINE, 0, input, high, 4, 4, lo, hi, 3, 3,
            output, high, 16, 16), k.BAD_RANGE);
        assert.equal(path(k.FOLD, 0, input, high, 2, 2, 0, 0, 0, 0, lo, hi, 3, 3),
            k.BAD_RANGE);
    }
    assert.equal(read(input, high, 1, 2), k.BAD_RANGE);
    assert.equal(path(k.COMBINE, 0, input, high, 1, 0, 0, 0, 0, 0,
        0, 0, 1, 1), k.BAD_RANGE);
    assert.equal(path(k.COMBINE, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        output, high, 1, 2), k.BAD_RANGE);
    assert.equal(path(k.COMBINE, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        output, high, 0, 0), k.INVALID_PATH);
    assert.throws(()=>path(k.RELATIVE, 0xffffffff, 0, 0, 0, 0, 0, 0, 0, 0,
        output, high, 1, 1), /unsupported path/);
    assert.throws(()=>path(0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        output, high, 1, 1), /unsupported path/);
    assert.equal(path(k.FOLD, 0, input, high, 4, 4, 0, 0, 0, 0,
        output, high, 0xffffffff, 0xffffffff), k.BAD_RANGE);
    assert.throws(()=>read(input, high, k.LIMIT + 1, 1), /unsupported path/);
    assert.throws(()=>read(input, high, 0xffffffff, 0), /unsupported path/);
    assert.throws(()=>path(k.MATCH, 0, input, high, 1, 1, input, high, k.MASK_LIMIT + 1,
        0, 0, 0, 0, 0), /unsupported path/);
    assert.throws(()=>path(k.NATIVE + 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0),
        /unsupported path/);
    assert.equal(path(k.FOLD, 0, input, high, 9, 9, 0, 0, 0, 0, 0, 0, 0, 0), 10);
    assert.deepEqual(state, before);
    assert.deepEqual(units, memory);

    // Supply actual missing suffixes one at a time. Compare all bytes to an uninterrupted call.
    const left = 'C:\\Été';
    const right = '新\\file';
    put(units, A, left);
    put(units, B, right);
    /** @param {number} a @param {number} b @param {number} out */
    const join = (a, b, out)=>path(k.COMBINE, 0, input, high, left.length, a,
        (base + B) >>> 0, high, right.length, b, output, high, 32, out);
    const original = units.slice();
    const direct = join(left.length, right.length, 32);
    const final = units.slice();
    const done = state.slice();
    units.set(original);
    units.fill(0xdddd, A / 2 + 1, A / 2 + left.length);
    units.fill(0xdddd, B / 2, B / 2 + right.length);
    const saved = state.slice();
    for (const [a, b, out, need] of [[1, 0, 0, k.NEED_A], [left.length, 0, 0, k.NEED_B],
        [left.length, right.length, 1, k.NEED_OUT]])
    {
        const previous = units.slice();
        assert.equal(join(a, b, out), need);
        assert.deepEqual(units, previous);
        assert.deepEqual(state, saved);
        if (need === k.NEED_A)
        {
            put(units, A, left);
        }
        if (need === k.NEED_B)
        {
            put(units, B, right);
        }
    }
    assert.equal(join(left.length, right.length, 32), direct);
    assert.deepEqual(units, final);
    assert.deepEqual(state, done);

    for (let first = 0; first < 65536; first += 4096)
    {
        const chunk = String.fromCharCode(...Array.from({ length: 4096 }, (_, i)=>first + i));
        check(k.FOLD, chunk, '', foldName(chunk));
    }
    const last = 'ß'.repeat(k.LIMIT);
    check(k.FOLD, last, '', foldName(last));
    check(k.MATCH, '*', 'ç'.repeat(k.MASK_LIMIT), 1);
    check(k.NATIVE, '*I', 'ﬃ'.repeat(k.MASK_LIMIT), 1);
    check(k.CHDIR, 'D:\\', '', 0);
    check(k.CHDIR, 'C:\\' + last.slice(3), '', 0);
    const held = state.slice();
    check(k.CHDIR, 'D:\\overflow', '', k.NO_ROOM);
    check(k.CHDIR, 'C:\\bad|', '', k.INVALID_PATH);
    check(k.CHDIR, 'C:\\nul', '', k.INVALID_PATH);
    check(k.CHDIR, 'C:\\*', '', k.INVALID_PATH);
    assert.deepEqual(state, held);
    check(k.RESOLVE, '.', '', 'C:\\' + last.slice(3), 0, 67);
}

/** @param {Trial} trial */
function splitAliases({ files, units, base, state, k }){
    const high = Math.floor(base / FOUR_GIB);
    const input = (base + A) >>> 0;
    for (const text of ['*.txt', 'C:\\*.txt', 'é/字?.𐐨', 'C:\\none'])
    {
        const { directory, pattern } = splitPattern(text);
        const result = pattern === null ? directory : directory + '\0' + pattern;
        for (const offset of [-2, 0, 2])
        {
            units.fill(0xabab, 0, 48);
            put(units, A, text);
            const expected = units.slice(0, 48);
            const saved = state.slice();
            /** @param {number} capacity */
            const split = capacity=>files.path(k.SPLIT, 0, input, high, text.length, text.length,
                0, 0, 0, 0, input + offset, high, capacity, capacity);
            for (const size of [0, 6, result.length])
            {
                if (size <= result.length)
                {
                    assert.equal(split(size), result.length + 1);
                    assert.deepEqual(units.slice(0, 48), expected);
                    assert.deepEqual(state, saved);
                }
            }
            assert.equal(split(result.length + 1), result.length);
            assert.equal(files.info(), pattern === null ? -1 : directory.length + 1);
            put(expected, A + offset, result);
            assert.deepEqual(units.slice(0, 48), expected);
        }
    }
}

/** Compare the whole destination and both sources, including failure and overlap.
 * @param {Trial} trial @param {boolean} combine @param {string | null} a
 * @param {string | null} b @param {number} [attrs] */
function shellBuffers({ files, units, js, base, state, k }, combine, a, b, attrs = 3){
    const op = combine ? k.COMBINE : k.RELATIVE;
    const name = combine ? 'PathCombineW' : 'PathRelativePathToW';
    const arg = combine ? 0 : (attrs & 1 ? k.FROM_DIR : 0) | (attrs & 2 ? k.TO_DIR : 0);
    const left = a === null ? 0 : A;
    const right = b === null ? 0 : B;
    const an = a?.length ?? 0;
    const bn = b?.length ?? 0;
    const hi = Math.floor(base / FOUR_GIB);
    for (const dest of [OUT, A, B, A + 2])
    {
        /** @type {string} */
        const label = JSON.stringify([name, a, b, attrs, dest]);
        for (const at of [A, B, OUT])
        {
            js.units.fill(0xabab, at / 2 - 2, at / 2 + 270);
        }
        js.prepare(a ?? '', b ?? '');
        put(js.units, OUT, 'OLD');
        const windows = [A, B, OUT].map(at=>{
            const actual = units.subarray(at / 2 - 2, at / 2 + 270);
            const expected = js.units.subarray(at / 2 - 2, at / 2 + 270);
            actual.set(expected);
            return { actual, expected, before: actual.slice() };
        });
        const saved = state.slice();
        /** @param {number} cap @param {number} ready */
        const call = (cap, ready)=>files.path(op, arg,
            left ? (base + left) >>> 0 : 0, left ? hi : 0, an, an,
            right ? (base + right) >>> 0 : 0, right ? hi : 0, bn, bn,
            (base + dest) >>> 0, hi, cap, ready);
        const answer = js.invoke(name, combine ? [dest, left, right]
            : [dest, left, attrs & 1 ? 16 : 0, right, attrs & 2 ? 16 : 0]);
        assert.equal(js.error(), 0, label);
        const length = js.units.indexOf(0, dest / 2) - dest / 2;
        assert.equal(call(260, 259), k.NEED_OUT, label);
        if (answer)
        {
            assert.equal(answer, combine ? dest : 1);
            assert.ok(length > 0 && length < 260);
            assert.equal(call(length, length), length + 1, label);
        }
        for (const { actual, before } of windows)
        {
            assert.deepEqual(actual, before, label);
        }
        assert.deepEqual(state, saved);
        assert.equal(call(260, 260), answer ? length : k.INVALID_PATH, label);
        for (const { actual, expected } of windows)
        {
            assert.deepEqual(actual, expected, label);
        }
        if (!answer)
        {
            assert.deepEqual(state, saved);
        }
    }
}

/** @param {Trial} trial */
function combineBuffers(trial){
    for (const [a, b] of [[null, null], [null, ''], ['', null], ['', ''], ['C:\\', null],
        [null, '\\root'], ['C:\\Ä\\..', '\\Δ\\𐐨'], ['abc', 'É:\\x'], ['a', 'd:file'],
        ['a'.repeat(257), 'b'], ['a'.repeat(258), 'b'], ['a'.repeat(259), 'b'],
        ['a'.repeat(259), ''], ['a'.repeat(260), ''], ['a'.repeat(257), '..'],
        ['\\\\server\\share\\here', '\\file']])
    {
        shellBuffers(trial, true, a, b);
    }
}

/** @param {Trial} trial */
function relativeBuffers(trial){
    for (const [a, b] of [['C:\\a', 'D:\\b'], [null, 'C:\\a'], ['C:\\b', null],
        [null, null], ['', ''], ['C:\\Ä\\a', 'c:\\ä\\b'], ['C:\\İ\\X', 'C:\\i\\x'],
        ['c:\\K\\one', 'C:\\k\\two'], ['c:\\ß\\a', 'c:\\SS\\b'],
        ['C:\\a\\b', 'C:\\' + 'z'.repeat(254)], ['C:\\a\\b', 'C:\\' + 'z'.repeat(255)],
        ['C:\\a', 'C:\\' + '字'.repeat(257)], ['C:\\' + 'a\\'.repeat(129), 'C:\\z']])
    {
        for (const attrs of [3, 0, 1, 2])
        {
            shellBuffers(trial, false, a, b, attrs);
        }
    }
}

/** @param {Trial} trial */
function volumes({ js, check, k }){
    for (const drive of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ')
    {
        const root = volumeName(drive);
        for (const prefix of [root, root.toUpperCase(), root.replace('?', '.'),
            root.replace('8000', '8001'), root.replace('{', '{0')])
        {
            for (const suffix of ['*\\.', '?/./', 'file', '*\\..', 'a*\\..\\x'])
            {
                const given = prefix + suffix;
                js.prepare(given, '');
                for (const exists of [false, true])
                {
                    const { text, error } = js.path(true, exists, false);
                    check(k.SHORT, given, '', text ?? -error, exists ? k.EXISTS : 0);
                }
            }
        }
    }
}


/** @param {Trial} trial */
function spanGuards({ files, units, base, run, state, k }){
    const high = Math.floor(base / FOUR_GIB);
    const input = (base + A) >>> 0;
    const dest = (base + OUT) >>> 0;
    const end = run.memory.buffer.byteLength;
    assert.equal(end, high ? FOUR_GIB + (128 << 20) : FOUR_GIB);
    const shelf = new Uint16Array(run.memory.buffer, end - 32, 16);
    const left = 'ä𐐨ж';
    const folded = foldName(left);
    const size = left.length + 1;
    const last = end - 2 * size;
    const top = Math.floor(last / FOUR_GIB);
    shelf.fill(0xabab);
    put(units, A, left);
    const saved = state.slice();
    const before = shelf.slice();
    const local = units.slice();
    assert.equal(files.path(k.FOLD, 0, input, high, left.length, left.length,
        0, 0, 0, 0, last >>> 0, top, size + 1, size + 1), k.BAD_RANGE);
    assert.equal(files.path(k.FOLD, 0, last >>> 0, top, size + 1, size + 1,
        0, 0, 0, 0, dest, high, size, size), k.BAD_RANGE);
    assert.deepEqual(shelf, before);
    assert.deepEqual(units, local);
    assert.deepEqual(state, saved);
    assert.equal(files.path(k.FOLD, 0, input, high, left.length, left.length,
        0, 0, 0, 0, last >>> 0, top, size, size), left.length);
    put(before, before.byteLength - size * 2, folded);
    assert.deepEqual(shelf, before);
    assert.equal(files.path(k.FOLD, 0, last >>> 0, top, size, size,
        0, 0, 0, 0, dest, high, size + 1, size + 1), size);
    put(local, OUT, folded + '\0');
    assert.deepEqual(units, local);
    if (high)
    {
        const edge = new Uint16Array(run.memory.buffer, FOUR_GIB - 16, 16);
        edge.fill(0xabab);
        put(edge, 12, left);
        const expected = edge.slice();
        put(expected, 14, folded);
        assert.equal(files.path(k.FOLD, 0, 0xfffffffc, 0, left.length, left.length,
            0, 0, 0, 0, 0xfffffffe, 0, size, size), left.length);
        assert.deepEqual(edge, expected);
    }
    assert.deepEqual(state, saved);
    for (const bad of [-1, -2, FOUR_GIB, FOUR_GIB + input, NaN, Infinity, 0.1])
    {
        assert.equal(files.path(k.FOLD, 0, bad, high, left.length, left.length,
            0, 0, 0, 0, dest, high, size, size), k.BAD_RANGE);
        assert.equal(files.path(k.FOLD, 0, input, bad, left.length, left.length,
            0, 0, 0, 0, dest, high, size, size), k.BAD_RANGE);
        assert.equal(files.path(k.FOLD, 0, input, high, bad, 0,
            0, 0, 0, 0, dest, high, size, size), k.BAD_RANGE);
        assert.equal(files.path(k.FOLD, 0, input, high, left.length, left.length,
            0, 0, 0, 0, dest, high, bad, 0), k.BAD_RANGE);
    }
    assert.deepEqual(state, saved);
    assert.deepEqual(units, local);
}

/** @param {Trial} trial */
function release({ files, k, units, base, run, state }){
    const { path, device, info, dispose, word } = files;
    const high = Math.floor(base / FOUR_GIB);
    const text = 'Z:\\new';
    put(units, A, text);
    dispose();
    const next = createFiles(run);
    try
    {
        assert.equal(next.word, word);
        const snapshot = state.slice();
        const original = units.slice();
        assert.throws(()=>path(k.CHDIR, 0, (base + A) >>> 0, high, text.length, text.length,
            0, 0, 0, 0, 0, 0, 0, 0), /released/);
        assert.throws(info, /released/);
        assert.throws(device, /released/);
        assert.equal('kernel' in files, false);
        dispose();
        const other = createFiles(run);
        assert.notEqual(other.word, next.word);
        other.dispose();
        assert.deepEqual(state, snapshot);
        assert.deepEqual(units, original);
        assert.equal(next.path(k.RESOLVE, 0, (base + A) >>> 0, high, text.length, text.length,
            0, 0, 0, 0, (base + OUT) >>> 0, high, 16, 16), text.length);
        assert.equal(next.info(), 'Z'.charCodeAt(0) | k.ROOTED);
    }
    finally
    {
        next.dispose();
    }
}

/** @param {Trial} trial */
function nullInputs({ js, files, k, units, base, state }){
    const high = Math.floor(base / FOUR_GIB);
    const snapshot = state.slice();
    const out = (base + OUT) >>> 0;
    put(units, OUT, 'OLD');
    put(js.units, OUT, 'OLD');
    const before = units.slice();
    assert.equal(js.nullShort(), 0);
    assert.equal(js.error(), 87);
    assert.equal(files.path(k.SHORT, k.EXISTS, 0, 0, 0, 0, 0, 0, 0, 0, out, high,
        260, 260), -js.error());
    assert.equal(js.invoke('PathCanonicalizeW', [OUT, 0]), 0);
    assert.equal(js.error(), 87);
    assert.equal(files.path(k.CANONICAL, 0, 0, 0, 0, 0, 0, 0, 0, 0, out, high,
        260, 260), -js.error());
    assert.equal(js.invoke('PathAppendW', [OUT, 0]), 0);
    assert.equal(files.path(k.APPEND, 0, out, high, 3, 3, 0, 0, 0, 0, out, high,
        260, 260), k.INVALID_PATH);
    assert.deepEqual(js.units.slice(OUT / 2, OUT / 2 + 4), units.slice(OUT / 2, OUT / 2 + 4));
    assert.deepEqual(state, snapshot);
    assert.deepEqual(units, before);
}
