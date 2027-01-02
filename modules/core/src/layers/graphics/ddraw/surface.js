/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A surface of the crate's table (`table.js`): its calls, where its pixels lie for a blit, and who
 * is told of what happened to it.
 */

import {
    DDERR_CANTCREATEDC, DDERR_INVALIDPARAMS, DDERR_NOCOLORKEY, DDERR_OUTOFMEMORY,
    DDSCAPS_PRIMARYSURFACE, DDSCAPS_VISIBLE, DD_OK,
} from './constants.js';
import { SURFACE_DESC, SURFACE_DESC2 } from './structs.js';
import {
    AT, DESK, HIGH, NEED_ROWS, REF, Held,
} from './table.js';

const SURFACE = Object.freeze({ ATTACH: 1, DETACH: 2, ATTACHED: 3, LISTED: 4, SET_PALETTE: 5,
    PALETTE: 6, SET_CLIPPER: 7, CLIPPER: 8, SET_KEY: 9, FLIP: 12, IS_LOST: 13, RESTORE: 14,
    DC: 15, DC_BACK: 16, PRIORITY: 17, SET_PRIORITY: 18, GAMMA: 19, SET_GAMMA: 20, CHANGED: 21,
    LOSE: 23 });
const DESC = Object.freeze({ LOCK: 1, UNLOCK: 2, REPLACE: 3 });
/** Each of an object's counts, by the name of the interface that keeps it. */
const SURFACE_GROUPS = Object.freeze(/** @type {Record<string, number>} */ (
    { 1: 1, 2: 2, 3: 3, 4: 4, 7: 7, gamma: 5 }));
/** The count of any other interface a program passes. */
const OTHER_GROUP = 6;
/** Entries per channel of a DDGAMMARAMP, and its three channels end to end. */
const GAMMA_ENTRIES = 256;
const GAMMA_WORDS = GAMMA_ENTRIES * 3;

/** BITMAPINFOHEADER.biCompression of a section laid out by colour masks. */
const BI_BITFIELDS = 3;


/** @typedef {import('./table.js').DirectDrawTable} DirectDrawTable */
/** @typedef {import('./table.js').Palette} Palette */
/** @typedef {import('./table.js').Clipper} Clipper */

/**
 * @typedef {{ left: number, top: number, right: number, bottom: number }} Rect
 * @typedef {{ low: number, high: number }} ColorKey
 */

/**
 * @typedef {Object} SurfaceRequest
 * @property {number} flags       dwFlags, saying which of the rest was filled in.
 * @property {number} caps
 * @property {number} [caps2]
 * @property {number} [width]
 * @property {number} [height]
 * @property {number} [backBufferCount]
 * @property {number} [mipMapCount]      dwMipMapCount, when DDSD_MIPMAPCOUNT names it.
 * @property {number} [zBufferBitDepth]  dwZBufferBitDepth, in the older layout.
 * @property {import('./structs.js').PixelFormatFields} [pixelFormat]
 * @property {ColorKey} [srcColorKey]   ddckCKSrcBlt, when DDSD_CKSRCBLT names it.
 * @property {ColorKey} [destColorKey]  ddckCKDestBlt, when DDSD_CKDESTBLT names it.
 * @property {number} [pitch]           lPitch, when DDSD_PITCH names it.
 * @property {number} [surfacePointer]  lpSurface, when DDSD_LPSURFACE names it.
 */

/**
 * What a blit is asked: a RECT or a key null where the program gave none.
 *
 * @typedef {Object} BlitRequest
 * @property {1 | 2 | 3 | 4 | 7} version  the surface interface it is called through
 * @property {boolean} [fast]  BltFast, to `x` and `y`
 * @property {number} [x]
 * @property {number} [y]
 * @property {Rect | null} [destRect]
 * @property {Rect | null} [srcRect]
 * @property {number} flags  DDBLT, or DDBLTFAST
 * @property {{ fill: number, rop: number, ddfx: number, source: ColorKey, dest: ColorKey } | null}
 *     [fx]  the DDBLTFX, null where there is none
 * @property {readonly Rect[]} [area]  what of a clipper's window is seen, for one bound to a window
 */

