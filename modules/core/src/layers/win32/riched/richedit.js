/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The rich edit control, as the text it holds.
 *
 * riched32 and riched20 register these classes, and what a program of this
 * era puts in one is almost always a document to be read -- a licence an
 * installer streams in as RTF and asks the person to agree to. So the control
 * is the multi-line edit with what a rich edit adds to its messages: text
 * streamed in through the program's own callback, in RTF or plain, read as the
 * characters it says; the ranges and selections given as CHARRANGE; a
 * background of its own instead of the parent's colour. The formats a program
 * gives characters and paragraphs are kept and answered (`formats.js`), and the
 * links in the text found, but not shown: every character is drawn in the
 * control's one font. What RTF says of them is read past, and streamed out in one.
 */

import { struct } from '../../../system/layout.js';
import { guestFields } from '../../../system/port.js';
import { byteAt, guestInput } from '../kernel32/byte-input.js';
import { ansiByteOf, ansiUnit } from '../kernel32/locale.js';
import { readToEnd } from '../common/stream-read.js';
import {
    CHAR_FORMAT, PARA_FORMAT, changedCharacters, formatOfFont, formatOfStyle, readFormat,
    writeFormat,
} from './format-structures.js';
import { TextFormats } from './formats.js';
import { wordEnd, wordStart } from './links.js';

/** The key riched20's table keeps its OLE side under (`objects.js`): no export, so no string. */
export const RICH_OBJECTS = Symbol('richObjects');

/** The classes, as riched32 (1.0), riched20 (2.0 and 3.0) and msftedit (4.1) name them. */
export const RICHEDIT_CLASSES = ['RichEdit', 'RichEdit20A', 'RichEdit20W', 'RICHEDIT50W'];

/** Where the atoms the classes are spaced by begin, after comctl32's. */
const RICHEDIT_ATOM = 0x8020;

const WM_USER = 0x0400;
const EM_SETSEL = 0x00b1;
const EM_LINEFROMCHAR = 0x00c9;
const EM_LIMITTEXT = 0x00c5;
const EM_EXGETSEL = WM_USER + 52;
const EM_EXLIMITTEXT = WM_USER + 53;
const EM_EXLINEFROMCHAR = WM_USER + 54;
const EM_EXSETSEL = WM_USER + 55;
const EM_GETCHARFORMAT = WM_USER + 58;
const EM_GETOLEINTERFACE = WM_USER + 60;
const EM_GETEVENTMASK = WM_USER + 59;
const EM_GETOPTIONS = WM_USER + 78;
const EM_GETPARAFORMAT = WM_USER + 61;
const EM_HIDESELECTION = WM_USER + 63;
const EM_SELECTIONTYPE = WM_USER + 66;
const EM_SETBKGNDCOLOR = WM_USER + 67;
const EM_SETCHARFORMAT = WM_USER + 68;
const EM_SETEVENTMASK = WM_USER + 69;
const EM_SETOPTIONS = WM_USER + 77;
const EM_SETPARAFORMAT = WM_USER + 71;
const EM_SETTARGETDEVICE = WM_USER + 72;
const EM_SETOLECALLBACK = WM_USER + 70;
const EM_STREAMIN = WM_USER + 73;
const EM_STREAMOUT = WM_USER + 74;
const EM_GETTEXTRANGE = WM_USER + 75;
const EM_AUTOURLDETECT = WM_USER + 91;
const EM_GETTEXTLENGTHEX = WM_USER + 95;
const EM_GETMODIFY = 0x00b8;
const WM_NCDESTROY = 0x0082;
const WM_SETFONT = 0x0030;
const EM_SETFONTSIZE = WM_USER + 223;
const WM_PAINT = 0x000f;
const WM_COMMAND = 0x0111;
/** EM_SELECTIONTYPE's answers. */
const SEL_TEXT = 1;
const SEL_OBJECT = 2;
const SEL_MULTICHAR = 4;
const SEL_MULTIOBJECT = 8;
/** EM_SETEVENTMASK's ENM_UPDATE, and the notification it asks for. */
const ENM_UPDATE = 0x0002;
const EN_UPDATE = 0x0400;

/** EM_STREAMIN's and EM_STREAMOUT's format flags. */
const SF_TEXT = 0x0001;
const SF_RTF = 0x0002;
const SF_TEXTIZED = 0x0004;
const SF_UNICODE = 0x0010;
const SF_USECODEPAGE = 0x0020;
const SFF_SELECTION = 0x8000;
/** EM_SETTEXTEX, its ST_SELECTION flag, and the code page that names UTF-16. */
const EM_SETTEXTEX = WM_USER + 97;
const ST_SELECTION = 0x0002;
const CP_UNICODE = 1200;
/** The most of a text EM_SETTEXTEX reads, against a pointer to no terminator. */
const MAX_SET_TEXT = 1 << 22;

