/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The objects a context owns, and the group that owns them jointly.
 *
 * Objects do not belong to a context; they belong to a **share group**, and a
 * context names one. That is the whole content of `wglShareLists`, and getting
 * it wrong is invisible until a program creates a texture in one context and
 * draws it from another.
 *
 * Four properties of the group are contract and were established by
 * measurement:
 *
 * - **Namespaces are per object type.** Texture 1 and display list 1 are
 *   different things and both exist at once. Asking whether a texture name is
 *   a list is not an error; the answer is simply no.
 * - **Names are the lowest unused ones**, starting at one. Zero is never
 *   generated: it is the default object of each texture target.
 * - **A generated texture name is not yet a texture.** `glIsTexture` says no
 *   until the name has been bound, because binding is what brings the object
 *   into existence. Display lists are the opposite -- `glGenLists` creates
 *   them empty, and they answer yes immediately.
 * - **A group that has ever held an object can never be replaced.** Sharing
 *   into it fails, and it goes on failing after every object in it has been
 *   deleted, so the flag is "was ever used" and not "is empty now".
 *
 * The objects survive the context that created them for as long as any context
 * in the group is alive.
 */

import { Mark } from '../internal/mark.js';
import { ByNumber } from '../internal/by-number.js';
import { BytesElsewhere, plainIn } from '../internal/spill.js';
import { Spares } from '../internal/spares.js';
import { sizedList } from '../internal/sized-list.js';
import { KeptList } from '../../../system/kept-list.js';
import { shapeAt, shapeIndexOf } from './level-shapes.js';
import { GL } from './constants.js';
import { TEX } from './formats.js';
import { letGoOf, ownedBytes } from '../internal/held-bytes.js';
import { GuestSpan } from '../internal/guest-span.js';
import { visitRecords } from '../internal/guest-records.js';
import { hasFourthColour } from '../webgpu/internal/astc.js';

/**
 * An incomplete texture -- one whose minification filter wants mipmaps it
 * does not have -- is not an error and is not reported anywhere. Its unit
 * draws as if texturing were off, which is why an unfiltered upload shows up
 * as untextured white rather than as black or as a fault.
 */

/**
 * The four minification filters that need a complete mipmap pyramid. The
 * default, GL_NEAREST_MIPMAP_LINEAR, is one of them, which is why a texture
 * that was given a single level and no parameters samples black.
 */
/** @type {Set<number>} */
const MIPMAP_FILTERS = new Set([
    GL.NEAREST_MIPMAP_NEAREST,
    GL.LINEAR_MIPMAP_NEAREST,
    GL.NEAREST_MIPMAP_LINEAR,
    GL.LINEAR_MIPMAP_LINEAR,
]);

/**
 * The device copy a level lies in (`gpu.js` `settle`), and its place there.
 *
 * @typedef {{ copy: any, texture: any, format: string, kind: string, level: number,
 *     face: number, asData: boolean }} LevelHome
 */

/**
 * @typedef {Object} TextureLevel
 * @property {number} width
 * @property {number} height
 * @property {number} internalFormat
 * @property {number} border
 * @property {number} baseFormat   what the internal format reduces to
 * @property {Uint8Array | null} texels   RGBA, or null when the level was
 *           given a shape and no data
 * @property {number} [compressedFormat]  the S3TC format the data arrived in
 * @property {number} [compressedBytes]   and how many bytes it took
 * @property {{ format: number, bytes: Uint8Array | null } | null} [compressed]
 *           the S3TC blocks as the guest gave them, kept alongside the
 *           decoded texels so a device that samples the blocks directly
 *           never has to decode what it can upload as-is; `bytes` null once
 *           a device that took them as blocks holds them alone (`gpu.js`)
 * @property {{ x: number, y: number, width: number, height: number,
 *     bytes: Uint8Array }[]} [blockWrites]  rectangles of blocks written into
 *           a level whose blocks the device holds alone, waiting for the upload
 * @property {number} [depth]  a 3D level's depth or an array level's layers; one if absent
 * @property {import('./formats.js').SizedFormat | null} [sized]  the format a level is
 *           kept as its own bytes in (`formats.js`), or absent for one kept as RGBA
 * @property {Uint8Array | null} [data]  that format's bytes, slices one after another,
 *           or null where this context keeps none
 * @property {boolean} [fourthColour]  whether a DXT1 level was given a block with a texel of its
 *           fourth colour (`noteBlocks`)
 * @property {boolean} [asked]  whether it was given whole as texels in a format of blocks, for
 *           the driver to compress, and not written in part since
 * @property {LevelHome} [home]  where the device has it, until a carry moves it or it leaves
 *           its texture
 * @property {(level: TextureLevel) => void} [releaseHome]  gives that up
 * @property {LevelHome} [spareHome]  the `home` it had last, for the next to be filled out of
 * @property {TextureLevel} [source]  the level a texture view's level reads its bytes
 *           from (`texture-views.js`)
 */

/** @typedef {'texels' | 'data' | 'compressed'} LevelBytesKind */

/**
 * A texture level: one shape for every level, whose `texels`, `data` and `compressed` are
 * each a plain value or a `BytesElsewhere`, read and written through the accessors here. A
 * level made as a literal with a getter of its own was a dictionary of its own, with a
 * closure and a context: three times the bytes, and Doom 3 keeps twelve thousand.
 *
 * @implements {TextureLevel}
 */
export class Level
{
    /**
     * @param {{ width: number, height: number, depth?: number, internalFormat: number,
     *     border?: number, baseFormat: number, sized?: import('./formats.js').SizedFormat | null,
     *     compressedFormat?: number, compressedBytes?: number, source?: TextureLevel,
     *     asked?: boolean, texels?: any, data?: any, compressed?: any }} fields  a byte kind a
     *     plain value or a `BytesElsewhere`; absent, null
     */
    constructor(fields){
        this.width = 0;
        this.height = 0;
        /** @type {number | undefined} */
        this.depth = undefined;
        this.internalFormat = 0;
        this.border = 0;
        this.baseFormat = 0;
        /** @type {import('./formats.js').SizedFormat | null | undefined} */
        this.sized = undefined;
        /** @type {number | undefined} */
        this.compressedFormat = undefined;
        /** @type {number | undefined} */
        this.compressedBytes = undefined;
        /** @type {TextureLevel | undefined} */
        this.source = undefined;
        this.fourthColour = false;
        this.asked = false;
        /** @type {TextureLevel['home']} */
        this.home = undefined;
        /** @type {TextureLevel['releaseHome']} */
        this.releaseHome = undefined;
        /** @type {TextureLevel['blockWrites']} */
        this.blockWrites = undefined;
        /** @type {any} */
        this.heldTexels = null;
        /** @type {any} */
        this.heldData = null;
        /** @type {any} */
        this.heldCompressed = null;
        /** @type {LevelHome | undefined} */
        this.spareHome = undefined;
        this.fill(fields);
    }

    /** @param {ConstructorParameters<typeof Level>[0]} fields  of the constructor's */
    fill(fields){
        this.width = fields.width;
        this.height = fields.height;
        this.depth = fields.depth;
        this.internalFormat = fields.internalFormat;
        this.border = fields.border ?? 0;
        this.baseFormat = fields.baseFormat;
        this.sized = fields.sized;
        this.compressedFormat = fields.compressedFormat;
        this.compressedBytes = fields.compressedBytes;
        this.source = fields.source;
        this.fourthColour = false;
        this.asked = fields.asked ?? false;
        this.home = undefined;
        this.releaseHome = undefined;
        this.blockWrites = undefined;
        this.heldTexels = fields.texels ?? null;
        this.heldData = fields.data ?? null;
        this.heldCompressed = fields.compressed ?? null;
        return this;
    }

    /** @returns {any} */
    get texels(){
        const held = this.heldTexels;
        return held instanceof BytesElsewhere ? held.read(this) : held;
    }

    set texels(value){
        const held = this.heldTexels;
        if (held instanceof BytesElsewhere)
        {
            held.write(this, value);
        }
        else
        {
            this.heldTexels = value;
        }
    }

    /** @returns {any} */
    get data(){
        const held = this.heldData;
        return held instanceof BytesElsewhere ? held.read(this) : held;
    }

