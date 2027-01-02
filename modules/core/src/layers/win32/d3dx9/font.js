/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { guestFields } from '../../../system/port.js';
import { logFontBytes } from '../gdi32/structs.js';
import { DEVICE, LOCKED_RECT_BYTES, TEXTURE, UNKNOWN_ADDREF, UNKNOWN_RELEASE, createDeviceCalls }
    from './device.js';
import { createDeviceObjects } from './device-object.js';
import { SPRITE } from './sprite.js';

/**
 * ID3DXFont: text drawn on the program's device, as D3DX draws it -- each
 * character rasterised once by the font engine GDI draws with, kept in a page
 * of a texture (white, its coverage in alpha) on the device, and placed with
 * a sprite: the program's own when it passes one, else one of the font's.
 *
 * DrawText lays text out by DrawText's rules in user32, with what differs in D3DX as
 * Windows answers it: a vertical alignment applies to many lines too, the height
 * answered runs from the rectangle's top to the text's end, and lines that begin
 * past the bottom are neither drawn nor counted unless DT_NOCLIP says so.
 *
 * A glyph index is the character's code, as GetGlyphIndices answers it here. The
 * text metrics and the device context are GDI's own for the same LOGFONT.
 */

const IID_ID3DXFONT = '{D79DBB70-5F21-4D36-BBC2-FF525C213CDC}';

const D3D_OK = 0;
const D3DERR_INVALIDCALL = 0x8876086c;
const E_OUTOFMEMORY = 0x8007000e;

/** DT_ flags. */
const DT = Object.freeze({ CENTER: 0x1, RIGHT: 0x2, VCENTER: 0x4, BOTTOM: 0x8,
    WORDBREAK: 0x10, SINGLELINE: 0x20, EXPANDTABS: 0x40, NOCLIP: 0x100, CALCRECT: 0x400 });

/** A tab stop is every this many average characters. */
const TAB_CHARACTERS = 8;

/** D3DXFONT_DESC's FaceName, in characters, its NUL among them. */
const FACE_NAME = 32;

/** The bytes read of a string with no length. */
const LONGEST_TEXT = 4096;

const TAB = 9;
const LINE_FEED = 10;
const CARRIAGE_RETURN = 13;
const SPACE = 32;

/** A page of glyphs is this wide and high at most, unless one glyph needs more. */
const LARGEST_PAGE = 256;
/** GetGlyphOutline's metrics of a glyph by its index, and GLYPHMETRICS' bytes. */
const GGO_METRICS = 0;
const GGO_GLYPH_INDEX = 0x80;
const GLYPHMETRICS_BYTES = 20;
/** TEXTMETRICW's bytes: eleven LONGs, four characters and five flags, to a LONG. */
const TEXTMETRICW_BYTES = 60;
const D3DFMT_A8R8G8B8 = 21;
const D3DPOOL_MANAGED = 1;

/**
 * @typedef {Object} FontDesc
 * @property {number} height
 * @property {number} width
 * @property {number} weight
 * @property {number} mipLevels
 * @property {number} italic
 * @property {number} charSet
 * @property {number} outputPrecision
 * @property {number} quality
 * @property {number} pitchAndFamily
 * @property {string} faceName
 */

/**
 * @typedef {import('./device-object.js').DeviceObjectHost & {
 *     divergence?: (api: string, detail: string) => void,
 *     gdi?: (name: string, args: number[]) => number,
 *     fontMetrics?: (font: any) => { height: number, ascent: number, aveCharWidth: number } | null,
 *     glyph?: <T, A>(code: number, font: any, read: (glyph: GlyphRead, arg: A) => T, arg?: A)
 *         => T | null }} FontHost
 *     `gdi`: a function of gdi32's, called; `glyph`: a glyph read in place inside `read`,
 *     whose answer is the call's
 */

/** @typedef {import('../gdi32/drawing.js').GlyphRead} GlyphRead */
/** @typedef {import('../common/text.js').Text} Text */

