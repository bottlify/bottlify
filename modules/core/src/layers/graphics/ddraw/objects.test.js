/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    CLASS_E_NOAGGREGATION,
    DDCKEY_DESTBLT,
    DDCKEY_SRCBLT,
    DDERR_CANNOTATTACHSURFACE,
    DDERR_CANNOTDETACHSURFACE,
    DDERR_CLIPPERISUSINGHWND,
    DDERR_CANTCREATEDC,
    DDERR_DCALREADYCREATED,
    DDERR_INVALIDCAPS,
    DDERR_INVALIDMODE,
    DDERR_INVALIDPARAMS,
    DDPF_FOURCC,
    DDPF_LUMINANCE,
    DDERR_NOCLIPPERATTACHED,
    DDERR_NOCOLORKEY,
    DDERR_NOCOOPERATIVELEVELSET,
    DDERR_NODC,
    DDERR_NOEXCLUSIVEMODE,
    DDERR_NOFOCUSWINDOW,
    DDERR_HWNDALREADYSET,
    DDERR_NOPALETTEATTACHED,
    DDERR_NOTFLIPPABLE,
    DDERR_NOTFOUND,
    DDERR_NOTLOCKED,
    DDERR_SURFACEALREADYATTACHED,
    DDERR_SURFACEBUSY,
    DDERR_SURFACELOST,
    DDERR_WRONGMODE,
    DDERR_SURFACENOTATTACHED,
    DDERR_NOTONMIPMAPSUBLEVEL,
    DDERR_INVALIDPIXELFORMAT,
    DDSD_ZBUFFERBITDEPTH,
    DDPCAPS_4BIT,
    DDPCAPS_8BIT,
    DDPCAPS_ALLOW256,
    DDPCAPS_PRIMARYSURFACE,
    DDPF_PALETTEINDEXED8,
    DDPF_RGB,
    DDPF_ZBUFFER,
    DDSCAPS2_MIPMAPSUBLEVEL,
    DDSCAPS2_TEXTUREMANAGE,
    DDSCAPS_BACKBUFFER,
    DDSCAPS_COMPLEX,
    DDSCAPS_FLIP,
    DDSCAPS_FRONTBUFFER,
    DDSCAPS_MIPMAP,
    DDSCAPS_OFFSCREENPLAIN,
    DDSCAPS_PRIMARYSURFACE,
    DDSCAPS_SYSTEMMEMORY,
    DDSCAPS_TEXTURE,
    DDSCAPS_VIDEOMEMORY,
    DDSCAPS_VISIBLE,
    DDSCAPS_ZBUFFER,
    DDSCL_CREATEDEVICEWINDOW,
    DDSCL_EXCLUSIVE,
    DDSCL_FULLSCREEN,
    DDSCL_NORMAL,
    DDSCL_SETFOCUSWINDOW,
    DDSD_BACKBUFFERCOUNT,
    DDSD_CAPS,
    DDSD_HEIGHT,
    DDSD_MIPMAPCOUNT,
    DDSD_PIXELFORMAT,
    DDSD_WIDTH,
    DD_OK,
    E_NOINTERFACE,
} from './constants.js';
import { createDirectDraw } from './table.fixture.js';

const HWND = 0x00010044;

/** The descriptor flags an ordinary sized surface arrives with. */
const SIZED = DDSD_CAPS | DDSD_WIDTH | DDSD_HEIGHT;

/** A 32-bit RGB format, so the lock arithmetic has a real bytes-per-pixel. */
/** Eight bits of palette index, which a palette is set on. */
const INDEXED = Object.freeze({ size: 0x20, flags: DDPF_PALETTEINDEXED8 | DDPF_RGB, fourCC: 0,
    bitCount: 8, redMask: 0, greenMask: 0, blueMask: 0, alphaMask: 0 });
const RGB32 = Object.freeze({
    size: 0x20,
    flags: DDPF_RGB,
    fourCC: 0,
    bitCount: 32,
    redMask: 0x00ff0000,
    greenMask: 0x0000ff00,
    blueMask: 0x000000ff,
    alphaMask: 0,
});

/**
 * A ddraw object under a cooperative level, which almost everything below
 * needs before it can create anything at all.
 *
 * @param {{ level?: number, version?: 1 | 2 | 4 | 7 }} [options]
 */
function withLevel(options = {}){
    const ddraw = createDirectDraw({ version: options.version ?? 7 });
    ddraw.setCooperativeLevel(HWND, options.level ?? DDSCL_NORMAL);
    return ddraw;
}

/**
 * @param {ReturnType<typeof createDirectDraw>} ddraw
 * @param {{ caps?: number, caps2?: number, width?: number, height?: number,
 *   backBufferCount?: number, version?: 1 | 2 | 4 | 7, pixelFormat?: any }} [options]
 */
function makeOffscreen(ddraw, options = {}){
    const request = {
        flags: SIZED | DDSD_PIXELFORMAT
            | (options.backBufferCount === undefined ? 0 : DDSD_BACKBUFFERCOUNT),
        caps: options.caps ?? DDSCAPS_OFFSCREENPLAIN,
        caps2: options.caps2 ?? 0,
        width: options.width ?? 64,
        height: options.height ?? 64,
        backBufferCount: options.backBufferCount ?? 0,
        pixelFormat: options.pixelFormat ?? RGB32,
    };
    const result = ddraw.createSurface(request, { version: options.version ?? 7 });
    assert.equal(result.hr, DD_OK, 'the fixture surface must have been created');
    return /** @type {NonNullable<typeof result.surface>} */ (result.surface);
}

/** A four-deep flip chain under exclusive full screen: front plus three backs. */
function withFlipChain(){
    const ddraw = withLevel({ level: DDSCL_EXCLUSIVE | DDSCL_FULLSCREEN });
    const created = ddraw.createSurface({
        flags: DDSD_CAPS | DDSD_BACKBUFFERCOUNT,
        caps: DDSCAPS_PRIMARYSURFACE | DDSCAPS_COMPLEX | DDSCAPS_FLIP,
        backBufferCount: 3,
    });
    assert.equal(created.hr, DD_OK);
    const front = /** @type {NonNullable<typeof created.surface>} */ (created.surface);
    /** @param {any} surface */
    const behind = surface=>{
        const found = surface.getAttachedSurface(DDSCAPS_FLIP);
        assert.equal(found.hr, DD_OK);
        found.surface.release();
        return found.surface;
    };
    const back1 = behind(front);
    const back2 = behind(back1);
    const back3 = behind(back2);
    return { ddraw, front, back1, back2, back3 };
}

// --- interface generations and their reference counts ---

test('each interface generation carries its own reference count', ()=>{
    const ddraw = createDirectDraw({ version: 7 });
    assert.equal(ddraw.refCount('IDirectDraw7'), 1);

    for (const id of ['IDirectDraw4', 'IDirectDraw2', 'IDirectDraw'])
    {
        assert.equal(ddraw.queryInterface(id, 'IDirectDraw7').hr, DD_OK);
    }

    // The COM rule would make this four; DirectDraw gives each generation a
    // count of its own, and this is the single biggest trap in the API.
    for (const id of ['IDirectDraw7', 'IDirectDraw4', 'IDirectDraw2', 'IDirectDraw'])
    {
        assert.equal(ddraw.refCount(id), 1, `${id} starts with one reference of its own`);
    }

    ddraw.addRef('IDirectDraw4');
    assert.equal(ddraw.refCount('IDirectDraw4'), 2);
    assert.equal(ddraw.refCount('IDirectDraw7'), 1, 'an AddRef reaches one generation only');
    assert.equal(ddraw.refCount('IDirectDraw2'), 1);
    assert.equal(ddraw.refCount('IDirectDraw'), 1);
    ddraw.release('IDirectDraw4');

    for (const id of ['IDirectDraw7', 'IDirectDraw4', 'IDirectDraw2', 'IDirectDraw'])
    {
        assert.equal(ddraw.release(id), 0);
    }
    assert.ok(ddraw.destroyed, 'the object dies only once every generation is at zero');
});

test('querying one interface twice answers with the same record', ()=>{
    const ddraw = createDirectDraw({ version: 7 });
    const first = ddraw.queryInterface('IDirectDraw4', 'IDirectDraw7');
    const second = ddraw.queryInterface('IDirectDraw4', 'IDirectDraw7');

    assert.equal(first.iface, second.iface, 'interface identity is what a program compares');
    assert.equal(ddraw.refCount('IDirectDraw4'), 2, 'but each query still takes a reference');

    ddraw.release('IDirectDraw4');
    ddraw.release('IDirectDraw4');
    assert.equal(ddraw.release('IDirectDraw7'), 0);
    assert.ok(ddraw.destroyed);
});

test('IDirect3D7 shares IDirectDraw7\'s count, in both directions', ()=>{
    const ddraw = createDirectDraw({ version: 7 });
    const d3d = ddraw.queryInterface('IDirect3D7', 'IDirectDraw7');
    assert.equal(d3d.hr, DD_OK);

    assert.equal(ddraw.refCount('IDirectDraw7'), 2, 'the query raised the ddraw count');
    ddraw.addRef('IDirectDraw7');
    assert.equal(ddraw.refCount('IDirectDraw7'), 3, 'and a ddraw AddRef raises the shared one');
    ddraw.release('IDirectDraw7');

    assert.equal(ddraw.release('IDirectDraw7'), 1, 'releasing the d3d interface lowers it again');
    assert.equal(ddraw.release('IDirectDraw7'), 0);
    assert.ok(ddraw.destroyed);
});

test('IDirect3D7 is reachable from the newest generation only', ()=>{
    const ddraw = createDirectDraw({ version: 1 });
    assert.equal(ddraw.queryInterface('IDirect3D7', 'IDirectDraw').hr, E_NOINTERFACE);
    assert.equal(ddraw.refCount('IDirectDraw'), 1, 'a refused query takes no reference');

    assert.equal(ddraw.release('IDirectDraw'), 0);
    assert.ok(ddraw.destroyed);
});

test('the older Direct3D interfaces bind to whichever generation asked first', ()=>{
    const ddraw = createDirectDraw({ version: 1 });
    ddraw.queryInterface('IDirectDraw2', 'IDirectDraw');
    ddraw.queryInterface('IDirectDraw4', 'IDirectDraw');

    assert.equal(ddraw.queryInterface('IDirect3D', 'IDirectDraw').hr, DD_OK);
    assert.equal(ddraw.refCount('IDirectDraw'), 2);

    // Queried through a different generation, but still counted against the
    // first one: the binding is made once and never revisited.
    assert.equal(ddraw.queryInterface('IDirect3D3', 'IDirectDraw4').hr, DD_OK);
    assert.equal(ddraw.refCount('IDirectDraw'), 3);
    assert.equal(ddraw.refCount('IDirectDraw4'), 1);

    ddraw.release('IDirectDraw');
    ddraw.release('IDirectDraw');
    assert.equal(ddraw.release('IDirectDraw'), 0);
    ddraw.release('IDirectDraw2');
    assert.equal(ddraw.release('IDirectDraw4'), 0);
    assert.ok(ddraw.destroyed);
});

// --- what creating a child costs the ddraw object ---

test('a surface and a palette each take a reference, on the newer generations', ()=>{
    const ddraw = withLevel({ version: 7 });
    assert.equal(ddraw.refCount('IDirectDraw7'), 1);

    const surface = makeOffscreen(ddraw);
    assert.equal(ddraw.refCount('IDirectDraw7'), 2);
    assert.equal(surface.refCount, 1, 'a surface starts with one reference of its own');

    const created = ddraw.createPalette(DDPCAPS_8BIT | DDPCAPS_ALLOW256, [], { version: 7 });
    const palette = /** @type {NonNullable<typeof created.palette>} */ (created.palette);
    assert.equal(ddraw.refCount('IDirectDraw7'), 3);
    assert.equal(palette.refCount, 1);

    assert.equal(surface.release(), 0);
    assert.equal(ddraw.refCount('IDirectDraw7'), 2);
    assert.equal(palette.release(), 0);
    assert.equal(ddraw.refCount('IDirectDraw7'), 1);

    assert.equal(ddraw.release('IDirectDraw7'), 0);
    assert.ok(ddraw.destroyed);
});

test('the two older generations create without taking a reference', ()=>{
    const ddraw = withLevel({ version: 1 });
    ddraw.queryInterface('IDirectDraw2', 'IDirectDraw');

    const first = makeOffscreen(ddraw, { version: 1 });
    assert.equal(ddraw.refCount('IDirectDraw'), 1,
        'IDirectDraw hands back a surface it does not own');
    const second = makeOffscreen(ddraw, { version: 2 });
    assert.equal(ddraw.refCount('IDirectDraw2'), 1);

    assert.equal(first.release(), 0);
    assert.equal(second.release(), 0);
    assert.equal(ddraw.release('IDirectDraw'), 0);
    assert.equal(ddraw.release('IDirectDraw2'), 0);
    assert.ok(ddraw.destroyed);
});

test('a clipper takes no reference on the object that made it', ()=>{
    const ddraw = withLevel();
    const created = ddraw.createClipper(0);
    const clipper = /** @type {NonNullable<typeof created.clipper>} */ (created.clipper);

    assert.equal(created.hr, DD_OK);
    assert.equal(clipper.refCount, 1);
    assert.equal(ddraw.refCount('IDirectDraw7'), 1);

    assert.equal(clipper.release(), 0);
    assert.equal(ddraw.release('IDirectDraw7'), 0);
    assert.ok(ddraw.destroyed);
});

// --- the order the creation checks run in ---

test('aggregation is refused before the missing cooperative level is noticed', ()=>{
    const ddraw = createDirectDraw({ version: 7 });

    const palette = ddraw.createPalette(DDPCAPS_8BIT, [], { outer: 0xdeadbeef });
    assert.equal(palette.hr, CLASS_E_NOAGGREGATION,
        'the outer unknown is checked first, with no cooperative level set at all');
    assert.equal(ddraw.createPalette(DDPCAPS_8BIT, []).hr, DDERR_NOCOOPERATIVELEVELSET);

    const surface = ddraw.createSurface({ flags: DDSD_CAPS, caps: DDSCAPS_PRIMARYSURFACE },
        { outer: 0xdeadbeef });
    assert.equal(surface.hr, CLASS_E_NOAGGREGATION);

    assert.equal(ddraw.release('IDirectDraw7'), 0);
    assert.ok(ddraw.destroyed);
});