    set data(value){
        const held = this.heldData;
        if (held instanceof BytesElsewhere)
        {
            held.write(this, value);
        }
        else
        {
            this.heldData = value;
        }
    }

    /** @returns {any} */
    get compressed(){
        const held = this.heldCompressed;
        return held instanceof BytesElsewhere ? held.read(this) : held;
    }

    set compressed(value){
        const held = this.heldCompressed;
        // Whether a level has blocks decides its texture's format on the device.
        if (!held !== !value)
        {
            textureEdits++;
        }
        if (held instanceof BytesElsewhere)
        {
            held.write(this, value);
        }
        else
        {
            this.heldCompressed = value;
        }
    }
}

/** A few textures' worth: a level at rest needs none, and one woken is soon at rest. */
const LEVELS_SPARE = 512;
/** The levels that left their textures. */
const levelSpares = new Spares(()=>new Level({ width: 0, height: 0, internalFormat: 0,
    baseFormat: 0 }), LEVELS_SPARE);

/**
 * A level of a texture's own, made of `fields`: one that left another filled again, or a new one.
 *
 * @param {ConstructorParameters<typeof Level>[0]} fields
 */
export const levelOf = fields=>levelSpares.take().fill(fields);

/**
 * Each byte kind's slot.
 * @type {Record<LevelBytesKind, 'heldTexels' | 'heldData' | 'heldCompressed'>}
 */
export const LEVEL_SLOTS = { texels: 'heldTexels', data: 'heldData',
    compressed: 'heldCompressed' };

/**
 * A level's bytes of one kind where they are a plain value; undefined where they are made,
 * wait or are read elsewhere (`BytesElsewhere`), which looking here never starts.
 *
 * @param {TextureLevel} level  a `Level` @param {LevelBytesKind} kind
 */
export function ownBytes(level, kind){
    return plainIn(level, LEVEL_SLOTS[kind]);
}

/**
 * A level's bytes of one kind replaced by `value`, the room of those it held as its own let
 * go of (`held-bytes.js`) unless `value` keeps them: the one way a level drops its bytes, so
 * that none is left pinning its room in the run's cache. Bytes held as a `BytesElsewhere` go
 * through its own `write`.
 *
 * @param {TextureLevel} level  a `Level` @param {LevelBytesKind} kind @param {any} value
 */
export function replaceBytes(level, kind, value){
    const was = ownBytes(level, kind);
    level[kind] = value;
    const bytes = kind === 'compressed' ? was?.bytes : was;
    const kept = kind === 'compressed' ? value?.bytes : value;
    if (bytes instanceof Uint8Array && bytes !== kept)
    {
        letGoOf(bytes);
    }
}

/**
 * The RGBA bytes the processor's rasteriser samples, made from a sized
 * level's data or decoded from an S3TC level's blocks, kept while those are
 * unchanged: memory held in the run's cache (`ContextKernel.holdTexels`),
 * read in place by the sampler, let go of when the level is written
 * (`forgetRgba`) or leaves its texture (`TextureLevels`). Null for a level with
 * no RGBA; bytes handed in by a texture view (`set texels`) are held by nothing.
 *
 * @type {WeakMap<object, import('../../cache/scratch.js').Held | null>}
 */
export const rgbaCache = new WeakMap();

/**
 * `level`'s RGBA kept: in `held`, the level's from now on.
 *
 * @param {object} level @param {import('../../cache/scratch.js').Held} held
 */
export function keepRgba(level, held){
    rgbaCache.set(level, held);
    held.until(level);
    return held.bytes;
}

/**
 * `level`'s RGBA kept, made the level's own bytes (`held-bytes.js`): written
 * into, it is no longer made again from the level, and its room goes with the
 * level. Null where none is kept.
 *
 * @param {object} level
 */
export function ownRgba(level){
    const held = rgbaCache.get(level);
    rgbaCache.delete(level);
    return held ? ownedBytes(held) : null;
}

/**
 * Forgets the RGBA kept of a level whose bytes were written, and of the
 * level it reads them from (a texture view's, `texture-views.js`).
 *
 * @param {TextureLevel | undefined} level
 */
export function forgetRgba(level){
    for (let at = level; at; at = at.source)
    {
        dropRgba(at);
    }
}

/** @param {object} level  its RGBA forgotten, and the memory it was held in let go of */
export function dropRgba(level){
    const held = rgbaCache.get(level);
    if (held)
    {
        held.release();
    }
    rgbaCache.delete(level);
}

/**
 * A discarded level can pin both cache bytes and a whole GPU surface until collection.
 * Bytes the replacing level still owns stay.
 *
 * @param {TextureLevel} level @param {TextureLevel | undefined} next
 */
function levelLeft(level, next){
    level.releaseHome?.(level);
    const image = /** @type {Level} */ (level);
    for (const kind of LEVEL_KINDS)
    {
        const slot = LEVEL_SLOTS[kind];
        const held = image[slot];
        if (held instanceof BytesElsewhere)
        {
            held.letGo(image);
            continue;
        }
        const bytes = kind === 'compressed' ? held?.bytes : held;
        if (bytes instanceof Uint8Array && !ownsBytes(next, bytes))
        {
            image[slot] = null;
            letGoOf(bytes);
        }
    }
    if (image.blockWrites !== undefined)
    {
        for (const write of image.blockWrites)
        {
            letGoOf(write.bytes);
        }
        image.blockWrites = undefined;
    }
    dropRgba(level);
}

/** @type {(level: TextureLevel, key: number, levels: any) => void} */
const leaves = (level, _, levels)=>levels.left(level);

/** @type {readonly LevelBytesKind[]} */
const LEVEL_KINDS = ['texels', 'data', 'compressed'];

/**
 * Whether `level` holds `bytes` as its own, of any kind.
 *
 * @param {TextureLevel | undefined} level @param {Uint8Array} bytes
 */
const ownsBytes = (level, bytes)=>level !== undefined
    && (ownBytes(level, 'texels') === bytes || ownBytes(level, 'data') === bytes
        || ownBytes(level, 'compressed')?.bytes === bytes);

/**
 * A rectangle of a level written since the GPU copy last read it, in the
 * level's own pixels. `null` (as the map's value, not this type) means the
 * whole level -- see `markDirty`.
 *
 * @typedef {Object} DirtyRect
 * @property {number} x
 * @property {number} y
 * @property {number} width
 * @property {number} height
 * @property {number} [z]  the first slice of a layered or 3D level written, 0 when absent
 * @property {number} [depth]  the slices written from `z`; every slice when absent
 */

/**
 * Every change to any texture's levels or parameters made through a `TextureMap`, and to a
 * level's blocks, counted: what a draw asks of each texture it samples is found again only
 * after some texture changed (`knownOf`, and the device's copy of it). Texels are not: what
 * is written to upload is `dirty`.
 */
export let textureEdits = 0;

/**
 * A texture's levels, or the textures by name: every change is counted (`textureEdits`).
 *
 * @template V
 * @extends {ByNumber<V>}
 */
export class TextureMap extends ByNumber
{
    /** @param {number} key @param {V} value */
    set(key, value){
        textureEdits++;
        return super.set(key, value);
    }

    /** @param {number} key */
    delete(key){
        textureEdits++;
        return super.delete(key);
    }

    clear(){
        textureEdits++;
        super.clear();
    }
}

/**
 * The names a texture unit has bound, by target: a change of one raises the context's mark.
 *
 * @extends {Map<number, number>}
 */
export class BoundNames extends Map
{
    /** @param {readonly number[]} targets @param {import('../internal/mark.js').Mark} mark */
    constructor(targets, mark){
        super(targets.map(target=>[target, 0]));
        this.mark = mark;
    }

    /** @param {number} target @param {number} name */
    set(target, name){
        // Unmarked while the map is being made.
        if (this.mark !== undefined && this.get(target) !== name)
        {
            this.mark.raise();
        }
        return super.set(target, name);
    }
}

/**
 * Raised where what a draw binds of a texture may be another though nothing `textureEdits` counts
 * changed: a level given texels to upload, or the device's copy made anew.
 */
export const textureCopies = new Mark();

/**
 * The levels whose texels wait to go to the device, each with its rectangles, null for the whole.
 *
 * @extends {ByNumber<DirtyRect[] | null>}
 */