/** The colour a rich edit's background is until EM_SETBKGNDCOLOR: COLOR_WINDOW. */
const COLOR_WINDOW = 5;

/** EDITSTREAM and TEXTRANGE: richedit.h packs its structures by 4 in both widths. */
const editStream = struct([['dwCookie', 'iptr'], ['dwError', 'u32'], ['pfnCallback', 'ptr']],
    { pack: 4 });
const textRange = struct([['cpMin', 'i32'], ['cpMax', 'i32'], ['lpstrText', 'ptr']],
    { pack: 4 });
/** EM_SETCHARFORMAT's and EM_GETCHARFORMAT's wParam; 0 is the control's own format. */
const [SCF_SELECTION, SCF_WORD, SCF_ALL] = [1, 2, 4];
/** What a font set for a script (SCF_ASSOCIATEFONT, SCF_ASSOCIATEFONT2) is asked by. */
const SCF_ASSOCIATED = 0x50;
/** EM_SETPARAFORMAT's wParam for the control's own format, from version 4.1. */
const SPF_SETDEFAULT = 4;
const E_INVALIDARG = 0x80070057;
/** GetSystemDefaultLCID's, the language of a text nobody gave one. */
const LCID_EN_US = 0x0409;
/** The system font, of a control with nothing to draw on. */
const SYSTEM_FONT = { faceName: 'System', em: 13, dpi: 96, weight: 700, italic: 0, underline: 0,
    strikeOut: 0, charSet: 0, pitchAndFamily: 0 };

/** How much of the stream one call of the callback is offered room for. */
const STREAM_CHUNK = 4096;

/** What EM_STREAMOUT says when there is no room for a chunk. */
const E_OUTOFMEMORY = 0x8007000e;

/** A stream longer than this is not a document a person reads; the rest is dropped. */
const MAX_STREAM = 1 << 22;

/**
 * Destinations whose text is no part of the document: tables, properties,
 * pictures and the like. A group opening with one of these words, or with
 * `\*`, is read past whole.
 */
const SKIPPED = new Set([
    'fonttbl', 'colortbl', 'stylesheet', 'info', 'pict', 'object', 'header', 'headerl',
    'headerr', 'headerf', 'footer', 'footerl', 'footerr', 'footerf', 'footnote', 'listtable',
    'listoverridetable', 'rsidtbl', 'generator', 'xmlnstbl', 'themedata', 'colorschememapping',
    'latentstyles', 'datastore', 'fldinst', 'pntxta', 'pntxtb', 'bkmkstart', 'bkmkend',
    'filetbl', 'revtbl', 'mmathPr', 'pgdsctbl',
]);

/** Control words that stand for a character. */
const CHARACTERS = new Map([
    ['par', '\r\n'], ['line', '\r\n'], ['sect', '\r\n'], ['page', '\r\n'], ['row', '\r\n'],
    ['tab', '\t'], ['cell', '\t'], ['emdash', '\u2014'], ['endash', '\u2013'],
    ['bullet', '\u2022'], ['lquote', '\u2018'], ['rquote', '\u2019'],
    ['ldblquote', '\u201c'], ['rdblquote', '\u201d'], ['emspace', ' '], ['enspace', ' '],
]);

/**
 * The text of an RTF document: its characters and its paragraph breaks, as
 * CR LF, without what is no part of the text.
 *
 * Bytes `\'hh` names are in the ANSI page; `\u` gives a character by number
 * and is followed by `\ucN` characters for a reader that cannot take it,
 * which are skipped.
 *
 * @param {import('../kernel32/byte-input.js').ByteInput} bytes
 * @param {boolean} [whole]  Whether it becomes the whole of a control's text: the \par that
 *     ends it is then the last paragraph's own end, which the text does not say.
 * @returns {string}
 */