test('a missing cooperative level hides a malformed descriptor', ()=>{
    const ddraw = createDirectDraw({ version: 7 });

    assert.equal(ddraw.createSurface(null).hr, DDERR_NOCOOPERATIVELEVELSET,
        'the descriptor is not even looked at until a level has been set');

    ddraw.setCooperativeLevel(HWND, DDSCL_NORMAL);
    assert.equal(ddraw.createSurface(null).hr, DDERR_INVALIDPARAMS);

    assert.equal(ddraw.release('IDirectDraw7'), 0);
    assert.ok(ddraw.destroyed);
});

// --- palettes belong to surfaces, not the other way round ---

test('SetPalette raises the palette\'s count and leaves the surface alone', ()=>{
    const ddraw = withLevel();
    const surface = makeOffscreen(ddraw, { pixelFormat: INDEXED });
    const created = ddraw.createPalette(DDPCAPS_8BIT | DDPCAPS_ALLOW256, []);
    const palette = /** @type {NonNullable<typeof created.palette>} */ (created.palette);

    assert.equal(surface.setPalette(palette), DD_OK);
    assert.equal(palette.refCount, 2, 'the surface now holds a reference on the palette');
    assert.equal(surface.refCount, 1, 'and the palette holds none on the surface');

    const got = surface.getPalette();
    assert.equal(got.hr, DD_OK);
    assert.equal(got.palette, palette);
    assert.equal(palette.refCount, 3, 'GetPalette hands back a reference of its own');
    got.palette?.release();

    // Releasing the surface detaches the palette rather than leaking it.
    assert.equal(surface.release(), 0);
    assert.equal(palette.refCount, 1);

    assert.equal(palette.release(), 0);
    assert.equal(ddraw.release('IDirectDraw7'), 0);
    assert.ok(ddraw.destroyed);
});

test('a surface with no palette says so instead of answering with nothing', ()=>{
    const ddraw = withLevel();
    const surface = makeOffscreen(ddraw);

    const got = surface.getPalette();
    assert.equal(got.hr, DDERR_NOPALETTEATTACHED);
    assert.equal(got.palette, null);

    assert.equal(surface.release(), 0);
    assert.equal(ddraw.release('IDirectDraw7'), 0);
    assert.ok(ddraw.destroyed);
});

test('a palette on the primary surface reports that it is on the primary', ()=>{
    const ddraw = withLevel({ level: DDSCL_EXCLUSIVE | DDSCL_FULLSCREEN });
    ddraw.setDisplayMode(640, 480, 8);
    const created = ddraw.createSurface({ flags: DDSD_CAPS, caps: DDSCAPS_PRIMARYSURFACE });
    const primary = /** @type {NonNullable<typeof created.surface>} */ (created.surface);
    const madePalette = ddraw.createPalette(DDPCAPS_8BIT | DDPCAPS_ALLOW256, []);
    const palette = /** @type {NonNullable<typeof madePalette.palette>} */ (madePalette.palette);

    primary.setPalette(palette);
    assert.equal(palette.caps, DDPCAPS_8BIT | DDPCAPS_ALLOW256 | DDPCAPS_PRIMARYSURFACE);

    primary.setPalette(null);
    assert.equal(palette.caps, DDPCAPS_8BIT | DDPCAPS_ALLOW256);
    assert.equal(palette.refCount, 1);

    assert.equal(primary.release(), 0);
    assert.equal(palette.release(), 0);
    assert.equal(ddraw.release('IDirectDraw7'), 0);
    assert.ok(ddraw.destroyed);
});

test('a surface holds a reference on its clipper and drops it on release', ()=>{
    const ddraw = withLevel();
    const surface = makeOffscreen(ddraw);
    const created = ddraw.createClipper(0);
    const clipper = /** @type {NonNullable<typeof created.clipper>} */ (created.clipper);

    assert.equal(surface.getClipper().hr, DDERR_NOCLIPPERATTACHED);

    surface.setClipper(clipper);
    assert.equal(clipper.refCount, 2);
    const got = surface.getClipper();
    assert.equal(got.clipper, clipper);
    assert.equal(clipper.refCount, 3);
    got.clipper?.release();

    surface.setClipper(null);
    assert.equal(clipper.refCount, 1);
    surface.setClipper(clipper);
    assert.equal(clipper.refCount, 2);

    assert.equal(surface.release(), 0);
    assert.equal(clipper.refCount, 1);

    assert.equal(clipper.release(), 0);
    assert.equal(ddraw.release('IDirectDraw7'), 0);
    assert.ok(ddraw.destroyed);
});

// --- lock discipline ---

test('a second lock of the same area is busy, and hands back no pointer', ()=>{
    const ddraw = withLevel();
    const surface = makeOffscreen(ddraw);

    const first = surface.lock(null);
    assert.equal(first.hr, DD_OK);
    assert.ok(first.surfacePointer !== null);

    const second = surface.lock(null);
    assert.equal(second.hr, DDERR_SURFACEBUSY, 'busy, not an invalid parameter');
    assert.equal(second.surfacePointer, null,
        'a failed lock leaves the pointer null so a caller ignoring the code faults');

    assert.equal(surface.unlock(null), DD_OK);
    assert.equal(surface.unlock(null), DDERR_NOTLOCKED, 'unlocking twice is not locked');

    assert.equal(surface.release(), 0);
    assert.equal(ddraw.release('IDirectDraw7'), 0);
    assert.ok(ddraw.destroyed);
});

test('a partial lock points at its own corner and does not change the pitch', ()=>{
    const ddraw = withLevel();
    const surface = makeOffscreen(ddraw, { width: 128, height: 128 });

    const whole = surface.lock(null);
    const base = /** @type {number} */ (whole.surfacePointer);
    assert.equal(surface.unlock(null), DD_OK);

    const rect = { left: 12, top: 7, right: 20, bottom: 15 };
    const partial = surface.lock(rect);
    assert.equal(partial.hr, DD_OK);
    assert.equal(partial.pitch, whole.pitch, 'the pitch is the surface\'s, not the rectangle\'s');
    assert.equal(/** @type {number} */ (partial.surfacePointer) - base,
        (rect.top * whole.pitch) + (rect.left * 4));

    assert.equal(surface.unlock(rect), DD_OK);
    assert.equal(surface.release(), 0);
    assert.equal(ddraw.release('IDirectDraw7'), 0);
    assert.ok(ddraw.destroyed);
});

test('a malformed lock rectangle is refused, except by a seventh-generation texture with its'
    + ' own copy', ()=>{
    const ddraw = withLevel();
    const plain = makeOffscreen(ddraw);
    const managed = makeOffscreen(ddraw, {
        caps: DDSCAPS_TEXTURE,
        caps2: DDSCAPS2_TEXTUREMANAGE,
    });

    const inverted = { left: 20, top: 4, right: 8, bottom: 12 };
    const outside = { left: 4, top: 4, right: 200, bottom: 12 };
    for (const rect of [inverted, outside])
    {
        const refused = plain.lock(rect);
        assert.equal(refused.hr, DDERR_INVALIDPARAMS);
        assert.equal(refused.surfacePointer, null);
    }

    // The lenient answer is the one a program may have been written against.
    assert.equal(managed.lock(inverted).hr, DD_OK);
    assert.equal(managed.unlock(inverted), DD_OK);
    // Made through an older generation, the same texture refuses it.
    const older = makeOffscreen(ddraw, { caps: DDSCAPS_TEXTURE, caps2: DDSCAPS2_TEXTUREMANAGE,
        version: 4 });
    assert.equal(older.lock(inverted).hr, DDERR_INVALIDPARAMS);
    assert.equal(older.release(), 0);

    // An empty rectangle is well formed: it locks nothing, successfully.
    const empty = { left: 8, top: 8, right: 8, bottom: 16 };
    assert.equal(plain.lock(empty).hr, DD_OK);
    assert.equal(plain.unlock(empty), DD_OK);

    assert.equal(plain.release(), 0);
    assert.equal(managed.release(), 0);
    assert.equal(ddraw.release('IDirectDraw7'), 0);
    assert.ok(ddraw.destroyed);
});

// --- Lock and GetDC are not a symmetric mutex ---

test('a held device context blocks a lock, but a held lock does not block GetDC', ()=>{
    const ddraw = withLevel();
    const surface = makeOffscreen(ddraw);

    const first = surface.getDC();
    assert.equal(first.hr, DD_OK);
    assert.ok(first.dc !== null);

    const second = surface.getDC();
    assert.equal(second.hr, DDERR_DCALREADYCREATED);
    assert.equal(second.dc, null, 'the caller\'s handle is left exactly as it was');

    assert.equal(surface.lock(null).hr, DDERR_SURFACEBUSY, 'a DC makes the surface busy');
    assert.equal(surface.releaseDC(/** @type {number} */ (first.dc)), DD_OK);
    assert.equal(surface.releaseDC(/** @type {number} */ (first.dc)), DDERR_NODC);

    // The other order works: this asymmetry is what a single busy flag gets wrong.
    assert.equal(surface.lock(null).hr, DD_OK);
    const held = surface.getDC();
    assert.equal(held.hr, DD_OK, 'a lock does not block a DC');
    assert.equal(surface.releaseDC(/** @type {number} */ (held.dc)), DD_OK);
    assert.equal(surface.unlock(null), DD_OK);

    assert.equal(surface.release(), 0);
    assert.equal(ddraw.release('IDirectDraw7'), 0);
    assert.ok(ddraw.destroyed);
});

/**
 * An eight-bit exclusive mode with a primary, and the attributes every DC
 * taken on its surfaces was made from.
 */
function indexedWithDcs(){
    /** @type {import('./surface.js').DcAttributes[]} */
    const made = [];
    const ddraw = createDirectDraw({
        version: 7,
        createDc: attributes=>{
            made.push(attributes);
            return 0x0100 + made.length;
        },
    });
    ddraw.setCooperativeLevel(HWND, DDSCL_EXCLUSIVE | DDSCL_FULLSCREEN);
    assert.equal(ddraw.setDisplayMode(320, 240, 8), DD_OK);
    const primary = ddraw.createSurface({ flags: DDSD_CAPS, caps: DDSCAPS_PRIMARYSURFACE });
    const offscreen = ddraw.createSurface({
        flags: SIZED, caps: DDSCAPS_OFFSCREENPLAIN, width: 16, height: 16,
    });
    /** @param {number[]} entries */
    const palette = entries=>{
        const created = ddraw.createPalette(DDPCAPS_8BIT | DDPCAPS_ALLOW256, entries);
        return /** @type {NonNullable<typeof created.palette>} */ (created.palette);
    };
    return {
        ddraw, made, palette,
        primary: /** @type {NonNullable<typeof primary.surface>} */ (primary.surface),
        offscreen: /** @type {NonNullable<typeof offscreen.surface>} */ (offscreen.surface),
    };
}

test('an indexed surface with no palette of its own draws in the primary\'s', ()=>{
    const { made, palette, primary, offscreen } = indexedWithDcs();
    const colours = palette([0x00000080]);
    primary.setPalette(colours);

    assert.equal(offscreen.getDC().hr, DD_OK);
    assert.equal(made[0].palette?.[0], 0x00800000);
    colours.setEntries(0, [0x00008000]);
    assert.equal(made[0].palette?.[0], 0x00800000, 'as it was when the DC was made');
});

test('a device context on one surface says nothing about another', ()=>{
    const ddraw = withLevel();
    const first = makeOffscreen(ddraw);
    const second = makeOffscreen(ddraw);

    const dc = first.getDC();
    assert.equal(dc.hr, DD_OK);
    assert.equal(second.lock(null).hr, DD_OK, 'busy is per surface, not per object');
    assert.equal(second.unlock(null), DD_OK);
    assert.equal(second.unlock(null), DDERR_NOTLOCKED);
    assert.equal(first.releaseDC(/** @type {number} */ (dc.dc)), DD_OK);

    assert.equal(first.release(), 0);
    assert.equal(second.release(), 0);
    assert.equal(ddraw.release('IDirectDraw7'), 0);
    assert.ok(ddraw.destroyed);
});

// --- flip chains ---

test('a flip chain runs front to back and closes the loop', ()=>{
    const { ddraw, front, back1, back2, back3 } = withFlipChain();

    const wanted = DDSCAPS_PRIMARYSURFACE | DDSCAPS_COMPLEX | DDSCAPS_FLIP;
    assert.equal(front.caps & (wanted | DDSCAPS_FRONTBUFFER | DDSCAPS_VISIBLE),
        wanted | DDSCAPS_FRONTBUFFER | DDSCAPS_VISIBLE);
    assert.equal(front.backBufferCount, 3);

    for (const back of [back1, back2, back3])
    {
        assert.equal(back.backBufferCount, 0, 'only the front buffer counts the chain');
        assert.equal(
            back.caps & (DDSCAPS_PRIMARYSURFACE | DDSCAPS_VISIBLE | DDSCAPS_FRONTBUFFER), 0);
        assert.ok(back.caps & DDSCAPS_FLIP);
    }
    assert.ok(back1.caps & DDSCAPS_BACKBUFFER, 'the buffer behind the front is the back buffer');
    assert.equal(back2.caps & DDSCAPS_BACKBUFFER, 0);
    assert.equal(back3.caps & DDSCAPS_BACKBUFFER, 0);

    const closing = back3.getAttachedSurface(DDSCAPS_FLIP);
    assert.equal(closing.hr, DD_OK);
    assert.equal(closing.surface, front, 'the walk from the last back buffer arrives at the front');
    closing.surface?.release();

    assert.equal(front.release(), 0, 'releasing the front collapses the whole chain');
    assert.ok(back1.destroyed && back2.destroyed && back3.destroyed);
    assert.equal(ddraw.release('IDirectDraw7'), 0);
    assert.ok(ddraw.destroyed);
});

test('GetAttachedSurface finds the attached surface that has every capability asked for', ()=>{
    // Wine's ddraw7 test_gdi_surface asks a flip chain's front for
    // DDSCAPS_BACKBUFFER and is handed the buffer behind it.
    const { ddraw, front, back1, back2 } = withFlipChain();
    /** @param {any} surface @param {number} wanted */
    const lookFor = (surface, wanted)=>{
        const found = surface.getAttachedSurface(wanted);
        found.surface?.release();
        return found;
    };

    assert.equal(lookFor(front, DDSCAPS_BACKBUFFER).surface, back1);
    assert.equal(lookFor(front, DDSCAPS_BACKBUFFER | DDSCAPS_FLIP).surface, back1);
    assert.equal(lookFor(back1, DDSCAPS_FLIP).surface, back2);
    assert.equal(lookFor(back1, DDSCAPS_BACKBUFFER).hr, DDERR_NOTFOUND,
        'only the first buffer behind the front is the back buffer');
    assert.equal(lookFor(front, DDSCAPS_ZBUFFER).hr, DDERR_NOTFOUND);

    const depth = makeOffscreen(ddraw, { caps: DDSCAPS_ZBUFFER, width: 640, height: 480 });
    assert.equal(front.addAttachedSurface(depth), DD_OK);
    assert.equal(lookFor(front, DDSCAPS_ZBUFFER).surface, depth);
    assert.equal(lookFor(front, DDSCAPS_ZBUFFER | DDSCAPS_FLIP).hr, DDERR_NOTFOUND,
        'every capability asked for, not any one of them');

    assert.equal(depth.release(), 1);
    assert.equal(front.release(), 0);
    assert.equal(ddraw.release('IDirectDraw7'), 0);
});

