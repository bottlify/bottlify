/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { INVALID_PARAMETERS, createInvalidParameterWatch } from './invalid-parameter.js';
import { createErrorFunctions } from './errors.js';
import { createUcrtbaseFunctions } from './ucrtbase.js';
import { createMsvcr80Functions } from './msvcr80.js';
import { guestWindow } from './guest-window.fixture.js';
import { declaredTable, longCall } from '../common/long-call.fixture.js';
import { createUcrtMathFunctions, fusedMultiplyAdd } from './ucrt-math.js';
import { moduleKeyOf } from '../../../process/libraries.js';

const ERRNO = 0x100;
const FMODE = 0x104;
const IOB = 0x1000;

/**
 * The universal runtime over a stand-in for the 2005 runtime's table: the
 * formatter prints the text kept at the format's address, and the heap hands
 * out blocks from a counter, so what is checked is the runtime's own part.
 *
 * @param {Record<number, string>} [texts]  the text each format address prints
 * @param {{ watched?: boolean }} [options]  with msvcrt's invalid-parameter
 *     watch, ending the process into `called`
 */
function setup(texts = {}, { watched = false } = {}){
    const memory = new Uint8Array(0x10000);
    /** @type {any[]} */
    const called = [];
    let next = 0x4000;
    /** @param {number} address */
    const readU32 = address=>new DataView(memory.buffer).getUint32(address, true);
    /** @param {number} buffer @param {string} text */
    const writeText = (buffer, text)=>memory.set([...text].map(c=>c.charCodeAt(0)), buffer);
    /** @type {Record<string, any>} */
    const crt = {
        _errno: { handler: ()=>ERRNO },
        __iob_func: { handler: ()=>IOB },
        __p__fmode: { handler: ()=>FMODE },
        _vscprintf: { handler: (/** @type {number[]} */ [format])=>texts[format].length },
        // msvcrt's: as many characters as fit, terminated only when there is
        // room, -1 when the text does not fit.
        _vsnprintf: {
            /** @param {number[]} args */
            handler: ([buffer, count, format])=>{
                const text = texts[format];
                writeText(buffer, text.slice(0, count));
                if (text.length < count)
                {
                    memory[buffer + text.length] = 0;
                }
                return text.length <= count ? text.length : -1;
            },
        },
        // The same in units; asked with no buffer, the length alone.
        _vsnwprintf: {
            /** @param {number[]} args */
            handler: ([buffer, , format])=>{
                assert.equal(buffer, 0, 'the guest code writes the wide texts');
                return texts[format].length;
            },
        },
        realloc: {
            /** @param {number[]} args */
            handler: ([block, bytes])=>{
                const grown = next;
                next += bytes;
                if (block !== 0)
                {
                    memory.copyWithin(grown, block, block + bytes);
                }
                return grown;
            },
        },
        free: { handler: (/** @type {number[]} */ [block])=>called.push(['free', block]) },
        _invalid_parameter_noinfo: { handler: ()=>called.push('ended') },
        _XcptFilter: { handler: ()=>0 },
        atexit: { handler: ()=>0 },
        fread: { handler: (/** @type {number[]} */ args)=>{
            called.push(['fread', ...args]);
            return args[2];
        } },
        exit: { handler: (/** @type {number[]} */ [code])=>called.push(['exit', code]) },
        _Getdays: { handler: ()=>{
            writeText(0x3000, ':Sun:Sunday\0');
            return 0x3000;
        } },
        malloc: { handler: (/** @type {number[]} */ [bytes])=>{
            const block = next;
            next += bytes;
            return block;
        } },
        ...watched ? { [INVALID_PARAMETERS]: {
            watch: createInvalidParameterWatch(),
            exitProcess: (/** @type {number} */ code)=>called.push(['ended', code]),
            report: (/** @type {string} */ api, /** @type {string} */ detail,
                /** @type {string} */ kind)=>called.push([kind, api, detail]),
        } } : {},
    };
    // The texts in memory too, where the printers in the guest read their formats.
    for (const [at, text] of Object.entries(texts))
    {
        writeText(Number(at), `${text}\0`);
    }
    const ucrt = createUcrtbaseFunctions(crt, {
        guest: guestWindow(memory),
        callGuest: (entry, args)=>{
            called.push(['guest', entry, ...args]);
            return 0;
        },
    });
    /** @param {number} at */
    const textAt = at=>{
        const end = memory.indexOf(0, at);
        return String.fromCharCode(...memory.slice(at, end));
    };
    return { ucrt, memory, called, readU32, textAt };
}