class DirtyLevels extends ByNumber
{
    /** @param {number} key @param {DirtyRect[] | null} rects */
    set(key, rects){
        textureCopies.raise();
        return super.set(key, rects);
    }
}

/** What the device alone holds of a level's blocks: one a format. @type {ByNumber<any>} */
const deviceBlocks = new ByNumber();
/** @param {number} format */
export const blocksOnDevice = format=>{
    let blocks = deviceBlocks.get(format);
    if (blocks === undefined)
    {
        blocks = Object.freeze({ format, bytes: null });
        deviceBlocks.set(format, blocks);
    }
    return blocks;
};

// The flags of a level at rest, below the number of its kind.
const FOURTH = 1;
const ASKED = 2;
/** The device alone holds its blocks (`blocksOnDevice`). */
const BLOCKS = 4;
/** Its texels are made elsewhere when read (`TextureLevels.elsewhere`). */
const MADE = 8;
/** Its home is its own place in its texture's copy on the device. */
const HOMED = 16;
const KIND = 32;

/**
 * A texture's levels: a level that leaves them lets go of its bytes then
 * (`levelLeft`), whichever call made the change.
 *
 * A level that holds no bytes here and lies where it belongs on the device rests as a number:
 * its kind (`level-shapes.js`) and the flags above. Whoever gets it gets a `Level` of it, which
 * is the level from then on, until `rest` is asked between two calls of the program. Who only
 * looks at what it is asks `shapeOf`, and wakes nothing.
 *
 * @extends {TextureMap<TextureLevel>}
 */
export class TextureLevels extends TextureMap
{
    /** @param {Texture} texture  whose */
    constructor(texture){
        super();
        this.texture = texture;
        /** Whether a view reads these levels, and keeps its own of them (`texture-views.js`). */
        this.viewed = false;
        /** Where the texels of the levels at rest are made. @type {BytesElsewhere | null} */
        this.elsewhere = null;
    }

    /** A level that left. @param {TextureLevel} level @param {TextureLevel} [next] */
    left(level, next){
        levelLeft(level, next);
        if (!this.viewed)
        {
            levelSpares.letGo(/** @type {Level} */ (level));
        }
    }

    /** @param {number} key @returns {TextureLevel | undefined} */
    get(key){
        const level = /** @type {any} */ (super.get(key));
        return typeof level === 'number' ? this.wake(key, level) : level;
    }

    /** @param {number} key */
    has(key){
        return super.get(key) !== undefined;
    }

    /**
     * What the level is: its extent and formats, none of its bytes.
     *
     * @param {number} key @returns {import('./level-shapes.js').LevelShape | TextureLevel
     *     | undefined}
     */
    shapeOf(key){
        const level = /** @type {any} */ (super.get(key));
        return typeof level === 'number' ? shapeAt(Math.floor(level / KIND)) : level;
    }

    /** Whether any level was given a block with a texel of its fourth colour. */
    anyFourthColour(){
        for (let key = 0; key < this.near.length; key++)
        {
            const level = /** @type {any} */ (this.near[key]);
            if (typeof level === 'number' ? (level & FOURTH) !== 0
                : level !== undefined && (level.source ?? level).fourthColour)
            {
                return true;
            }
        }
        return false;
    }

    /** @param {number} key @param {TextureLevel} level */
    set(key, level){
        const was = this.get(key);
        super.set(key, level);
        if (was !== undefined && was !== level)
        {
            this.left(was, level);
        }
        this.texture.mayRest();
        return this;
    }

    /** @param {number} key */
    delete(key){
        const was = this.get(key);
        const deleted = super.delete(key);
        if (was !== undefined)
        {
            this.left(was);
        }
        return deleted;
    }

    clear(){
        this.forEach(leaves);
        super.clear();
        this.viewed = false;
    }

    /**
     * Each level, those at rest woken.
     *
     * @template T
     * @param {(this: T, level: TextureLevel, key: number, levels: this) => void} visit
     * @param {T} [self]
     */
    forEach(visit, self){
        for (let key = 0; key < this.near.length; key++)
        {
            const level = this.get(key);
            if (level !== undefined)
            {
                visit.call(/** @type {T} */ (self), level, key, this);
            }
        }
    }

    /**
     * Each level that is not at rest: the only ones that hold anything here.
     *
     * @template T
     * @param {(this: T, level: TextureLevel, key: number, levels: this) => void} visit
     * @param {T} [self]
     */
    forEachAwake(visit, self){
        for (let key = 0; key < this.near.length; key++)
        {
            const level = /** @type {any} */ (this.near[key]);
            if (level !== undefined && typeof level !== 'number')
            {
                visit.call(/** @type {T} */ (self), level, key, this);
            }
        }
    }

    /** @returns {Generator<[number, TextureLevel]>} */
    *entries(){
        for (let key = 0; key < this.near.length; key++)
        {
            const level = this.get(key);
            if (level !== undefined)
            {
                yield [key, level];
            }
        }
    }

    /** All of them objects, before the device's copy they lie in is another. */
    wakeAll(){
        this.forEach(nothing);
    }

    /**
     * The level at rest as an object again, which is the level from now on.
     *
     * @param {number} key @param {number} resting @returns {Level}
     */
    wake(key, resting){
        const level = levelSpares.take();
        level.fill(/** @type {any} */ (shapeAt(Math.floor(resting / KIND))));
        level.fourthColour = (resting & FOURTH) !== 0;
        level.asked = (resting & ASKED) !== 0;
        level.heldTexels = (resting & MADE) !== 0 ? this.elsewhere : null;
        level.heldCompressed = (resting & BLOCKS) !== 0
            ? blocksOnDevice(/** @type {number} */ (level.compressedFormat)) : null;
        if ((resting & HOMED) !== 0)
        {
            const at = key % FACE_STRIDE;
            this.texture.copy.home(level, at, (key - at) / FACE_STRIDE);
        }
        this.near[key] = level;
        this.texture.mayRest();
        return level;
    }

    /** Those that hold nothing here put to rest: nobody may be in the midst of one. */
    rest(){
        if (this.viewed || this.far !== null)
        {
            return;
        }
        for (let key = 0; key < this.near.length; key++)
        {
            const level = /** @type {any} */ (this.near[key]);
            if (level instanceof Level)
            {
                const resting = this.resting(level, key);
                if (resting >= 0)
                {
                    this.near[key] = /** @type {any} */ (resting);
                    level.home = undefined;
                    level.releaseHome = undefined;
                    levelSpares.letGo(level);
                }
            }
        }
    }

    /** What a level is at rest, -1 for one that cannot. @param {Level} level @param {number} key */
    resting(level, key){
        const texels = level.heldTexels;
        const blocks = level.heldCompressed;
        const { home } = level;
        const at = key % FACE_STRIDE;
        if (level.heldData !== null || level.blockWrites !== undefined || level.source !== undefined
            || rgbaCache.has(level)
            || (texels !== null && !(texels instanceof BytesElsewhere && texels.shared))
            || (blocks !== null && blocks !== deviceBlocks.get(level.compressedFormat ?? -1))
            || (home !== undefined && (home.copy !== this.texture.copy || home.copy.standalone
                || home.level !== at || home.face !== (key - at) / FACE_STRIDE)))
        {
            return -1;
        }
        if (texels !== null && this.elsewhere !== texels)
        {
            if (this.elsewhere !== null)
            {
                return -1;
            }
            this.elsewhere = texels;
        }
        const kind = shapeIndexOf(level);
        return kind < 0 ? -1 : kind * KIND + (level.fourthColour ? FOURTH : 0)
            + (level.asked ? ASKED : 0) + (blocks !== null ? BLOCKS : 0)
            + (texels !== null ? MADE : 0) + (home !== undefined ? HOMED : 0);
    }
}
const nothing = ()=>{};

/**
 * An image of a texture as a target names it, a cube's by its face.
 *
 * @typedef {{ readonly texture: TextureObject, readonly face: number,
 *     cube: boolean }} TextureImage
 */