test('only the front of a chain flips, and only to a buffer of its own', ()=>{
    const { ddraw, front, back1, back2, back3 } = withFlipChain();
    const stranger = makeOffscreen(ddraw, { width: 640, height: 480 });

    for (const back of [back1, back2, back3])
    {
        assert.equal(back.flip(null), DDERR_NOTFLIPPABLE, 'a back buffer does not flip');
    }
    assert.equal(front.flip(front), DDERR_NOTFLIPPABLE, 'nor does a surface flip with itself');
    assert.equal(front.flip(stranger), DDERR_NOTFLIPPABLE, 'nor with a surface of another chain');

    assert.equal(stranger.release(), 0);
    assert.equal(front.release(), 0);
    assert.equal(ddraw.release('IDirectDraw7'), 0);
    assert.ok(ddraw.destroyed);
});

test('a flip rotates the buffers and an explicit target swaps with one', ()=>{
    const { ddraw, front, back1, back2, back3 } = withFlipChain();
    const before = [front.buffer, back1.buffer, back2.buffer, back3.buffer];

    assert.equal(front.flip(null), DD_OK);
    assert.deepEqual([front.buffer, back1.buffer, back2.buffer, back3.buffer],
        [before[1], before[2], before[3], before[0]]);

    assert.equal(front.flip(back2), DD_OK);
    assert.equal(front.buffer, before[3], 'an explicit target swaps rather than rotating');
    assert.equal(back2.buffer, before[1]);
    assert.equal(back1.buffer, before[2], 'and leaves the rest of the chain where it was');

    assert.equal(front.release(), 0);
    assert.equal(ddraw.release('IDirectDraw7'), 0);
    assert.ok(ddraw.destroyed);
});

// --- cooperative level and surface loss ---

test('taking the screen exclusively loses the surfaces already on it', ()=>{
    const { ddraw, front } = withFlipChain();

    ddraw.setCooperativeLevel(HWND, DDSCL_NORMAL | DDSCL_FULLSCREEN);
    assert.equal(front.isLost(), DD_OK, 'giving the screen back does not lose anything');
    assert.equal(front.flip(null), DDERR_NOEXCLUSIVEMODE,
        'but a primary in video memory will not flip without the screen');

    ddraw.setCooperativeLevel(HWND, DDSCL_EXCLUSIVE | DDSCL_FULLSCREEN);
    assert.equal(front.isLost(), DDERR_SURFACELOST, 'claiming it again is what loses them');

    assert.equal(ddraw.restoreAllSurfaces(), DD_OK);
    assert.equal(front.isLost(), DD_OK);
    assert.equal(front.flip(null), DD_OK);

    assert.equal(front.release(), 0);
    assert.equal(ddraw.release('IDirectDraw7'), 0);
    assert.ok(ddraw.destroyed);
});

test('a lost surface refuses to be locked and hands back no pointer', ()=>{
    const ddraw = withLevel({ level: DDSCL_NORMAL });
    const surface = makeOffscreen(ddraw);

    ddraw.setCooperativeLevel(HWND, DDSCL_EXCLUSIVE | DDSCL_FULLSCREEN);
    const attempt = surface.lock(null);
    assert.equal(attempt.hr, DDERR_SURFACELOST);
    assert.equal(attempt.surfacePointer, null);

    assert.equal(surface.restore(), DD_OK);
    assert.equal(surface.lock(null).hr, DD_OK);
    assert.equal(surface.unlock(null), DD_OK);

    assert.equal(surface.release(), 0);
    assert.equal(ddraw.release('IDirectDraw7'), 0);
    assert.ok(ddraw.destroyed);
});

test('a primary held in system memory flips without the screen', ()=>{
    const ddraw = withLevel({ level: DDSCL_EXCLUSIVE | DDSCL_FULLSCREEN });
    const created = ddraw.createSurface({
        flags: DDSD_CAPS | DDSD_BACKBUFFERCOUNT,
        caps: DDSCAPS_PRIMARYSURFACE | DDSCAPS_COMPLEX | DDSCAPS_FLIP | DDSCAPS_SYSTEMMEMORY,
        backBufferCount: 1,
    });
    const front = /** @type {NonNullable<typeof created.surface>} */ (created.surface);

    ddraw.setCooperativeLevel(HWND, DDSCL_NORMAL);
    assert.equal(front.flip(null), DD_OK, 'a system-memory primary is a copy, not the screen');

    assert.equal(front.release(), 0);
    assert.equal(ddraw.release('IDirectDraw7'), 0);
    assert.ok(ddraw.destroyed);
});

// --- attachments made by hand ---

test('attaching a surface takes a reference and detaching gives it back', ()=>{
    const ddraw = withLevel();
    const first = makeOffscreen(ddraw);
    const second = makeOffscreen(ddraw);

    assert.equal(first.addAttachedSurface(second), DD_OK);
    assert.equal(second.refCount, 2, 'the attachment is a reference');
    assert.ok(first.caps & DDSCAPS_FLIP);
    assert.ok(second.caps & DDSCAPS_FLIP);

    const found = first.getAttachedSurface(DDSCAPS_FLIP);
    assert.equal(found.surface, second);
    found.surface?.release();

    assert.equal(first.deleteAttachedSurface(second), DD_OK);
    assert.equal(second.refCount, 1);
    assert.equal(first.caps & DDSCAPS_FLIP, 0, 'a surface with nothing attached is not flippable');
    assert.equal(second.caps & DDSCAPS_FLIP, 0);
    assert.equal(first.getAttachedSurface(DDSCAPS_FLIP).hr, DDERR_NOTFOUND);

    assert.equal(first.release(), 0);
    assert.equal(second.release(), 0);
    assert.equal(ddraw.release('IDirectDraw7'), 0);
    assert.ok(ddraw.destroyed);
});

test('a chain the program attaches gives its head FRONTBUFFER, the buffer behind BACKBUFFER,'
    + ' and takes them back when the surfaces leave it (ddraw1 test_surface_attachment)', ()=>{
    const ddraw = withLevel({ version: 1 });
    const kind = DDSCAPS_FLIP | DDSCAPS_FRONTBUFFER | DDSCAPS_BACKBUFFER;
    /** @param {any} one */
    const roles = one=>one.caps & kind;
    const head = makeOffscreen(ddraw, { version: 1 });
    const back = makeOffscreen(ddraw, { version: 1, caps: DDSCAPS_BACKBUFFER });
    const front = makeOffscreen(ddraw, { version: 1, caps: DDSCAPS_FRONTBUFFER });

    assert.equal(back.addAttachedSurface(front), DD_OK);
    assert.equal(roles(back), DDSCAPS_FLIP | DDSCAPS_BACKBUFFER, 'a back buffer heads no front');
    assert.equal(roles(front), DDSCAPS_FLIP | DDSCAPS_FRONTBUFFER);
    assert.equal(head.addAttachedSurface(back), DDERR_CANNOTATTACHSURFACE,
        'a surface in a chain is attached to no other');
    assert.equal(back.deleteAttachedSurface(front), DD_OK);
    assert.equal(roles(back), DDSCAPS_BACKBUFFER, 'its own BACKBUFFER stays');
    assert.equal(roles(front), 0, 'out of a chain no surface is a front buffer');

    assert.equal(head.addAttachedSurface(back), DD_OK);
    assert.equal(back.addAttachedSurface(front), DD_OK);
    assert.equal(roles(head), DDSCAPS_FLIP | DDSCAPS_FRONTBUFFER);
    assert.equal(roles(back), DDSCAPS_FLIP | DDSCAPS_BACKBUFFER);
    assert.equal(roles(front), DDSCAPS_FLIP, 'the third buffer is flippable and nothing else');
    assert.equal(head.deleteAttachedSurface(back), DD_OK);
    assert.equal(roles(back), DDSCAPS_BACKBUFFER);
    assert.equal(roles(front), DDSCAPS_FLIP | DDSCAPS_BACKBUFFER, 'now the one behind the front');
    assert.equal(head.deleteAttachedSurface(front), DD_OK);
    assert.equal(roles(front), 0, 'what the chain gave goes with it');
    assert.equal(roles(head), 0);
    for (const one of [head, back, front])
    {
        assert.equal(one.release(), 0);
    }
});

test('a front buffer attached to a lone buffer leads their chain (ddraw1 test_flip)', ()=>{
    const ddraw = withLevel({ version: 1 });
    const back = makeOffscreen(ddraw, { version: 1, caps: DDSCAPS_BACKBUFFER });
    const front = makeOffscreen(ddraw, { version: 1, caps: DDSCAPS_FRONTBUFFER });

    assert.equal(back.addAttachedSurface(front), DD_OK);
    assert.equal(front.refCount, 2, 'the surface attached is held, as any attachment');
    assert.equal(back.refCount, 1);
    assert.equal(front.flip(null), DD_OK, 'and it is the one that flips');
    assert.equal(front.deleteAttachedSurface(back), DDERR_CANNOTDETACHSURFACE,
        'it cannot let go of the buffer from its own end');
    assert.equal(back.deleteAttachedSurface(front), DD_OK);
    assert.equal(back.refCount, 1);
    assert.equal(front.refCount, 1);

    assert.equal(front.caps & DDSCAPS_FRONTBUFFER, 0, 'the chain took its FRONTBUFFER with it');
    assert.equal(back.release(), 0);
    assert.equal(front.release(), 0);

    const behind = makeOffscreen(ddraw, { version: 1, caps: DDSCAPS_BACKBUFFER });
    const leader = makeOffscreen(ddraw, { version: 1, caps: DDSCAPS_FRONTBUFFER });
    assert.equal(behind.addAttachedSurface(leader), DD_OK);
    assert.equal(behind.release(), 0, 'the buffer behind going lets go of the front it holds');
    assert.equal(leader.refCount, 1);
    assert.equal(leader.caps & DDSCAPS_FLIP, 0, 'and the front is out of the chain');
    assert.equal(leader.release(), 0);
});

test('a primary in video memory takes a buffer only under exclusive mode', ()=>{
    const ddraw = withLevel({ version: 1, level: DDSCL_NORMAL });
    const created = ddraw.createSurface({ flags: DDSD_CAPS, caps: DDSCAPS_PRIMARYSURFACE },
        { version: 1 });
    const primary = /** @type {NonNullable<typeof created.surface>} */ (created.surface);
    const back = makeOffscreen(ddraw, { version: 1, caps: DDSCAPS_BACKBUFFER,
        width: primary.width, height: primary.height });

    assert.equal(primary.addAttachedSurface(back), DDERR_NOEXCLUSIVEMODE);
    assert.equal(back.refCount, 1);
    assert.equal(back.release(), 0);
    assert.equal(primary.release(), 0);
});

test('the seventh generation attaches only a depth buffer, no generation one of another size, and'
    + ' an attachment is the generation\'s it was made through (test_surface_attachment)', ()=>{
    const SEVENTH = 'surface 7';
    const FIRST = 'surface 1';
    const seventh = createDirectDraw({ version: 7,
        surfaceCountOf: key=>(key === SEVENTH ? '7' : key === FIRST ? '1' : key) });
    seventh.setCooperativeLevel(HWND, DDSCL_NORMAL);
    const a = makeOffscreen(seventh);
    const b = makeOffscreen(seventh);
    const z = makeOffscreen(seventh, { caps: DDSCAPS_ZBUFFER });
    const zSmall = makeOffscreen(seventh, { caps: DDSCAPS_ZBUFFER, width: 32, height: 32 });
    assert.equal(a.addAttachedSurface(b, SEVENTH), DDERR_CANNOTATTACHSURFACE);
    assert.equal(a.addAttachedSurface(zSmall, FIRST), DDERR_CANNOTATTACHSURFACE);
    assert.equal(a.addAttachedSurface(z, SEVENTH), DD_OK);
    assert.equal(a.addAttachedSurface(z, FIRST), DDERR_CANNOTATTACHSURFACE,
        'attached through another generation');
    assert.equal(a.deleteAttachedSurface(z, FIRST), DDERR_SURFACENOTATTACHED);
    assert.equal(a.deleteAttachedSurface(z, SEVENTH), DD_OK);
    for (const one of [a, b, z, zSmall])
    {
        assert.equal(one.release(), 0);
    }
});

test('an attachment refuses the reverse, a mismatched size, and itself', ()=>{
    const ddraw = withLevel();
    const first = makeOffscreen(ddraw);
    const second = makeOffscreen(ddraw);
    const smaller = makeOffscreen(ddraw, { width: 32, height: 32 });

    assert.equal(first.addAttachedSurface(first), DDERR_CANNOTATTACHSURFACE);
    assert.equal(first.addAttachedSurface(smaller), DDERR_CANNOTATTACHSURFACE);

    assert.equal(first.addAttachedSurface(second), DD_OK);
    assert.equal(second.addAttachedSurface(first), DDERR_SURFACEALREADYATTACHED,
        'attached the other way round is still attached');
    assert.equal(second.deleteAttachedSurface(first), DDERR_CANNOTDETACHSURFACE,
        'and cannot be taken apart from the far end');
    assert.equal(first.deleteAttachedSurface(smaller), DDERR_SURFACENOTATTACHED);
    assert.equal(first.deleteAttachedSurface(second), DD_OK);

    assert.equal(first.release(), 0);
    assert.equal(second.release(), 0);
    assert.equal(smaller.release(), 0);
    assert.equal(ddraw.release('IDirectDraw7'), 0);
    assert.ok(ddraw.destroyed);
});