/**
 * The program's memory as a blit goes over it: in place where it lies whole in the run's, and where
 * it is apart or away a copy of it read and written back.
 *
 * @typedef {Object} BlitMemory
 * @property {(address: number, length: number) => number} [liesAt]
 *     where the bytes are in the run's memory until anything else runs, -1 where not in one piece
 * @property {(address: number, length: number) =>
 *     { bytes: Uint8Array, close: (written: boolean) => void } | null} [lend]
 *     the same for writing, which no move and no reader passes until it is closed
 * @property {(address: number, length: number, into: Uint8Array, at?: number) => any} snapshot
 * @property {(address: number, bytes: Uint8Array, from?: number, length?: number) => void}
 *     setBytes
 */

/**
 * @typedef {Object} PixelWatcher
 * @property {(surface: Surface) => Promise<void> | null} readBack
 *           Settles once the surface's guest bytes hold what the watcher's copy
 *           holds; null for a surface it keeps no copy of.
 * @property {(surface: Surface) => void} written
 *           The guest bytes are newer than the watcher's copy now.
 * @property {(buffer: number, surface: Surface) => void} [freed]
 *           The surface is gone, and the pixels at this address given back: a copy
 *           kept by either is of nothing now, and another surface may get the
 *           address next.
 */

/**
 * @typedef {Object} DcAttributes
 * @property {number} width
 * @property {number} height
 * @property {number} pitch
 * @property {number} bitCount
 * @property {number} bits   Guest address of row zero.
 * @property {number[] | null} palette
 *           The surface's palette as `0x00RRGGBB` pixels, for an 8-bit surface
 *           with one set; null otherwise. A PALETTEENTRY holds red in its low
 *           byte and a pixel holds blue, so the two are not the same dword.
 * @property {'565' | '555'} format
 *           Which 16-bit layout the surface's masks describe; meaningless at
 *           other depths.
 * @property {number} [sizeImage]
 *           What the DC's bitmap reports as `biSizeImage`; the rows' bytes when
 *           absent. A Direct3D 10/11 surface's DC reports 0.
 * @property {number} [compression] What the section says it is laid out as.
 * @property {number[]} [bitfields] Its colour masks, with BI_BITFIELDS.
 */

/**
 * What a root does for its surfaces.
 *
 * @typedef {Object} Owner
 * @property {any} directDraw
 * @property {import('./objects.js').DirectDrawOptions['surfaceCountOf']} countOf
 * @property {import('./objects.js').DirectDrawOptions['surfaceRefusal']} refusal
 * @property {import('./objects.js').DirectDrawOptions['surfaceSupports']} supports
 * @property {import('./objects.js').DirectDrawOptions['gamma']} gamma
 * @property {(surface: Surface) => void} ended
 * @property {(surface: Surface) => void} written
 * @property {(surface: Surface) => Promise<void> | null} current
 * @property {(surface: Surface) => void} shown
 * @property {(surface: Surface, rect: Rect | null, value: number) => void} depthFilled
 * @property {(surface: Surface, rect: Rect | null, value: number) => boolean} colorFilled
 * @property {() => void} notice  what the application's activation and the screen came to
 * @property {(attributes: DcAttributes) => number} createDc
 * @property {(handle: number) => void} releaseDc
 * @property {(address: number) => void} free
 */

/** Some rows of a surface, by bytes from its first. @typedef {{ first: number, size: number }} Rows */

/** @type {Readonly<Rows>} */
const NO_ROWS = Object.freeze({ first: 0, size: 0 });

/**
 * A surface. What it answers of itself is its row's; who it belongs to and who is told of what
 * happens to it is its root's (`Owner`).
 */
export class Surface extends Held {
    /** @type {import('./structs.js').PixelFormatFields | null} made when first asked for */
    #format = null;