test('the API sets of the universal runtime are ucrtbase, as the schema has them', ()=>{
    assert.equal(moduleKeyOf('api-ms-win-crt-stdio-l1-1-0.dll'), 'ucrtbase');
    assert.equal(moduleKeyOf('API-MS-WIN-CRT-RUNTIME-L1-1-0.DLL'), 'ucrtbase');
    assert.equal(moduleKeyOf('C:\\Windows\\System32\\api-ms-win-crt-math-l1-1-0.dll'), 'ucrtbase');
    assert.equal(moduleKeyOf('ucrtbase.dll'), 'ucrtbase');
    assert.equal(moduleKeyOf('api-ms-win-core-synch-l1-2-0.dll'), 'kernel32',
        'a core set is kernel32\'s (apisets.itest.js)');
});

test('__acrt_iob_func indexes the runtime\'s FILE records', ()=>{
    const { ucrt } = setup();
    assert.deepEqual([0, 1, 2].map(index=>ucrt.__acrt_iob_func.handler([index])),
        [IOB, IOB + 32, IOB + 64]);
});

/**
 * What each style of the counted printers leaves of "abcdef" in a buffer of so many characters
 * filled with '#', and answers: as Windows' universal runtime does.
 *
 * @type {[style: string, options: number, count: number, answer: number, left: string][]}
 */
const COUNTED = [
    // swprintf and its like: terminated whatever the room, and a text cut is -2.
    ...[0x0, 0x10, 0x20].flatMap(also=>/** @type {[string, number, number, number, string][]} */ ([
        ['cut', also, 4, -2, 'abc\0####'], ['one short', also, 6, -2, 'abcde\0##'],
        ['just room', also, 7, 6, 'abcdef\0#'],
        ['room for the end alone', also, 1, -2, '\0#######'],
        ['no room', also, 0, -1, '########']])),
    // _snprintf and _vsnprintf: what fits, an end only where there is room for it, and -1.
    ['legacy, cut', 0x1, 4, -1, 'abcd####'], ['legacy, just fits', 0x1, 6, 6, 'abcdef##'],
    ['legacy, room', 0x1, 7, 6, 'abcdef\0#'], ['legacy, no room', 0x1, 0, -1, '########'],
    // C99's snprintf: the length it would have had.
    ['standard, cut', 0x2, 4, 6, 'abc\0####'], ['standard, room', 0x2, 7, 6, 'abcdef\0#'],
    ['standard, no room', 0x2, 0, 6, '########'],
];

for (const [name, unit] of /** @type {const} */ ([['__stdio_common_vsprintf', 1],
    ['__stdio_common_vswprintf', 2]]))
{
    test(`${name} ends, cuts and answers as its options say`, ()=>{
        const [format, buffer, empty] = [0x200, 0x2000, 0x280];
        const { ucrt, memory } = setup({ [format]: 'abcdef', [empty]: '' });
        const put = (/** @type {number} */ at, /** @type {string} */ text)=>[...text].forEach(
            (c, k)=>{
                memory[at + k * unit] = c.charCodeAt(0);
                memory.fill(0, at + k * unit + 1, at + (k + 1) * unit);
            });
        put(format, 'abcdef\0');
        put(empty, '\0');
        const print = (/** @type {number} */ options, /** @type {number} */ to,
            /** @type {number} */ count, from = format)=>
            ucrt[name].handler([options, 0, to, count, from, 0, 0]);
        const left = ()=>Array.from({ length: 8 }, (_, k)=>
            String.fromCharCode(memory[buffer + k * unit])).join('');
        for (const [style, options, count, answer, text] of COUNTED)
        {
            put(buffer, '########');
            assert.equal(print(options, buffer, count), answer, style);
            assert.equal(left(), text, style);
        }
        for (const options of [0, 1, 2])
        {
            assert.equal(print(options, 0, 0), 6, 'no buffer: the length it needs');
            assert.equal(print(options, 0, 4), -1, 'no buffer, and room in it');
            put(buffer, '########');
            assert.equal(print(options, buffer, 1, empty), 0);
            assert.equal(left(), '\0#######');
        }
        assert.equal(print(0, buffer, 0, empty), -1, 'no room for the end of nothing');
        assert.equal(print(1, buffer, 0, empty), 0);
    });
}