test('a link the runtime made the other way is none of the far surface\'s to detach', ()=>{
    // ddraw1 test_surface_attachment: a buffer added behind the front goes in
    // between, and the runtime's link from it onward is no attachment of the
    // buffer behind it.
    const { ddraw, front, back1 } = withFlipChain();
    const added = makeOffscreen(ddraw, { width: front.width, height: front.height });
    assert.equal(front.addAttachedSurface(added), DD_OK);
    assert.equal(back1.deleteAttachedSurface(added), DDERR_SURFACENOTATTACHED);
    assert.equal(added.deleteAttachedSurface(back1), DDERR_CANNOTDETACHSURFACE);
    assert.equal(front.deleteAttachedSurface(added), DD_OK);
    assert.equal(added.release(), 0);
    assert.equal(front.release(), 0);
    assert.equal(ddraw.release('IDirectDraw7'), 0);
    assert.ok(ddraw.destroyed);
});

test('detaching from the middle of a chain splices rather than truncates', ()=>{
    const ddraw = withLevel();
    const head = makeOffscreen(ddraw);
    const middle = makeOffscreen(ddraw);
    const tail = makeOffscreen(ddraw);

    assert.equal(head.addAttachedSurface(middle), DD_OK);
    assert.equal(middle.addAttachedSurface(tail), DD_OK);
    assert.equal(head.addAttachedSurface(tail), DDERR_CANNOTATTACHSURFACE,
        'a chain is a line: nothing takes a second buffer behind it');
    assert.equal(tail.addAttachedSurface(middle), DDERR_CANNOTATTACHSURFACE,
        'nor, within a longer chain, the other way round (ddraw1 test_surface_attachment)');

    // The loop closes for the walk without a stored link, so the far end is
    // attached to the head and yet cannot be detached from there.
    const closing = tail.getAttachedSurface(DDSCAPS_FLIP);
    assert.equal(closing.surface, head);
    closing.surface?.release();
    assert.equal(tail.deleteAttachedSurface(head), DDERR_CANNOTDETACHSURFACE);
    assert.equal(head.deleteAttachedSurface(tail), DDERR_SURFACENOTATTACHED);

    assert.equal(head.deleteAttachedSurface(middle), DD_OK);
    assert.equal(middle.refCount, 1, 'the surface taken out drops its reference');
    assert.equal(tail.refCount, 2, 'the one behind it keeps the reference it already had');
    const spliced = head.getAttachedSurface(DDSCAPS_FLIP);
    assert.equal(spliced.surface, tail, 'and moves up to take its place');
    spliced.surface?.release();
    assert.ok(head.caps & DDSCAPS_FLIP, 'the head still has something attached');

    assert.equal(head.release(), 0);
    assert.equal(tail.refCount, 1, 'and the head\'s release gives that reference back');
    assert.equal(tail.release(), 0);
    assert.equal(middle.release(), 0);
    assert.equal(ddraw.release('IDirectDraw7'), 0);
    assert.ok(ddraw.destroyed);
});

test('a chain the runtime built cannot be taken apart by hand', ()=>{
    const { ddraw, front, back1 } = withFlipChain();

    assert.equal(front.deleteAttachedSurface(back1), DDERR_CANNOTDETACHSURFACE,
        'the buffers of a complex surface are not the guest\'s to detach');
    assert.equal(front.deleteAttachedSurface(front), DDERR_SURFACENOTATTACHED);
    assert.equal(back1.refCount, 1);

    assert.equal(front.release(), 0);
    assert.equal(ddraw.release('IDirectDraw7'), 0);
    assert.ok(ddraw.destroyed);
});

test('a depth buffer attaches in its own slot, beside the flip chain', ()=>{
    const ddraw = withLevel();
    const target = makeOffscreen(ddraw);
    const behind = makeOffscreen(ddraw);
    const depth = makeOffscreen(ddraw, { caps: DDSCAPS_ZBUFFER });

    assert.equal(target.addAttachedSurface(behind), DD_OK);
    assert.equal(target.addAttachedSurface(depth), DD_OK,
        'a depth buffer does not compete with the buffer behind');
    assert.equal(depth.refCount, 2);
    assert.deepEqual(target.enumAttachedSurfaces(), [behind, depth]);

    const found = target.getAttachedSurface(DDSCAPS_ZBUFFER);
    assert.equal(found.surface, depth);
    found.surface?.release();

    assert.equal(target.deleteAttachedSurface(depth), DD_OK);
    assert.equal(depth.refCount, 1);
    assert.equal(target.getAttachedSurface(DDSCAPS_ZBUFFER).hr, DDERR_NOTFOUND);

    assert.equal(target.release(), 0);
    assert.equal(behind.release(), 0);
    assert.equal(depth.release(), 0);
    assert.equal(ddraw.release('IDirectDraw7'), 0);
    assert.ok(ddraw.destroyed);
});

test('detaching null detaches everything the surface attached, and nothing the runtime did',
    ()=>{
        const ddraw = withLevel();
        const head = makeOffscreen(ddraw);
        const middle = makeOffscreen(ddraw);
        const tail = makeOffscreen(ddraw);
        const depth = makeOffscreen(ddraw, { caps: DDSCAPS_ZBUFFER });
        assert.equal(head.addAttachedSurface(middle), DD_OK);
        assert.equal(middle.addAttachedSurface(tail), DD_OK);
        assert.equal(head.addAttachedSurface(depth), DD_OK);

        assert.equal(head.deleteAttachedSurface(null), DD_OK);
        assert.deepEqual(head.enumAttachedSurfaces(), []);
        assert.equal(head.caps & DDSCAPS_FLIP, 0, 'nothing is attached, so nothing flips');
        for (const surface of [middle, tail, depth])
        {
            assert.equal(surface.refCount, 1, 'each gave back the reference the head held');
        }

        const chain = withFlipChain();
        assert.equal(chain.front.deleteAttachedSurface(null), DD_OK);
        const behind = chain.front.getAttachedSurface(DDSCAPS_FLIP);
        assert.equal(behind.surface, chain.back1, 'a complex surface keeps its buffers');
        behind.surface?.release();

        for (const surface of [head, middle, tail, depth])
        {
            assert.equal(surface.release(), 0);
        }
        assert.equal(chain.front.release(), 0);
        assert.equal(chain.ddraw.release('IDirectDraw7'), 0);
        assert.equal(ddraw.release('IDirectDraw7'), 0);
        assert.ok(ddraw.destroyed);
    });

// --- what CreateSurface refuses, through the object ---

test('a primary flip chain needs the screen, and says so only once it is well formed', ()=>{
    const ddraw = withLevel({ level: DDSCL_NORMAL });
    const chain = {
        flags: DDSD_CAPS | DDSD_BACKBUFFERCOUNT,
        caps: DDSCAPS_PRIMARYSURFACE | DDSCAPS_COMPLEX | DDSCAPS_FLIP,
        backBufferCount: 1,
    };

    assert.equal(ddraw.createSurface({ ...chain, backBufferCount: 0 }).hr, DDERR_INVALIDCAPS,
        'a chain of no buffers is malformed, and the missing screen is never reached');
    assert.equal(ddraw.createSurface({ ...chain, flags: DDSD_CAPS }).hr, DDERR_INVALIDCAPS);
    assert.equal(ddraw.createSurface(chain).hr, DDERR_NOEXCLUSIVEMODE);

    assert.equal(ddraw.release('IDirectDraw7'), 0);
    assert.ok(ddraw.destroyed);
});

test('a surface with no size is refused, and a primary takes the screen\'s', ()=>{
    const ddraw = withLevel();

    assert.equal(ddraw.createSurface({ flags: DDSD_CAPS, caps: DDSCAPS_OFFSCREENPLAIN }).hr,
        DDERR_INVALIDPARAMS);
    assert.equal(ddraw.createSurface({
        flags: SIZED, caps: DDSCAPS_OFFSCREENPLAIN, width: 0, height: 64,
    }).hr, DDERR_INVALIDPARAMS);

    const created = ddraw.createSurface({
        flags: SIZED, caps: DDSCAPS_PRIMARYSURFACE, width: 128, height: 128,
    });
    const primary = /** @type {NonNullable<typeof created.surface>} */ (created.surface);
    assert.equal(primary.width, 640, 'a primary ignores the size it was asked for');
    assert.equal(primary.height, 480);
    assert.ok(primary.caps & DDSCAPS_VISIBLE);

    assert.equal(primary.release(), 0);
    assert.equal(ddraw.release('IDirectDraw7'), 0);
    assert.ok(ddraw.destroyed);
});

// --- mip chains ---

/**
 * @param {ReturnType<typeof createDirectDraw>} ddraw
 * @param {{ caps: number, width: number, height: number, count?: number,
 *   version?: 1 | 2 | 4 | 7, pixelFormat?: any }} options
 */
function requestMips(ddraw, options){
    return ddraw.createSurface({
        flags: SIZED | DDSD_PIXELFORMAT | (options.count === undefined ? 0 : DDSD_MIPMAPCOUNT),
        caps: options.caps,
        width: options.width,
        height: options.height,
        mipMapCount: options.count ?? 0,
        pixelFormat: options.pixelFormat ?? RGB32,
    }, { version: options.version ?? 7 });
}

/** @param {any} top @returns {any[]} the chain from its top, by DDSCAPS2_MIPMAPSUBLEVEL */
function levelsOf(top){
    const levels = [top];
    for (;;)
    {
        const found = levels[levels.length - 1].getAttachedSurface(0, DDSCAPS2_MIPMAPSUBLEVEL);
        if (found.hr !== DD_OK)
        {
            assert.equal(found.hr, DDERR_NOTFOUND);
            return levels;
        }
        found.surface.release();
        levels.push(found.surface);
    }
}

const MIPPED = DDSCAPS_TEXTURE | DDSCAPS_COMPLEX | DDSCAPS_MIPMAP;

test('CreateSurface refuses a mip chain that is not a complex texture, or has no levels', ()=>{
    // Wine's ddraw1, ddraw2, ddraw4 and ddraw7 test_mipmap, row by row.
    const ddraw = withLevel();
    /** @type {[{ caps: number, count?: number }, number][]} */
    const refused = [
        [{ caps: DDSCAPS_MIPMAP }, DDERR_INVALIDCAPS],
        [{ caps: DDSCAPS_COMPLEX }, DDERR_INVALIDCAPS],
        [{ caps: DDSCAPS_MIPMAP | DDSCAPS_COMPLEX }, DDERR_INVALIDCAPS],
        [{ caps: DDSCAPS_TEXTURE | DDSCAPS_COMPLEX }, DDERR_INVALIDCAPS],
        [{ caps: DDSCAPS_TEXTURE | DDSCAPS_MIPMAP, count: 1 }, DDERR_INVALIDCAPS],
        [{ caps: DDSCAPS_TEXTURE | DDSCAPS_MIPMAP, count: 3 }, DDERR_INVALIDCAPS],
        [{ caps: MIPPED, count: 0 }, DDERR_INVALIDPARAMS],
        [{ caps: MIPPED, count: 9 }, DDERR_INVALIDPARAMS],
    ];
    for (const [options, hr] of refused)
    {
        const made = requestMips(ddraw, { width: 128, height: 32, ...options });
        assert.equal(made.hr, hr, JSON.stringify(options));
        assert.equal(made.surface, null);
    }
    assert.equal(ddraw.surfaceCount, 0);
    assert.equal(ddraw.release('IDirectDraw7'), 0);
});

test('a complex mip-mapped texture is a chain of halving levels, as long as asked or full', ()=>{
    const ddraw = withLevel();
    /** @type {[number, number, number | undefined, number][]} */
    const chains = [
        [128, 32, undefined, 8], [32, 64, undefined, 7], [128, 32, 3, 3], [128, 128, 8, 8],
    ];
    for (const [width, height, count, expected] of chains)
    {
        const made = requestMips(ddraw, { caps: MIPPED, width, height, count });
        assert.equal(made.hr, DD_OK);
        const levels = levelsOf(made.surface);
        assert.equal(levels.length, expected, `${width}x${height}`);
        levels.forEach((level, index)=>{
            assert.equal(level.width, Math.max(1, width >> index));
            assert.equal(level.height, Math.max(1, height >> index));
            assert.equal(level.pitch, Math.ceil(level.width / 2) * 8);
            assert.equal(level.mipMapCount, expected - index, 'each level counts itself and below');
            assert.equal(level.caps & MIPPED, MIPPED);
            assert.equal(level.caps2 & DDSCAPS2_MIPMAPSUBLEVEL,
                index === 0 ? 0 : DDSCAPS2_MIPMAPSUBLEVEL, 'every level but the top is a sublevel');
            if (index > 0)
            {
                assert.notEqual(level.buffer, levels[index - 1].buffer);
            }
        });
        assert.deepEqual(made.surface?.enumAttachedSurfaces(), [levels[1]]);
        assert.equal(made.surface?.getAttachedSurface(DDSCAPS_COMPLEX).surface, levels[1],
            'the level below is found by the caps the chain shares, as Wine\'s walks ask');
        levels[1].release();
        assert.equal(made.surface?.release(), 0, 'releasing the top releases the chain');
        assert.ok(levels.every(level=>level.destroyed));
    }

    const single = requestMips(ddraw,
        { caps: DDSCAPS_TEXTURE | DDSCAPS_MIPMAP, width: 128, height: 32 });
    assert.equal(single.hr, DD_OK);
    assert.equal(single.surface?.mipMapCount, 1, 'not complex: a chain of the one level');
    assert.equal(levelsOf(single.surface).length, 1);
    assert.equal(single.surface?.release(), 0);

    assert.equal(ddraw.surfaceCount, 0);
    assert.equal(ddraw.release('IDirectDraw7'), 0);
});

test('a DXTn surface off the 4x4 block grid is refused; its lower levels are not', ()=>{
    // Wine's test_block_formats_creation, every size from 1x1 to 8x8.
    const ddraw = withLevel();
    const DXT1 = { size: 0x20, flags: DDPF_FOURCC, fourCC: 0x31545844, bitCount: 0,
        redMask: 0, greenMask: 0, blueMask: 0, alphaMask: 0 };
    /** @param {number} width @param {number} height @param {number} [count] */
    const make = (width, height, count)=>ddraw.createSurface({
        flags: SIZED | DDSD_PIXELFORMAT | (count === undefined ? 0 : DDSD_MIPMAPCOUNT),
        caps: count === undefined ? DDSCAPS_TEXTURE : MIPPED,
        width, height, mipMapCount: count ?? 0, pixelFormat: DXT1,
    }, { version: 4 });
    for (const [width, height] of [[1, 1], [2, 4], [4, 6], [8, 3]])
    {
        assert.deepEqual(make(width, height), { hr: DDERR_INVALIDPARAMS, surface: null },
            `${width}x${height}`);
    }
    for (const [width, height] of [[4, 4], [8, 4]])
    {
        const made = make(width, height);
        assert.equal(made.hr, DD_OK, `${width}x${height}`);
        assert.equal(made.surface?.release(), 0);
    }
    const chain = make(8, 8, 4);
    assert.equal(chain.hr, DD_OK, 'levels of 2x2 and 1x1 below a whole top');
    assert.equal(levelsOf(chain.surface).length, 4);
    assert.equal(chain.surface?.release(), 0);
    assert.equal(ddraw.surfaceCount, 0);
});

