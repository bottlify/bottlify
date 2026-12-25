/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The C runtimes' forms of printf and scanf, each made from what its name says: `v` for a
 * list, where the text goes or comes from, `w`, how strict it is, `_l` for a locale. What each
 * answers over its limits is as a 2013 runtime of Microsoft's does (`textforms.c`).
 */

import { wholeAddress } from '../common/pointers.js';
import { EINVAL, ENOMEM, ERANGE } from './globals.js';
import { cdecl, variadic, VARIADIC_SLOTS } from './cdecl.js';
import { formatHolds, MAX_STRING } from './format.js';
import { runScan, SCAN_EOF } from './scan.js';

const NAME = /^_*(v?)(sn|sc|[fsc]?)(w?)(printf|scanf)(?:_([spc]))?(_l)?$/;

/** The count that asks a secure printer to cut the text to the buffer. */
const TRUNCATE = 0xffffffff;

/** @param {string} text */
const names = text=>text.trim().split(/\s+/);

/** What every one of these runtimes exports beside those with code in the guest. */
export const TEXT_FORMS = names(`
    _cprintf _cprintf_l _cwprintf _cwprintf_l _fprintf_l _fprintf_p _fprintf_p_l _fprintf_s_l
    _fscanf_l _fscanf_s_l _fwprintf_l _fwprintf_p _fwprintf_p_l _fwprintf_s_l _fwscanf_l
    _fwscanf_s_l _scanf_l _scanf_s_l _scprintf_l _scprintf_p_l _scwprintf_l
    _scwprintf_p_l _snprintf_c _snprintf_c_l _snprintf_l _snprintf_s_l _snscanf
    _snscanf_l _snscanf_s _snscanf_s_l _snwprintf_l _snwprintf_s _snwprintf_s_l _snwscanf
    _snwscanf_l _snwscanf_s _snwscanf_s_l _sprintf_l _sprintf_p_l _sprintf_s_l _sscanf_l
    _sscanf_s_l _swprintf_c _swprintf_c_l _swprintf_p_l _swprintf_s_l _swscanf_l _swscanf_s_l
    _vcprintf _vcprintf_l _vcwprintf _vcwprintf_l _vfprintf_l _vfprintf_p _vfprintf_p_l
    _vfprintf_s_l _vfwprintf_l _vfwprintf_p _vfwprintf_p_l _vfwprintf_s_l _vscprintf_l
    _vscprintf_p_l _vscwprintf_l _vscwprintf_p_l _vsnprintf_c _vsnprintf_c_l _vsnprintf_l
    _vsnprintf_s_l _vsnwprintf_l _vsnwprintf_s _vsnwprintf_s_l _vsprintf_l _vsprintf_p
    _vsprintf_p_l _vsprintf_s_l _vswprintf_c _vswprintf_c_l _vswprintf_l _vswprintf_p_l
    _vswprintf_s_l _vwprintf_l _wprintf_l _wscanf_l _wscanf_s_l fprintf_s fscanf_s fwprintf_s
    fwscanf fwscanf_s printf_s scanf scanf_s sscanf_s swscanf swscanf_s vfprintf_s
    vfwprintf_s vprintf_s vwprintf_s wprintf_s wscanf wscanf_s
`);

/** What Visual C++ 2005's added, and the wide scans, which answer otherwise since. */
export const LATER_TEXT_FORMS = names(`
    __swprintf_l __vswprintf_l _cprintf_p _cprintf_p_l _cprintf_s _cprintf_s_l _cwprintf_p
    _cwprintf_p_l _cwprintf_s _cwprintf_s_l _printf_l _printf_p _printf_p_l _printf_s_l
    _scprintf_p _scwprintf_p _snwscanf _snwscanf_l _snwscanf_s _snwscanf_s_l _sprintf_p
    _swprintf_p _swscanf_l _swscanf_s_l _vcprintf_p _vcprintf_p_l _vcprintf_s _vcprintf_s_l
    _vcwprintf_p _vcwprintf_p_l _vcwprintf_s _vcwprintf_s_l _vprintf_l _vprintf_p _vprintf_p_l
    _vprintf_s_l _vscprintf_p _vscwprintf_p _vswprintf_p _vwprintf_p _vwprintf_p_l _vwprintf_s_l
    _wprintf_p _wprintf_p_l _wprintf_s_l swscanf swscanf_s
`);

/** What Visual C++ 2013's added, and the counted forms, which set errno since. */
export const FORMS_2013 = names(`
    _snprintf_l _snwprintf_l _vsnprintf_l _vsnwprintf_l
    vfscanf vfscanf_s vfwscanf vfwscanf_s vscanf vscanf_s vsscanf vsscanf_s vswscanf vswscanf_s
    vwscanf vwscanf_s
`);