/**
 * @typedef {Object} TextureObject
 * @property {number} name
 * @property {number} target
 * @property {TextureParameters} parameters
 * @property {number} parametersVersion  changes when the sampler needs deriving again
 * @property {Float64Array} borderColour
 * @property {TextureLevels} levels  keyed by `levelKey`
 * @property {TextureImage[]} images  what its image targets name (`imageOf`), by face
 * @property {number} knownAt  the count of texture edits the five below were found at:
 *           read through `knownOf`
 * @property {boolean} complete  whether it can be sampled at all
 * @property {number} baseLevel  GL_TEXTURE_BASE_LEVEL
 * @property {import('./formats.js').SizedFormat | null | undefined} baseSized  its base level's
 * @property {string} swizzle  as `swizzleCode`, with what its format's alpha asks
 * @property {boolean} compares  whether its comparison is on (GL_TEXTURE_COMPARE_MODE)
 * @property {boolean} plain  whether its device copy went back from blocks to texels, where it
 *           stays (`gpu.js` `madeFormatOf`)
 * @property {{ buffer: number, internal: number, offset: number, size: number | null,
 *     version: number }} [store]  a buffer texture's (3.1): the buffer object its texels
 *           are, in which format, over which range (null: to its end), and the
 *           buffer's version the level was last made from
 * @property {number} immutableLevels  the levels glTexStorage gave it, zero where none did: no
 *           image call may change their shape from then on (section 8.19)
 * @property {string} label  glObjectLabel's (4.3)
 * @property {() => void} mayRest  its levels are looked at by its group's next `rest`
 * @property {any} copy  the device's copy of it (`gpu.js` `TextureRecord`), where it has one
 * @property {{ samples: number, fixed: boolean }} [multisample]  a multisample texture's
 *           (3.2): the samples asked and whether their locations are fixed
 * @property {ByNumber<DirtyRect[] | null>} dirty   the level keys written
 *           since a copy kept elsewhere last read them, each with the
 *           rectangles written or `null` for the whole level
 * @property {{ root: TextureObject, minLevel: number, numLevels: number, minLayer: number,
 *     numLayers: number, internal: number }} [view]  a texture view's (4.3): the
 *           texture whose storage it reads, the range of its levels and layers, and
 *           its own internal format (`texture-views.js`)
 */

/**
 * @typedef {Object} BufferObject
 * @property {number} name
 * @property {number} size
 * @property {number} usage
 * @property {number} access
 * @property {Uint8Array} data  the room held in the run's cache. Only the first `size`
 *           bytes belong to the store.
 * @property {import('../../cache/scratch.js').Held | null} [held]  the store's room, let
 *           go of when the room changes or the buffer goes
 * @property {boolean} away  its bytes are kept by the side that draws alone, `data` empty
 * @property {boolean} asked  this side's calls ask for them: kept here too from then on
 * @property {boolean} blank  nothing was written since the store was made with no data: its
 *           bytes are undefined, and zeros here
 * @property {boolean} device  bound where a shader or transform feedback writes
 * @property {boolean} [captured]  transform feedback has written it on the device
 * @property {string} label  glObjectLabel's (4.3)
 * @property {boolean} immutable  its store was made by glBufferStorage (4.4)
 * @property {number} storageFlags  GL_BUFFER_STORAGE_FLAGS: what the store may be
 *           mapped for and whether glBufferSubData may write it
 * @property {number} mapped  the guest address it is mapped at, or zero
 * @property {number} mapBlock  the guest memory the map was given, to give back
 * @property {number} accessFlags  the MAP_*_BIT a map asked for, zero when not mapped
 * @property {number} mapOffset  where the mapped range starts in the store
 * @property {number} mapLength  how many bytes are mapped
 * @property {{ start: number, end: number }[]} flushed  the ranges of an explicitly
 *           flushed map written back so far, relative to the store
 * @property {{ start: number, end: number } | null} written   the bytes the
 *           program has rewritten since a copy kept elsewhere last read them
 *           (`widenWritten`), null once that copy took them
 * @property {{ start: number, end: number }} [writtenRange]  the record `written` is when
 *           not null, the buffer's own, filled again
 * @property {number} version  raised on every glBufferDataARB, glBufferSubDataARB
 *           or write-back unmap, so a reader of its bytes elsewhere -- the
 *           index scan cache in gpu.js - can tell a redefined or rewritten
 *           buffer from the one it already scanned
 */

/** Cube map levels are kept in one map, six faces apart. */
export const FACE_STRIDE = 32;

/**
 * @param {number} level
 * @param {number} [face]  0..5 for a cube map
 * @returns {number}
 */
export function levelKey(level, face = 0){
    return face * FACE_STRIDE + level;
}

/**
 * @typedef {Object} ProgramObject
 * @property {number} name
 * @property {number} target   the target it belongs to; zero until first bound
 * @property {number} format   the format its string was given in; zero unloaded
 * @property {string} text     the program string as it was given
 * @property {import('./arb-program.js').ParsedProgram | null} parsed
 * @property {number} version  raised on every successful load, so a pipeline
 *           keyed on the object is rebuilt when its string is replaced
 * @property {Float32Array} local   the local parameters, four floats each
 * @property {number} localVersion  raised only when a local parameter write
 *           actually changes a value, never on one that repeats it
 */

/**
 * A program object: empty and targetless until it is bound, its string the
 * last one that loaded -- a failed load leaves what was there before.
 *
 * @param {number} name
 * @param {number} target
 * @param {number} localParameters
 * @returns {ProgramObject}
 */
export function createProgramObject(name, target, localParameters){
    return {
        name,
        target,
        format: 0,
        text: '',
        parsed: null,
        version: 0,
        local: new Float32Array(localParameters * 4),
        // Bumped only when a glProgramLocalParameter4fARB write actually
        // changes a value, never on a call that repeats it -- the uniform
        // cache in gpu.js reads this to skip a rebuild that would land the
        // same bytes it already has.
        localVersion: 0,
    };
}

/**
 * @typedef {Object} DisplayList
 * @property {number} name
 * @property {{ call: string, args: any[] }[]} commands
 * @property {{ release: () => void }[]} held  the bytes its calls keep
 */

/**
 * Per-object-type parameter defaults. GL_TEXTURE_MIN_FILTER is the one that
 * matters far more than the others.
 *
 * @type {ReadonlyArray<readonly [number, number]>}
 */
const DEFAULT_TEXTURE_PARAMETERS = Object.freeze([
    [GL.TEXTURE_MIN_FILTER, GL.NEAREST_MIPMAP_LINEAR],
    [GL.TEXTURE_MAG_FILTER, GL.LINEAR],
    [GL.TEXTURE_WRAP_S, GL.REPEAT],
    [GL.TEXTURE_WRAP_T, GL.REPEAT],
    [GL.TEXTURE_WRAP_R, GL.REPEAT],
    [GL.TEXTURE_BASE_LEVEL, 0],
    [GL.TEXTURE_MAX_LEVEL, 1000],
    [GL.TEXTURE_MIN_LOD, -1000],
    [GL.TEXTURE_MAX_LOD, 1000],
    [GL.TEXTURE_LOD_BIAS, 0],
    [GL.TEXTURE_PRIORITY, 1],
    [GL.GENERATE_MIPMAP, 0],
    // OpenGL 1.4's depth textures (ARB_shadow, ARB_depth_texture): no
    // comparison, LEQUAL when there is one, a depth read as luminance.
    [0x884c, GL.NONE],
    [0x884d, GL.LEQUAL],
    [0x884b, GL.LUMINANCE],
    // OpenGL 4.6's anisotropy (EXT/ARB_texture_filter_anisotropic): none.
    [GL.TEXTURE_MAX_ANISOTROPY, 1],
    // OpenGL 3.3's swizzle (GL_ARB_texture_swizzle): each component its own.
    [GL.TEXTURE_SWIZZLE_R, GL.RED],
    [GL.TEXTURE_SWIZZLE_G, GL.GREEN],
    [GL.TEXTURE_SWIZZLE_B, GL.BLUE],
    [GL.TEXTURE_SWIZZLE_A, GL.ALPHA],
]);

/**
 * What a rectangle texture (3.1) starts with: one level, so a filter without
 * mipmaps, and coordinates clamped to its edges (3.1 section 3.8.8).
 *
 * @type {ReadonlyArray<readonly [number, number]>}
 */
const RECTANGLE_PARAMETERS = Object.freeze(DEFAULT_TEXTURE_PARAMETERS.map(([name, value])=>
    /** @type {const} */ ([name, name === GL.TEXTURE_MIN_FILTER ? GL.LINEAR
        : name === GL.TEXTURE_WRAP_S || name === GL.TEXTURE_WRAP_T || name === GL.TEXTURE_WRAP_R
            ? GL.CLAMP_TO_EDGE : value])));