test('a cube map is its six faces, the others attached to the first, each with its levels', ()=>{
    // Wine's ddraw7 test_surface_desc_size and lock tests: the faces of a
    // DDSCAPS2_CUBEMAP_ALLFACES texture are found from the one handed back by
    // DDSCAPS2_CUBEMAP and their own face bit, and are let go with it.
    const CUBEMAP = 0x200;
    const POSITIVEX = 0x400;
    const ALLFACES = 0xfc00;
    const ddraw = withLevel();
    const made = ddraw.createSurface({
        flags: SIZED | DDSD_PIXELFORMAT | DDSD_MIPMAPCOUNT,
        caps: MIPPED, caps2: CUBEMAP | ALLFACES,
        width: 16, height: 16, mipMapCount: 2, pixelFormat: RGB32,
    }, { version: 7 });
    assert.equal(made.hr, DD_OK);
    const root = /** @type {any} */ (made.surface);
    assert.equal(root.caps2 & (CUBEMAP | ALLFACES), CUBEMAP | POSITIVEX, 'the first face alone');
    const faces = [root];
    for (let face = 1; face < 6; face++)
    {
        const found = root.getAttachedSurface(0, CUBEMAP | (POSITIVEX << face));
        assert.equal(found.hr, DD_OK, `face ${face}`);
        assert.equal(found.surface.caps2 & ALLFACES, POSITIVEX << face);
        assert.equal(found.surface.width, 16);
        found.surface.release();
        faces.push(found.surface);
    }
    assert.ok(faces.every(face=>levelsOf(face).length === 2), 'two levels on every face');
    assert.equal(new Set(faces.map(face=>face.buffer)).size, 6, 'six faces, six buffers');
    assert.equal(root.enumAttachedSurfaces().length, 6);
    assert.deepEqual(root.enumAttachedSurfaces().slice(0, 5), faces.slice(1).reverse(),
        'the faces, the last first, before its level');
    // An enumeration's references, never given back by the program.
    faces.slice(1).forEach(face=>face.addRef());
    levelsOf(faces[2])[1].addRef();
    assert.equal(ddraw.surfaceCount, 12);
    assert.equal(root.release(), 0);
    assert.equal(ddraw.surfaceCount, 0, 'the faces and their levels go with the first');
    assert.equal(ddraw.release('IDirectDraw7'), 0);
});

test('before IDirectDraw7 a full mip chain ends when the shorter side reaches one', ()=>{
    // Wine's ddraw1, ddraw2 and ddraw4 test_mipmap expect six levels of
    // 128x32 and of 32x64, where ddraw7 expects eight and seven.
    for (const version of /** @type {const} */ ([1, 2, 4]))
    {
        const ddraw = withLevel({ version });
        for (const [width, height] of [[128, 32], [32, 64]])
        {
            const made = requestMips(ddraw, { caps: MIPPED, width, height, version });
            assert.equal(made.hr, DD_OK);
            assert.equal(made.surface?.mipMapCount, 6, `version ${version}, ${width}x${height}`);
            assert.equal(levelsOf(made.surface).length, 6);
            assert.equal(made.surface?.release(), 0);
        }
    }
});

test('before IDirectDraw7 a mip sublevel holds a palette and a colour key of its own', ()=>{
    // Wine's ddraw1, ddraw2 and ddraw4 test_mipmap_palette set one on every level.
    for (const version of /** @type {const} */ ([1, 2, 4]))
    {
        const ddraw = withLevel({ version });
        const top = /** @type {any} */ (requestMips(ddraw,
            { caps: MIPPED, width: 16, height: 16, version,
                pixelFormat: INDEXED }).surface);
        const [, level1] = levelsOf(top);
        const palette = /** @type {any} */ (ddraw.createPalette(DDPCAPS_8BIT | DDPCAPS_ALLOW256,
            new Array(256).fill(0)).palette);
        assert.equal(level1.getPalette().hr, DDERR_NOPALETTEATTACHED);
        assert.equal(level1.setPalette(palette), DD_OK, `version ${version}`);
        // And a colour key of its own (test_ck_complex).
        assert.equal(level1.setColorKey(DDCKEY_SRCBLT, { low: 0xff, high: 0xff }), DD_OK);
        assert.equal(level1.getColorKey(DDCKEY_SRCBLT).key?.low, 0xff);
        assert.equal(top.getColorKey(DDCKEY_SRCBLT).hr, DDERR_NOCOLORKEY, 'the top has none');
        const got = level1.getPalette();
        assert.equal(got.palette, palette);
        got.palette.release();
        assert.equal(top.getPalette().hr, DDERR_NOPALETTEATTACHED, 'the top keeps its own');
        assert.equal(top.release(), 0);
    }
});

test('a mip sublevel takes no palette, no colour key and no detaching of its own', ()=>{
    // Wine's ddraw7 test_palette_complex, test_ckey_complex and
    // test_device_load: DDERR_NOTONMIPMAPSUBLEVEL, and nothing attached.
    const ddraw = withLevel();
    const top = /** @type {any} */ (requestMips(ddraw, { caps: MIPPED, width: 16, height: 16,
        pixelFormat: INDEXED })
        .surface);
    const [, level1] = levelsOf(top);
    const palette = /** @type {any} */ (ddraw.createPalette(DDPCAPS_8BIT | DDPCAPS_ALLOW256,
        new Array(256).fill(0)).palette);

    assert.equal(level1.setPalette(palette), DDERR_NOTONMIPMAPSUBLEVEL);
    assert.equal(level1.getPalette().hr, DDERR_NOPALETTEATTACHED);
    assert.equal(level1.setColorKey(DDCKEY_SRCBLT, { low: 0xff, high: 0xff }),
        DDERR_NOTONMIPMAPSUBLEVEL);
    assert.equal(level1.getColorKey(DDCKEY_SRCBLT).hr, DDERR_NOCOLORKEY);
    assert.equal(top.setColorKey(DDCKEY_SRCBLT, { low: 0xff, high: 0xff }), DD_OK,
        'the top level is the texture, and takes both');
    assert.equal(top.setPalette(palette), DD_OK);
    assert.equal(top.deleteAttachedSurface(level1), DDERR_CANNOTDETACHSURFACE,
        'a level the chain was made with stays');
    assert.equal(top.deleteAttachedSurface(null), DD_OK);
    assert.equal(levelsOf(top).length, 5);

    assert.equal(top.release(), 0);
    assert.equal(palette.release(), 0);
    assert.equal(ddraw.release('IDirectDraw7'), 0);
});

// --- the display mode, and the surfaces that take their shape from it ---

test('a fresh object shows the screen at 32 bits, and a mode change needs a level first', ()=>{
    const ddraw = createDirectDraw({ version: 7 });
    assert.deepEqual(ddraw.displayMode,
        { width: 640, height: 480, bitCount: 32, refreshRate: 0 });
    assert.equal(ddraw.setDisplayMode(320, 240, 8), DD_OK, 'a mode needs no cooperative level');
    assert.equal(ddraw.restoreDisplayMode(), DD_OK);
    assert.equal(ddraw.displayMode.width, 640, 'and restoring puts the screen back');

    ddraw.setCooperativeLevel(HWND, DDSCL_NORMAL);
    assert.equal(ddraw.setDisplayMode(320, 240, 24), DDERR_INVALIDMODE, 'no 24-bit mode');
    assert.equal(ddraw.setDisplayMode(0, 240, 32), DD_OK, 'a zero extent is accepted');
    assert.equal(ddraw.displayMode.width, 640, 'and sets nothing');
    assert.equal(ddraw.displayMode.width, 640, 'a refused mode changes nothing');

    assert.equal(ddraw.release('IDirectDraw7'), 0);
    assert.ok(ddraw.destroyed);
});

test('a primary takes the mode\'s size and format, whatever it asked for', ()=>{
    const ddraw = withLevel({ level: DDSCL_EXCLUSIVE | DDSCL_FULLSCREEN });
    assert.equal(ddraw.setDisplayMode(320, 240, 8), DD_OK);

    const created = ddraw.createSurface({
        flags: SIZED | DDSD_PIXELFORMAT,
        caps: DDSCAPS_PRIMARYSURFACE,
        width: 999,
        height: 999,
        pixelFormat: RGB32,
    });
    assert.equal(created.hr, DD_OK);
    const primary = /** @type {NonNullable<typeof created.surface>} */ (created.surface);
    assert.equal(primary.width, 320);
    assert.equal(primary.height, 240);
    assert.equal(primary.pixelFormat.bitCount, 8);
    assert.ok(primary.pixelFormat.flags & DDPF_PALETTEINDEXED8, 'eight bits is an index');
    assert.equal(primary.pitch, 320, 'one byte a pixel');
    assert.equal(primary.bytesPerPixel, 1);

    assert.equal(ddraw.restoreDisplayMode(), DD_OK);
    assert.deepEqual(ddraw.displayMode,
        { width: 640, height: 480, bitCount: 32, refreshRate: 0 });

    assert.equal(primary.release(), 0);
    assert.equal(ddraw.release('IDirectDraw7'), 0);
    assert.ok(ddraw.destroyed);
});

test('an offscreen surface with no format takes the mode\'s, and one with a format keeps it', ()=>{
    const ddraw = withLevel();
    assert.equal(ddraw.setDisplayMode(640, 480, 16), DD_OK);

    const bare = ddraw.createSurface({
        flags: SIZED, caps: DDSCAPS_OFFSCREENPLAIN, width: 8, height: 8,
    });
    assert.equal(bare.hr, DD_OK);
    const unformatted = /** @type {NonNullable<typeof bare.surface>} */ (bare.surface);
    assert.equal(unformatted.pixelFormat.bitCount, 16);
    assert.equal(unformatted.pixelFormat.redMask, 0xf800, 'five-six-five');
    assert.equal(unformatted.pitch, 16);

    const explicit = makeOffscreen(ddraw, { width: 8, height: 8 });
    assert.equal(explicit.pixelFormat.bitCount, 32, 'a stated format is not overridden');
    assert.equal(explicit.pitch, 32);

    assert.equal(unformatted.release(), 0);
    assert.equal(explicit.release(), 0);
    assert.equal(ddraw.release('IDirectDraw7'), 0);
    assert.ok(ddraw.destroyed);
});

// --- palette entries ---

test('a palette holds every entry from the start and reads back what was set', ()=>{
    const ddraw = withLevel();
    const made = ddraw.createPalette(DDPCAPS_8BIT | DDPCAPS_ALLOW256, [0x00112233, 0x00445566]);
    assert.equal(made.hr, DD_OK);
    const palette = /** @type {NonNullable<typeof made.palette>} */ (made.palette);

    assert.equal(palette.entries.length, 256);
    assert.deepEqual(palette.getEntries(0, 3).entries, [0x00112233, 0x00445566, 0],
        'the ones not given are zero, not absent');

    assert.equal(palette.setEntries(250, [1, 2, 3, 4, 5, 6]), DD_OK);
    assert.deepEqual(palette.getEntries(250, 6).entries, [1, 2, 3, 4, 5, 6]);
    assert.equal(palette.setEntries(251, [1, 2, 3, 4, 5, 6]), DDERR_INVALIDPARAMS,
        'one past the end refuses the whole write');
    assert.deepEqual(palette.getEntries(250, 6).entries, [1, 2, 3, 4, 5, 6], 'and wrote nothing');
    assert.equal(palette.getEntries(255, 2).hr, DDERR_INVALIDPARAMS);

    const small = ddraw.createPalette(DDPCAPS_4BIT, []);
    const sixteen = /** @type {NonNullable<typeof small.palette>} */ (small.palette);
    assert.equal(sixteen.entries.length, 16);
    assert.equal(sixteen.setEntries(0, new Array(17).fill(0)), DDERR_INVALIDPARAMS);

    assert.equal(palette.release(), 0);
    assert.equal(sixteen.release(), 0);
    assert.equal(ddraw.release('IDirectDraw7'), 0);
    assert.ok(ddraw.destroyed);
});

// --- the clipper's window ---

test('a clipper bound to a window takes its list from the window, not from a call', ()=>{
    const ddraw = withLevel();
    const made = ddraw.createClipper(0);
    const clipper = /** @type {NonNullable<typeof made.clipper>} */ (made.clipper);

    assert.equal(clipper.window, 0);
    assert.deepEqual(clipper.clipList, []);
    assert.equal(clipper.isClipListChanged(), false, 'nothing has moved yet');

    assert.equal(clipper.setClipList([{ left: 0, top: 0, right: 4, bottom: 4 }]), DD_OK);
    assert.equal(clipper.isClipListChanged(), true);
    assert.equal(clipper.isClipListChanged(), false, 'asking is what clears it');

    assert.equal(clipper.setHWnd(HWND), DD_OK);
    assert.equal(clipper.window, HWND);
    assert.equal(clipper.setClipList([]), DDERR_CLIPPERISUSINGHWND);
    assert.equal(clipper.clipList.length, 1, 'the refused call changed nothing');

    assert.equal(clipper.release(), 0);
    assert.equal(ddraw.release('IDirectDraw7'), 0);
    assert.ok(ddraw.destroyed);
});

// --- colour keys ---

test('a surface has no colour key until one is set, and each kind is its own', ()=>{
    const ddraw = withLevel();
    const surface = makeOffscreen(ddraw);

    assert.deepEqual(surface.getColorKey(DDCKEY_SRCBLT), { hr: DDERR_NOCOLORKEY, key: null });

    assert.equal(surface.setColorKey(DDCKEY_SRCBLT, { low: 0xff00ff, high: 0xff00ff }), DD_OK);
    assert.deepEqual(surface.getColorKey(DDCKEY_SRCBLT),
        { hr: DD_OK, key: { low: 0xff00ff, high: 0xff00ff } });
    assert.equal(surface.getColorKey(DDCKEY_DESTBLT).hr, DDERR_NOCOLORKEY,
        'the destination key is a different key');

    assert.equal(surface.setColorKey(DDCKEY_DESTBLT, { low: 1, high: 2 }), DD_OK);
    assert.deepEqual(surface.getColorKey(DDCKEY_DESTBLT).key, { low: 1, high: 1 },
        'a range named without DDCKEY_COLORSPACE is its low value');

    assert.equal(surface.setColorKey(DDCKEY_SRCBLT, null), DD_OK);
    assert.equal(surface.getColorKey(DDCKEY_SRCBLT).hr, DDERR_NOCOLORKEY, 'null removes it');
    assert.deepEqual(surface.getColorKey(DDCKEY_DESTBLT).key, { low: 1, high: 1 },
        'and leaves the other alone');

    assert.equal(surface.release(), 0);
    assert.equal(ddraw.release('IDirectDraw7'), 0);
    assert.ok(ddraw.destroyed);
});