    /** @param {DirectDrawTable} table @param {number} id @param {Owner} owner */
    constructor(table, id, owner){
        super(table, id);
        this.owner = owner;
    }

    /** Its memory goes back, and whoever kept a copy of it or showed it hears. */
    end(){
        this.owner.ended(this);
        super.end();
    }

    /** @param {string | undefined} key  the interface called through */
    #group(key){
        const { countOf } = this.owner;
        return key === undefined || !countOf ? 0
            : SURFACE_GROUPS[countOf(key, this.generation)] ?? OTHER_GROUP;
    }

    /** The IDirectDraw version it was made through. */
    get version(){
        return this.word(AT.VERSION);
    }

    /** The generation it was created as: '1', '4' or '7'. */
    get generation(){
        const { version } = this;
        return version < 4 ? '1' : String(version);
    }

    /** The DirectDraw object that made it, which an attached surface has too. */
    get directDraw(){
        return this.owner.directDraw;
    }

    /** @param {string} key  An interface asked for and not had. */
    refusal(key){
        return this.owner.refusal?.(key, this.generation);
    }

    /** @param {string} key */
    supports(key){
        return this.owner.supports?.(key, this.generation) ?? true;
    }

    /**
     * A reference the model took for the program, handed out through `key`: it is that
     * interface's to release, not the creation's.
     *
     * @param {string} key
     */
    handedAs(key){
        this.counted(REF.HANDED, this.#group(key));
    }

    /** @param {string} [key] */
    addRef(key){
        return this.counted(REF.ADD, this.#group(key));
    }

    /** @param {string} [key] */
    release(key){
        return this.counted(REF.RELEASE, this.#group(key));
    }

    get caps2(){
        return this.word(AT.CAPS2);
    }

    get width(){
        return this.word(AT.W);
    }

    get height(){
        return this.word(AT.H);
    }

    get pitch(){
        return this.word(AT.PITCH);
    }

    /** Where its pixels are in the program's memory now: a flip moves them. */
    get buffer(){
        return this.word(AT.BASE) + this.word(AT.BASE + 1) * HIGH;
    }

    /** One object for as long as the format is the same. */
    get pixelFormat(){
        return this.#format ??= Object.freeze({ size: 0x20, flags: this.word(AT.FLAGS),
            fourCC: this.word(AT.FORMAT + 2), bitCount: this.word(AT.BITS),
            redMask: this.word(AT.FORMAT + 4), greenMask: this.word(AT.FORMAT + 5),
            blueMask: this.word(AT.FORMAT + 6), alphaMask: this.word(AT.FORMAT + 7) });
    }

    get bytesPerPixel(){
        return (this.word(AT.BITS) + 7) >> 3;
    }

    /** What is behind it: a front the runtime made with its buffers counts them as they are now. */
    get backBufferCount(){
        const made = this.word(AT.BACKS);
        if (made === 0 || this.word(AT.PREV) !== 0)
        {
            return made;
        }
        let behind = 0;
        for (let next = this.flipNext; next !== null; next = next.flipNext)
        {
            behind++;
        }
        return behind;
    }

    /** Levels from this one down; zero off a mip chain. */
    get mipMapCount(){
        return this.word(AT.LEVELS);
    }

    /** @param {number} field @returns {any} what its row names there */
    #named(field){
        const { table } = this;
        return this.word(field) === 0 ? null
            : table.at(table.native.dd_named(table.head, this.id, field));
    }

    /** @returns {Surface | null} the next smaller level */
    get mipNext(){
        return this.#named(AT.MIP);
    }

    /** @returns {Surface | null} the level it is the next smaller of */
    get mipAbove(){
        return this.#named(AT.ABOVE);
    }

    /** @returns {Surface | null} */
    get flipNext(){
        return this.#named(AT.NEXT);
    }

    /** @returns {Surface | null} */
    get flipPrev(){
        return this.#named(AT.PREV);
    }

    /** @returns {Palette | null} */
    get palette(){
        return this.#named(AT.PAL);
    }

    /** @returns {Clipper | null} */
    get clipper(){
        return this.#named(AT.CLIPPER);
    }

    /** Whether it was made as part of another. */
    get implicit(){
        return this.word(AT.IMPLICIT) !== 0;
    }

    /** Whether its pixels are in memory the program gave it. */
    get programMemory(){
        return this.word(AT.USER) !== 0;
    }

    get locked(){
        return this.word(AT.LOCKS) !== 0;
    }

    get dc(){
        return this.word(AT.DC) || null;
    }

    /**
     * A call of the crate's `dd_surface`, its data at the desk.
     *
     * @param {number} op
     */
    #call(op, a = 0, b = 0, c = 0, d = 0){
        const { table } = this;
        return table.native.dd_surface(table.head, this.id, op, a, b, c, d, table.main, table.hi,
            -1) >>> 0;
    }

    /** An object a call gave the number of. @param {number} hr @returns {any} */
    #got(hr){
        return hr === DD_OK ? this.table.at(this.table.words[DESK.MAIN / 4]) : null;
    }

    /**
     * A key is one colour: a range under DDCKEY_COLORSPACE is refused, no device of the era having
     * keyed on one.
     *
     * @param {number} which  A DDCKEY flag, with DDCKEY_COLORSPACE or without.
     * @param {ColorKey | null} key  Null removes the key.
     */
    setColorKey(which, key){
        return this.#call(SURFACE.SET_KEY, which, key === null ? 0 : 1, key?.low, key?.high);
    }

    /** @param {number} which @param {number} held @param {number} values @returns {ColorKey | null} */
    #key(which, held, values){
        if ((this.word(held) & which >>> 1) === 0)
        {
            return null;
        }
        const low = this.word(values + 30 - Math.clz32(which));
        return { low, high: low };
    }

    /** @param {number} which @returns {{ hr: number, key: ColorKey | null }} */
    getColorKey(which){
        const key = this.#key(which, AT.KEYS, AT.VALUES);
        return { hr: key ? DD_OK : DDERR_NOCOLORKEY, key };
    }

    /** Whether it has a key. @param {number} which */
    keyed(which){
        return (this.word(AT.KEYS) & which >>> 1) !== 0;
    }

    /**
     * The key last set, taken away since or not: what an older interface's destination-keyed blit
     * still keys by (Wine's ddraw1 and ddraw2 test_ck_operation).
     *
     * @param {number} which
     */
    lastColorKey(which){
        return this.#key(which, AT.LAST, AT.HISTORY);
    }

    uniquenessValue(){
        return this.word(AT.UNIQUE);
    }

    /** Called by whatever wrote into the surface behind the program's back. */
    changeUniquenessValue(){
        this.#call(SURFACE.CHANGED);
        this.owner.written(this);
    }

    /**
     * Brings the guest's bytes up to date with a copy kept elsewhere - a render target the GPU
     * draws into - before they are read or partly overwritten. Null when nobody keeps one.
     *
     * @returns {Promise<void> | null}
     */
    pixelsCurrent(){
        return this.owner.current(this);
    }

    /** What the visible primary shows may have changed; any other surface is seen through it. */
    present(){
        const visible = DDSCAPS_PRIMARYSURFACE | DDSCAPS_VISIBLE;
        if ((this.caps & visible) === visible)
        {
            this.owner.shown(this);
        }
    }

    /** An entry of a palette changed. @param {import('./table.js').Palette} palette */
    recoloured(palette){
        if (this.word(AT.PAL) !== 0 && this.palette === palette)
        {
            this.present();
        }
    }

    /**
     * A depth fill wrote this surface's depth bits.
     *
     * @param {Rect | null} rect  Null for all of it.
     * @param {number} value      The fill, in the surface's own depth bits.
     */
    depthFilled(rect, value){
        this.owner.depthFilled(this, rect, value);
    }

    /**
     * A colour fill of this surface, to whoever keeps its pixels on the GPU: true when one filled
     * them there.
     *
     * @param {Rect | null} rect  Null for all of it.
     * @param {number} value      The fill, in the surface's own pixel format.
     */
    colorFilled(rect, value){
        return this.owner.colorFilled(this, rect, value);
    }

    /** Its memory is the display's, taken back. */
    markLost(){
        this.#call(SURFACE.LOSE);
    }

    isLost(){
        this.owner.notice();
        return this.#call(SURFACE.IS_LOST);
    }

    /** Its memory back, with the surfaces made with it; not while the screen is another's. */
    restore(){
        this.owner.notice();
        return this.#call(SURFACE.RESTORE);
    }

    /** @param {Palette | null} next */
    setPalette(next){
        const hr = this.#call(SURFACE.SET_PALETTE, next?.id);
        if (hr === DD_OK)
        {
            this.table.settle();
            if (next)
            {
                this.present();
            }
        }
        return hr;
    }

    /** @returns {{ hr: number, palette: Palette | null }} */
    getPalette(){
        const hr = this.#call(SURFACE.PALETTE);
        return { hr, palette: this.#got(hr) };
    }

    /** @param {Clipper | null} next */
    setClipper(next){
        const hr = this.#call(SURFACE.SET_CLIPPER, next?.id);
        this.table.settle();
        return hr;
    }

    /** @returns {{ hr: number, clipper: Clipper | null }} */
    getClipper(){
        const hr = this.#call(SURFACE.CLIPPER);
        return { hr, clipper: this.#got(hr) };
    }

    /** @param {number} op @param {Rect | null} rect @param {number} flags */
    #locking(op, rect, flags){
        const { table } = this;
        if (rect)
        {
            table.putRect(DESK.TO, rect);
        }
        return table.native.dd_desc(table.head, this.id, op, this.version, flags, table.main,
            table.hi, -1, rect ? table.to : 0, rect ? table.hi : 0, -1, -1) >>> 0;
    }

    /**
     * The pointer is the rectangle's own top left corner, with the whole surface's pitch; null on
     * every failure, for a caller that follows it whatever it was answered.
     *
     * @param {Rect | null} [rect]
     * @param {number} [flags]  DDLOCK; a read-only lock writes nothing when released.
     * @returns {{ hr: number, surfacePointer: number | null, pitch: number }}
     */
    lock(rect = null, flags = 0){
        this.owner.notice();
        this.table.words[DESK.MAIN / 4] = this.version >= 4
            ? SURFACE_DESC2.sizeOf(this.table.pointerSize)
            : SURFACE_DESC.sizeOf(this.table.pointerSize);
        const hr = this.#locking(DESC.LOCK, rect, flags);
        if (hr === DDERR_OUTOFMEMORY)
        {
            this.table.lost('a lock more of a surface that has 16');
        }
        return { hr, pitch: this.pitch, surfacePointer: hr !== DD_OK ? null
            : this.buffer + (rect ? rect.top * this.pitch + rect.left * this.bytesPerPixel : 0) };
    }

    /** With no rectangle, the latest lock. @param {Rect | null} [rect] */
    unlock(rect = null){
        const writes = this.word(AT.DIRTY);
        const hr = this.#locking(DESC.UNLOCK, rect, 0);
        if (hr === DD_OK)
        {
            if (this.word(AT.DIRTY) !== writes)
            {
                this.owner.written(this);
            }
            this.present();
        }
        return hr;
    }

    /** @returns {{ hr: number, dc: number | null }} */
    getDC(){
        this.owner.notice();
        const { table } = this;
        const hr = this.#call(SURFACE.DC, 0, -1);
        if (hr !== DD_OK)
        {
            return { hr, dc: null };
        }
        const colours = table.words[DESK.MAIN / 4];
        const two = this.bytesPerPixel === 2;
        const format = this.pixelFormat;
        // The palette as it is now: one changed or set again while the DC is held does not reach
        // it (Wine's test_palette_gdi).
        const dc = this.owner.createDc({
            width: this.width, height: this.height, pitch: this.pitch,
            bitCount: this.bytesPerPixel * 8, bits: this.buffer,
            palette: colours === 0 ? null : Array.from({ length: colours },
                (_, index)=>table.words[DESK.MAIN / 4 + 1 + index] >>> 0),
            format: format.greenMask === 0x07e0 ? '565' : '555',
            // The section a surface's DC reports: no image size, and a 16-bit one laid out by its
            // masks (test_getdc).
            sizeImage: 0,
            ...(two ? { compression: BI_BITFIELDS,
                bitfields: [format.redMask, format.greenMask, format.blueMask] } : {}),
        });
        // No DC is a failure, and leaves the surface free.
        if (!dc)
        {
            return { hr: DDERR_CANTCREATEDC, dc: null };
        }
        table.native.dd_surface(table.head, this.id, SURFACE.DC, dc, -1, 0, 0, 0, 0, 0);
        return { hr: DD_OK, dc };
    }

    /** The one it holds, whatever is passed. @param {number} [handle] */
    releaseDC(handle){
        void handle;
        const { dc } = this;
        const hr = this.#call(SURFACE.DC_BACK);
        if (hr === DD_OK)
        {
            this.owner.releaseDc(/** @type {number} */ (dc));
            this.owner.written(this);
            this.present();
        }
        return hr;
    }

    /**
     * @param {Surface} other
     * @param {string} [via]  The interface called through.
     * @param {string} [held]  The interface `other` was passed as, which holds the reference the
     *        attachment takes.
     */
    addAttachedSurface(other, via, held = via){
        return this.#call(SURFACE.ATTACH, other.id, this.#through(via), other.#group(held));
    }

    /** What an attachment is made and undone through. @param {string | undefined} via */
    #through(via){
        return via === undefined ? 0 : this.#group(via) || Number(this.generation);
    }

    /**
     * Null detaches every surface this one attached; what the runtime attached stays.
     *
     * @param {Surface | null} other @param {string} [via]
     */
    deleteAttachedSurface(other, via){
        const hr = this.#call(SURFACE.DETACH, other?.id, this.#through(via));
        this.table.settle();
        return hr;
    }

    /**
     * The first attached surface whose caps hold every bit asked for. The last buffer of a flip
     * chain counts the front as attached.
     *
     * @param {number} wanted   The DDSCAPS the caller is looking for.
     * @param {number} [wanted2]  DDSCAPS2, from the wider structure.
     * @returns {{ hr: number, surface: Surface | null }}
     */
    getAttachedSurface(wanted, wanted2 = 0){
        this.owner.notice();
        const hr = this.#call(SURFACE.ATTACHED, wanted, wanted2);
        return { hr, surface: this.#got(hr) };
    }

    /** @returns {Surface[]} */
    enumAttachedSurfaces(){
        const found = [];
        for (let hr = this.#call(SURFACE.LISTED, 0); hr === DD_OK;
            hr = this.#call(SURFACE.LISTED, found.length))
        {
            found.push(this.#got(hr));
        }
        return found;
    }

    /** @param {Surface | null} [target] */
    flip(target = null){
        this.owner.notice();
        const hr = this.#call(SURFACE.FLIP, target?.id);
        if (hr === DD_OK)
        {
            this.present();
        }
        return hr;
    }

    /**
     * Puts the surface over memory the program owns, with a new size, pitch or format if it names
     * one.
     *
     * @param {SurfaceRequest} request
     * @param {number} flags  The call's own, which are reserved.
     */
    setSurfaceDesc(request, flags){
        const { table } = this;
        const held = this.programMemory ? 0 : this.buffer;
        table.putDescriptor(request, 7);
        const hr = table.native.dd_desc(table.head, this.id, DESC.REPLACE, 7, flags, table.main,
            table.hi, -1, 0, 0, -1, -1) >>> 0;
        if (hr === DD_OK)
        {
            this.#format = null;
            if (held !== 0)
            {
                this.owner.free(held);
            }
        }
        return hr;
    }

    /** What SetGammaRamp set, a copy; null is the identity. Only the primary's reaches the screen. */
    get gammaRamp(){
        return this.word(AT.GAMMA_SET) === 0 ? null : this.getGammaRamp();
    }

    /** @returns {Uint16Array} */
    getGammaRamp(){
        this.#call(SURFACE.GAMMA);
        const { words } = this.table;
        return new Uint16Array(words.buffer, words.byteOffset, GAMMA_WORDS).slice();
    }

    /**
     * @param {(index: number) => number} word  The ramp's words: red, green and blue, 256 each.
     */
    setGammaRamp(word){
        const { words } = this.table;
        const ramp = Uint16Array.from({ length: GAMMA_WORDS }, (_, index)=>word(index));
        new Uint16Array(words.buffer, words.byteOffset, GAMMA_WORDS).set(ramp);
        const hr = this.#call(SURFACE.SET_GAMMA);
        if ((this.caps & DDSCAPS_PRIMARYSURFACE) !== 0)
        {
            this.owner.gamma?.set(this, {
                red: ramp.subarray(0, GAMMA_ENTRIES),
                green: ramp.subarray(GAMMA_ENTRIES, GAMMA_ENTRIES * 2),
                blue: ramp.subarray(GAMMA_ENTRIES * 2),
            });
        }
        return hr;
    }

    /** The priority the texture manager evicts by. Nothing is evicted here, so it orders nothing. */
    getPriority(){
        const hr = this.#call(SURFACE.PRIORITY);
        return { hr, priority: hr === DD_OK ? this.table.words[DESK.MAIN / 4] >>> 0 : 0 };
    }

    /** @param {number} value */
    setPriority(value){
        return this.#call(SURFACE.SET_PRIORITY, value);
    }

    /**
     * Blt or BltFast to this surface. Its pixels and the source's are to be current
     * (`pixelsCurrent`).
     *
     * @param {BlitMemory} memory @param {Surface | null} from @param {BlitRequest} request
     */
    blit(memory, from, request){
        const { table } = this;
        this.owner.notice();
        if (from && from.owner !== this.owner)
        {
            from.owner.notice();
        }
        if (request.area)
        {
            this.clipper?.seen(request.area);
        }
        const { destRect = null, srcRect = null, fx = null } = request;
        if (destRect)
        {
            table.putRect(DESK.TO, destRect);
        }
        if (srcRect)
        {
            table.putRect(DESK.FROM, srcRect);
        }
        if (fx)
        {
            const { words } = table;
            words[DESK.FX / 4] = fx.fill;
            words[DESK.FX / 4 + 1] = fx.rop;
            words[DESK.FX / 4 + 2] = fx.ddfx;
            words[DESK.FX / 4 + 3] = fx.source.low;
            words[DESK.FX / 4 + 4] = fx.source.high;
            words[DESK.FX / 4 + 5] = fx.dest.low;
            words[DESK.FX / 4 + 6] = fx.dest.high;
        }
        const top = request.fast ? request.y ?? 0 : destRect?.top ?? 0;
        const bottom = destRect ? destRect.bottom : top + (srcRect ? srcRect.bottom - srcRect.top
            : from?.height ?? 0);
        const rows = this.#rows(top, bottom, from === this || (!request.fast && !destRect));
        const read = from && from !== this
            ? from.#rows(srcRect?.top ?? 0, srcRect?.bottom ?? 0, !srcRect) : NO_ROWS;
        let hr = this.#transfer(memory, rows, from, read, request, 0, 0);
        if (hr >= NEED_ROWS && hr < 0x80000000)
        {
            // Room to work in, which may move what the program's memory lies in: placed anew.
            const at = table.rooms.work.bytes(hr - NEED_ROWS).byteOffset;
            hr = this.#transfer(memory, rows, from, read, request, at | 0,
                Math.floor(at / HIGH) | 0);
        }
        if (hr === DD_OK)
        {
            this.owner.written(this);
            this.present();
        }
        return hr;
    }

    /**
     * The bytes of its rows from `top` to `bottom`, or of `all`: of a surface of blocks, whose rows
     * are of fours, always all.
     *
     * @param {number} top @param {number} bottom @param {boolean} all
     */
    #rows(top, bottom, all){
        const length = this.word(AT.LENGTH);
        const { pitch } = this;
        if (all || this.bytesPerPixel === 0)
        {
            return { first: 0, size: length };
        }
        const first = Math.min(Math.max(top, 0) * pitch, length);
        // The last of them whole, where the program's pitch is less than a row.
        const past = bottom <= 0 ? 0
            : (bottom - 1) * pitch + Math.max(pitch, this.width * this.bytesPerPixel);
        return { first, size: Math.max(0, Math.min(past, length) - first) };
    }

    /**
     * The crate's blit, each surface where its rows lie: in the program's memory, or where that is
     * apart or away in a copy of them, the destination's taken back.
     *
     * @param {BlitMemory} memory @param {Rows} rows  written
     * @param {Surface | null} from @param {Rows} read @param {BlitRequest} request
     * @param {number} low @param {number} high  where it may work, 0 for nowhere
     */
    #transfer(memory, rows, from, read, request, low, high){
        const { table } = this;
        let inPlace = from === null || read === NO_ROWS || from.#read(memory, read);
        const loan = rows.size > 0
            ? memory.lend?.(this.buffer + rows.first, rows.size) ?? null : null;
        let hr = DDERR_INVALIDPARAMS;
        try
        {
            /** @type {Uint8Array | null} */
            let copy = null;
            if (loan)
            {
                this.#lies(loan.bytes.byteOffset - rows.first);
            }
            else
            {
                copy = table.rooms.dest.bytes(this.word(AT.LENGTH));
                memory.snapshot(this.buffer + rows.first, rows.size, copy, rows.first);
                this.#lies(copy.byteOffset);
                // That may have moved what the source lay in.
                inPlace &&= from === null || read === NO_ROWS || from.#read(memory, read);
            }
            hr = this.#blt(from, request, low, high);
            if (copy && hr === DD_OK && rows.size > 0)
            {
                memory.setBytes(this.buffer + rows.first, copy, rows.first, rows.size);
            }
        }
        finally
        {
            loan?.close(hr === DD_OK);
        }
        return hr;
    }

    /** @param {Surface | null} from @param {BlitRequest} request
     * @param {number} low @param {number} high */
    #blt(from, request, low, high){
        const { table } = this;
        const { destRect, srcRect, fx } = request;
        return table.native.dd_blt(table.head, this.id, from?.id ?? 0, request.version,
            request.fast ? 1 : 0, request.flags, request.x ?? 0, request.y ?? 0,
            destRect ? table.to : 0, destRect ? table.hi : 0, -1,
            srcRect ? table.from : 0, srcRect ? table.hi : 0, -1,
            fx ? table.fx : 0, fx ? table.hi : 0, -1, -1, -1, low, high, -1) >>> 0;
    }

    /** Where its first byte is, for a blit. @param {number} at */
    #lies(at){
        const { table } = this;
        table.native.dd_place(table.head, this.id, 1, at | 0, Math.floor(at / HIGH) | 0);
    }

    /**
     * Places it for a blit from it: whether its rows are read where they lie.
     *
     * @param {BlitMemory} memory @param {Rows} rows
     */
    #read(memory, { first, size }){
        const at = memory.liesAt?.(this.buffer + first, size) ?? -1;
        if (at >= 0)
        {
            this.#lies(at - first);
            return true;
        }
        const copy = this.table.rooms.source.bytes(this.word(AT.LENGTH));
        memory.snapshot(this.buffer + first, size, copy, first);
        this.#lies(copy.byteOffset);
        return false;
    }
}