/**
 * What a buffer texture (3.1) or a multisample one (3.2) holds of sampling
 * state: none a program can set; its one level is read texel by texel,
 * which these filters keep complete.
 *
 * @type {ReadonlyArray<readonly [number, number]>}
 */
const BUFFER_PARAMETERS = Object.freeze(DEFAULT_TEXTURE_PARAMETERS.map(([name, value])=>
    /** @type {const} */ ([name, name === GL.TEXTURE_MIN_FILTER || name === GL.TEXTURE_MAG_FILTER
        ? GL.NEAREST : value])));

/** Each kind of texture's defaults, one map shared by every texture of the kind. */
const TEXTURE_DEFAULTS = new Map(DEFAULT_TEXTURE_PARAMETERS);
const RECTANGLE_DEFAULTS = new Map(RECTANGLE_PARAMETERS);
const BUFFER_DEFAULTS = new Map(BUFFER_PARAMETERS);

/**
 * What a texture or a sampler object keeps its parameters in.
 *
 * @typedef {{ get: (key: number) => number | undefined, has: (key: number) => boolean,
 *     set: (key: number, value: number) => any }} SetParameters
 */

/**
 * A texture's parameters: those the program set, over its kind's defaults, which every
 * texture of the kind shares. A program sets a few of the seventeen, so they are a list
 * looked through, which stays when the texture is another's. Every change is counted
 * (`textureEdits`).
 */
export class TextureParameters
{
    /**
     * @param {ReadonlyMap<number, number>} defaults
     * @param {TextureParameters} [from]  whose, set already
     */
    constructor(defaults, from){
        this.defaults = defaults;
        /** Each one set, then its value. @type {number[]} */
        this.own = [];
        this.size = 0;
        this.fill(defaults, from);
    }

    /** @param {ReadonlyMap<number, number>} defaults @param {TextureParameters} [from] */
    fill(defaults, from){
        this.defaults = defaults;
        this.size = from?.size ?? 0;
        for (let k = 0; k < this.size * 2; k++)
        {
            this.own[k] = /** @type {TextureParameters} */ (from).own[k];
        }
        textureEdits++;
    }

    /** @param {number} key @returns {number}  its place in `own`, or -1 */
    placeOf(key){
        for (let k = 0; k < this.size * 2; k += 2)
        {
            if (this.own[k] === key)
            {
                return k;
            }
        }
        return -1;
    }

    /** @param {number} key */
    get(key){
        const place = this.placeOf(key);
        return place >= 0 ? this.own[place + 1] : this.defaults.get(key);
    }

    /** @param {number} key */
    has(key){
        return this.defaults.has(key) || this.placeOf(key) >= 0;
    }

    /** @param {number} key @param {number} value */
    set(key, value){
        textureEdits++;
        const place = this.placeOf(key);
        const at = place >= 0 ? place : this.size++ * 2;
        this.own[at] = key;
        this.own[at + 1] = value;
        return this;
    }

    /** Those set. @returns {Generator<[number, number]>} */
    *[Symbol.iterator](){
        for (let k = 0; k < this.size * 2; k += 2)
        {
            yield [this.own[k], this.own[k + 1]];
        }
    }
}

/**
 * How wide a buffer texture's level is (3.1): its texels lie in rows of this
 * many, WebGPU's least 2D extent, the last row short of it.
 */
export const BUFFER_ROW = 8192;

/** The swizzle parameters, red to alpha. */
const SWIZZLES = [GL.TEXTURE_SWIZZLE_R, GL.TEXTURE_SWIZZLE_G, GL.TEXTURE_SWIZZLE_B,
    GL.TEXTURE_SWIZZLE_A];

/** What a swizzle source is called in a code: a component or a constant. */
/** @type {ReadonlyMap<number, string>} */
const SWIZZLE_LETTERS = new Map([[GL.RED, 'r'], [GL.GREEN, 'g'], [GL.BLUE, 'b'],
    [GL.ALPHA, 'a'], [GL.ZERO, '0'], [GL.ONE, '1']]);

/** The DXT1 formats, and whether each has alpha. @type {ReadonlyMap<number, boolean>} */
const DXT1_ALPHA = new Map([[GL.COMPRESSED_RGB_S3TC_DXT1_EXT, false],
    [GL.COMPRESSED_RGBA_S3TC_DXT1_EXT, true], [TEX.COMPRESSED_SRGB_S3TC_DXT1, false],
    [TEX.COMPRESSED_SRGB_ALPHA_S3TC_DXT1, true]]);

/**
 * Notes what blocks given to a level hold (`fourthColour`): asked as they come, since the
 * device may hold them alone afterwards. It stays noted where they are written over.
 *
 * @param {TextureLevel} level
 * @param {import('../internal/guest-span.js').ByteSource | null | undefined} blocks
 */
export function noteBlocks(level, blocks){
    if (!blocks || level.fourthColour || !DXT1_ALPHA.has(level.internalFormat))
    {
        return;
    }
    if (blocks instanceof GuestSpan)
    {
        noteSpan(level, blocks);
    }
    else if (hasFourthColour(blocks))
    {
        noteFourthColour(level);
    }
}

/** Apart, so the closure is made only for blocks still the guest's. @param {TextureLevel} level @param {GuestSpan} blocks */
const noteSpan = (level, blocks)=>visitRecords(blocks.guest.foldBytes, blocks.address,
    blocks.length >>> 3, 8, part=>{
        if (hasFourthColour(part))
        {
            noteFourthColour(level);
        }
    });

/** @param {TextureLevel} level  given a block with a texel of its fourth colour */
export function noteFourthColour(level){
    if (!level.fourthColour)
    {
        level.fourthColour = true;
        textureEdits++;
    }
}

/**
 * Whether the device's copy of a texture may read an alpha its format has not: the fourth
 * colour of a DXT1 texture without alpha is black and opaque, and WebGPU has one BC1 format,
 * where it is transparent (EXT_texture_compression_s3tc).
 *
 * @param {TextureObject} texture
 */
function strayAlpha(texture){
    const base = baseShapeOf(texture);
    return !!base && DXT1_ALPHA.get(base.internalFormat) === false && holdsFourthColour(texture);
}

/** Whether any level of a texture was given a fourth colour. @param {TextureObject} texture */
export function holdsFourthColour(texture){
    return texture.levels.anyFourthColour();
}

/**
 * A texture's swizzle (3.3) as four letters, red's source to alpha's: `r`,
 * `g`, `b`, `a`, `0` or `1`; empty for the identity, which every reader
 * skips.
 *
 * @param {SetParameters} parameters
 * @param {boolean} [opaque]  its alpha is one, whatever its texels say (`strayAlpha`)
 * @returns {string}
 */
export function swizzleCode(parameters, opaque = false){
    // Asked for every sampled texture of every draw: the identity makes no string.
    const r = swizzleLetter(parameters, 0);
    const g = swizzleLetter(parameters, 1);
    const b = swizzleLetter(parameters, 2);
    const a = swizzleLetter(parameters, 3);
    if (opaque)
    {
        return (r + g + b + a).replace(/a/g, '1');
    }
    return r === 'r' && g === 'g' && b === 'b' && a === 'a' ? '' : r + g + b + a;
}

/** @param {SetParameters} parameters @param {number} k  the component */
function swizzleLetter(parameters, k){
    return SWIZZLE_LETTERS.get(parameters.get(SWIZZLES[k]) ?? GL.RED) ?? 'r';
}

/**
 * A texel swizzled by a code: each component its source's, a constant zero
 * or `one` (1 for a normalised read, 255 for one of bytes).
 *
 * @param {readonly number[]} texel @param {string} code @param {number} one
 * @returns {number[]}
 */
export function swizzleTexel(texel, code, one){
    return [...code].map(letter=>(letter === '0' ? 0 : letter === '1' ? one
        : texel['rgba'.indexOf(letter)]));
}

/**
 * A vector's components remapped by a swizzle code (`swizzleCode`), in WGSL: each a component of
 * `value`, which is a name read as many times as the code says, or a constant.
 *
 * @param {string} value @param {string} code @param {string} scalar
 * @returns {string}
 */