// --- when the screen is told it changed ---

test('the primary reports a change on a flip, an unlock and a released DC; others never', ()=>{
    /** @type {any[]} */
    const presented = [];
    const ddraw = createDirectDraw({ version: 7, onPresent: surface=>presented.push(surface) });
    ddraw.setCooperativeLevel(HWND, DDSCL_EXCLUSIVE | DDSCL_FULLSCREEN);
    const created = ddraw.createSurface({
        flags: DDSD_CAPS | DDSD_BACKBUFFERCOUNT,
        caps: DDSCAPS_PRIMARYSURFACE | DDSCAPS_COMPLEX | DDSCAPS_FLIP,
        backBufferCount: 1,
    });
    const front = /** @type {NonNullable<typeof created.surface>} */ (created.surface);

    assert.equal(front.flip(null), DD_OK);
    assert.equal(presented.length, 1, 'a flip is one report');
    assert.equal(presented[0], front, 'and it names the front');

    assert.equal(front.lock(null).hr, DD_OK);
    assert.equal(presented.length, 1, 'locking shows nothing yet');
    assert.equal(front.unlock(null), DD_OK);
    assert.equal(presented.length, 2, 'unlocking is when the pixels may have changed');

    const dc = front.getDC();
    assert.equal(dc.hr, DD_OK);
    assert.equal(front.releaseDC(/** @type {number} */ (dc.dc)), DD_OK);
    assert.equal(presented.length, 3);

    const offscreen = makeOffscreen(ddraw);
    assert.equal(offscreen.lock(null).hr, DD_OK);
    assert.equal(offscreen.unlock(null), DD_OK);
    const other = offscreen.getDC();
    assert.equal(offscreen.releaseDC(/** @type {number} */ (other.dc)), DD_OK);
    assert.equal(presented.length, 3, 'an offscreen surface is not on the screen');

    assert.equal(offscreen.release(), 0);
    assert.equal(front.release(), 0);
    assert.equal(ddraw.release('IDirectDraw7'), 0);
    assert.ok(ddraw.destroyed);
});

// --- the device context, as whoever makes one is told about it ---

test('a device context is asked for over the surface\'s own pixels, and given back', ()=>{
    /** @type {any[]} */
    const made = [];
    /** @type {number[]} */
    const returned = [];
    const ddraw = createDirectDraw({
        version: 7,
        createDc: attributes=>{
            made.push(attributes);
            return 0x7700 + made.length;
        },
        releaseDc: handle=>returned.push(handle),
    });
    ddraw.setCooperativeLevel(HWND, DDSCL_NORMAL);
    const surface = makeOffscreen(ddraw, { width: 10, height: 6 });

    assert.equal(surface.dc, null);
    assert.equal(surface.locked, false);
    assert.equal(ddraw.surfaceWithDc(0x7701), null, 'no DC yet');

    const dc = surface.getDC();
    assert.equal(dc.hr, DD_OK);
    assert.equal(dc.dc, 0x7701, 'the handle is the one the maker chose');
    assert.deepEqual(made, [{
        width: 10, height: 6, pitch: 40, bitCount: 32, bits: surface.buffer, palette: null,
        format: '555', sizeImage: 0,
    }]);
    assert.equal(surface.dc, 0x7701);
    assert.equal(ddraw.surfaceWithDc(0x7701), surface);

    assert.equal(surface.lock(null).hr, DDERR_SURFACEBUSY);
    assert.equal(surface.locked, false, 'a refused lock is not a lock');

    assert.equal(surface.releaseDC(0x7701), DD_OK);
    assert.deepEqual(returned, [0x7701]);
    assert.equal(surface.dc, null);
    assert.equal(ddraw.surfaceWithDc(0x7701), null, 'and the handle no longer names it');

    assert.equal(surface.lock(null).hr, DD_OK);
    assert.equal(surface.locked, true);
    assert.equal(surface.unlock(null), DD_OK);
    assert.equal(surface.locked, false);

    assert.equal(surface.release(), 0);
    assert.equal(ddraw.release('IDirectDraw7'), 0);
    assert.ok(ddraw.destroyed);
});

test('a device context over an indexed surface keeps the palette it was made with'
    + ' (test_palette_gdi)', ()=>{
    /** @type {any[]} */
    const made = [];
    const ddraw = createDirectDraw({
        version: 7,
        createDc: attributes=>{
            made.push(attributes);
            return 0x7700 + made.length;
        },
    });
    ddraw.setCooperativeLevel(HWND, DDSCL_EXCLUSIVE | DDSCL_FULLSCREEN);
    assert.equal(ddraw.setDisplayMode(320, 240, 8), DD_OK);
    const created = ddraw.createSurface({ flags: DDSD_CAPS, caps: DDSCAPS_PRIMARYSURFACE });
    const primary = /** @type {NonNullable<typeof created.surface>} */ (created.surface);
    const madePalette = ddraw.createPalette(DDPCAPS_8BIT | DDPCAPS_ALLOW256, []);
    const palette = /** @type {NonNullable<typeof madePalette.palette>} */ (madePalette.palette);
    assert.equal(primary.setPalette(palette), DD_OK);

    assert.equal(primary.getDC().hr, DD_OK);
    const table = made[0].palette;
    assert.equal(table[3], 0, 'an entry never written is black');
    // A PALETTEENTRY is red in its low byte; the pixel is 0x00RRGGBB.
    assert.equal(palette.setEntries(3, [0x00112233]), DD_OK);
    assert.equal(made[0].palette[3], 0, 'the held DC keeps the entry it was made with');
    assert.equal(made[0].palette, table);
});

// --- what the object knows about its primary, and a surface about its changes ---

test('the primary is found once made, and a surface counts its own changes', ()=>{
    const ddraw = withLevel();
    assert.equal(ddraw.primarySurface(), null);

    const offscreen = makeOffscreen(ddraw);
    assert.equal(ddraw.primarySurface(), null, 'an offscreen surface is not it');
    const created = ddraw.createSurface({ flags: DDSD_CAPS, caps: DDSCAPS_PRIMARYSURFACE });
    const primary = /** @type {NonNullable<typeof created.surface>} */ (created.surface);
    assert.equal(ddraw.primarySurface(), primary);

    assert.equal(offscreen.uniquenessValue(), 1);
    offscreen.changeUniquenessValue();
    assert.equal(offscreen.uniquenessValue(), 2);
    assert.equal(primary.uniquenessValue(), 1, 'each surface counts alone');

    assert.equal(primary.release(), 0);
    assert.equal(ddraw.primarySurface(), null, 'released is gone');
    assert.equal(offscreen.release(), 0);
    assert.equal(ddraw.release('IDirectDraw7'), 0);
    assert.ok(ddraw.destroyed);
});

test('a device context on a palettised surface carries its palette as pixels', ()=>{
    /** @type {any[]} */
    const made = [];
    const ddraw = createDirectDraw({
        version: 7,
        createDc: attributes=>{
            made.push(attributes);
            return 0x7701;
        },
    });
    ddraw.setCooperativeLevel(HWND, DDSCL_EXCLUSIVE | DDSCL_FULLSCREEN);
    assert.equal(ddraw.setDisplayMode(64, 32, 8), DD_OK);
    const primary = ddraw.createSurface({ flags: DDSD_CAPS, caps: DDSCAPS_PRIMARYSURFACE });
    assert.equal(primary.hr, DD_OK);
    const surface = /** @type {NonNullable<typeof primary.surface>} */ (primary.surface);
    // PALETTEENTRY is red, green, blue, flags: entry one is (0x12, 0x34, 0x56).
    const palette = ddraw.createPalette(DDPCAPS_8BIT, [0, 0x00563412]);
    assert.equal(palette.hr, DD_OK);
    assert.equal(surface.setPalette(palette.palette), DD_OK);

    assert.equal(surface.getDC().hr, DD_OK);
    assert.equal(made[0].bitCount, 8);
    assert.equal(made[0].pitch, 64);
    assert.equal(made[0].palette.length, 256);
    assert.equal(made[0].palette[1], 0x00123456, 'a pixel is red, green, blue from the top');
    assert.equal(surface.releaseDC(0x7701), DD_OK);

    /** @type {any} */
    const held = palette.palette;
    assert.equal(surface.release(), 0);
    assert.equal(held.release(), 0);
    assert.equal(ddraw.release('IDirectDraw7'), 0);
    assert.ok(ddraw.destroyed);
});

test('a copy of a surface\'s pixels kept elsewhere is asked for them, and told of every write',
    async()=>{
        // A device rendering into a surface on the GPU holds its pixels; the
        // guest's bytes are brought up to date before they are read, and the
        // device hears when the program wrote them.
        const ddraw = withLevel();
        const surface = makeOffscreen(ddraw);
        const other = makeOffscreen(ddraw);
        /** @type {string[]} */
        const heard = [];
        let resolve = ()=>{};
        const stop = ddraw.watchPixels({
            readBack: target=>{
                if (target !== surface)
                {
                    return null;
                }
                heard.push('read');
                return new Promise(done=>{
                    resolve = ()=>done(undefined);
                });
            },
            written: target=>{
                heard.push(target === surface ? 'written' : 'written elsewhere');
            },
        });

        assert.equal(other.pixelsCurrent(), null, 'a surface nobody holds a copy of is current');
        const pending = surface.pixelsCurrent();
        assert.ok(pending, 'the holder is asked');
        let settled = false;
        void pending?.then(()=>{
            settled = true;
        });
        await Promise.resolve();
        assert.equal(settled, false, 'and the bytes are current only once it answers');
        resolve();
        await pending;
        assert.equal(settled, true);

        // A lock that only reads leaves the copy as it was; any other lock,
        // a device context and a change the program announces are writes.
        assert.equal(surface.lock(null, 0x10).hr, DD_OK);
        assert.equal(surface.unlock(null), DD_OK);
        assert.deepEqual(heard, ['read']);
        assert.equal(surface.lock(null, 0).hr, DD_OK);
        assert.equal(surface.unlock(null), DD_OK);
        assert.equal(surface.getDC().hr, DD_OK);
        assert.equal(surface.releaseDC(0), DD_OK);
        surface.changeUniquenessValue();
        assert.deepEqual(heard, ['read', 'written', 'written', 'written']);

        stop();
        assert.equal(surface.pixelsCurrent(), null, 'and nobody is asked once it stops');
        assert.equal(surface.release(), 0);
        assert.equal(other.release(), 0);
        assert.equal(ddraw.release('IDirectDraw7'), 0);
    });

test('a surface gives its pixels back with its last reference, a flip chain each buffer once', ()=>{
    // Pixels come out of the guest's heap, and a program that makes and drops
    // surfaces -- a mode change, a level loaded -- would otherwise exhaust it.
    // A flip swaps the buffers between the chain's members, so what each one
    // frees is whatever it holds when it goes.
    let next = 0x100000;
    /** @type {number[]} */
    const handedOut = [];
    /** @type {number[]} */
    const freed = [];
    const ddraw = createDirectDraw({
        version: 7,
        allocate: bytes=>{
            const address = next;
            next += (bytes + 0xfff) & ~0xfff;
            handedOut.push(address);
            return address;
        },
        free: address=>{
            freed.push(address);
        },
    });
    ddraw.setCooperativeLevel(HWND, DDSCL_EXCLUSIVE | DDSCL_FULLSCREEN);

    const plain = makeOffscreen(ddraw);
    assert.equal(plain.lock().surfacePointer, handedOut[0], 'the lock hands out that address');
    plain.unlock(null);
    assert.equal(plain.release(), 0);
    assert.deepEqual(freed, [handedOut[0]]);

    const created = ddraw.createSurface({
        flags: DDSD_CAPS | DDSD_BACKBUFFERCOUNT,
        caps: DDSCAPS_PRIMARYSURFACE | DDSCAPS_COMPLEX | DDSCAPS_FLIP,
        backBufferCount: 2,
    });
    assert.equal(created.hr, DD_OK);
    const front = /** @type {NonNullable<typeof created.surface>} */ (created.surface);
    assert.equal(front.flip(null), DD_OK);
    const chain = handedOut.slice(1);
    assert.equal(chain.length, 3);
    assert.equal(front.release(), 0);
    assert.deepEqual([...freed.slice(1)].sort(), [...chain].sort(),
        'every buffer of the chain once, whichever member held it at the end');
});

test('a surface whose descriptor names no pixel format is in the display mode\'s', ()=>{
    // The format fields count only under DDSD_PIXELFORMAT: a program that
    // leaves them zeroed and the flag unset gets the mode's format, not a
    // format of no depth that every blit then refuses.
    const ddraw = withLevel({ level: DDSCL_EXCLUSIVE | DDSCL_FULLSCREEN });
    assert.equal(ddraw.setDisplayMode(800, 600, 16), DD_OK);
    const made = ddraw.createSurface({
        flags: SIZED, caps: DDSCAPS_OFFSCREENPLAIN, width: 64, height: 64,
        pixelFormat: { ...RGB32, bitCount: 0 },
    });
    assert.equal(made.hr, DD_OK);
    assert.equal(made.surface?.bytesPerPixel, 2, 'the 16-bit mode\'s');
});