/**
 * A glyph's box and advance, taken out of the read: what a page places it by.
 *
 * @param {GlyphRead} glyph
 */
const boxOf = ({ advance, left, top, width, height })=>({ advance, left, top, width, height });

/**
 * @param {FontHost} host
 * @param {ReturnType<typeof import('./sprite.js').createSprites>} sprites
 */
export function createFonts(host, sprites){
    const { answerWith, lockedRect, method, methodStep } = createDeviceCalls(host);
    const objects = createDeviceObjects(host);
    const { guest } = host;
    const heap = ()=>/** @type {NonNullable<FontHost['heap']>} */ (host.heap);

    /** The LOGFONT the font engine is asked with. @param {FontDesc} desc */
    const logFontOf = desc=>({ height: desc.height, width: desc.width,
        escapement: 0, orientation: 0, weight: desc.weight, italic: desc.italic,
        underline: 0, strikeOut: 0, charSet: desc.charSet, outPrecision: desc.outputPrecision,
        clipPrecision: 0, quality: desc.quality, pitchAndFamily: desc.pitchAndFamily,
        faceName: desc.faceName });

    /**
     * The font's device context, made when first needed, its font selected: what GetDC
     * hands out and the text metrics are asked of. 0 where there is no gdi32.
     *
     * @param {any} state
     * @returns {number}
     */
    const contextOf = state=>{
        if (state.context === 0 && host.gdi)
        {
            const logFont = logFontBytes(state.logFont, guest.W);
            const at = heap().allocate(logFont.length);
            if (at === 0)
            {
                return 0;
            }
            guest.setBytes(at, logFont);
            state.gdiFont = host.gdi('CreateFontIndirectW', [at]);
            heap().free(at);
            state.context = host.gdi('CreateCompatibleDC', [0]);
            host.gdi('SelectObject', [state.context, state.gdiFont]);
        }
        return state.context;
    };

    /**
     * What the font measures as: the engine's, GDI's without one, or an estimate
     * from the height where there is neither.
     *
     * @param {any} state
     * @returns {{ height: number, ascent: number, aveCharWidth: number }}
     */
    const metricsOf = state=>(state.metrics ??= measured(state));

    /** @param {any} state */
    const measured = state=>{
        const engine = host.fontMetrics?.(state.logFont) ?? null;
        if (engine)
        {
            return engine;
        }
        const at = contextOf(state) === 0 ? 0 : heap().allocate(TEXTMETRICW_BYTES);
        if (at === 0)
        {
            const height = Math.max(1, Math.abs(state.desc.height) || 16);
            return { height, ascent: Math.round(height * 0.8),
                aveCharWidth: Math.max(1, Math.round(height / 2)) };
        }
        try
        {
            guest.fill(at, 0, TEXTMETRICW_BYTES);
            /** @type {NonNullable<FontHost['gdi']>} */ (host.gdi)('GetTextMetricsW',
                [state.context, at]);
            return { height: guest.i32(at), ascent: guest.i32(at + 4),
                aveCharWidth: guest.i32(at + 20) };
        }
        finally
        {
            heap().free(at);
        }
    };

    /**
     * A page's size and levels for the font's height: sixteen characters across within
     * 256 texels, one where a glyph is taller, and levels down to a glyph of one texel,
     * as Windows' D3DX makes them, no more than the program asked for.
     *
     * @param {any} state
     */
    const pageOf = state=>{
        const { height } = metricsOf(state);
        const power = (/** @type {number} */ n)=>2 ** Math.ceil(Math.log2(Math.max(1, n)));
        const size = Math.max(power(Math.min(height * 16, LARGEST_PAGE)), power(height));
        const levels = Math.log2(power(height)) + 1;
        const asked = state.desc.mipLevels;
        return { size, levels: asked === 0 ? levels : Math.min(asked, levels) };
    };

    /**
     * The box shown for a character the engine has no glyph of: an outline as large as GDI
     * measures the character, or as the font's average one.
     *
     * @param {any} state @param {number} code
     */
    const missingGlyph = (state, code)=>{
        const { ascent, aveCharWidth } = metricsOf(state);
        const [width, height, left, top, advance] = outlined(state, code)
            ?? [Math.max(1, aveCharWidth - 2), Math.max(1, Math.round(ascent * 0.7)), 1,
                ascent - Math.max(1, Math.round(ascent * 0.7)), aveCharWidth];
        const bytes = Uint8Array.from({ length: width * height }, (_, i)=>{
            const x = i % width;
            const y = Math.floor(i / width);
            return x === 0 || y === 0 || x === width - 1 || y === height - 1 ? 255 : 0;
        });
        return { advance, left, top, width, height, bytes, offset: 0 };
    };

    /**
     * A character's box as GDI measures it: its width and height, where it lies from the
     * cell's corner, and the pen's step. Null without gdi32.
     *
     * @param {any} state @param {number} code
     */
    const outlined = (state, code)=>{
        const room = GLYPHMETRICS_BYTES + 8;
        const at = contextOf(state) === 0 ? 0 : heap().allocate(room);
        if (at === 0)
        {
            return null;
        }
        try
        {
            guest.fill(at, 0, room);
            // The matrix has to be there; for the metrics alone it is not applied here.
            const answer = /** @type {NonNullable<FontHost['gdi']>} */ (host.gdi)(
                'GetGlyphOutlineW', [state.context, code, GGO_METRICS | GGO_GLYPH_INDEX, at, 0, 0,
                    at]);
            const [width, height] = [guest.u32(at), guest.u32(at + 4)];
            return (answer | 0) === -1 || width === 0 || height === 0 ? null
                : [width, height, guest.i32(at + 8), metricsOf(state).ascent - guest.i32(at + 12),
                    guest.u16(at + 16)];
        }
        finally
        {
            heap().free(at);
        }
    };

    /** A control character but the first, and a space, have no ink. @param {number} code */
    const isBlank = code=>(code > 0 && code <= SPACE) || code === 0xa0;

    /**
     * A glyph read in place: the engine's, or the one shown for a character it lacks.
     *
     * @template T, A
     * @param {any} state @param {number} code
     * @param {(glyph: GlyphRead, arg: A) => T} read @param {A} [arg]
     * @returns {T}
     */
    const glyphRead = (state, code, read, arg)=>(host.glyph?.(code, state.logFont, read, arg)
        ?? read(missingGlyph(state, code), /** @type {A} */ (arg)));

    /**
     * A character's place in the font's pages, rasterised and put there the
     * first time; an advance alone for one with no ink.
     *
     * @param {any} state @param {number} code
     * @returns {any}
     */
    const glyphOf = (state, code)=>{
        const known = state.glyphs.get(code);
        if (known)
        {
            return known;
        }
        // Its box and advance only: its coverage is read again where the
        // engine keeps it when the page is written (`upload`).
        const drawn = glyphRead(state, code, boxOf);
        /** @type {any} */
        let entry;
        if (isBlank(code) || drawn.width === 0 || drawn.height === 0)
        {
            entry = { ...drawn, page: -1, x: 0, y: 0 };
        }
        else
        {
            const { size: PAGE } = pageOf(state);
            const width = Math.min(drawn.width, PAGE - 2);
            const height = Math.min(drawn.height, PAGE - 2);
            let page = state.pages.at(-1);
            if (!page || page.x + width + 1 > PAGE)
            {
                if (page)
                {
                    page.x = 1;
                    page.y += page.row + 1;
                    page.row = 0;
                }
            }
            if (!page || page.y + height + 1 > PAGE)
            {
                page = { texture: 0, x: 1, y: 1, row: 0, writes: [] };
                state.pages.push(page);
            }
            entry = { advance: drawn.advance, left: drawn.left, top: drawn.top, width, height,
                page: state.pages.length - 1, x: page.x, y: page.y };
            page.writes.push({ x: page.x, y: page.y, width, height, code });
            page.x += width + 1;
            page.row = Math.max(page.row, height);
        }
        state.glyphs.set(code, entry);
        return entry;
    };

    /** A row of a page as it is written: white, the glyph's coverage its alpha. */
    const row = new Uint8Array(512 * 4);

    /**
     * One write of a page into its locked bits: a glyph's coverage, read
     * where the engine keeps it, or transparent for none.
     *
     * @typedef {{ bits: number, pitch: number,
     *     write: { x: number, y: number, width: number, height: number } }} Into
     * @param {GlyphRead | null} glyph @param {Into} into
     */
    const writeRows = (glyph, { bits, pitch, write })=>{
        const line = write.width * 4 <= row.length ? row.subarray(0, write.width * 4)
            : new Uint8Array(write.width * 4);
        for (let y = 0; y < write.height; y++)
        {
            for (let x = 0; x < write.width; x++)
            {
                line[x * 4] = 255;
                line[x * 4 + 1] = 255;
                line[x * 4 + 2] = 255;
                line[x * 4 + 3] = glyph ? glyph.bytes[glyph.offset + y * glyph.width + x] : 0;
            }
            guest.setBytes(bits + (write.y + y) * pitch + write.x * 4, line);
        }
        return true;
    };

    /**
     * What a level below the first shows of a write: each texel's coverage the mean of
     * the four it covers in the level above.
     *
     * @param {{ bits: number, pitch: number }} from @param {{ bits: number, pitch: number }} to
     * @param {{ x: number, y: number, width: number, height: number }} write
     *     Of the level written.
     */
    const halve = (from, to, { x: left, y: top, width, height })=>{
        for (let y = top; y < top + height; y++)
        {
            for (let x = left; x < left + width; x++)
            {
                let sum = 0;
                for (const [dx, dy] of [[0, 0], [1, 0], [0, 1], [1, 1]])
                {
                    sum += guest.u8(from.bits + (y * 2 + dy) * from.pitch + (x * 2 + dx) * 4 + 3);
                }
                guest.set32(to.bits + y * to.pitch + x * 4, (Math.round(sum / 4) << 24
                    | 0xffffff) >>> 0);
            }
        }
    };

    /** The part of the level below that a write covers. @param {Into['write']} write */
    const halved = ({ x, y, width, height })=>({ x: x >> 1, y: y >> 1,
        width: ((x + width + 1) >> 1) - (x >> 1), height: ((y + height + 1) >> 1) - (y >> 1) });

    /**
     * Every page made on the device and its new glyphs written.
     *
     * @param {any} state @param {any} thread
     * @returns {import('./device.js').Steps}
     */
    const upload = function*(state, thread){
        for (const page of state.pages)
        {
            if (page.writes.length === 0)
            {
                continue;
            }
            const scratch = heap().allocate(LOCKED_RECT_BYTES);
            if (scratch === 0)
            {
                return E_OUTOFMEMORY;
            }
            const { size, levels } = pageOf(state);
            /** @type {{ bits: number, pitch: number }[]} */
            const locked = [];
            try
            {
                if (page.texture === 0)
                {
                    guest.setPtr(scratch, 0);
                    const made = yield* methodStep(thread, state.device, DEVICE.CreateTexture,
                        [size, size, levels, 0, D3DFMT_A8R8G8B8, D3DPOOL_MANAGED, scratch, 0]);
                    if (made !== D3D_OK)
                    {
                        return made;
                    }
                    page.texture = guest.ptr(scratch);
                    // A page starts transparent: what lies between glyphs is never drawn,
                    // but a filtered edge reads it.
                    page.writes.unshift({ x: 0, y: 0, width: size, height: size, code: -1 });
                }
                for (let level = 0; level < levels; level++)
                {
                    const answer = yield* methodStep(thread, page.texture, TEXTURE.LockRect,
                        [level, scratch, 0, 0]);
                    if (answer !== D3D_OK)
                    {
                        return answer;
                    }
                    locked.push(lockedRect(scratch));
                }
                for (const write of page.writes)
                {
                    const into = { ...locked[0], write };
                    if (write.code < 0)
                    {
                        writeRows(null, into);
                    }
                    else
                    {
                        glyphRead(state, write.code, writeRows, into);
                    }
                    for (let level = 1, part = write; level < levels; level++)
                    {
                        part = halved(part);
                        halve(locked[level - 1], locked[level], part);
                    }
                }
                page.writes = [];
            }
            finally
            {
                for (let level = 0; level < locked.length; level++)
                {
                    yield* methodStep(thread, page.texture, TEXTURE.UnlockRect, [level]);
                }
                heap().free(scratch);
            }
        }
        return D3D_OK;
    };

    /**
     * One line of a text from `start`: its characters and where each begins, its width,
     * and where the next line starts.
     *
     * @typedef {{ codes: number[], at: number[], width: number }} Line
     * @param {any} state @param {number[]} codes @param {number} start @param {number} format
     * @param {number} limit  The width a line is broken at, or Infinity.
     * @returns {{ line: Line, next: number }}
     */
    const lineFrom = (state, codes, start, format, limit)=>{
        const single = (format & DT.SINGLELINE) !== 0;
        /** @type {Line} */
        const line = { codes: [], at: [], width: 0 };
        const stop = metricsOf(state).aveCharWidth * TAB_CHARACTERS;
        /** The last place to break at: the line as it stood before it, and what follows. */
        let held = null;
        for (let i = start; i < codes.length; i++)
        {
            const code = codes[i];
            if (!single && code === LINE_FEED)
            {
                return { line, next: i + 1 };
            }
            if (!single && code === CARRIAGE_RETURN)
            {
                continue;
            }
            const end = code === TAB ? (Math.floor(line.width / stop) + 1) * stop
                : line.width + glyphOf(state, code).advance;
            const gap = code === SPACE || code === TAB;
            if (end > limit && line.codes.length > 0)
            {
                // A space that does not fit is where the line ends, and is not drawn.
                return gap ? { line, next: i + 1 } : held ?? { line, next: i };
            }
            if (gap)
            {
                held = { line: { codes: [...line.codes], at: [...line.at], width: line.width },
                    next: i + 1 };
            }
            line.codes.push(code);
            line.at.push(line.width);
            line.width = end;
        }
        return { line, next: codes.length + 1 };
    };

    /**
     * The lines a text makes in a rectangle of `width`: broken at line feeds, and with
     * DT_WORDBREAK before the word that does not fit, or inside one longer than a line.
     * A tab without DT_EXPANDTABS is nothing. No lines for no text.
     *
     * @param {any} state @param {number[]} codes @param {number} format @param {number} width
     * @returns {Line[]}
     */
    const layout = (state, codes, format, width)=>{
        const text = format & DT.EXPANDTABS ? codes : codes.filter(code=>code !== TAB);
        const limit = (format & DT.WORDBREAK) && !(format & DT.SINGLELINE) && width >= 0
            ? width : Infinity;
        const lines = [];
        for (let at = 0; text.length > 0 && at <= text.length;)
        {
            const { line, next } = lineFrom(state, text, at, format, limit);
            lines.push(line);
            at = next;
        }
        return lines;
    };

    /**
     * A glyph queued on a sprite, the part of it outside `clip` cut away.
     *
     * @param {any} target @param {any} state @param {any} glyph @param {number} x
     * @param {number} y @param {number} color @param {number[] | null} clip
     * @returns {number}  The page it is on, or -1 for nothing to draw.
     */
    const place = (target, state, glyph, x, y, color, clip)=>{
        const at = [x + glyph.left, y + glyph.top];
        const cut = clip ? [Math.max(0, clip[0] - at[0]), Math.max(0, clip[1] - at[1]),
            Math.max(0, at[0] + glyph.width - clip[2]),
            Math.max(0, at[1] + glyph.height - clip[3])] : [0, 0, 0, 0];
        if (glyph.page < 0 || cut[0] + cut[2] >= glyph.width || cut[1] + cut[3] >= glyph.height)
        {
            return -1;
        }
        target.queue.push({ texture: state.pages[glyph.page].texture,
            source: [glyph.x + cut[0], glyph.y + cut[1], glyph.x + glyph.width - cut[2],
                glyph.y + glyph.height - cut[3]],
            center: [0, 0, 0], position: [at[0] + cut[0], at[1] + cut[1], 0],
            color: color >>> 0, transform: target.transform });
        return glyph.page;
    };

    /**
     * DrawText's work: the height from the rectangle's top to the end of the text.
     *
     * @param {any} state @param {number} spriteAt @param {number[]} codes
     * @param {number} rectAt @param {number} format @param {number} color @param {any} thread
     * @returns {import('./device.js').Steps}
     */
    const draw = function*(state, spriteAt, codes, rectAt, format, color, thread){
        const bounded = rectAt !== 0;
        const [left, top, right, bottom] = [0, 4, 8, 12].map(o=>(bounded ? guest.i32(rectAt + o)
            : 0));
        const lines = layout(state, codes, bounded ? format : format & ~DT.WORDBREAK,
            right - left);
        if (lines.length === 0)
        {
            return 0;
        }
        const lineHeight = metricsOf(state).height;
        const height = lines.length * lineHeight;
        const y = format & DT.BOTTOM ? bottom - height
            : format & DT.VCENTER ? Math.trunc((top + bottom - height) / 2) : top;
        const startOf = (/** @type {Line} */ { width })=>(format & DT.RIGHT ? right - width
            : format & DT.CENTER ? Math.trunc((left + right - width) / 2) : left);
        if (format & DT.CALCRECT)
        {
            if (bounded)
            {
                guest.set32s(rectAt, [Math.min(...lines.map(startOf)), y,
                    Math.max(...lines.map(line=>startOf(line) + line.width)), y + height]);
            }
            return y + height - top;
        }
        const answer = yield* upload(state, thread);
        if (answer !== D3D_OK)
        {
            return 0;
        }
        const clip = bounded && !(format & DT.NOCLIP) ? [left, top, right, bottom] : null;
        // Broken lines are counted one past the bottom, as Windows counts them.
        const last = clip ? bottom + (format & DT.WORDBREAK ? lineHeight : 0) : Infinity;
        const own = spriteAt === 0 ? null : sprites.stateAt(spriteAt);
        if (spriteAt !== 0 && !own)
        {
            host.divergence?.('ID3DXFont::DrawText', 'a sprite that is not D3DX\'s own: drawn '
                + 'with the font\'s');
        }
        const target = own ?? sprites.detached(state.device);
        if (!own)
        {
            yield* sprites.start(target, SPRITE.ALPHABLEND, thread);
        }
        const pages = new Set();
        let at = y;
        for (let i = 0; i < lines.length && at < last; i++, at += lineHeight)
        {
            const line = lines[i];
            const from = startOf(line);
            line.codes.forEach((code, k)=>(code === TAB ? -1 : pages.add(place(target, state,
                glyphOf(state, code), from + line.at[k], at, color, clip))));
        }
        pages.delete(-1);
        for (const page of pages)
        {
            yield* sprites.hold(target, state.pages[page].texture, thread);
        }
        if (!own)
        {
            yield* sprites.finish(target, thread);
        }
        return at - top;
    };

    /**
     * A string's characters, a negative count to its NUL; a NUL counted in is none.
     *
     * @param {number} at @param {number} count @param {Text} text
     */
    const units = (at, count, text)=>{
        const length = count < 0 ? guest.stringByteLength(at, text.wide, LONGEST_TEXT)
            : count * text.unit;
        const view = guestFields(guest, at, length);
        const out = [];
        for (let i = 0; i + text.unit <= length; i += text.unit)
        {
            const unit = text.wide ? view.getUint16(i, true) : view.getUint8(i);
            if (unit !== 0)
            {
                out.push(text.wide || unit < 0x80 ? unit : text.char(unit).charCodeAt(0));
            }
        }
        return out;
    };

    /** @param {any} state @param {number} at @param {Text} text */
    const writeDesc = (state, at, text)=>{
        const d = state.desc;
        guest.set32s(at, [d.height, d.width, d.weight, d.mipLevels, d.italic ? 1 : 0]);
        [d.charSet, d.outputPrecision, d.quality, d.pitchAndFamily].forEach((value, i)=>
            guest.set8(at + 20 + i, value));
        text.write(at + 24, d.faceName, FACE_NAME);
    };

    /** GetDesc and GetTextMetrics in either width. @param {Text} text */
    const described = text=>{
        const suffix = text.wide ? 'W' : 'A';
        return [
            { sig: `HRESULT GetDesc${suffix}(D3DXFONT_DESC${suffix} *pDesc)`,
                name: `GetDesc${suffix}`,
                invoke: (/** @type {any} */ object, /** @type {number[]} */ [at])=>{
                    if (at === 0)
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    writeDesc(object.state, at, text);
                    return D3D_OK;
                } },
            { sig: `BOOL GetTextMetrics${suffix}(TEXTMETRIC${suffix} *pTextMetrics)`,
                name: `GetTextMetrics${suffix}`,
                invoke: (/** @type {any} */ object, /** @type {number[]} */ [at])=>{
                    const context = contextOf(object.state);
                    return context === 0 ? 0 : /** @type {NonNullable<FontHost['gdi']>} */ (
                        host.gdi)(`GetTextMetrics${suffix}`, [context, at]);
                } },
        ];
    };
    const [getDescA, getTextMetricsA] = described(guest.A);
    const [getDescW, getTextMetricsW] = described(guest.W);

    /**
     * The glyphs of some codes rasterised and written to their pages.
     *
     * @param {any} state @param {Iterable<number>} codes
     */
    const preload = (state, codes)=>{
        for (const code of codes)
        {
            glyphOf(state, code);
        }
        return answerWith(upload(state, host.currentThread?.()));
    };

    /** PreloadCharacters and PreloadGlyphs: an index here is its character's code. */
    const preloadRange = (/** @type {any} */ object, /** @type {number[]} */ [first, last])=>
        preload(object.state, (function*(){
            for (let code = first >>> 0; code <= Math.min(last >>> 0, 0xffff); code++)
            {
                yield code;
            }
        })());

    /** PreloadText in either width. @param {Text} text */
    const preloadText = text=>(/** @type {any} */ object, /** @type {number[]} */ [at, count])=>{
        if (at === 0)
        {
            return (count | 0) === 0 ? D3D_OK : D3DERR_INVALIDCALL;
        }
        return preload(object.state, units(at, count | 0, text));
    };

    /** DrawText in either width. @param {Text} text */
    const drawText = text=>(/** @type {any} */ object, /** @type {number[]} */ args)=>{
        const [spriteAt, at, count, rect, format, color] = args;
        if (at === 0)
        {
            return 0;
        }
        const codes = units(at, count | 0, text);
        return answerWith(draw(object.state, spriteAt, codes, rect,
            format >>> 0, color, host.currentThread?.()));
    };

    /**
     * A glyph's page, referenced for the caller, its box there with the empty texel
     * around it, and where the box lies from the pen.
     *
     * @param {any} state @param {number} code @param {number[]} outs @param {any} thread
     * @returns {import('./device.js').Steps}
     */
    const glyphData = function*(state, code, outs, thread){
        const [textureOut, box, cell] = outs;
        const glyph = glyphOf(state, code);
        const answer = yield* upload(state, thread);
        if (answer !== D3D_OK)
        {
            return answer;
        }
        const inked = glyph.page >= 0;
        if (textureOut !== 0)
        {
            const texture = inked ? state.pages[glyph.page].texture : 0;
            if (inked)
            {
                yield* methodStep(thread, texture, UNKNOWN_ADDREF, []);
            }
            guest.setPtr(textureOut, texture);
        }
        if (box !== 0)
        {
            guest.set32s(box, inked ? [glyph.x - 1, glyph.y - 1, glyph.x + glyph.width + 1,
                glyph.y + glyph.height + 1] : [0, 0, 0, 0]);
        }
        if (cell !== 0)
        {
            guest.set32s(cell, inked ? [glyph.left - 1, glyph.top - 1] : [0, 0]);
        }
        return D3D_OK;
    };

    /** @type {import('../ole32/objects.js').ComInterfaceDescriptor} */
    const font = {
        id: IID_ID3DXFONT,
        methods: [
            objects.getDevice,
            getDescA,
            getDescW,
            getTextMetricsA,
            getTextMetricsW,
            { sig: 'HDC GetDC()', name: 'GetDC', invoke: object=>contextOf(object.state) },
            { sig: 'HRESULT GetGlyphData(UINT Glyph, LPDIRECT3DTEXTURE9 *ppTexture, '
                  + 'RECT *pBlackBox, POINT *pCellInc)',
            name: 'GetGlyphData', invoke: (object, [code, ...outs])=>answerWith(glyphData(
                object.state, code >>> 0, outs, host.currentThread?.())) },
            { sig: 'HRESULT PreloadCharacters(UINT First, UINT Last)',
                name: 'PreloadCharacters', invoke: preloadRange },
            { sig: 'HRESULT PreloadGlyphs(UINT First, UINT Last)', name: 'PreloadGlyphs',
                invoke: preloadRange },
            { sig: 'HRESULT PreloadTextA(LPCSTR pString, INT Count)',
                name: 'PreloadTextA', invoke: preloadText(guest.A) },
            { sig: 'HRESULT PreloadTextW(LPCWSTR pString, INT Count)',
                name: 'PreloadTextW', invoke: preloadText(guest.W) },
            { sig: 'INT DrawTextA(LPD3DXSPRITE pSprite, LPCSTR pString, INT Count, LPRECT pRect, '
                  + 'DWORD Format, D3DCOLOR Color)',
            name: 'DrawTextA', invoke: drawText(guest.A) },
            { sig: 'INT DrawTextW(LPD3DXSPRITE pSprite, LPCWSTR pString, INT Count, LPRECT pRect, '
                  + 'DWORD Format, D3DCOLOR Color)',
            name: 'DrawTextW', invoke: drawText(guest.W) },
            // The pages are in the managed pool, which a reset keeps.
            { sig: 'HRESULT OnLostDevice()', name: 'OnLostDevice', invoke: ()=>D3D_OK },
            { sig: 'HRESULT OnResetDevice()', name: 'OnResetDevice', invoke: ()=>D3D_OK },
        ],
    };

    /**
     * A font on `device` as D3DXCreateFont describes it, its pointer written to `out`.
     *
     * @param {number} device @param {() => FontDesc} describe @param {number} out
     */
    const create = (device, describe, out)=>objects.create(device, out, ()=>{
        const desc = describe();
        return { descriptor: font,
            state: { desc, logFont: logFontOf(desc), glyphs: new Map(), pages: [], metrics: null,
                context: 0, gdiFont: 0 },
            letGo: async(state, thread)=>{
                for (const { texture } of state.pages)
                {
                    if (texture !== 0)
                    {
                        await method(thread, texture, UNKNOWN_RELEASE, []);
                    }
                }
            },
            destroy: state=>{
                if (state.context !== 0)
                {
                    host.gdi?.('DeleteDC', [state.context]);
                    host.gdi?.('DeleteObject', [state.gdiFont]);
                }
            } };
    });

    return { create, layout, font, objectAt: objects.objectAt };
}