test('a DLL\'s exit table grows as it is registered to, and runs last first, once', async()=>{
    const { ucrt, called, readU32 } = setup();
    const table = 0x300;
    assert.equal(ucrt._initialize_onexit_table.handler([table]), 0);
    assert.deepEqual([readU32(table), readU32(table + 4), readU32(table + 8)], [0, 0, 0]);
    for (let fn = 1; fn <= 9; fn++)
    {
        assert.equal(ucrt._register_onexit_function.handler([table, 0x7000 + fn]), 0);
    }
    const first = readU32(table);
    assert.equal(readU32(table + 4) - first, 9 * 4, 'nine entries, past the first block of eight');

    assert.equal(await ucrt._execute_onexit_table.handler([table]), 0);
    assert.deepEqual(called.filter(entry=>entry[0] === 'guest').map(entry=>entry[1]),
        [9, 8, 7, 6, 5, 4, 3, 2, 1].map(fn=>0x7000 + fn));
    assert.deepEqual(called.filter(entry=>entry[0] === 'free'), [['free', first]]);
    assert.deepEqual([readU32(table), readU32(table + 4), readU32(table + 8)], [0, 0, 0],
        'emptied, so a second run calls nothing');
    assert.equal(ucrt._register_onexit_function.handler([0, 1]), -1, 'no table');
});

test('an invalid parameter reaches the handler installed, the thread\'s first, or ends the process',
    async()=>{
        const { ucrt, called, readU32 } = setup({}, { watched: true });
        // A refusal with no handler: the process ends as _invoke_watson ends
        // it, said as an error naming the function and its arguments.
        await ucrt._set_fmode.handler([0x1234]);
        assert.deepEqual(called.at(-1), ['ended', 0xc0000417]);
        assert.match(called.at(-2)[2], /^_set_fmode\(0x1234\): an invalid parameter/);
        assert.equal(called.at(-2)[0], 'loss');

        called.length = 0;
        assert.equal(ucrt._set_invalid_parameter_handler.handler([0x5000]), 0);
        assert.equal(ucrt._get_invalid_parameter_handler.handler([]), 0x5000);
        assert.equal(await ucrt._set_fmode.handler([0x1234]), 22,
            'the function answers its failure after the handler');
        assert.equal(readU32(ERRNO), 22);
        assert.deepEqual(called, [['guest', 0x5000, 0, 0, 0, 0, 0]],
            'called with nothing known, as a release runtime calls it');
        assert.equal(ucrt._set_fmode.handler([0x8000]), 0, 'an argument it takes calls nothing');
        assert.equal(called.length, 1);

        called.length = 0;
        assert.equal(ucrt._set_thread_local_invalid_parameter_handler.handler([0x6000]), 0);
        assert.equal(ucrt._get_thread_local_invalid_parameter_handler.handler([]), 0x6000);
        await ucrt._invalid_parameter_noinfo.handler([]);
        assert.deepEqual(called, [['guest', 0x6000, 0, 0, 0, 0, 0]], 'the thread\'s own first');

        called.length = 0;
        await ucrt._invalid_parameter.handler([0x10, 0x20, 0x30, 7, 0]);
        assert.deepEqual(called, [['guest', 0x6000, 0x10, 0x20, 0x30, 7, 0]],
            '_invalid_parameter hands on the details it was given');
        assert.equal(ucrt._set_invalid_parameter_handler.handler([0]), 0x5000, 'the one before');
    });

test('_set_fmode takes the modes there are, and _get_fmode reads the same variable', ()=>{
    const { ucrt, readU32 } = setup();
    assert.equal(ucrt._set_fmode.handler([0x8000]), 0);
    assert.equal(readU32(FMODE), 0x8000);
    const out = 0x400;
    assert.equal(ucrt._get_fmode.handler([out]), 0);
    assert.equal(readU32(out), 0x8000);
    assert.equal(ucrt._set_fmode.handler([0x1234]), 22, 'EINVAL');
    assert.equal(readU32(ERRNO), 22);
    assert.equal(ucrt._get_fmode.handler([0]), 22);
});