/** @typedef {import('../common/text.js').Text} Text */

/**
 * A FILE's text written and scanned, the standard one's by null.
 *
 * @typedef {{ write: (file: number | null, characters: Text, text: () => string) => number,
 *     scan: (file: number | null, format: string, nextPointer: (index: number) => number,
 *         how: { wide: boolean, secure: boolean, tooLong: () => void }) =>
 *         number | Promise<number> }} Streams
 */

/**
 * `errno`'s `refused`: the runtime's handler of invalid parameters hears of it, as it does of
 * every EINVAL; `text` is a format's; `values` the slots a `va_list` points at.
 *
 * @typedef {{ guest: import('../common/guest.js').Guest, store: import('./scan.js').ScanStore,
 *     errno: (code: number, refused?: boolean) => void, values: (list: number) => number[],
 *     text: (format: number, values: number[], characters: Text, positional: boolean) => string,
 *     toConsole: (text: string) => void, streams: () => Streams | null }} TextHost
 */

/**
 * @param {TextHost} host
 * @returns {<N extends string>(names: readonly N[], year?: number) => Record<N, any>}
 *     The entries of those names, of the runtime of a year: since 2005 a wide scan answers EOF
 *     at the end of the input, in 2013's a text cut short sets errno.
 */
export function createTextForms(host){
    const { guest, errno } = host;

    const refuse = ()=>{
        errno(EINVAL);
        return -1;
    };

    /** @param {number} buffer @param {string} text @param {Text} characters */
    const put = (buffer, text, characters)=>guest.setBytes(wholeAddress(buffer),
        characters.encode(text));

    /** @param {number} buffer @param {Text} characters */
    const empty = (buffer, { unit })=>guest.fill(wholeAddress(buffer), 0, unit);

    /**
     * The buffer's printers by how strict they are. A text that does not fit: `_s` empties the
     * buffer and calls it an invalid parameter, `_p` keeps what fits, and so does `_c` but in
     * the one form with neither a list nor a locale (`emptied`), which empties it.
     *
     * @type {Record<string, (buffer: number, room: number, text: string, characters: Text,
     *     emptied: boolean, count: number) => number>}
     */
    const bounded = {
        s: (buffer, room, text, characters, _emptied, count)=>{
            const limit = Math.min(count, room - 1);
            const cut = count === TRUNCATE || count < room;
            put(buffer, `${text.slice(0, limit)}\0`, characters);
            if (text.length <= limit)
            {
                return text.length;
            }
            if (!cut)
            {
                empty(buffer, characters);
                errno(ERANGE, true);
            }
            return -1;
        },
        p: (buffer, room, text, characters)=>{
            if (room > 0)
            {
                put(buffer, `${text.slice(0, room - 1)}\0`, characters);
            }
            if (text.length < room)
            {
                return text.length;
            }
            errno(ERANGE);
            return -1;
        },
        c: (buffer, room, text, characters, emptied)=>{
            if (!emptied || text.length < room)
            {
                return bounded.p(buffer, room, text, characters, emptied, 0);
            }
            put(buffer, text.slice(0, room), characters);
            empty(buffer, characters);
            errno(ERANGE);
            return -1;
        },
        // The terminator only where there is room for it.
        '': (buffer, room, text, characters)=>{
            put(buffer, `${text}\0`.slice(0, room), characters);
            return text.length > room ? -1 : text.length;
        },
    };

    /**
     * A format's text, made when it is asked for.
     *
     * @param {number} format @param {() => number[]} values @param {Text} characters
     * @param {boolean} positional
     */
    const textOf = (format, values, characters, positional)=>()=>
        host.text(format, values(), characters, positional);

    /** The pointers of a scan, one after another. @param {(index: number) => number} pointer */
    const inTurn = pointer=>{
        let taken = 0;
        return ()=>pointer(taken++);
    };

    /**
     * @param {string} to @param {Text} characters @param {string} how @param {boolean} emptied
     * @param {number} year
     * @returns {(args: number[], values: () => number[]) => number}
     */
    const printer = (to, characters, how, emptied, year)=>(args, values)=>{
        const format = args[args.length - 1];
        const strict = how === 's' || how === 'p';
        const toBuffer = to === 's' || to === 'sn';
        const [buffer] = args;
        const sized = to === 'sn' || (toBuffer && how !== '');
        const room = sized ? args[1] >>> 0 : TRUNCATE;
        const count = to === 'sn' && how === 's' ? args[2] >>> 0 : room;
        const nowhere = toBuffer && wholeAddress(buffer) === 0;
        if (wholeAddress(format) === 0)
        {
            return refuse();
        }
        if (nowhere && how === 's' && to === 'sn' && room === 0 && count === 0)
        {
            return 0;
        }
        if (nowhere ? room !== 0 || how === 's' : how === 's' && room === 0)
        {
            return refuse();
        }
        if (strict && !formatHolds(characters.read(format, MAX_STRING), how === 'p'))
        {
            if (toBuffer && how === 's')
            {
                empty(buffer, characters);
            }
            return refuse();
        }
        const text = textOf(format, values, characters, how === 'p');
        if (to === '' || to === 'f')
        {
            return host.streams()?.write(to === 'f' ? buffer : null, characters, text) ?? -1;
        }
        const made = text();
        if (to === 'c')
        {
            host.toConsole(made);
        }
        if (!toBuffer || nowhere)
        {
            return made.length;
        }
        if (!sized)
        {
            put(buffer, `${made}\0`, characters);
            return made.length;
        }
        if (how === '' && year >= 2013 && made.length >= room)
        {
            errno(ERANGE);
        }
        return bounded[how](buffer, room, made, characters, emptied, count);
    };

    /**
     * @param {string} from @param {Text} characters @param {boolean} secure @param {number} year
     * @returns {(args: number[], pointer: (index: number) => number) => number | Promise<number>}
     */
    const scanner = (from, characters, secure, year)=>(args, pointer)=>{
        const format = args[args.length - 1];
        const ofStream = from === '' || from === 'f';
        if (wholeAddress(format) === 0 || (!ofStream && wholeAddress(args[0]) === 0))
        {
            return refuse();
        }
        const how = { wide: characters.wide, secure, tooLong: ()=>errno(ENOMEM) };
        if (ofStream)
        {
            return host.streams()?.scan(from === 'f' ? args[0] : null,
                characters.read(format, MAX_STRING), pointer, how) ?? SCAN_EOF;
        }
        const input = characters.read(args[0], MAX_STRING);
        const assigned = runScan(from === 'sn' ? input.slice(0, args[1] >>> 0) : input,
            characters.read(format, MAX_STRING), inTurn(pointer), host.store,
            { ...how, pointerBytes: guest.pointerSize });
        return characters.wide && year < 2005 && assigned === SCAN_EOF ? 0 : assigned;
    };

    /**
     * A list as a call's own arguments: no more of its pointers than a call has.
     *
     * @param {number} list @returns {import('./cdecl.js').Rest}
     */
    const listed = list=>({
        slots: ()=>host.values(list),
        pointer: index=>(index < VARIADIC_SLOTS
            ? guest.ptr(wholeAddress(list) + index * guest.pointerSize) : 0),
    });

    /** @param {string} name @param {number} year */
    const form = (name, year)=>{
        const parts = NAME.exec(name);
        if (!parts)
        {
            throw new Error(`text forms: ${name} is not a printf or a scanf`);
        }
        const [, v, at, w, verb, how = '', locale] = parts;
        const characters = w ? guest.W : guest.A;
        const type = w ? 'wchar_t *' : 'char *';
        const prints = verb === 'printf';
        const parameters = [
            ...at === 'f' ? ['FILE *stream'] : [],
            ...at === 's' || at === 'sn' ? [`${prints ? '' : 'const '}${type}buffer`] : [],
            ...at === 'sn' || (prints && at === 's' && how) ? ['size_t size'] : [],
            ...prints && at === 'sn' && how === 's' ? ['size_t count'] : [],
            `const ${type}format`,
        ];
        const fixed = parameters.length;
        const sig = `int ${name}(${[...parameters, ...locale ? ['_locale_t locale'] : [],
            v ? 'va_list args' : '...'].join(', ')})`;
        const print = printer(at, characters, how, v === '' && !locale, year);
        const scan = scanner(at, characters, how === 's', year);
        /** @param {number[]} args @param {import('./cdecl.js').Rest} rest */
        const run = (args, rest)=>(prints ? print(args.slice(0, fixed), rest.slots)
            : scan(args.slice(0, fixed), rest.pointer));
        return { ...v ? cdecl(sig, args=>run(args, listed(args[args.length - 1])))
            : variadic(sig, run), noRoom: -1 };
    };

    return (wanted, year = 0)=>/** @type {any} */ (Object.fromEntries(wanted.map(
        name=>[name, form(name, year)])));
}