export function rtfToText(bytes, whole = false){
    let text = '';
    /** Where the text stood after its last \par. */
    let ended = -1;
    /** What a group knows: whether its text is read past, and \uc's count. */
    let state = { skip: false, uc: 1 };
    /** @type {{ skip: boolean, uc: number }[]} */
    const stack = [];
    /** How many characters after a \u are still to be read past. */
    let owed = 0;
    /** Whether the group just opened, so its first word may name a destination. */
    let opening = false;
    /** @param {string | number} what  A character, or a byte of the ANSI page. */
    const put = what=>{
        if (owed > 0)
        {
            owed--;
            return;
        }
        if (state.skip)
        {
            return;
        }
        text += typeof what === 'number' ? String.fromCharCode(ansiUnit(what)) : what;
    };
    for (let at = 0; at < bytes.length; at++)
    {
        const byte = byteAt(bytes, at);
        if (byte === 0x7b)
        {
            stack.push(state);
            state = { ...state };
            opening = true;
            owed = 0;
            continue;
        }
        if (byte === 0x7d)
        {
            state = stack.pop() ?? state;
            opening = false;
            owed = 0;
            continue;
        }
        const wasOpening = opening;
        opening = false;
        if (byte === 0x0d || byte === 0x0a || byte === 0)
        {
            continue;
        }
        if (byte !== 0x5c)
        {
            put(byte);
            continue;
        }
        if (at + 1 >= bytes.length)
        {
            break;
        }
        const next = byteAt(bytes, at + 1);
        const letter = (next >= 0x61 && next <= 0x7a) || (next >= 0x41 && next <= 0x5a);
        if (!letter)
        {
            at++;
            switch (next){
                case 0x27: {
                    const value = Number.parseInt(String.fromCharCode(
                        at + 1 < bytes.length ? byteAt(bytes, at + 1) : 0,
                        at + 2 < bytes.length ? byteAt(bytes, at + 2) : 0), 16);
                    at += 2;
                    if (!Number.isNaN(value))
                    {
                        put(value);
                    }
                    break;
                }
                case 0x2a:
                    // \* -- what follows is a destination a reader may skip.
                    state.skip = true;
                    break;
                case 0x7e:
                    put(' ');
                    break;
                case 0x5f:
                    put('-');
                    break;
                case 0x0d:
                case 0x0a:
                    put('\r\n');
                    break;
                case 0x2d:
                    break;
                default:
                    put(next);
            }
            continue;
        }
        let end = at + 1;
        let word = '';
        while (end < bytes.length)
        {
            const code = byteAt(bytes, end);
            if ((code | 0x20) < 0x61 || (code | 0x20) > 0x7a)
            {
                break;
            }
            word += String.fromCharCode(code);
            end++;
        }
        let number = '';
        if (end < bytes.length && byteAt(bytes, end) === 0x2d)
        {
            number = '-';
            end++;
        }
        while (end < bytes.length)
        {
            const digit = byteAt(bytes, end);
            if (digit < 0x30 || digit > 0x39)
            {
                break;
            }
            number += String.fromCharCode(digit);
            end++;
        }
        // A space after a control word ends it and is no part of the text.
        at = end < bytes.length && byteAt(bytes, end) === 0x20 ? end : end - 1;
        const parameter = number === '' || number === '-' ? null : Number(number);
        if (wasOpening && SKIPPED.has(word))
        {
            state.skip = true;
            continue;
        }
        if (word === 'bin' && parameter !== null)
        {
            at += parameter;
            continue;
        }
        if (word === 'uc' && parameter !== null)
        {
            state.uc = parameter;
            continue;
        }
        if (word === 'u' && parameter !== null)
        {
            put(String.fromCharCode(parameter < 0 ? parameter + 0x10000 : parameter));
            owed = state.uc;
            continue;
        }
        const character = CHARACTERS.get(word);
        if (character !== undefined)
        {
            put(character);
            ended = word === 'par' ? text.length : ended;
        }
    }
    return whole && ended === text.length && text.endsWith('\r\n') ? text.slice(0, -2) : text;
}

/** A character of the text as RTF spells it. @param {string} unit */
const rtfUnit = unit=>{
    const code = unit.charCodeAt(0);
    if (code < 0x80)
    {
        return unit === '\t' ? '\\tab ' : /[\\{}]/.test(unit) ? `\\${unit}` : unit;
    }
    const byte = ansiByteOf(code, -1);
    return byte >= 0 ? `\\'${byte.toString(16).padStart(2, '0')}`
        : `\\u${(code << 16) >> 16}?`;
};

/**
 * A text as an RTF document in one font, and the NUL Windows ends it with. `ended`: the last
 * paragraph's end is a part of it, as it is of a whole document.
 *
 * @param {string} text  Its lines ended by CR LF. @param {boolean} ended
 */
export function textToRtf(text, ended){
    const body = text.split('\r\n').map(line=>line.replace(/[^ -[\]^-z|~]/g, rtfUnit))
        .join('\\par\r\n');
    return '{\\rtf1\\ansi\\deff0\\uc1{\\fonttbl{\\f0\\fnil MS Sans Serif;}}\r\n'
        + `\\pard\\f0\\fs17 ${body}${ended ? '\\par\r\n' : ''}}\r\n\0`;
}