export function swizzledTexel(value, code, scalar){
    return `vec4<${scalar}>(${[...code].map(letter=>(letter === '0' ? `${scalar}(0)`
        : letter === '1' ? `${scalar}(1)` : `${value}.${letter}`)).join(', ')})`;
}

/** The border colour of a texture none was given, shared by them all and never written. */
export const NO_BORDER = new Float64Array(4);

/** The defaults a texture of a target begins with. @param {number} target */
const defaultsOf = target=>(target === GL.TEXTURE_RECTANGLE ? RECTANGLE_DEFAULTS
    : target === GL.TEXTURE_BUFFER || target === GL.TEXTURE_2D_MULTISAMPLE
        || target === GL.TEXTURE_2D_MULTISAMPLE_ARRAY ? BUFFER_DEFAULTS : TEXTURE_DEFAULTS);

/**
 * A texture. One deleted is filled again for the next a program makes (`Spares`): its lists stay,
 * and its version only rises, so what was kept by it and by that is never taken for the next's.
 *
 * @implements {TextureObject}
 */
class Texture
{
    constructor(){
        this.name = 0;
        this.target = 0;
        this.parameters = new TextureParameters(TEXTURE_DEFAULTS);
        this.parametersVersion = 0;
        this.borderColour = NO_BORDER;
        /** @type {any} */
        this.levels = new TextureLevels(this);
        /** @type {TextureImage[]} */
        this.images = [];
        /** @type {any} */
        this.copy = undefined;
        /** Its group's textures with a level that may rest, and whether it is among them.
         * @type {KeptList<Texture> | null} */
        this.awake = null;
        this.listed = false;
        /** @type {any} */
        this.dirty = new DirtyLevels();
        this.knownAt = -1;
        this.complete = false;
        this.baseLevel = 0;
        /** @type {TextureObject['baseSized']} */
        this.baseSized = null;
        this.swizzle = '';
        this.compares = false;
        this.plain = false;
        this.immutableLevels = 0;
        this.label = '';
        /** @type {TextureObject['store']} */
        this.store = undefined;
        /** @type {TextureObject['multisample']} */
        this.multisample = undefined;
        /** @type {TextureObject['view']} */
        this.view = undefined;
    }

    /** Let go of: in no list. */
    leaving(){
        this.listed && this.awake?.remove(this);
        this.listed = false;
    }

    /** Its levels are looked at by the group's next `rest`. */
    mayRest(){
        if (!this.listed && this.awake !== null)
        {
            this.listed = true;
            this.awake.push(this);
        }
    }

    /** @param {number} name @param {number} target */
    fill(name, target){
        this.name = name;
        this.target = target;
        this.parameters.fill(defaultsOf(target));
        this.parametersVersion++;
        this.borderColour = NO_BORDER;
        this.levels.clear();
        this.dirty.clear();
        this.copy = undefined;
        for (const image of this.images)
        {
            // A face never named is a hole.
            image && (image.cube = target === GL.TEXTURE_CUBE_MAP);
        }
        this.knownAt = -1;
        this.plain = false;
        this.immutableLevels = 0;
        this.label = '';
        this.store = undefined;
        this.multisample = undefined;
        return this;
    }
}

/** A texture of a group, whose levels rest. @param {KeptList<Texture>} awake */
const textureOf = awake=>{
    const texture = new Texture();
    texture.awake = awake;
    return texture;
};

/**
 * @param {number} name
 * @param {number} target
 * @returns {TextureObject}
 */
export const createTextureObject = (name, target)=>new Texture().fill(name, target);

/**
 * The smallest rectangle covering both.
 *
 * @param {DirtyRect} a
 * @param {DirtyRect} b
 * @returns {DirtyRect}
 */
export function unionRect(a, b){
    const x = Math.min(a.x, b.x);
    const y = Math.min(a.y, b.y);
    const union = {
        x,
        y,
        width: Math.max(a.x + a.width, b.x + b.width) - x,
        height: Math.max(a.y + a.height, b.y + b.height) - y,
    };
    if (a.depth === undefined || b.depth === undefined)
    {
        return union;
    }
    const z = Math.min(a.z ?? 0, b.z ?? 0);
    return { ...union, z, depth: Math.max((a.z ?? 0) + a.depth, (b.z ?? 0) + b.depth) - z };
}

/**
 * Records that a level's rectangle needs to reach the GPU copy. `null`
 * (a full redefine, or a rectangle wide enough to say "the whole level" would
 * be) always wins over a smaller rectangle recorded before or after it, so a
 * later small write never shrinks what an earlier full upload already
 * promised to send.
 *
 * Rectangles are kept apart, not joined into one around them: where the
 * device's copy is the only whole one (its texels let go here, or drawn on the
 * device), what lies between two writes is not this side's to send -- a font
 * atlas filled a glyph at a time would go up with every glyph before the last
 * one blanked. One inside another is dropped.
 *
 * @param {TextureObject} texture
 * @param {number} key
 * @param {DirtyRect | null} rect
 */
export function markDirty(texture, key, rect){
    const existing = texture.dirty.get(key);
    if (existing === null || rect === null)
    {
        texture.dirty.set(key, null);
        return;
    }
    if (existing === undefined)
    {
        texture.dirty.set(key, [rect]);
        return;
    }
    addRect(texture, key, existing, rect);
}

/**
 * Apart from `markDirty`: its closures would make a scope for each level a load defines.
 *
 * @param {TextureObject} texture @param {number} key
 * @param {DirtyRect[]} existing @param {DirtyRect} rect
 */
function addRect(texture, key, existing, rect){
    if (!existing.some(held=>contains(held, rect)))
    {
        texture.dirty.set(key, [...existing.filter(held=>!contains(rect, held)), rect]);
    }
}

/**
 * @param {DirtyRect} outer @param {DirtyRect} inner
 * @returns {boolean}
 */
function contains(outer, inner){
    return inner.x >= outer.x && inner.y >= outer.y
        && inner.x + inner.width <= outer.x + outer.width
        && inner.y + inner.height <= outer.y + outer.height
        && (outer.depth === undefined || (inner.depth !== undefined
            && (inner.z ?? 0) >= (outer.z ?? 0)
            && (inner.z ?? 0) + inner.depth <= (outer.z ?? 0) + outer.depth));
}

/** What a call that generates none answers. @type {number[]} */
export const NO_NAMES = [];

/** A buffer without a store owns no bytes. */
export const EMPTY_STORE = new Uint8Array(0);

/**
 * A buffer object. One deleted is filled again for the next a program makes (`Spares`), and its
 * version only rises.
 *
 * @implements {BufferObject}
 */
class Buffer
{
    constructor(){
        this.version = 0;
        /** @type {BufferObject['flushed']} */
        this.flushed = [];
        /** @type {BufferObject['writtenRange']} */
        this.writtenRange = undefined;
        this.name = 0;
        this.size = 0;
        this.usage = 0;
        this.access = 0;
        this.data = EMPTY_STORE;
        /** @type {BufferObject['held']} */
        this.held = null;
        this.immutable = false;
        this.storageFlags = 0;
        this.mapped = 0;
        this.mapBlock = 0;
        this.accessFlags = 0;
        this.mapOffset = 0;
        this.mapLength = 0;
        /** @type {BufferObject['written']} */
        this.written = null;
        this.away = false;
        this.asked = false;
        this.blank = true;
        this.device = false;
        this.captured = false;
        this.label = '';
    }

    /** @param {number} name */
    fill(name){
        this.name = name;
        this.size = 0;
        this.usage = GL.STATIC_DRAW;
        this.access = GL.READ_WRITE;
        this.data = EMPTY_STORE;
        this.held = null;
        this.immutable = false;
        this.storageFlags = 0;
        this.mapped = 0;
        this.mapBlock = 0;
        this.accessFlags = 0;
        this.mapOffset = 0;
        this.mapLength = 0;
        this.flushed.length = 0;
        this.written = null;
        this.version++;
        this.away = false;
        this.asked = false;
        this.blank = true;
        this.device = false;
        this.captured = false;
        this.label = '';
        return this;
    }
}

/**
 * A texture with what a draw asks of its levels and parameters as they stand: kept until any
 * texture changes.
 *
 * @param {TextureObject} texture
 * @returns {TextureObject}  itself
 */