test('_get_stream_buffer_pointers names the record\'s base, position and count fields', ()=>{
    const { ucrt, readU32 } = setup();
    const stream = 0x2000;
    assert.equal(ucrt._get_stream_buffer_pointers.handler([stream, 0x500, 0x504, 0x508]), 0);
    assert.deepEqual([readU32(0x500), readU32(0x504), readU32(0x508)],
        [stream + 8, stream, stream + 4], '_base, _ptr and _cnt of msvcrt\'s _iobuf');
    assert.equal(ucrt._get_stream_buffer_pointers.handler([0, 0x500, 0x504, 0x508]), 22,
        'no stream: EINVAL');
});

test('fread_s reads as fread does, and refuses a request larger than its buffer', ()=>{
    const { ucrt, called, readU32, memory } = setup();
    assert.equal(ucrt.fread_s.handler([0x2000, 16, 4, 4, 0x3000]), 4);
    assert.deepEqual(called.at(-1), ['fread', 0x2000, 4, 4, 0x3000]);
    memory.fill(0xff, 0x2000, 0x2010);
    assert.equal(ucrt.fread_s.handler([0x2000, 15, 4, 4, 0x3000]), 0, 'sixteen bytes into 15');
    assert.equal(readU32(ERRNO), 34, 'ERANGE');
    assert.deepEqual([...memory.slice(0x2000, 0x2010)], [...new Array(15).fill(0), 0xff],
        'the buffer cleared');
});

test('exit calls the exe\'s thread-local callback first, told the process detaches', async()=>{
    const { ucrt, called } = setup();
    ucrt._register_thread_local_exe_atexit_callback.handler([0x7100]);
    await ucrt.exit.handler([3]);
    assert.deepEqual(called, [['guest', 0x7100, 0, 0, 0], ['exit', 3]]);
    await ucrt.exit.handler([4]);
    assert.deepEqual(called.at(-1), ['exit', 4], 'and once only');
});

test('_W_Getdays widens the names _Getdays lists, the narrow list freed', ()=>{
    const { ucrt, called, memory } = setup();
    const at = ucrt._W_Getdays.handler([]);
    const units = new Uint16Array(memory.slice(at, at + 24).buffer);
    assert.equal(String.fromCharCode(...units.slice(0, units.indexOf(0))), ':Sun:Sunday');
    assert.deepEqual(called.at(-1), ['free', 0x3000]);
});

test('C99\'s 64-bit readings are the runtime\'s own, narrow and wide', ()=>{
    const wide = { handler: ()=>1 };
    const wideUnsigned = { handler: ()=>2 };
    const narrow = { handler: ()=>3 };
    const crt = /** @type {any} */ ({ _strtoi64: narrow, _strtoui64: narrow, _wcstoi64: wide,
        _wcstoui64: wideUnsigned });
    const ucrt = createUcrtbaseFunctions(crt, /** @type {any} */ ({
        guest: guestWindow(new Uint8Array(16)) }));
    assert.equal(ucrt.wcstoll, wide);
    assert.equal(ucrt.wcstoull, wideUnsigned);
    assert.equal(ucrt.strtoll, narrow);
});

test('lround and lroundf round half away from zero; a value no long holds is 0 and EDOM', ()=>{
    /** @type {number[]} */
    const errnos = [];
    const crt = /** @type {any} */ ({ _errno: { handler: ()=>0x9000 } });
    // Each errno the calls set, as the runtime writes it.
    const guest = { ...guestWindow(new Uint8Array(16)),
        set32: (/** @type {number} */ _at, /** @type {number} */ value)=>errnos.push(value | 0) };
    const ucrt = /** @type {any} */ (createUcrtbaseFunctions(crt, /** @type {any} */ ({
        guest, fpu: { push: ()=>{}, pop: ()=>0 } })));
    const words = (/** @type {number} */ x)=>{
        const view = new DataView(new ArrayBuffer(8));
        view.setFloat64(0, x, true);
        return [view.getUint32(0, true), view.getUint32(4, true)];
    };
    assert.equal(ucrt.lround.handler(words(2.5)), 3);
    assert.equal(ucrt.lround.handler(words(-2.5)), -3);
    assert.equal(ucrt.lround.handler(words(1e12)), 0);
    assert.deepEqual(errnos, [33], 'EDOM');
    const single = new DataView(new ArrayBuffer(4));
    single.setFloat32(0, -0.5, true);
    assert.equal(ucrt.lroundf.handler([single.getUint32(0, true)]), -1);
});