const TWIPS_PER_POINT = 20;
/** The most points a character's size may be: richedit.h's yHeightCharPtsMost. */
const MOST_POINTS = 1638;
/**
 * What sizes go by, up to each: single points, twos, and the sizes past them; tens after 80
 * (EM_SETFONTSIZE, and Wine's editor tests for where each begins).
 */
const SIZE_STEPS = [[12, 1], [28, 2], [36, 8], [48, 12], [72, 24], [80, 8]];

/**
 * A size in points once so many were added: brought to a size there is, away from what it was.
 *
 * @param {number} size @param {number} points
 */
export function sizeAfter(size, points){
    const asked = Math.max(1, Math.min(MOST_POINTS, size + points));
    let start = 0;
    let step = 10;
    for (const [end, by] of SIZE_STEPS)
    {
        if (asked <= end)
        {
            step = by;
            break;
        }
        start = end;
    }
    const steps = (asked - start) / step;
    return points === 0 ? size : Math.min(MOST_POINTS,
        start + (points > 0 ? Math.ceil(steps) : Math.floor(steps)) * step);
}

/** @typedef {ReturnType<typeof import('./objects.js').createRichObjects>} RichObjects */
/** Has the OLE side's code do something, once it is here.
 * @typedef {(use: (objects: RichObjects) => any) => any} WithObjects */

/**
 * The rich edit classes: the multi-line edit, a rich edit's own messages answered first.
 *
 * @param {import('../user32/controls.js').ControlHost & {
 *     call?: (entry: number, args: number[], thread?: unknown) => number | Promise<number> }} host
 * @param {Pick<import('../user32/controls.js').ControlToolkit,
 *     'stateOf' | 'editProc' | 'replaceText' | 'rememberUndo' | 'caretPoint'>} toolkit
 * @param {WithObjects} [withObjects]
 * @returns {{ name: string, procedure: any, atom: number }[]}
 */