export function knownOf(texture){
    // Kept where every change to what it reads is counted: its own maps, or a view's
    // levels, which are its root's.
    if (texture.knownAt === textureEdits && texture.parameters instanceof TextureParameters
        && (texture.levels instanceof TextureMap || texture.view !== undefined))
    {
        return texture;
    }
    texture.knownAt = textureEdits;
    texture.complete = completeNow(texture);
    texture.baseLevel = texture.parameters.get(GL.TEXTURE_BASE_LEVEL) ?? 0;
    texture.baseSized = baseShapeOf(texture)?.sized;
    texture.swizzle = swizzleCode(texture.parameters, strayAlpha(texture));
    texture.compares = texture.parameters.get(TEX.TEXTURE_COMPARE_MODE)
        === TEX.COMPARE_REF_TO_TEXTURE;
    return texture;
}

/** Whether a texture can be sampled at all, kept (`knownOf`). @param {TextureObject} texture */
export function isTextureComplete(texture){
    return knownOf(texture).complete;
}

/**
 * Whether a texture can be sampled at all (2.1 section 3.8.10): its base
 * level, GL_TEXTURE_BASE_LEVEL, defined; a cube's six base images square, of
 * one size, internal format and border; and, where the minification filter
 * wants mipmaps, every level from the base to the last the chain or
 * GL_TEXTURE_MAX_LEVEL allows, each half the one above (a border not
 * counted) in the base's format and border. Levels below the base are not
 * looked at.
 *
 * @param {TextureObject} texture
 * @returns {boolean}
 */
function completeNow(texture){
    const target = texture.target;
    const faces = target === GL.TEXTURE_CUBE_MAP ? 6 : 1;
    const first = texture.parameters.get(GL.TEXTURE_BASE_LEVEL) ?? 0;
    const base = texture.levels.shapeOf(levelKey(first));
    if (!base || base.width === 0 || base.height === 0)
    {
        return false;
    }
    const width = interiorWidth(base);
    const height = interiorHeight(target, base);
    const depth = interiorDepth(target, base);
    const mipmapped = MIPMAP_FILTERS.has(texture.parameters.get(GL.TEXTURE_MIN_FILTER) ?? 0);
    const last = texture.parameters.get(GL.TEXTURE_MAX_LEVEL) ?? 1000;
    if (mipmapped && first > last)
    {
        return false;
    }
    if (faces > 1 && width !== height)
    {
        return false;
    }
    // A 3D texture's depth halves with its levels; an array's layers do not.
    const solid = target === GL.TEXTURE_3D;
    const layeredRows = target === 0x8c18;
    // The chain ends at 1 on every axis that halves, or at MAX_LEVEL.
    const steps = mipmapped ? Math.max(0, Math.min(Math.floor(Math.log2(Math.max(width,
        layeredRows ? 1 : height, solid ? depth : 1))), last - first)) : 0;
    // Asked of every bound texture on every draw: scalars only, nothing made.
    for (let face = 0; face < faces; face++)
    {
        for (let step = 0; step <= steps; step++)
        {
            const image = texture.levels.shapeOf(levelKey(first + step, face));
            if (!image || image.internalFormat !== base.internalFormat
                || (image.border ?? 0) !== (base.border ?? 0)
                || interiorWidth(image) !== (step === 0 ? width : Math.max(1, width >> step))
                || interiorHeight(target, image) !== (layeredRows || step === 0 ? height
                    : Math.max(1, height >> step))
                || interiorDepth(target, image) !== (solid && step > 0
                    ? Math.max(1, depth >> step) : depth))
            {
                return false;
            }
        }
    }
    return true;
}

/**
 * The level a texture is sampled from first, GL_TEXTURE_BASE_LEVEL (3.8.8).
 *
 * @param {TextureObject} texture @param {number} [face]
 * @returns {TextureLevel | undefined}
 */
export function baseLevelOf(texture, face = 0){
    return texture.levels.get(levelKey(texture.parameters.get(GL.TEXTURE_BASE_LEVEL) ?? 0, face));
}

/**
 * What that level is (`TextureLevels.shapeOf`).
 *
 * @param {TextureObject} texture @param {number} [face]
 */
export function baseShapeOf(texture, face = 0){
    return texture.levels.shapeOf(
        levelKey(texture.parameters.get(GL.TEXTURE_BASE_LEVEL) ?? 0, face));
}

/**
 * A level's extent without its border (1.x, section 3.8.1): the border is
 * on both sides of each dimension the target has, so a 1D image's height
 * and an array's layers carry none.
 *
 * @param {Pick<TextureLevel, 'width' | 'border'>} image
 */
function interiorWidth(image){
    return image.width - 2 * (image.border ?? 0);
}

/** @param {number} target @param {Pick<TextureLevel, 'height' | 'depth' | 'border'>} image */
function interiorHeight(target, image){
    const flat = target === GL.TEXTURE_1D || target === 0x8c18;
    return image.height - (flat ? 0 : 2 * (image.border ?? 0));
}

/** @param {number} target @param {Pick<TextureLevel, 'height' | 'depth' | 'border'>} image */
function interiorDepth(target, image){
    return (image.depth ?? 1) - (target === GL.TEXTURE_3D ? 2 * (image.border ?? 0) : 0);
}

/**
 * A namespace of names, handing out the lowest unused one. `reserved` holds
 * names that have been generated but do not name an object yet, which is the
 * state a texture name is in between glGenTextures and its first glBindTexture.
 */
/**
 * @param {{ objects?: ByNumber<any>, spares?: Spares<any> }} [kept]  the objects by name; those
 *     deleted, for the next to be filled out of
 */
function createNamespace({ objects = new ByNumber(), spares } = {}){
    /** @type {ByNumber<boolean>} */
    const reserved = new ByNumber();

    /** @type {number[][]} */
    const lists = [];

    /**
     * No name below this one is unused, so the look for one begins here: from 1, a
     * program with two thousand textures stood still 40 ms as it generated more.
     */
    let low = 1;

    /** @returns {number} */
    const lowestUnused = ()=>{
        while (objects.has(low) || reserved.has(low))
        {
            low++;
        }
        return low;
    };

    return {
        objects,
        reserved,

        /**
         * @param {number} count
         * @returns {number[]} good until the next call of that many: who keeps them copies them
         */
        reserve(count){
            const names = sizedList(lists, count);
            for (let i = 0; i < count; i++)
            {
                const name = lowestUnused();
                reserved.set(name, true);
                names[i] = name;
            }
            return names;
        },

        /**
         * A contiguous run, which is what glGenLists promises and what a
         * program relies on when it adds a character code to the first name.
         *
         * @param {number} count
         * @returns {number}
         */
        reserveRange(count){
            let first = lowestUnused();
            let free = 0;
            while (free < count)
            {
                if (objects.has(first + free) || reserved.has(first + free))
                {
                    // No run begins at or before the name in use.
                    first += free + 1;
                    free = 0;
                }
                else
                {
                    free++;
                }
            }
            return first;
        },

        /** @param {number} name @param {any} object */
        define(name, object){
            reserved.delete(name);
            objects.set(name, object);
        },

        /**
         * An object of `name`, defined: one let go of filled again, or one made.
         *
         * @param {number} name @param {number} [target]
         */
        make(name, target){
            const object = /** @type {Spares<any>} */ (spares).take().fill(name, target);
            this.define(name, object);
            return object;
        },

        /** One removed that nothing names, for `make`. @param {any} object */
        letGo: object=>{
            object.leaving?.();
            spares?.letGo(object);
        },

        /** @param {number} name */
        remove(name){
            objects.delete(name);
            reserved.delete(name);
            low = name > 0 ? Math.min(low, name) : low;
        },

        /** Every name unused again. */
        clear(){
            objects.clear();
            reserved.clear();
            low = 1;
        },
    };
}

/**
 * @typedef {ReturnType<typeof createShareGroup>} ShareGroup
 */

/**
 * @returns {{ textures: ReturnType<typeof createNamespace>,
 *             lists: ReturnType<typeof createNamespace>,
 *             buffers: ReturnType<typeof createNamespace>,
 *             programs: ReturnType<typeof createNamespace>,
 *             glsl: ReturnType<typeof createNamespace>,
 *             renderbuffers: ReturnType<typeof createNamespace>,
 *             framebuffers: Map<number, FramebufferObject | null>,
 *             rest: () => void, contexts: number, used: boolean }}
 */