test('a new palette on the primary, or a new entry in it, is on the screen at once', ()=>{
    /** @type {any[]} */
    const presented = [];
    const ddraw = createDirectDraw({ version: 7, onPresent: surface=>presented.push(surface) });
    ddraw.setCooperativeLevel(HWND, DDSCL_EXCLUSIVE | DDSCL_FULLSCREEN);
    ddraw.setDisplayMode(640, 480, 8);
    const created = ddraw.createSurface({ flags: DDSD_CAPS, caps: DDSCAPS_PRIMARYSURFACE });
    const primary = /** @type {NonNullable<typeof created.surface>} */ (created.surface);
    const made = ddraw.createPalette(DDPCAPS_8BIT | DDPCAPS_ALLOW256, []);
    const palette = /** @type {NonNullable<typeof made.palette>} */ (made.palette);
    const spare = /** @type {NonNullable<typeof made.palette>} */ (
        ddraw.createPalette(DDPCAPS_8BIT | DDPCAPS_ALLOW256, []).palette);

    assert.equal(primary.setPalette(palette), DD_OK);
    assert.deepEqual(presented, [primary], 'a palette set on the primary shows');
    assert.equal(palette.setEntries(1, [0x00102030]), DD_OK);
    assert.deepEqual(presented, [primary, primary], 'and so does a fade step in it');
    assert.equal(spare.setEntries(1, [0x00102030]), DD_OK);
    assert.equal(presented.length, 2, 'a palette on no primary changes nothing on the screen');

    const offscreen = makeOffscreen(ddraw, { pixelFormat: INDEXED });
    assert.equal(offscreen.setPalette(spare), DD_OK);
    assert.equal(spare.setEntries(2, [0x00405060]), DD_OK);
    assert.equal(presented.length, 2, 'nor does one on a surface off the screen');

    assert.equal(primary.setPalette(null), DD_OK);
    assert.equal(palette.setEntries(3, [0x00708090]), DD_OK);
    assert.equal(presented.length, 2, 'nor one taken off the primary');

    assert.equal(offscreen.release(), 0);
    assert.equal(primary.release(), 0);
    assert.equal(palette.release(), 0);
    assert.equal(spare.release(), 0);
    assert.equal(ddraw.release('IDirectDraw7'), 0);
});

test('a surface of 1, 2 or 4 bits a pixel has the pitch its pixels share bytes by, to eight', ()=>{
    const ddraw = withLevel();
    // DDPF_PALETTEINDEXED1, 2, 4 and 8; a row starts on an eight-byte
    // boundary, as the runtime lays rows out (test_create_surface_pitch).
    for (const [bits, flag, width, pitch] of [[1, 0x800, 9, 8], [2, 0x1000, 5, 8], [4, 0x8, 5, 8],
        [8, 0x20, 5, 8], [8, 0x20, 17, 24]])
    {
        const made = ddraw.createSurface({
            flags: DDSD_CAPS | DDSD_WIDTH | DDSD_HEIGHT | DDSD_PIXELFORMAT,
            caps: DDSCAPS_OFFSCREENPLAIN, width, height: 2,
            pixelFormat: { size: 0x20, flags: flag, fourCC: 0,
                bitCount: bits, redMask: 0, greenMask: 0, blueMask: 0, alphaMask: 0 },
        });
        assert.equal(made.hr, DD_OK);
        const surface = /** @type {any} */ (made.surface);
        assert.equal(surface.pitch, pitch, `${bits} bits by ${width}`);
        surface.release();
    }
    assert.equal(ddraw.release('IDirectDraw7'), 0);
});

test('a surface of a FOURCC the device does not name is refused', ()=>{
    const ddraw = withLevel();
    // 'YUY2'.
    const made = ddraw.createSurface({
        flags: DDSD_CAPS | DDSD_WIDTH | DDSD_HEIGHT | DDSD_PIXELFORMAT,
        caps: DDSCAPS_OFFSCREENPLAIN, width: 8, height: 8,
        pixelFormat: { size: 0x20, flags: DDPF_FOURCC, fourCC: 0x32595559, bitCount: 0,
            redMask: 0, greenMask: 0, blueMask: 0, alphaMask: 0 },
    });
    assert.equal(made.hr >>> 0, 0x88760091, 'DDERR_INVALIDPIXELFORMAT');
    assert.equal(made.surface, null);
    assert.equal(ddraw.release('IDirectDraw7'), 0);
});

test('a surface made over the program\'s memory takes its pitch, and one made by the runtime a row'
    + ' on eight bytes (test_create_surface_pitch)', ()=>{
    const ddraw = withLevel();
    const request = (/** @type {number} */ caps, /** @type {number} */ flags,
        /** @type {number} */ pitch, /** @type {number} */ pointer)=>ddraw.createSurface({
        flags: SIZED | DDSD_PIXELFORMAT | flags, caps, width: 63, height: 63,
        pixelFormat: RGB32, pitch, surfacePointer: pointer });
    const made = request(DDSCAPS_SYSTEMMEMORY | DDSCAPS_OFFSCREENPLAIN, 0, 0, 0);
    assert.equal(made.surface?.pitch, 0x100);
    const before = ddraw.videoBytes;
    const video = request(DDSCAPS_VIDEOMEMORY | DDSCAPS_OFFSCREENPLAIN, 0, 0, 0);
    assert.equal(ddraw.videoBytes, before + 0x100 * 63, 'video memory taken');
    const LPSURFACE = 0x800;
    const PITCH = 0x8;
    const plain = DDSCAPS_SYSTEMMEMORY | DDSCAPS_OFFSCREENPLAIN;
    assert.equal(request(plain, LPSURFACE, 0, 0x9000).hr, DDERR_INVALIDPARAMS, 'no pitch');
    assert.equal(request(plain, LPSURFACE | PITCH, 0x100, 0).hr, DDERR_INVALIDPARAMS, 'no memory');
    assert.equal(request(plain, LPSURFACE | PITCH, 0xfe, 0x9000).hr, DDERR_INVALIDPARAMS);
    assert.equal(request(plain, LPSURFACE | PITCH, 0xf8, 0x9000).hr, DDERR_INVALIDPARAMS,
        'shorter than a row');
    assert.equal(request(DDSCAPS_VIDEOMEMORY | DDSCAPS_OFFSCREENPLAIN, LPSURFACE | PITCH, 0x100,
        0x9000).hr, DDERR_INVALIDCAPS);
    const texture = DDSCAPS_SYSTEMMEMORY | DDSCAPS_TEXTURE | DDSCAPS_MIPMAP;
    const single = request(texture, LPSURFACE | PITCH, 0x100, 0x9000);
    assert.equal(single.hr, DD_OK, 'a mipmap of one level (test_user_memory)');
    assert.equal(request(texture | DDSCAPS_COMPLEX, LPSURFACE | PITCH, 0x100, 0x9000).hr,
        DDERR_INVALIDCAPS, 'but no chain over the program\'s memory');
    assert.equal(single.surface?.release(), 0);
    assert.equal(request(plain | 0x04000000, 0, 0, 0).hr, DDERR_INVALIDCAPS,
        'ALLOCONLOAD is a texture\'s');
    const own = request(plain, LPSURFACE | PITCH, 0xfc, 0x9000);
    assert.equal(own.hr, DD_OK);
    assert.equal(own.surface?.pitch, 0xfc);
    assert.equal(own.surface?.buffer, 0x9000);
    for (const one of [made, video, own])
    {
        assert.equal(one.surface?.release(), 0);
    }
    assert.equal(ddraw.videoBytes, before);
});

test('a surface\'s DC reports no image size, a 16-bit one its masks, and a luminance surface has'
    + ' none (test_getdc)', ()=>{
    /** @type {any[]} */
    const made = [];
    const ddraw = createDirectDraw({
        version: 7,
        createDc: attributes=>{
            made.push(attributes);
            return 0x7700 + made.length;
        },
    });
    ddraw.setCooperativeLevel(HWND, DDSCL_NORMAL);
    const make = (/** @type {any} */ pixelFormat)=>{
        const result = ddraw.createSurface({ flags: SIZED | DDSD_PIXELFORMAT,
            caps: DDSCAPS_OFFSCREENPLAIN, caps2: 0, width: 8, height: 8, backBufferCount: 0,
            pixelFormat });
        assert.equal(result.hr, DD_OK);
        return /** @type {NonNullable<typeof result.surface>} */ (result.surface);
    };
    const r5g6b5 = make({ size: 0x20, flags: DDPF_RGB, fourCC: 0, bitCount: 16,
        redMask: 0xf800, greenMask: 0x07e0, blueMask: 0x001f, alphaMask: 0 });
    assert.equal(r5g6b5.getDC().hr, DD_OK);
    assert.equal(made[0].sizeImage, 0);
    assert.equal(made[0].compression, 3, 'BI_BITFIELDS');
    assert.deepEqual(made[0].bitfields, [0xf800, 0x07e0, 0x001f]);

    assert.equal(makeOffscreen(ddraw).getDC().hr, DD_OK);
    assert.equal(made[1].sizeImage, 0);
    assert.equal(made[1].compression, undefined, 'a 32-bit one is BI_RGB');

    const a8l8 = make({ size: 0x20, flags: DDPF_LUMINANCE | 1, fourCC: 0, bitCount: 16,
        redMask: 0xff, greenMask: 0, blueMask: 0, alphaMask: 0xff00 });
    assert.equal(a8l8.getDC().hr, DDERR_CANTCREATEDC);
    assert.equal(made.length, 2, 'no DC is made for it');
});

test('a buffer attached to a chain the runtime made goes in behind the surface, and the front'
    + ' counts it (test_surface_attachment)', ()=>{
    const { ddraw, front, back1 } = withFlipChain();
    const added = makeOffscreen(ddraw, { caps: DDSCAPS_OFFSCREENPLAIN, width: front.width,
        height: front.height });
    assert.equal(front.backBufferCount, 3);
    assert.equal(front.addAttachedSurface(added), DD_OK);
    assert.equal(front.flipNext, added);
    assert.equal(added.flipNext, back1, 'what was behind the front is behind it');
    assert.equal(front.backBufferCount, 4);
    assert.equal(back1.backBufferCount, 0, 'only the front counts');
    assert.equal(added.deleteAttachedSurface(back1), DDERR_CANNOTDETACHSURFACE,
        'the link it took over is still the runtime\'s');
    assert.equal(front.addAttachedSurface(added), DDERR_SURFACEALREADYATTACHED);

    assert.equal(front.deleteAttachedSurface(added), DD_OK);
    assert.equal(front.flipNext, back1);
    assert.equal(front.backBufferCount, 3);
    assert.equal(front.deleteAttachedSurface(back1), DDERR_CANNOTDETACHSURFACE,
        'and goes back to the front as the runtime\'s');

    assert.equal(back1.addAttachedSurface(added), DD_OK, 'further down the chain as well');
    assert.equal(front.backBufferCount, 4);
    assert.ok(added.caps & DDSCAPS_FLIP);
    assert.equal(back1.deleteAttachedSurface(added), DD_OK);
    assert.equal(front.backBufferCount, 3);
    assert.equal(added.caps & DDSCAPS_FLIP, 0);
});

test('blocks in the program\'s memory are named by their whole size, never a pitch'
    + ' (test_block_formats_creation)', ()=>{
    const ddraw = withLevel();
    const dxt1 = { size: 0x20, flags: DDPF_FOURCC, fourCC: 0x31545844, bitCount: 0,
        redMask: 0, greenMask: 0, blueMask: 0, alphaMask: 0 };
    const request = (/** @type {number} */ flags, /** @type {number} */ size)=>ddraw.createSurface({
        flags: SIZED | DDSD_PIXELFORMAT | 0x800 | flags,
        caps: DDSCAPS_SYSTEMMEMORY | DDSCAPS_TEXTURE,
        width: 8, height: 8, pixelFormat: dxt1, pitch: size, surfacePointer: 0x7000 });
    const LINEARSIZE = 0x00080000;
    const PITCH = 0x8;
    // Four 8-byte blocks: two rows of two.
    const whole = request(LINEARSIZE, 32);
    assert.equal(whole.hr, DD_OK);
    assert.equal(whole.surface?.programMemory, true);
    assert.equal(whole.surface?.buffer, 0x7000);
    assert.equal(request(LINEARSIZE, 33).hr, DD_OK, 'more is room to spare');
    assert.equal(request(LINEARSIZE, 31).hr, DDERR_INVALIDPARAMS, 'less is not every block');
    assert.equal(request(LINEARSIZE, 0).hr, DDERR_INVALIDPARAMS);
    assert.equal(request(PITCH, 32).hr, DDERR_INVALIDPARAMS, 'blocks have no pitch');
    assert.equal(request(PITCH | LINEARSIZE, 32).hr, DDERR_INVALIDPARAMS);
    assert.equal(request(0, 32).hr, DDERR_INVALIDPARAMS, 'a size has to be named');
    // Through IDirectDraw4 a pitch names them, whatever it says.
    const older = (/** @type {number} */ flags, /** @type {number} */ size)=>ddraw.createSurface({
        flags: SIZED | DDSD_PIXELFORMAT | 0x800 | flags,
        caps: DDSCAPS_SYSTEMMEMORY | DDSCAPS_TEXTURE,
        width: 8, height: 8, pixelFormat: dxt1, pitch: size, surfacePointer: 0x7000 },
    { version: 4 }).hr;
    assert.equal(older(PITCH, 0), DD_OK);
    assert.equal(older(PITCH | LINEARSIZE, 32), DD_OK);
    assert.equal(older(LINEARSIZE, 31), DDERR_INVALIDPARAMS);
    assert.equal(older(0, 32), DDERR_INVALIDPARAMS);
});

test('a depth buffer asked for by bits alone is depth only, 24 of them in a 32-bit pixel'
    + ' (test_depth_readback, ddraw2)', ()=>{
    const ddraw = withLevel();
    for (const [bits, bytes, mask] of [[16, 2, 0xffff], [24, 4, 0xffffff], [32, 4, 0xffffffff]])
    {
        const made = ddraw.createSurface({ flags: SIZED | 0x40, caps: 0x20000, width: 4, height: 4,
            zBufferBitDepth: bits });
        assert.equal(made.hr, DD_OK);
        const surface = /** @type {NonNullable<typeof made.surface>} */ (made.surface);
        assert.equal(surface.bytesPerPixel, bytes, `${bits} bits`);
        assert.equal(surface.pixelFormat.greenMask >>> 0, mask, 'the depth mask');
        assert.equal(surface.pixelFormat.flags, 0x400, 'DDPF_ZBUFFER, no stencil');
        assert.equal(surface.release(), 0);
    }
});

test('a palette of alphas is attached to a texture alone (test_palette_alpha)', ()=>{
    const ddraw = withLevel();
    const made = ddraw.createPalette(DDPCAPS_8BIT | DDPCAPS_ALLOW256 | 0x400,
        new Array(256).fill(0));
    const palette = /** @type {any} */ (made.palette);
    const texture = makeOffscreen(ddraw, { caps: DDSCAPS_TEXTURE, pixelFormat: INDEXED });
    const plain = makeOffscreen(ddraw, { pixelFormat: INDEXED });
    assert.equal(plain.setPalette(palette), 0x88760250, 'DDERR_INVALIDSURFACETYPE');
    assert.equal(texture.setPalette(palette), DD_OK);
    assert.equal(texture.release(), 0);
    assert.equal(plain.release(), 0);
    assert.equal(palette.release(), 0);
});