export function createRichEditControls(host, toolkit, withObjects){
    const edit = toolkit.editProc;
    const { stateOf, replaceText, rememberUndo, caretPoint } = toolkit;
    const { guest } = host;
    const EDITSTREAM = editStream.at(guest.pointerSize);
    const TEXTRANGE = textRange.at(guest.pointerSize);

    /** From where to where, whichever end the caret is at. @param {any} state */
    const selectionOf = ({ selStart = 0, selEnd = 0 })=>[Math.min(selStart, selEnd),
        Math.max(selStart, selEnd)];

    /** The character format a control has by its font. @param {any} record */
    const ownFormat = record=>formatOfFont(host.draw?.describeFont?.(record.font ?? 0)
        ?? SYSTEM_FONT, LCID_EN_US);

    /** @param {any} value @param {(answer: any) => any} then */
    const after = (value, then)=>(typeof value?.then === 'function'
        ? value.then(then) : then(value));

    /**
     * The text the program's callback hands over, a chunk at a time, until it
     * answers an error or no bytes: read into one guest block that grows
     * (`readToEnd`), freed by the caller once it has read it.
     *
     * @param {number} stream  The EDITSTREAM.
     * @param {unknown} thread
     * @returns {import('../common/stream-read.js').StreamBlock | null
     *     | Promise<import('../common/stream-read.js').StreamBlock | null>}  Null when it failed.
     */
    const readStream = (stream, thread)=>{
        const callback = guest.ptr(stream + EDITSTREAM.pfnCallback);
        const cookie = guest.iptr(stream + EDITSTREAM.dwCookie);
        const { allocate, release, call } = host;
        const count = allocate?.(4) ?? 0;
        if (callback === 0 || count === 0 || !allocate || !call || !release)
        {
            return null;
        }
        guest.set32(stream + EDITSTREAM.dwError, 0);
        /** @param {number} at @param {number} want */
        const read = (at, want)=>{
            guest.set32(count, 0);
            return after(call(callback, [cookie, at, want, count], thread), error=>{
                if ((error >>> 0) !== 0)
                {
                    guest.set32(stream + EDITSTREAM.dwError, error >>> 0);
                    return -1;
                }
                return Math.min(guest.u32(count), want);
            });
        };
        return after(readToEnd({ allocate, free: release, guest }, read,
            { chunk: STREAM_CHUNK, limit: MAX_STREAM }), block=>{
            release(count);
            return block;
        });
    };

    /**
     * Puts text in the control: in place of the selection, the caret after
     * it, or as the whole text, from the top.
     *
     * @param {any} record @param {string} text @param {boolean} selection
     */
    const place = (record, text, selection)=>{
        const state = stateOf(record);
        if (selection)
        {
            const [from, to] = selectionOf(state);
            replaceText(record, from, to, text);
            state.selStart = state.selEnd = from + text.length;
        }
        else
        {
            record.title = text;
            state.formats.filled(text);
            state.selStart = state.selEnd = 0;
            state.firstLine = 0;
        }
        state.modified = false;
        host.invalidate(record);
    };

    /**
     * The terminated text at an address, in the code page EM_SETTEXTEX names:
     * 1200 is UTF-16, anything else the ANSI page. RTF is read as its text.
     *
     * @param {number} address @param {number} codePage
     * @param {boolean} whole  Whether it is to be the control's whole text.
     */
    const textAt = (address, codePage, whole)=>{
        const wide = codePage === CP_UNICODE;
        const length = guest.stringByteLength(address, wide, MAX_SET_TEXT);
        const prefix = wide ? 10 : 5;
        if (length < prefix || guest.text(address, wide, prefix, true) !== '{\\rtf')
        {
            return guest.text(address, wide, length, true);
        }
        if (!wide)
        {
            return rtfToText(guestInput(guest, address, length), whole);
        }
        const units = guestFields(guest, address, length);
        return rtfToText({ length: length / 2, read: i=>ansiByteOf(units.getUint16(i * 2, true)) },
            whole);
    };

    /**
     * EM_STREAMIN: the stream's text in place of the control's, or of its
     * selection with SFF_SELECTION; the answer is how many characters of RTF came in, the end
     * of a line one, and of plain text how many bytes (Wine's editor tests, test_EM_STREAMIN).
     *
     * @param {any} record @param {number} format @param {number} stream @param {unknown} thread
     */
    const streamIn = (record, format, stream, thread)=>after(readStream(stream, thread), block=>{
        if (!block)
        {
            return 0;
        }
        const chosen = (format & SFF_SELECTION) !== 0;
        const rtf = (format & SF_RTF) !== 0;
        if (rtf)
        {
            host.divergence?.('EM_STREAMIN', 'the text of the RTF has the control\'s own format:'
                + ' what the document says of fonts and paragraphs is not kept');
        }
        let text;
        try
        {
            text = rtf ? rtfToText(guestInput(guest, block.at, block.length), !chosen)
                : guest.text(block.at, (format & SF_UNICODE) !== 0, block.length, true);
        }
        finally
        {
            /** @type {NonNullable<typeof host.release>} */ (host.release)(block.at);
        }
        place(record, text, chosen);
        return rtf ? text.replaceAll('\r\n', '\n').length : block.length;
    });

    /**
     * EM_STREAMOUT: the text, or its selection with SFF_SELECTION, handed to the callback a
     * chunk at a time and then once with none, until it answers an error. What the callback
     * takes of a chunk is not looked at, and the answer is what it said last: Wine's editor
     * tests (test_EM_STREAMOUT).
     *
     * @param {any} record @param {number} format @param {number} stream @param {unknown} thread
     */
    const streamOut = async(record, format, stream, thread)=>{
        const callback = guest.ptr(stream + EDITSTREAM.pfnCallback);
        const cookie = guest.iptr(stream + EDITSTREAM.dwCookie);
        const { allocate, release, call } = host;
        if (callback === 0 || !allocate || !release || !call)
        {
            return 0;
        }
        const state = stateOf(record);
        const chosen = (format & SFF_SELECTION) !== 0;
        const [from, to] = selectionOf(state);
        const text = (chosen ? record.title.slice(from, to) : record.title)
            .replace(/\r\n|\r|\n/g, '\r\n');
        const rtf = (format & SF_RTF) !== 0;
        if (rtf)
        {
            host.divergence?.('EM_STREAMOUT', 'the RTF written has one font: formatting and'
                + ' pictures are not kept');
        }
        if ((format & SF_USECODEPAGE) !== 0)
        {
            host.divergence?.('EM_STREAMOUT', 'the code page asked for is not used: the text is'
                + ' in the ANSI page');
        }
        const out = rtf ? textToRtf(text, !chosen
            || state.pastEnd === true && to >= record.title.length) : text;
        const wide = !rtf && (format & SF_UNICODE) !== 0;
        // The count the callback writes, then the chunk.
        const count = allocate(4 + STREAM_CHUNK);
        if (count === 0)
        {
            guest.set32(stream + EDITSTREAM.dwError, E_OUTOFMEMORY);
            return 0;
        }
        guest.set32(stream + EDITSTREAM.dwError, 0);
        try
        {
            const units = STREAM_CHUNK / (wide ? 2 : 1);
            for (let at = 0; ; at += units)
            {
                const written = guest.setText(count + 4, out.slice(at, at + units), wide, units,
                    false);
                guest.set32(count, 0);
                const error = await call(callback, [cookie, count + 4, written * (wide ? 2 : 1),
                    count], thread);
                if ((error >>> 0) !== 0 || written === 0)
                {
                    guest.set32(stream + EDITSTREAM.dwError, error >>> 0);
                    return guest.u32(count);
                }
            }
        }
        finally
        {
            release(count);
        }
    };

    /**
     * EM_SETCHARFORMAT: the control's own format, that of all its text, or that of its selection
     * - of the words it touches with SCF_WORD, of what is typed next where it is empty.
     *
     * @param {any} record @param {number} where @param {number} address
     */
    const setCharacters = (record, where, address)=>{
        const change = readFormat(guest, CHAR_FORMAT, address);
        if (!change)
        {
            return 0;
        }
        const state = stateOf(record);
        /** @type {{ formats: TextFormats }} */
        const { formats } = state;
        host.divergence?.('EM_SETCHARFORMAT', 'the format is kept and answered, and the text'
            + ' drawn in the control\'s one font');
        if ((where & SCF_ASSOCIATED) !== 0 && where <= 0xffff)
        {
            host.divergence?.('EM_SETCHARFORMAT', 'a font is not kept for a script');
            return 0;
        }
        const chosen = where & (SCF_SELECTION | SCF_WORD | SCF_ALL);
        if (chosen === 0)
        {
            formats.changeOwnCharacter(change);
            return 1;
        }
        let [from, to] = selectionOf(state);
        if ((chosen & SCF_ALL) !== 0)
        {
            [from, to] = [0, Infinity];
        }
        else if ((chosen & SCF_WORD) !== 0)
        {
            [from, to] = [wordStart(record.title, from), wordEnd(record.title, to)];
        }
        else if (from === to)
        {
            formats.nextTyped(record.title, from, was=>changedCharacters(was, change));
            return 1;
        }
        rememberUndo(record);
        formats.characters(from, to, was=>changedCharacters(was, change));
        state.modified = true;
        return 1;
    };

    /**
     * EM_SETFONTSIZE: each size there is in the selection made so many points larger, or what is
     * typed next.
     *
     * @param {any} record @param {number} points
     */
    const growCharacters = (record, points)=>{
        /** @type {{ formats: TextFormats }} */
        const { formats } = stateOf(record);
        const [from, to] = selectionOf(stateOf(record));
        /** @param {import('./format-structures.js').Format} was */
        const grown = was=>({ ...was,
            yHeight: sizeAfter(was.yHeight / TWIPS_PER_POINT, points) * TWIPS_PER_POINT });
        if (from === to)
        {
            formats.nextTyped(record.title, from, grown);
            return 1;
        }
        rememberUndo(record);
        formats.characters(from, to, grown);
        return 1;
    };

    /**
     * EM_SETPARAFORMAT, for the paragraphs the selection touches.
     *
     * @param {any} record @param {number} where @param {number} address
     */
    const setParagraphs = (record, where, address)=>{
        const change = readFormat(guest, PARA_FORMAT, address);
        if (!change)
        {
            return 0;
        }
        const state = stateOf(record);
        host.divergence?.('EM_SETPARAFORMAT', 'the format is kept and answered, and the text'
            + ' drawn from the left without it');
        if (where === SPF_SETDEFAULT)
        {
            state.formats.changeOwnParagraph(change);
            return 1;
        }
        rememberUndo(record);
        const [from, to] = selectionOf(state);
        state.formats.paragraphsOf(record.title, from, to, change);
        return 1;
    };

    /**
     * EM_SETSEL. A selection to -1, or past the text, takes the last paragraph's end with it,
     * which the text itself does not hold.
     *
     * @param {any} record @param {any} message @param {unknown} thread
     */
    const choose = (record, message, thread)=>{
        const end = message.lParam | 0;
        stateOf(record).pastEnd = end < 0 || end > record.title.length;
        return edit(record, { ...message, message: EM_SETSEL }, thread);
    };

    /**
     * The OLE side of a control, made when a program first asks for it, and what is asked of it.
     *
     * @param {any} record
     * @param {(objects: RichObjects,
     *     ole: import('./objects.js').RichOle) => any} use
     */
    const withOle = (record, use)=>withObjects?.(objects=>{
        const state = stateOf(record);
        state.ole ??= objects.make({
            hwnd: record.hwnd, state,
            selection: ()=>selectionOf(state),
            /** An object in place of the selection, or at a character.
             * @param {object} object @param {number | null} at */
            placeObject(object, at){
                const length = record.title.length;
                const [from, to] = at === null ? selectionOf(state)
                    : [Math.max(0, Math.min(at, length)), Math.max(0, Math.min(at, length))];
                rememberUndo(record);
                replaceText(record, from, to, ' ');
                state.formats.place(from, object);
                state.selStart = state.selEnd = from + 1;
                state.modified = true;
                host.invalidate(record);
            },
        });
        return use(objects, state.ole);
    }) ?? 0;

    /** EM_SELECTIONTYPE: of what the selection is, and whether of more than one. @param {any} state */
    const selectionType = state=>{
        const [from, to] = selectionOf(state);
        const objects = state.formats.placedObjects().filter((/** @type {{ at: number }} */ one)=>
            one.at >= from && one.at < to).length;
        const characters = to - from - objects;
        return (characters > 0 ? SEL_TEXT : 0) | (characters > 1 ? SEL_MULTICHAR : 0)
            | (objects > 0 ? SEL_OBJECT : 0) | (objects > 1 ? SEL_MULTIOBJECT : 0);
    };

    /** The objects in view, each over the text from its character on. @param {any} record
     * @param {unknown} thread */
    const paintObjects = (record, thread)=>withOle(record, async objects=>{
        const placed = stateOf(record).formats.placedObjects()
            .filter((/** @type {any} */ { object })=>object.poleobj !== 0);
        if (placed.length === 0 || !host.draw)
        {
            return;
        }
        host.divergence?.('IRichEditOle::InsertObject', 'an object is drawn from its character on,'
            + ' over what follows: the text makes it no room');
        const { hdc, rect } = host.contextOn(record);
        try
        {
            for (const { at, object } of hdc === 0 ? [] : placed)
            {
                const point = caretPoint(record, hdc, rect, at);
                if (point.y >= rect.top && point.y < rect.bottom)
                {
                    await objects.draw(object, hdc, point, thread);
                }
            }
        }
        finally
        {
            host.endPaint(record, hdc);
        }
    });

    /**
     * @param {any} record
     * @param {{ hwnd: number, message: number, wParam: number, lParam: number }} message
     * @param {unknown} thread
     * @param {import('../common/text.js').Text} text  the class's, which its text answers are in
     */
    const answer = (record, message, thread, text)=>{
        const state = stateOf(record);
        // Painted in its own background, not one its parent is asked for.
        state.richBackground ??= host.sysColor(COLOR_WINDOW);
        state.formats ??= new TextFormats(ownFormat(record), formatOfStyle(record.style ?? 0));
        // Its scroll bars show only while there is something to scroll.
        state.rich = true;
        const { wParam, lParam } = message;
        switch (message.message){
            case EM_STREAMIN:
                if ((wParam & (SF_TEXT | SF_RTF)) === 0)
                {
                    return 0;
                }
                return streamIn(record, wParam, lParam, thread);
            case EM_SETTEXTEX: {
                // SETTEXTEX { DWORD flags; UINT codepage } -- an installer
                // hands its licence this way, RTF or plain; unanswered, the
                // box stayed empty.
                const flags = guest.u32(wParam);
                const codePage = guest.u32(wParam + 4);
                const chosen = (flags & ST_SELECTION) !== 0;
                place(record, (lParam >>> 0) === 0 ? ''
                    : textAt(lParam, codePage, !chosen), chosen);
                return 1;
            }
            case EM_STREAMOUT:
                return (wParam & (SF_TEXT | SF_RTF | SF_TEXTIZED)) === 0 ? 0
                    : streamOut(record, wParam, lParam, thread);
            case EM_SETSEL:
                return choose(record, message, thread);
            case EM_EXLIMITTEXT:
                return edit(record, { ...message, message: EM_LIMITTEXT, wParam: lParam,
                    lParam: 0 }, thread);
            case EM_EXGETSEL:
                selectionOf(state).forEach((at, i)=>guest.set32(lParam + i * 4, at));
                return 0;
            case EM_EXSETSEL:
                return after(choose(record, { ...message, wParam: guest.u32(lParam),
                    lParam: guest.u32(lParam + 4) }, thread),
                ()=>selectionOf(state)[1]);
            case EM_EXLINEFROMCHAR:
                return edit(record, { ...message, message: EM_LINEFROMCHAR, wParam: lParam,
                    lParam: 0 }, thread);
            case EM_GETTEXTRANGE: {
                const from = guest.u32(lParam + TEXTRANGE.cpMin) | 0;
                const to = guest.u32(lParam + TEXTRANGE.cpMax) | 0;
                const target = guest.ptr(lParam + TEXTRANGE.lpstrText);
                const slice = record.title.slice(Math.max(0, from), to < 0 ? undefined : to);
                if (target !== 0)
                {
                    text.write(target, slice);
                }
                return slice.length;
            }
            case EM_GETTEXTLENGTHEX:
                return record.title.length;
            case EM_SETBKGNDCOLOR: {
                const previous = state.richBackground;
                state.richBackground = wParam !== 0 ? host.sysColor(COLOR_WINDOW) : lParam >>> 0;
                host.invalidate(record);
                return previous;
            }
            case EM_SETEVENTMASK: {
                const previous = state.eventMask ?? 0;
                state.eventMask = lParam >>> 0;
                return previous;
            }
            case EM_GETEVENTMASK:
                return state.eventMask ?? 0;
            case EM_SETOPTIONS:
                state.options = lParam >>> 0;
                return state.options;
            case EM_GETOPTIONS:
                return state.options ?? 0;
            case EM_SETCHARFORMAT:
                return setCharacters(record, wParam >>> 0, lParam);
            case EM_GETCHARFORMAT: {
                const { format, mask } = (wParam & SCF_SELECTION) === 0
                    ? { format: state.formats.character, mask: 0xffffffff }
                    : state.formats.charactersIn(record.title, ...selectionOf(state));
                return writeFormat(guest, CHAR_FORMAT, lParam, format, mask);
            }
            case EM_SETFONTSIZE:
                return growCharacters(record, wParam | 0);
            case EM_SETPARAFORMAT:
                return setParagraphs(record, wParam >>> 0, lParam);
            case EM_GETPARAFORMAT: {
                const { format, mask } = state.formats.paragraphsIn(record.title,
                    ...selectionOf(state));
                return writeFormat(guest, PARA_FORMAT, lParam, format, mask);
            }
            case EM_AUTOURLDETECT:
                // Kinds of links besides (AURL_) are Windows 8's.
                if ((wParam >>> 0) > 1)
                {
                    return E_INVALIDARG;
                }
                state.formats.detecting = wParam !== 0;
                return 0;
            case EM_GETOLEINTERFACE:
                return withOle(record, (objects, ole)=>objects.handOut(ole, lParam));
            case EM_SETOLECALLBACK:
                return withOle(record, (objects, ole)=>objects.listen(ole, lParam, thread));
            case EM_SELECTIONTYPE:
                return selectionType(state);
            case WM_NCDESTROY:
                return after(state.ole ? withOle(record, (objects, ole)=>objects.close(ole, thread))
                    : 0, ()=>edit(record, message, thread));
            case EM_SETTARGETDEVICE:
                return 1;
            case EM_HIDESELECTION:
                return 0;
            case EM_GETMODIFY:
                // Where the edit says 1 the rich edit says TRUE of all bits.
                return after(edit(record, message, thread), changedText=>(changedText ? -1 : 0));
            case WM_SETFONT:
                return after(edit(record, message, thread), answered=>{
                    state.formats.character = ownFormat(record);
                    return answered;
                });
            case WM_PAINT:
                // With ENM_UPDATE the parent hears EN_UPDATE before every redraw,
                // a scroll's too: an installer's licence page reads the box's
                // scroll bar then, and enables "I accept" once it is at the end.
                return after(after(((state.eventMask ?? 0) & ENM_UPDATE) !== 0 && record.parent
                    ? host.send(record.parent, WM_COMMAND,
                        ((EN_UPDATE << 16 | record.id & 0xffff) >>> 0), record.hwnd, thread) : 0,
                ()=>edit(record, message, thread)), painted=>(state.ole?.held.size > 0
                    ? after(paintObjects(record, thread), ()=>painted) : painted));
            default:
                return edit(record, message, thread);
        }
    };

    return RICHEDIT_CLASSES.map((name, index)=>({
        name, atom: RICHEDIT_ATOM + index,
        /** @param {any} record @param {any} message @param {unknown} [thread] */
        procedure: (record, message, thread)=>after(answer(record, message, thread,
            name.endsWith('W') ? guest.W : guest.A), answered=>{
            // A format waiting for what is typed next goes as the caret does.
            const state = stateOf(record);
            state.formats?.selected(...selectionOf(state));
            // Objects the message took out of the text, or an undo it forgot.
            return state.ole?.held.size > 0
                ? after(withOle(record, (objects, ole)=>objects.settle(ole, state, thread)),
                    ()=>answered) : answered;
        }),
    }));
}