test('rint and nearbyint round as the control word says, SSE\'s at 64 bits', ()=>{
    const view = new DataView(new ArrayBuffer(8));
    const values = [2.5, 3.5, -2.5, 0.49999999999999994, -0.2, 2 ** 53 - 1, -Infinity];
    const wanted = [[2, 4, -2, 0, -0, 2 ** 53 - 1, -Infinity],
        [2, 3, -3, 0, -1, 2 ** 53 - 1, -Infinity], [3, 4, -2, 1, -0, 2 ** 53 - 1, -Infinity],
        [2, 3, -2, 0, -0, 2 ** 53 - 1, -Infinity]];
    for (const pointerSize of /** @type {const} */ ([4, 8]))
    {
        wanted.forEach((answers, mode)=>{
            let answered = NaN;
            const table = createUcrtMathFunctions(/** @type {any} */ ({ errno: ()=>{},
                guest: guestWindow(new Uint8Array(16), { pointerSize }),
                fpu: { setResult: (/** @type {number} */ value)=>{
                    answered = value;
                }, controlWord: ()=>(pointerSize === 4 ? mode : 0) << 10 | 0x37f,
                mxcsr: ()=>(pointerSize === 8 ? mode : 0) << 13 | 0x1f80 } }));
            assert.deepEqual(values.map(x=>{
                view.setFloat64(0, x, true);
                table[mode % 2 ? 'rint' : 'nearbyint'].handler([view.getInt32(0, true),
                    view.getInt32(4, true)]);
                return answered;
            }), answers, `mode ${mode} at ${pointerSize * 8} bits`);
        });
    }
});

test('fma rounds once: the error of a product is kept, ties go to even, floats round as'
    + ' floats', ()=>{
    /** @param {number[]} xyz */
    const double = (...xyz)=>fusedMultiplyAdd(xyz[0], xyz[1], xyz[2], 53, -1074);
    assert.equal(double(0.1, 10, -1), 5.551115123125783e-17, 'what 0.1 * 10 - 1 loses');
    assert.equal(double(2 ** -1074, 0.5, 2 ** -1074), 2 ** -1073, 'a tie below the least ulp');
    assert.equal(double(1e308, 10, -1e308), Infinity);
    assert.ok(Object.is(double(-1, 1, 1), 0), 'an exact zero sum is +0');
    assert.ok(Number.isNaN(double(Infinity, 0, 1)));
    const f = Math.fround;
    // (1 + 2^-23)^2 - 1 is 2^-22 + 2^-46: half a float ulp past 2^-22, rounded to even.
    assert.equal(fusedMultiplyAdd(f(1 + 2 ** -23), f(1 + 2 ** -23), -1, 24, -149), 2 ** -22);
    assert.equal(fusedMultiplyAdd(f(0.1), 10, -1, 24, -149), 1.4901161193847656e-8);
});

test('ilogb is the exponent as an int; zero and NaN have their own answers', ()=>{
    const crt = /** @type {any} */ ({ _errno: { handler: ()=>0x9000 } });
    const ucrt = /** @type {any} */ (createUcrtbaseFunctions(crt, /** @type {any} */ ({
        guest: guestWindow(new Uint8Array(16)), fpu: { push: ()=>{}, pop: ()=>0 } })));
    const words = (/** @type {number} */ x)=>{
        const view = new DataView(new ArrayBuffer(8));
        view.setFloat64(0, x, true);
        return [view.getUint32(0, true), view.getUint32(4, true)];
    };
    assert.equal(ucrt.ilogb.handler(words(1)), 0);
    assert.equal(ucrt.ilogb.handler(words(0.75)) | 0, -1);
    assert.equal(ucrt.ilogb.handler(words(2 ** -1074)) | 0, -1074, 'a subnormal, as if normal');
    assert.equal(ucrt.ilogb.handler(words(0)) | 0, -2147483648);
    assert.equal(ucrt.ilogb.handler(words(NaN)), 2147483647);
    const single = new DataView(new ArrayBuffer(4));
    single.setFloat32(0, 1024, true);
    assert.equal(ucrt.ilogbf.handler([single.getUint32(0, true)]), 10);
});