test('a texture in a format the device does not offer is made in system memory, never in video'
    + ' memory (test_unsupported_formats)', ()=>{
    const ddraw = createDirectDraw({ version: 7, textureFormat: format=>format.bitCount === 32 });
    ddraw.setCooperativeLevel(HWND, DDSCL_NORMAL);
    const p8 = { size: 0x20, flags: DDPF_PALETTEINDEXED8 | DDPF_RGB, fourCC: 0, bitCount: 8,
        redMask: 0, greenMask: 0, blueMask: 0, alphaMask: 0 };
    const make = (/** @type {number} */ caps, /** @type {any} */ pixelFormat, caps2 = 0)=>
        ddraw.createSurface({ flags: SIZED | DDSD_PIXELFORMAT, caps: DDSCAPS_TEXTURE | caps,
            caps2, width: 4, height: 4, pixelFormat });
    assert.equal(make(DDSCAPS_VIDEOMEMORY, p8).hr >>> 0, 0x88760091, 'DDERR_INVALIDPIXELFORMAT');
    const placed = make(0, p8);
    assert.equal(placed.hr, DD_OK);
    assert.ok((/** @type {any} */ (placed.surface).caps & DDSCAPS_SYSTEMMEMORY) !== 0);
    assert.equal(make(0, p8, DDSCAPS2_TEXTUREMANAGE).hr, DD_OK, 'a managed one is placed anyway');
    const offered = make(0, RGB32);
    assert.ok((/** @type {any} */ (offered.surface).caps & DDSCAPS_VIDEOMEMORY) !== 0);
});

test('before IDirectDraw4 a surface is never made over the program\'s memory'
    + ' (test_create_surface_pitch, ddraw1 and ddraw2)', ()=>{
    for (const version of /** @type {const} */ ([1, 2]))
    {
        const ddraw = withLevel({ version });
        const made = ddraw.createSurface({ flags: SIZED | DDSD_PIXELFORMAT | 0x800 | 0x8,
            caps: DDSCAPS_SYSTEMMEMORY | DDSCAPS_OFFSCREENPLAIN, width: 63, height: 63,
            pixelFormat: RGB32, pitch: 0x100, surfacePointer: 0x7000 }, { version });
        assert.equal(made.hr, DDERR_INVALIDPARAMS, `version ${version}`);
    }
});

test('without hardware a depth buffer named by its pixel format is 16 or 32 bits too'
    + ' (test_caps, ddraw4)', ()=>{
    const ddraw = createDirectDraw({ version: 4, emulated: true });
    ddraw.setCooperativeLevel(HWND, DDSCL_NORMAL);
    const depth = (/** @type {number} */ bits)=>ddraw.createSurface({
        flags: SIZED | DDSD_PIXELFORMAT, caps: DDSCAPS_ZBUFFER, width: 8, height: 8,
        pixelFormat: { size: 0x20, flags: 0x400, fourCC: 0, bitCount: bits, redMask: 0,
            greenMask: 0xffffffff >>> (32 - bits), blueMask: 0, alphaMask: 0 } },
    { version: 4 }).hr >>> 0;
    assert.equal(depth(24), 0x88760091, 'DDERR_INVALIDPIXELFORMAT');
    assert.equal(depth(16), DD_OK);
});

test('a mode set elsewhere is the object\'s mode too, and loses its video memory'
    + ' (test_coop_level_mode_set)', ()=>{
    const screen = { width: 64, height: 48 };
    const ddraw = createDirectDraw({ version: 7, screenWidth: 64, screenHeight: 48,
        screenMode: ()=>screen, registryMode: ()=>({ width: 32, height: 24 }) });
    ddraw.setCooperativeLevel(HWND, DDSCL_NORMAL);
    const created = ddraw.createSurface({ flags: DDSD_CAPS, caps: DDSCAPS_PRIMARYSURFACE });
    const primary = /** @type {NonNullable<typeof created.surface>} */ (created.surface);
    assert.equal(primary.isLost(), DD_OK);

    // Its own mode is the display's before the display is told.
    assert.equal(ddraw.setDisplayMode(40, 30, 32), DD_OK);
    assert.equal(ddraw.ownMode.width, 40);
    assert.equal(ddraw.modeSet, true);
    Object.assign(screen, { width: 40, height: 30 });
    assert.equal(ddraw.displayMode.width, 40);
    assert.equal(primary.isLost(), DDERR_SURFACELOST, 'its own change loses it too');
    assert.equal(ddraw.restoreDisplayMode(), DD_OK);
    assert.deepEqual([ddraw.ownMode.width, ddraw.modeSet], [32, false], 'the registry\'s');
    Object.assign(screen, { width: 32, height: 24 });
    assert.equal(primary.restore(), DDERR_WRONGMODE);

    // Another sets the display: this object's mode follows and its memory goes.
    const other = makeOffscreen(ddraw, { caps: DDSCAPS_OFFSCREENPLAIN | DDSCAPS_VIDEOMEMORY });
    assert.equal(other.isLost(), DD_OK);
    Object.assign(screen, { width: 64, height: 48 });
    assert.equal(other.isLost(), DDERR_SURFACELOST);
    assert.equal(ddraw.displayMode.width, 64);
    assert.equal(primary.restore(), DD_OK, 'the primary\'s own mode again');
});

test('the level\'s window losing the activation to another thread\'s window withholds the screen'
    + ' as the application\'s deactivation does (test_lost_device)', ()=>{
    const ddraw = createDirectDraw({ version: 7, screenWidth: 64, screenHeight: 48 });
    assert.equal(ddraw.setCooperativeLevel(HWND, DDSCL_EXCLUSIVE | DDSCL_FULLSCREEN), DD_OK);
    const vidmem = makeOffscreen(ddraw, { caps: DDSCAPS_OFFSCREENPLAIN | DDSCAPS_VIDEOMEMORY });
    const sysmem = makeOffscreen(ddraw, { caps: DDSCAPS_OFFSCREENPLAIN | DDSCAPS_SYSTEMMEMORY });

    ddraw.setWindowInactive(true);
    assert.deepEqual([vidmem.isLost(), sysmem.isLost()], [DDERR_SURFACELOST, DD_OK]);
    assert.equal(ddraw.testCooperativeLevel(), DDERR_NOEXCLUSIVEMODE);
    assert.equal(vidmem.restore(), DDERR_WRONGMODE, 'not while the window is in the background');
    ddraw.setWindowInactive(false);
    assert.equal(ddraw.testCooperativeLevel(), DD_OK);
    assert.equal(vidmem.restore(), DD_OK);

    // Giving the screen back with the mode put back takes the memory too,
    // unless the level stays full screen.
    assert.equal(ddraw.setCooperativeLevel(HWND, DDSCL_NORMAL | DDSCL_FULLSCREEN,
        { putsModeBack: true }), DD_OK);
    assert.equal(vidmem.isLost(), DD_OK);
    assert.equal(ddraw.setCooperativeLevel(HWND, DDSCL_EXCLUSIVE | DDSCL_FULLSCREEN), DD_OK);
    assert.equal(vidmem.restore(), DD_OK);
    assert.equal(ddraw.setCooperativeLevel(HWND, DDSCL_NORMAL), DD_OK);
    assert.equal(vidmem.isLost(), DD_OK, 'the first generation\'s way: kept');
    assert.equal(ddraw.setCooperativeLevel(HWND, DDSCL_EXCLUSIVE | DDSCL_FULLSCREEN), DD_OK);
    assert.equal(vidmem.restore(), DD_OK);
    assert.equal(ddraw.setCooperativeLevel(HWND, DDSCL_NORMAL, { putsModeBack: true }), DD_OK);
    assert.equal(vidmem.isLost(), DDERR_SURFACELOST);
});

test('SetCooperativeLevel\'s flags are weighed before anything changes'
    + ' (test_coop_level_create_device_window)', ()=>{
    const ddraw = createDirectDraw({ version: 7, screenWidth: 64, screenHeight: 48 });
    const both = DDSCL_EXCLUSIVE | DDSCL_FULLSCREEN;
    assert.equal(ddraw.planCooperativeLevel(0, 0), DDERR_INVALIDPARAMS);
    assert.equal(ddraw.planCooperativeLevel(0, DDSCL_CREATEDEVICEWINDOW | DDSCL_NORMAL),
        DDERR_INVALIDPARAMS);
    assert.equal(ddraw.planCooperativeLevel(HWND, DDSCL_EXCLUSIVE), DDERR_INVALIDPARAMS);
    assert.equal(ddraw.planCooperativeLevel(0, both), DDERR_INVALIDPARAMS);
    assert.equal(ddraw.planCooperativeLevel(HWND, DDSCL_SETFOCUSWINDOW | DDSCL_FULLSCREEN),
        DDERR_INVALIDPARAMS);
    assert.equal(ddraw.planCooperativeLevel(0, DDSCL_CREATEDEVICEWINDOW | both),
        DDERR_NOFOCUSWINDOW);
    assert.deepEqual(ddraw.planCooperativeLevel(HWND, DDSCL_NORMAL), { deviceWindow: false });
    assert.deepEqual(ddraw.planCooperativeLevel(HWND, both), { deviceWindow: false });
    assert.deepEqual(ddraw.planCooperativeLevel(0,
        DDSCL_SETFOCUSWINDOW | DDSCL_CREATEDEVICEWINDOW | both), { deviceWindow: true });

    assert.equal(ddraw.planCooperativeLevel(HWND, DDSCL_SETFOCUSWINDOW), DD_OK);
    assert.equal(ddraw.focusWindow, HWND);
    assert.deepEqual(ddraw.planCooperativeLevel(0, DDSCL_CREATEDEVICEWINDOW | both),
        { deviceWindow: true });
    ddraw.deviceWindowMade(0x20004);
    assert.equal(ddraw.setCooperativeLevel(0x20004, DDSCL_CREATEDEVICEWINDOW | both), DD_OK);
    assert.equal(ddraw.planCooperativeLevel(HWND, DDSCL_SETFOCUSWINDOW), DDERR_HWNDALREADYSET,
        'not while the screen is held through a window');
    assert.equal(ddraw.setCooperativeLevel(HWND, DDSCL_NORMAL), DD_OK);
    assert.deepEqual([ddraw.focusWindow, ddraw.deviceWindow], [0, 0], 'normal mode forgets both');
});

test('a palette is taken by a surface of indices alone, and keeps its ends unless asked', ()=>{
    // Wine's dsurface PaletteTest.
    const ddraw = withLevel();
    const red = new Array(256).fill(0xff);
    const palette = /** @type {any} */ (ddraw.createPalette(DDPCAPS_8BIT, red).palette);
    const [BLACK, WHITE] = [0, 0x00ffffff];
    const ends = ()=>[palette.entries[0], palette.entries[1], palette.entries[255]];
    assert.deepEqual(ends(), [BLACK, 0xff, WHITE]);
    assert.equal(palette.setEntries(0, red), DD_OK);
    assert.deepEqual(ends(), [BLACK, 0xff, WHITE]);
    const all = /** @type {any} */ (ddraw.createPalette(DDPCAPS_8BIT | DDPCAPS_ALLOW256, red)
        .palette);
    assert.deepEqual([all.entries[0], all.entries[255]], [0xff, 0xff]);

    const direct = makeOffscreen(ddraw);
    assert.equal(direct.setPalette(palette), DDERR_INVALIDPIXELFORMAT);
    assert.equal(direct.getPalette().hr, DDERR_NOPALETTEATTACHED);
    assert.equal(palette.refCount, 1);
    assert.equal(makeOffscreen(ddraw, { pixelFormat: INDEXED }).setPalette(palette), DD_OK);
});

test('a depth buffer asked for by its bits is one of 16, 24 or 32, and a format named wins', ()=>{
    // Wine's dsurface zbufferbitdepth_test.
    const ddraw = withLevel();
    const ask = (/** @type {number} */ bits, /** @type {any} */ pixelFormat)=>ddraw.createSurface({
        flags: SIZED | DDSD_ZBUFFERBITDEPTH | (pixelFormat ? DDSD_PIXELFORMAT : 0),
        caps: DDSCAPS_ZBUFFER, width: 16, height: 16, zBufferBitDepth: bits, pixelFormat,
    }, { version: 1 });
    assert.deepEqual([16, 24, 32, 15, 28, 40].map(bits=>ask(bits, undefined).hr),
        [DD_OK, DD_OK, DD_OK, ...new Array(3).fill(DDERR_INVALIDPIXELFORMAT)]);
    const sixteen = { size: 0x20, flags: DDPF_ZBUFFER, fourCC: 0, bitCount: 16, redMask: 0,
        greenMask: 0xffff, blueMask: 0, alphaMask: 0 };
    for (const bits of [24, 40])
    {
        assert.equal(ask(bits, sixteen).surface?.pixelFormat.bitCount, 16);
    }
});

test('a 64-bit IDirectDraw7 makes no texture, and names what else is wrong with one first', ()=>{
    // There is no Direct3D 7 in Windows' 64-bit ddraw.dll. The generations before make the
    // surface all the same (Wine's ddraw7 test_create_surface_pitch, test_resource_priority).
    const texture = { flags: DDSD_CAPS | DDSD_WIDTH | DDSD_HEIGHT, caps: DDSCAPS_TEXTURE,
        width: 32, height: 32 };
    /** @param {boolean} wide @param {1 | 2 | 4 | 7} version @param {any} request */
    const made = (wide, version, request)=>{
        const ddraw = createDirectDraw({ version, wide });
        ddraw.setCooperativeLevel(1, DDSCL_NORMAL);
        const { hr, surface } = ddraw.createSurface(request, { version });
        assert.equal(surface === null, hr !== DD_OK);
        surface?.release();
        return hr >>> 0;
    };
    const managed = { ...texture, caps2: DDSCAPS2_TEXTUREMANAGE };
    for (const request of [texture, managed])
    {
        assert.equal(made(true, 7, request), E_NOINTERFACE);
        assert.equal(made(false, 7, request), DD_OK);
        assert.equal(made(true, 4, request), DD_OK);
    }
    assert.equal(made(true, 7, { ...texture, caps: DDSCAPS_OFFSCREENPLAIN }), DD_OK);
    assert.equal(made(true, 7, { ...texture, width: 0 }), made(false, 7, { ...texture, width: 0 }));
    assert.notEqual(made(true, 7, { ...texture, width: 0 }), E_NOINTERFACE);
});