export function createShareGroup(){
    /** @type {KeptList<Texture>} */
    const awake = new KeptList();
    return {
        // Which texture a name is, is asked of again after any was made or removed.
        textures: createNamespace({ objects: new TextureMap(),
            spares: new Spares(()=>textureOf(awake)) }),
        lists: createNamespace(),
        buffers: createNamespace({ spares: new Spares(()=>new Buffer()) }),
        programs: createNamespace(),
        // OpenGL 2.0's shaders and programs, which share one namespace.
        glsl: createNamespace(),
        renderbuffers: createNamespace(),
        /**
         * Framebuffer objects, as GL_EXT_framebuffer_object shares them; a
         * generated name holds null until it is first bound.
         *
         * @type {Map<number, FramebufferObject | null>}
         */
        framebuffers: new Map(),
        /**
         * Levels that hold nothing here put to rest, of the textures given or woken since: asked
         * between two calls of the program, where nobody has one in hand.
         */
        rest(){
            for (let texture = awake.pop(); texture !== undefined; texture = awake.pop())
            {
                texture.listed = false;
                texture.levels.rest();
            }
        },
        /** How many contexts name this group. The objects outlive all but the last. */
        contexts: 0,
        /**
         * Sticky: set the first time anything is created here, and never
         * cleared. wglShareLists refuses a destination whose group is used,
         * and goes on refusing after the objects are gone.
         */
        used: false,
    };
}

/**
 * @typedef {Object} RenderbufferObject
 * @property {number} name
 * @property {number} width
 * @property {number} height
 * @property {number} internalFormat  zero before its first storage
 * @property {number} samples
 * @property {number} version  raised by every glRenderbufferStorage
 */

/**
 * The array targets, whose layers are one level each (a 1D array's its
 * rows): GL_TEXTURE_1D_ARRAY, 2D_ARRAY, CUBE_MAP_ARRAY, 2D_MULTISAMPLE_ARRAY.
 *
 * @type {ReadonlySet<number>}
 */
export const LAYERED_TARGETS = new Set([0x8c18, 0x8c1a, 0x9009, 0x9102]);

/**
 * The level an attached texture image is in: a cube map's face its own, an
 * array's layer (`face`) one of its level's.
 *
 * @param {{ texture: TextureObject, level: number, face: number }} attachment
 */
export function attachedLevelKey(attachment){
    return LAYERED_TARGETS.has(attachment.texture.target) ? levelKey(attachment.level)
        : levelKey(attachment.level, attachment.face);
}

/** What an attachment attaches. @param {Attachment} attachment */
export const attachedObject = attachment=>(attachment.kind === 'texture' ? attachment.texture
    : attachment.renderbuffer);

/**
 * A texture attachment is layered (3.2) when a cube map or an array was
 * attached whole: a geometry shader's gl_Layer chooses which face or layer a
 * primitive is drawn into, the first by default.
 *
 * @typedef {{ kind: 'texture', texture: TextureObject, level: number,
 *     face: number, layered?: boolean } | { kind: 'renderbuffer',
 *     renderbuffer: RenderbufferObject }} Attachment
 */

/**
 * How many layers an attachment is drawn into: a layered one's cube faces or
 * array layers, one for any other.
 *
 * @param {Attachment} attachment
 * @returns {number}
 */
export function attachmentLayers(attachment){
    if (attachment.kind !== 'texture' || !attachment.layered)
    {
        return 1;
    }
    if (attachment.texture.target === GL.TEXTURE_CUBE_MAP)
    {
        return 6;
    }
    return attachment.texture.levels.get(attachedLevelKey(attachment))?.depth ?? 1;
}

/**
 * A sampler object (3.3): its parameters as a texture keeps its own, so
 * whoever reads one reads the other the same way (`gpu.js` samplerFor).
 *
 * @typedef {{ name: number, parameters: SetParameters, parametersVersion: number,
 *     borderColour: Float64Array }} SamplerObject
 */

/**
 * @typedef {Object} FramebufferObject
 * @property {number} name
 * @property {Map<number, Attachment>} attachments  by attachment point
 * @property {number[]} drawBuffers  per draw buffer: an attachment point or GL_NONE
 * @property {number} readBuffer
 * @property {number} version  raised by every change of what it draws into
 * @property {{ width: number, height: number, layers: number, samples: number,
 *     fixed: number }} defaults  what it is without attachments
 *     (GL_ARB_framebuffer_no_attachments)
 */

/** The internal formats a renderbuffer takes, and what each holds. */
/** @type {Map<number, 'colour' | 'depth' | 'stencil' | 'depthStencil'>} */
export const RENDERBUFFER_FORMATS = new Map([
    [GL.RGBA, 'colour'], [GL.RGB, 'colour'], [GL.RGBA8, 'colour'], [GL.RGB8, 'colour'],
    [GL.RGBA4, 'colour'], [GL.RGB5_A1, 'colour'], [GL.RGB565, 'colour'],
    [GL.RGB10_A2, 'colour'], [GL.RGBA16, 'colour'], [GL.RGB16, 'colour'],
    [GL.DEPTH_COMPONENT, 'depth'], [GL.DEPTH_COMPONENT16, 'depth'],
    [GL.DEPTH_COMPONENT24, 'depth'], [GL.DEPTH_COMPONENT32, 'depth'],
    [GL.STENCIL_INDEX1, 'stencil'], [GL.STENCIL_INDEX4, 'stencil'],
    [GL.STENCIL_INDEX8, 'stencil'], [GL.STENCIL_INDEX16, 'stencil'],
    [GL.DEPTH_STENCIL, 'depthStencil'], [GL.DEPTH24_STENCIL8, 'depthStencil'],
]);

/** @typedef {{ holds: 'colour' | 'depth' | 'stencil' | 'depthStencil', width: number,
 *     height: number, internalFormat: number }} AttachedImage */

/**
 * What an attachment holds, by its image's format: colour, depth, stencil
 * or both, or null when it has no image.
 *
 * @param {Attachment} attachment
 * @param {AttachedImage} [into]  the record filled: a draw's own, kept
 * @returns {AttachedImage | null}
 */
export function attachmentImage(attachment,
    into = { holds: 'colour', width: 0, height: 0, internalFormat: 0 })
{
    if (attachment.kind === 'renderbuffer')
    {
        const rb = attachment.renderbuffer;
        const holds = RENDERBUFFER_FORMATS.get(rb.internalFormat);
        if (!holds || rb.width <= 0 || rb.height <= 0)
        {
            return null;
        }
        into.holds = holds;
        into.width = rb.width;
        into.height = rb.height;
        into.internalFormat = rb.internalFormat;
        return into;
    }
    const level = attachment.texture.levels.get(attachedLevelKey(attachment));
    if (!level || level.width === 0 || level.height === 0)
    {
        return null;
    }
    if (level.compressed || level.internalFormat === GL.COMPRESSED_RGB_S3TC_DXT1_EXT)
    {
        return null;
    }
    const base = level.baseFormat;
    into.holds = base === GL.DEPTH_COMPONENT ? 'depth' : base === GL.DEPTH_STENCIL
        ? 'depthStencil' : base === GL.STENCIL_INDEX ? 'stencil' : 'colour';
    into.width = level.width;
    into.height = level.height;
    into.internalFormat = level.internalFormat;
    return into;
}

/**
 * Widens the bytes of a buffer's store written since a copy kept elsewhere last took them
 * (`written`), or begins them anew (`fresh`, a store redefined whole). The buffer's own
 * record, filled again: a range made at every write was a frame's garbage, a dynamic vertex
 * store being written before most draws.
 *
 * @param {BufferObject} buffer @param {number} start @param {number} end
 * @param {boolean} [fresh]
 */
export function widenWritten(buffer, start, end, fresh = false){
    const written = fresh ? null : buffer.written;
    if (written)
    {
        written.start = Math.min(written.start, start);
        written.end = Math.max(written.end, end);
        return;
    }
    const range = buffer.writtenRange ??= { start, end };
    range.start = start;
    range.end = end;
    buffer.written = range;
}