test('an _o_ name is the same entry as the plain one', ()=>{
    const { ucrt } = setup();
    assert.equal(ucrt._o_malloc, ucrt.malloc);
    assert.equal(ucrt._o__execute_onexit_table, ucrt._execute_onexit_table);
});

test('at 64 bits past 4 GiB: a pointer whose low dword is zero is no null', ()=>{
    const base = 0x100000000;
    const bytes = new Uint8Array(0x1000);
    const guest = guestWindow(bytes, { base, pointerSize: 8 });
    /** @param {number} at @param {string} text */
    const put = (at, text)=>bytes.set([...text, '\0'].map(c=>c.charCodeAt(0)), at - base);
    const errno = base + 0x800;
    const crt = createMsvcr80Functions(/** @type {any} */ ({
        _errno: { handler: ()=>errno } }), { guest });
    // The command line at the window's first byte.
    put(base, '"a b.exe"  -x');
    const ucrt = /** @type {any} */ (createUcrtbaseFunctions(crt, /** @type {any} */ ({
        guest, commandLine: { narrow: ()=>base, wide: ()=>0 } })));
    assert.equal(ucrt._get_narrow_winmain_command_line.handler([]), base + 11,
        'the line past the program\'s name');
    // strtok_s's delimiters at the window's first byte.
    put(base, ',');
    put(base + 0x100, 'one,two');
    const context = base + 0x200;
    assert.equal(crt.strtok_s.handler([base + 0x100, base, context]), base + 0x100);
    assert.equal(guest.ptr(context), base + 0x104, 'carried on past the token, whole');
    assert.equal(guest.u32(errno), 0, 'no EINVAL');
});

test('at 64 bits past 4 GiB: a handler kept, a block made, a slot handed out are whole',
    async()=>{
        const base = 0x140000000;
        const bytes = new Uint8Array(0x1000);
        const guest = guestWindow(bytes, { base, pointerSize: 8 });
        let next = base + 0x100;
        /** @param {number} size */
        const allocate = size=>{
            const at = next;
            next += size + 15 & ~15;
            return at;
        };
        const days = base + 0x800;
        guest.writeAnsi(days, ':Sun:Sunday');
        const crt = /** @type {any} */ ({
            malloc: { handler: (/** @type {number[]} */ [size])=>allocate(size) },
            calloc: { handler: (/** @type {number[]} */ [count, size])=>allocate(count * size) },
            free: { handler: ()=>0 },
            _Getdays: { handler: ()=>days },
            _Getmonths: { handler: ()=>days },
            ...createErrorFunctions(/** @type {any} */ ({ guest, allocate })),
        });
        const ucrt = declaredTable(/** @type {any} */ (createUcrtbaseFunctions(crt,
            /** @type {any} */ ({ guest }))));
        const handler = base + 0x10;
        await longCall(ucrt._set_invalid_parameter_handler, [handler]);
        assert.equal(await longCall(ucrt._get_invalid_parameter_handler, []), BigInt(handler));
        await longCall(ucrt._set_thread_local_invalid_parameter_handler, [handler + 0x10]);
        assert.equal(await longCall(ucrt._get_thread_local_invalid_parameter_handler, []),
            BigInt(handler + 0x10));
        for (const name of ['_W_Getdays', '_W_Getmonths'])
        {
            const wide = Number(await longCall(ucrt[name], []));
            assert.equal(guest.wstr(wide, 64), ':Sun:Sunday', name);
        }
        const names = Number(await longCall(ucrt.___lc_locale_name_func, []));
        assert.ok(names > base && names < base + bytes.length);
        const count = Number(await longCall(ucrt.__sys_nerr, []));
        assert.ok(guest.u32(count) > 0, 'how many messages, through the whole address');
    });
