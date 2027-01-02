/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createImageLists } from './imagelist.js';
import { createImageListIcons } from './imagelist-icon.js';
import { IID_IIMAGELIST2 } from './imagelist-com.js';
import { createGdiFunctions } from '../gdi32/functions.js';
import { createGdiDrawing } from '../../graphics/gdi/drawing.fixture.js';
import { surfaceForDdb, surfaceForDibSection } from '../../graphics/gdi/surface.js';
import * as structs from './structs.js';
import { guestOver } from '../common/guest.fixture.js';
import { argBytesOf } from '../../../system/signature.js';
import { testHold } from '../../cache/testing.fixture.js';

/**
 * Image lists over gdi32 and the drawing engine, wired as the win32 module
 * wires them. The expectations are those of Wine's comctl32 image list
 * tests, which run the same calls against Windows.
 */

const INFO = 0x100;
const POINTER = 0x80;
const PARAMS = 0x200;
const OUT = 0x300;
const BITS = 0x400;

const ILC_MASK = 0x0001;
const ILC_COLOR16 = 0x0010;
const ILC_COLOR32 = 0x0020;
const ILD_NORMAL = 0x0000;
const ILD_TRANSPARENT = 0x0001;
const ILD_MASK = 0x0010;
const ILD_IMAGE = 0x0020;
const ILD_ROP = 0x0040;
const ILD_PRESERVEALPHA = 0x1000;
const CLR_NONE = 0xffffffff;
const SRCCOPY = 0x00cc0020;
const SRCINVERT = 0x00660046;

/**
 * @param {{ user32?: (name: string) => ({ handler: (args: number[]) => number } | undefined),
 *     ownInstance?: () => number, vtables?: { publish: (object: any) => number } }} [wired]
 */
function machine(wired = {}){
    const bytes = new Uint8Array(0x100000);
    const view = new DataView(bytes.buffer);
    let next = 0x10000;
    let handle = 4;
    const gdi = createGdiFunctions({ hold: testHold,
        guest: guestOver(bytes),
        handles: { open: ()=>(handle += 4), close: ()=>undefined },
        surfaces: {
            /** @param {number} size */
            allocate(size){
                const address = next;
                next += (size + 0xff) & ~0xff;
                return address;
            },
            free: ()=>undefined,
        },
        graphics: {
            createDrawing: options=>createGdiDrawing(options),
            surfaceFor: (dc, bitmap)=>(bitmap.pixels ? surfaceForDdb(bitmap)
                : surfaceForDibSection(bitmap, bytes, 0)),
        },
    });
    const gdi32 = /** @type {Record<string, { handler: (args: number[]) => number }>} */ (
        /** @type {unknown} */ (gdi.table));
    // Guest memory a list describes its image in, from the top of the space.
    let scratch = 0x100000;
    const lists = createImageLists({
        guest: guestOver(bytes),
        allocate: size=>(scratch -= (size + 15) & ~15),
        release: ()=>undefined,
        gdi32: name=>gdi32[name],
        user32: wired.user32,
        ownInstance: wired.ownInstance,
        bitmapSize: bitmap=>gdi.bitmapSize(bitmap),
        vtables: wired.vtables,
    });
    const fns = /** @type {Record<string, { argBytes?: number, sig?: string,
        handler: (args: number[]) => number }>} */ (/** @type {unknown} */ (lists.functions));

    /**
     * A top-down 32-bit DIB section holding `pixels`, as Wine's
     * create_test_bitmap makes one.
     *
     * @param {number} width @param {number} height @param {number[]} pixels
     */
    const section = (width, height, pixels)=>{
        bytes.fill(0, INFO, INFO + 40);
        view.setUint32(INFO, 40, true);
        view.setInt32(INFO + 4, width, true);
        view.setInt32(INFO + 8, -height, true);
        view.setUint16(INFO + 12, 1, true);
        view.setUint16(INFO + 14, 32, true);
        const bitmap = gdi32.CreateDIBSection.handler([0, INFO, 0, POINTER, 0, 0]);
        const at = view.getUint32(POINTER, true);
        pixels.forEach((pixel, index)=>view.setUint32(at + index * 4, pixel >>> 0, true));
        return { bitmap, at };
    };
    /** A monochrome bitmap from its first row's bytes. @param {number} width @param {number[]} row */
    const mono = (width, row)=>{
        bytes.set(row, BITS);
        return gdi32.CreateBitmap.handler([width, 1, 1, 1, BITS]);
    };
    /** A DC over a new 32-bit section, which reads back its pixels. @param {number} width */
    const target = width=>{
        const made = section(width, 1, Array(width).fill(0));
        const dc = gdi32.CreateCompatibleDC.handler([0]);
        gdi32.SelectObject.handler([dc, made.bitmap]);
        return {
            dc,
            /** @param {number} value */
            fill: value=>{
                for (let index = 0; index < width; index++)
                {
                    view.setUint32(made.at + index * 4, value >>> 0, true);
                }
            },
            pixels: ()=>[...Array(width).keys()].map(index=>view.getUint32(made.at + index * 4,
                true)),
        };
    };
    return { bytes, view, gdi32, fns, section, mono, target, lists };
}

test('a list loaded out of a bitmap resource is cut into images cx wide', ()=>{
    // What a framework's toolbar loads its buttons with: the strip the
    // resource holds, masked by a colour, the bitmap let go of after.
    /** @type {number[]} */
    const loaded = [];
    /** @type {any} */
    let made = null;
    made = machine({
        user32: name=>(name === 'LoadImageA'
            ? { handler: ([, resource])=>{
                loaded.push(resource);
                return made.section(4, 2, Array(8).fill(0x00ff00ff)).bitmap;
            } }
            : undefined),
    });
    const { fns } = made;
    const list = fns.ImageList_LoadImageA.handler([0x400000, 0x71, 2, 10, 0xff00ff, 0, 0]);
    assert.notEqual(list, 0);
    assert.deepEqual(loaded, [0x71], 'the resource it named');
    assert.equal(fns.ImageList_GetImageCount.handler([list]), 2, 'a strip four wide in twos');
    const square = fns.ImageList_LoadImageA.handler([0x400000, 0x71, 0, 10, CLR_NONE, 0, 0]);
    assert.equal(fns.ImageList_GetImageCount.handler([square]), 2, 'a cx of 0 cuts squares');
    assert.equal(fns.ImageList_LoadImageA.handler([0x400000, 0x71, 16, 10, CLR_NONE, 1, 0]), 0,
        'an icon resource is not loaded');
});

test('comctl32\'s own standard strips load at their size, blank, without user32', ()=>{
    // Wine's rebar test makes a band's image list of resource 121, the
    // standard strip 24 pixels square.
    const { fns, view } = machine({ ownInstance: ()=>0x70000000,
        user32: ()=>({ handler: ()=>assert.fail('no module holds these here') }) });
    const list = fns.ImageList_LoadImageA.handler([0x70000000, 121, 24, 2, CLR_NONE, 0, 0]);
    assert.notEqual(list, 0);
    assert.equal(fns.ImageList_GetImageCount.handler([list]), 15);
    fns.ImageList_GetIconSize.handler([list, OUT, OUT + 4]);
    assert.deepEqual([view.getInt32(OUT, true), view.getInt32(OUT + 4, true)], [24, 24]);
    const small = fns.ImageList_LoadImageA.handler([0x70000000, 130, 16, 2, CLR_NONE, 0, 0]);
    assert.equal(fns.ImageList_GetImageCount.handler([small]), 5);
});

test('ImageList_DrawIndirect refuses no structure, no DC, no list and a missing image', ()=>{
    // Wine's test_DrawIndirect: three 48-pixel images, the structure checked
    // field by field, each image drawn and the one past them refused; the
    // bitmaps added stay the caller's to delete.
    const m = machine();
    const list = m.fns.ImageList_Create.handler([48, 48, ILC_COLOR16, 0, 3]);
    const bitmaps = [0, 1, 2].map(()=>m.gdi32.CreateBitmap.handler([48, 48, 1, 1, 0]));
    assert.equal(m.fns.ImageList_Add.handler([list, bitmaps[0], 0]), 0);
    assert.equal(m.fns.ImageList_Add.handler([list, bitmaps[1], 0]), 1);
    assert.equal(m.fns.ImageList_Add.handler([list, bitmaps[2], 0]), 2);
    const screen = m.target(64);
    /** @param {number[]} fields */
    const put = fields=>fields.forEach((value, index)=>m.view.setUint32(PARAMS + index * 4,
        value >>> 0, true));
    put(Array(17).fill(0));
    assert.equal(m.fns.ImageList_DrawIndirect.handler([PARAMS]), 0, 'zero data');
    put([56]);
    assert.equal(m.fns.ImageList_DrawIndirect.handler([PARAMS]), 0, 'zero hdc');
    put([56, 0, 0, screen.dc]);
    assert.equal(m.fns.ImageList_DrawIndirect.handler([PARAMS]), 0, 'zero himl');
    put([56, 0xdeadbeef, 0, screen.dc]);
    assert.equal(m.fns.ImageList_DrawIndirect.handler([PARAMS]), 0, 'bad himl');
    for (const index of [0, 1, 2])
    {
        put([56, list, index, screen.dc, 100, 100, 0, 0, 0, 0, 0xff000000, 0xff000000, SRCCOPY]);
        assert.equal(m.fns.ImageList_DrawIndirect.handler([PARAMS]), 1, `image ${index}`);
    }
    put([56, list, 3, screen.dc]);
    assert.equal(m.fns.ImageList_DrawIndirect.handler([PARAMS]), 0, 'past the end');
    assert.equal(argBytesOf(m.fns.ImageList_DrawIndirect), 4);

    assert.equal(m.fns.ImageList_Destroy.handler([list]), 1);
    assert.deepEqual(bitmaps.map(bitmap=>m.gdi32.DeleteObject.handler([bitmap])), [1, 1, 1],
        'the bitmaps are not the list\'s to delete');
});

test('a list with no mask draws its image whatever the style, and ILD_ROP by the operation',
    ()=>{
        // Wine's test_ImageList_DrawIndirect, the image with no alpha: onto a
        // pixel that was 0xFFFFFFFF, every style gives the image, a mask added
        // to a list made without ILC_MASK being ignored; ILD_IMAGE | ILD_ROP
        // draws by the raster operation, SRCINVERT flipping the destination.
        const m = machine();
        const list = m.fns.ImageList_Create.handler([2, 1, ILC_COLOR32, 0, 1]);
        const image = m.section(2, 1, [0x00abcdef, 0x00abcdef]);
        const index = m.fns.ImageList_Add.handler([list, image.bitmap, m.mono(2, [0, 0])]);
        assert.notEqual(index, -1);
        const dest = m.target(2);
        const draw = (/** @type {number} */ style, rop = 0)=>{
            dest.fill(0xffffffff);
            m.view.setUint32(PARAMS, 68, true);
            [list, index, dest.dc, 0, 0, 0, 0, 0, 0, CLR_NONE, CLR_NONE, style, rop]
                .forEach((value, at)=>m.view.setUint32(PARAMS + 4 + at * 4, value >>> 0, true));
            assert.equal(m.fns.ImageList_DrawIndirect.handler([PARAMS]), 1);
            return dest.pixels()[0];
        };
        for (const style of [ILD_NORMAL, ILD_TRANSPARENT, ILD_MASK, ILD_IMAGE, ILD_PRESERVEALPHA])
        {
            assert.equal(draw(style), 0x00abcdef, `style ${style}`);
        }
        assert.equal(draw(ILD_IMAGE | ILD_ROP, SRCCOPY), 0x00abcdef);
        assert.equal(draw(ILD_IMAGE | ILD_ROP, SRCINVERT), 0xff543210);
    });

test('a masked list keeps its images black under the mask and draws them through it', ()=>{
    // Wine's test_alpha, the rows without alpha: ImageList_Add with a mask of
    // alternate bits, and ImageList_AddMasked keyed on 0x654321, read back
    // through ImageList_GetImageInfo's bitmap and drawn with ILD_TRANSPARENT
    // onto a cleared DIB section -- a transparent pixel black in the list's
    // bitmap and left as it was by the drawing.
    const m = machine();
    const rows = [[0x654321, 0xabcdef], [0x654321, 0x654321], [0xabcdef, 0x654321],
        [0xabcdef, 0xabcdef]];
    const masked = m.fns.ImageList_Create.handler([2, 1, ILC_COLOR32 | ILC_MASK, 0, 15]);
    const keyed = m.fns.ImageList_Create.handler([2, 1, ILC_COLOR32 | ILC_MASK, 0, 15]);
    const mask = m.mono(2, [0xaa, 0]);
    rows.forEach((row, index)=>{
        const bitmap = m.section(2, 1, row).bitmap;
        assert.equal(m.fns.ImageList_Add.handler([masked, bitmap, mask]), index);
        assert.equal(m.fns.ImageList_AddMasked.handler([keyed, bitmap, 0x214365]), index);
        m.gdi32.DeleteObject.handler([bitmap]);
    });
    /** @param {number} list @param {number} index @returns {number[]} */
    const byBitmap = (list, index)=>{
        assert.equal(m.fns.ImageList_GetImageInfo.handler([list, index, OUT]), 1);
        assert.equal(m.fns.ImageList_GetIconSize.handler([list, OUT + 0x40, OUT + 0x44]), 1);
        const [cx, cy] = [m.view.getInt32(OUT + 0x40, true), m.view.getInt32(OUT + 0x44, true)];
        assert.deepEqual([cx, cy], [2, 1]);
        const [left, top, right, bottom] = [16, 20, 24, 28].map(at=>m.view.getInt32(OUT + at,
            true));
        assert.deepEqual([top, right - left, bottom], [0, 2, 1], 'rcImage');
        const strip = m.view.getUint32(OUT, true);
        const size = m.gdi32.GetBitmapBits.handler([strip, 0, 0]);
        assert.equal(m.gdi32.GetBitmapBits.handler([strip, size, BITS]), size);
        return [0, 1].map(x=>m.view.getUint32(BITS + (left + x) * 4, true));
    };
    const dest = m.target(2);
    /** @param {number} list @param {number} index @returns {number[]} */
    const byDraw = (list, index)=>{
        dest.fill(0);
        assert.equal(m.fns.ImageList_Draw.handler([list, index, dest.dc, 0, 0, ILD_TRANSPARENT]),
            1);
        return dest.pixels();
    };
    rows.forEach((row, index)=>{
        assert.deepEqual(byBitmap(masked, index), [0, row[1]], `Add ${index}, the bitmap`);
        assert.deepEqual(byDraw(masked, index), [0, row[1]], `Add ${index}, drawn`);
        const keyedRow = row.map(pixel=>(pixel === 0x654321 ? 0 : pixel));
        assert.deepEqual(byBitmap(keyed, index), keyedRow, `AddMasked ${index}, the bitmap`);
        assert.deepEqual(byDraw(keyed, index), keyedRow, `AddMasked ${index}, drawn`);
    });
});

test('ILD_NORMAL puts the background colour behind the image, and ILD_MASK draws the mask',
    ()=>{
        // The ImageList_Draw and ImageList_DrawEx documentation: with a
        // background colour -- the list's, or the one DrawEx names --
        // ILD_NORMAL fills the transparent pixels with it; CLR_NONE, the
        // default, draws them transparently, as ILD_TRANSPARENT always does;
        // ILD_MASK draws the mask, black where the image is and white where
        // it is not.
        const m = machine();
        const list = m.fns.ImageList_Create.handler([2, 1, ILC_COLOR32 | ILC_MASK, 0, 1]);
        const image = m.section(2, 1, [0x112233, 0x445566]);
        m.fns.ImageList_Add.handler([list, image.bitmap, m.mono(2, [0x80, 0])]);
        const dest = m.target(2);
        /** @param {() => number} draw */
        const drawn = draw=>{
            dest.fill(0x00777777);
            assert.equal(draw(), 1);
            return dest.pixels();
        };
        const draw = (/** @type {number} */ style)=>drawn(()=>m.fns.ImageList_Draw.handler([
            list, 0, dest.dc, 0, 0, style]));
        assert.deepEqual(draw(ILD_NORMAL), [0x777777, 0x445566], 'no background: transparent');
        assert.equal(m.fns.ImageList_GetBkColor.handler([list]) >>> 0, CLR_NONE);
        assert.equal(m.fns.ImageList_SetBkColor.handler([list, 0x0000ff]) >>> 0, CLR_NONE);
        assert.equal(m.fns.ImageList_GetBkColor.handler([list]), 0x0000ff);
        assert.deepEqual(draw(ILD_NORMAL), [0xff0000, 0x445566], 'the list\'s red behind it');
        assert.deepEqual(draw(ILD_TRANSPARENT), [0x777777, 0x445566]);
        assert.deepEqual(draw(ILD_MASK), [0xffffff, 0x000000]);
        assert.deepEqual(draw(ILD_IMAGE), [0x000000, 0x445566], 'black under the mask');
        const ex = (/** @type {number} */ background)=>drawn(()=>m.fns.ImageList_DrawEx.handler([
            list, 0, dest.dc, 0, 0, 0, 0, background, CLR_NONE, ILD_NORMAL]));
        assert.deepEqual(ex(CLR_NONE), [0x777777, 0x445566]);
        assert.deepEqual(ex(0x00ff00), [0x00ff00, 0x445566]);
        assert.deepEqual(ex(0xff000000), [0xff0000, 0x445566], 'CLR_DEFAULT: the list\'s');
        assert.deepEqual(drawn(()=>m.fns.ImageList_DrawEx.handler([list, 0, dest.dc, 1, 0, 1, 0,
            CLR_NONE, CLR_NONE, ILD_IMAGE])), [0x777777, 0x000000], 'its first column only');
        assert.equal(argBytesOf(m.fns.ImageList_DrawEx), 40);
    });

test('an icon is appended at -1 or put in place, and counted', ()=>{
    const { fns } = machine();
    const list = fns.ImageList_Create.handler([4, 4, ILC_COLOR32, 1, 1]);
    assert.equal(argBytesOf(fns.ImageList_ReplaceIcon), 12);
    assert.equal(fns.ImageList_ReplaceIcon.handler([list, -1, 0x1234]), 0, 'appended first');
    assert.equal(fns.ImageList_ReplaceIcon.handler([list, -1, 0x1234]), 1);
    assert.equal(fns.ImageList_GetImageCount.handler([list]), 2);
    assert.equal(fns.ImageList_ReplaceIcon.handler([list, 0, 0x1234]), 0, 'replaced in place');
    assert.equal(fns.ImageList_GetImageCount.handler([list]), 2);
    assert.equal(fns.ImageList_ReplaceIcon.handler([list, 5, 0x1234]), -1, 'past the end');
    assert.equal(fns.ImageList_ReplaceIcon.handler([list, -1, 0]), -1, 'no icon');
});

test('removing an image moves the later ones down, and -1 removes them all', ()=>{
    const m = machine();
    const list = m.fns.ImageList_Create.handler([1, 1, ILC_COLOR32, 0, 1]);
    const strip = m.section(3, 1, [0x010101, 0x020202, 0x030303]);
    assert.equal(m.fns.ImageList_Add.handler([list, strip.bitmap, 0]), 0);
    assert.equal(m.fns.ImageList_GetImageCount.handler([list]), 3);
    assert.equal(m.fns.ImageList_Remove.handler([list, 0]), 1);
    const dest = m.target(1);
    const drawn = (/** @type {number} */ index)=>{
        m.fns.ImageList_Draw.handler([list, index, dest.dc, 0, 0, ILD_NORMAL]);
        return dest.pixels()[0];
    };
    assert.deepEqual([drawn(0), drawn(1)], [0x020202, 0x030303]);
    assert.equal(m.fns.ImageList_Remove.handler([list, 2]), 0, 'past the end');
    assert.equal(m.fns.ImageList_Remove.handler([list, -1]), 1);
    assert.equal(m.fns.ImageList_GetImageCount.handler([list]), 0);
    assert.equal(m.fns.ImageList_Draw.handler([list, 0, dest.dc, 0, 0, ILD_NORMAL]), 0);
});

test('ImageList_SetIconSize empties the list and takes images of the new size', ()=>{
    // test_ImageList_DrawIndirect: a list of 32-bit images resized to 4x4
    // takes a 4x4 bitmap as its first image.
    const m = machine();
    const list = m.fns.ImageList_Create.handler([2, 1, ILC_COLOR32 | ILC_MASK, 1, 1]);
    m.fns.ImageList_Add.handler([list, m.section(4, 1, [1, 2, 3, 4]).bitmap, 0]);
    assert.equal(m.fns.ImageList_GetImageCount.handler([list]), 2);
    assert.equal(argBytesOf(m.fns.ImageList_SetIconSize), 12);

    assert.equal(m.fns.ImageList_SetIconSize.handler([list, 4, 1]), 1);
    assert.equal(m.fns.ImageList_GetImageCount.handler([list]), 0, 'every image went');
    assert.equal(m.fns.ImageList_GetIconSize.handler([list, OUT, OUT + 4]), 1);
    assert.deepEqual([m.view.getInt32(OUT, true), m.view.getInt32(OUT + 4, true)], [4, 1]);
    const wide = [0x010203, 0x040506, 0x070809, 0x0a0b0c];
    assert.equal(m.fns.ImageList_Add.handler([list, m.section(4, 1, wide).bitmap, 0]), 0,
        'one image four wide');
    assert.equal(m.fns.ImageList_GetImageCount.handler([list]), 1);
    const dest = m.target(4);
    assert.equal(m.fns.ImageList_Draw.handler([list, 0, dest.dc, 0, 0, ILD_NORMAL]), 1);
    assert.deepEqual(dest.pixels(), wide);

    assert.equal(m.fns.ImageList_SetIconSize.handler([list, 0, 4]), 0, 'no width');
    assert.equal(m.fns.ImageList_SetIconSize.handler([list, 4, -1]), 0, 'a negative height');
    assert.equal(m.fns.ImageList_GetImageCount.handler([list]), 1, 'and nothing changed');
    assert.equal(m.fns.ImageList_SetIconSize.handler([0xdeadbeef, 4, 4]), 0, 'no list');
});

test('ImageList_SetImageCount grows and cuts the list, keeping the images it keeps', ()=>{
    // test_imagecount: 84x84 at 16 bits, grown to three and cut to one and
    // to none; the first image survives both ways.
    const m = machine();
    const big = m.fns.ImageList_Create.handler([84, 84, ILC_COLOR16, 0, 3]);
    assert.equal(argBytesOf(m.fns.ImageList_SetImageCount), 8);
    for (const count of [3, 1, 0])
    {
        assert.equal(m.fns.ImageList_SetImageCount.handler([big, count]), 1);
        assert.equal(m.fns.ImageList_GetImageCount.handler([big]), count);
    }
    assert.equal(m.fns.ImageList_SetImageCount.handler([0xdeadbeef, 3]), 0, 'no list');

    const list = m.fns.ImageList_Create.handler([1, 1, ILC_COLOR32, 0, 1]);
    m.fns.ImageList_Add.handler([list, m.section(2, 1, [0x111111, 0x222222]).bitmap, 0]);
    const dest = m.target(1);
    const drawn = (/** @type {number} */ index)=>{
        dest.fill(0x777777);
        return m.fns.ImageList_Draw.handler([list, index, dest.dc, 0, 0, ILD_NORMAL]) === 1
            ? dest.pixels()[0] : null;
    };
    assert.equal(m.fns.ImageList_SetImageCount.handler([list, 5]), 1);
    assert.deepEqual([0, 1, 4, 5].map(drawn), [0x111111, 0x222222, 0, null],
        'the images kept, the new places blank, none past them');
    assert.equal(m.fns.ImageList_SetImageCount.handler([list, 1]), 1);
    assert.deepEqual([0, 1].map(drawn), [0x111111, null]);
    // test_DrawIndirect: a place SetImageCount made is replaced like any other.
    assert.equal(m.fns.ImageList_SetImageCount.handler([list, 2]), 1);
    assert.equal(m.fns.ImageList_Replace.handler([list, 1, m.section(1, 1, [0x333333]).bitmap,
        0]), 1);
    assert.equal(drawn(1), 0x333333);
});

test('the places ImageList_SetImageCount makes in a masked list show nothing', ()=>{
    // 7-Zip's toolbar shows one of comctl32's own pictures, which are not here: a black square.
    const m = machine();
    const list = maskedList(m, [[[0x111111, 0x222222], [false, true]]]);
    assert.equal(m.fns.ImageList_SetImageCount.handler([list, 3]), 1);
    const dest = m.target(2);
    const drawn = (/** @type {number} */ index)=>{
        dest.fill(0x777777);
        assert.equal(m.fns.ImageList_Draw.handler([list, index, dest.dc, 0, 0, ILD_NORMAL]), 1);
        return dest.pixels().slice(0, 2);
    };
    assert.deepEqual([0, 1, 2].map(drawn), [[0x111111, 0x777777], [0x777777, 0x777777],
        [0x777777, 0x777777]]);
});

/**
 * A masked list of 2x1 images, each given as its two pixels and which of
 * them are transparent.
 *
 * @param {ReturnType<typeof machine>} m @param {[number[], boolean[]][]} images
 */
function maskedList(m, images){
    const list = m.fns.ImageList_Create.handler([images[0][0].length, 1,
        ILC_COLOR32 | ILC_MASK, 4, 4]);
    for (const [pixels, clear] of images)
    {
        const bits = clear.reduce((byte, on, at)=>byte | (on ? 0x80 >>> at : 0), 0);
        assert.notEqual(m.fns.ImageList_Add.handler([list, m.section(pixels.length, 1,
            pixels).bitmap, m.mono(pixels.length, [bits, 0])]), -1);
    }
    return list;
}

test('ImageList_Merge lays the second image over the first, offset, in a list of its own', ()=>{
    const m = machine();
    const first = maskedList(m, [[[0x111111, 0x222222], [true, false]]]);
    const second = maskedList(m, [[[0x333333, 0x444444], [false, true]]]);
    const merged = m.fns.ImageList_Merge.handler([first, 0, second, 0, 1, 0]);
    assert.notEqual(merged, 0);
    assert.equal(m.fns.ImageList_GetImageCount.handler([merged]), 1);
    assert.equal(m.fns.ImageList_GetIconSize.handler([merged, OUT, OUT + 4]), 1);
    assert.deepEqual([m.view.getInt32(OUT, true), m.view.getInt32(OUT + 4, true)], [3, 1],
        'as wide as both');
    const screen = m.target(3);
    screen.fill(0x777777);
    assert.equal(m.fns.ImageList_Draw.handler([merged, 0, screen.dc, 0, 0, ILD_TRANSPARENT]), 1);
    assert.deepEqual(screen.pixels().map(pixel=>pixel & 0xffffff), [0x777777, 0x333333, 0x777777],
        'transparent where both are, the second over the first');

    const behind = m.fns.ImageList_Merge.handler([first, 0, second, 0, -1, 0]);
    screen.fill(0x777777);
    m.fns.ImageList_Draw.handler([behind, 0, screen.dc, 0, 0, ILD_TRANSPARENT]);
    assert.deepEqual(screen.pixels().map(pixel=>pixel & 0xffffff), [0x333333, 0x777777, 0x222222],
        'a negative offset moves the first image instead');

    // Wine's test_merge: an image a list does not have is left out, not refused.
    const empty = m.fns.ImageList_Create.handler([2, 1, ILC_COLOR32, 0, 3]);
    assert.notEqual(m.fns.ImageList_Merge.handler([empty, -1, second, 0, 0, 0]), 0);
    assert.notEqual(m.fns.ImageList_Merge.handler([empty, 0, empty, -1, 0, 0]), 0);
    assert.equal(m.fns.ImageList_Merge.handler([0xdeadbeef, 0, second, 0, 0, 0]), 0);
    assert.equal(argBytesOf(m.fns.ImageList_Merge), 24);
});

test('ImageList_SetDragCursorImage merges the cursor into the drag, its hot spot kept', ()=>{
    // Wine's test_hotspot.
    const m = machine();
    const [x1, y1, x2, y2] = [47, 31, 11, 17];
    const dragged = m.fns.ImageList_Create.handler([x1, y1, ILC_COLOR32 | ILC_MASK, 1, 1]);
    const cursor = m.fns.ImageList_Create.handler([x2, y2, ILC_COLOR32 | ILC_MASK, 1, 1]);
    m.fns.ImageList_SetImageCount.handler([dragged, 1]);
    m.fns.ImageList_SetImageCount.handler([cursor, 1]);
    const spots = [[10, 7], [x1, y1], [-9, -8], [-7, 35]];
    assert.equal(m.fns.ImageList_SetDragCursorImage.handler([cursor, 0, 0, 0]), 0, 'no drag');
    for (const [dx1, dy1] of spots)
    {
        for (const [dx2, dy2] of spots)
        {
            assert.equal(m.fns.ImageList_BeginDrag.handler([dragged, 0, dx1, dy1]), 1);
            assert.equal(m.fns.ImageList_SetDragCursorImage.handler([cursor, 0, dx2, dy2]), 1);
            const image = m.fns.ImageList_GetDragImage.handler([0, OUT]);
            assert.deepEqual([m.view.getInt32(OUT, true), m.view.getInt32(OUT + 4, true)],
                [dx1, dy1], 'the hot spot is where it was');
            m.fns.ImageList_GetIconSize.handler([image, OUT, OUT + 4]);
            assert.deepEqual([m.view.getInt32(OUT, true), m.view.getInt32(OUT + 4, true)],
                [Math.max(x1, x2 + dx2, x1 - dx2), Math.max(y1, y2 + dy2, y1 - dy2)]);
            m.fns.ImageList_EndDrag.handler([]);
            assert.equal(m.fns.ImageList_GetImageCount.handler([image]), 0,
                'the merged list goes with the drag');
        }
    }
    assert.equal(argBytesOf(m.fns.ImageList_SetDragCursorImage), 16);
});

test('an overlay image is drawn over the image a style names it for', ()=>{
    const m = machine();
    const list = maskedList(m, [[[0x111111, 0x111111], [false, false]],
        [[0x222222, 0x333333], [false, true]]]);
    assert.equal(m.fns.ImageList_SetOverlayImage.handler([list, 1, 1]), 1);
    const screen = m.target(2);
    const INDEXTOOVERLAYMASK_1 = 0x100;
    m.fns.ImageList_Draw.handler([list, 0, screen.dc, 0, 0, ILD_NORMAL | INDEXTOOVERLAYMASK_1]);
    assert.deepEqual(screen.pixels().map(pixel=>pixel & 0xffffff), [0x222222, 0x111111],
        'the overlay through its own mask');
    m.fns.ImageList_Draw.handler([list, 0, screen.dc, 0, 0, ILD_NORMAL | 0x200]);
    assert.deepEqual(screen.pixels().map(pixel=>pixel & 0xffffff), [0x111111, 0x111111],
        'an overlay not set draws nothing');
    assert.equal(m.fns.ImageList_SetOverlayImage.handler([list, -1, 1]), 1, 'cleared');
    m.fns.ImageList_Draw.handler([list, 0, screen.dc, 0, 0, INDEXTOOVERLAYMASK_1]);
    assert.deepEqual(screen.pixels().map(pixel=>pixel & 0xffffff), [0x111111, 0x111111]);
    assert.equal(m.fns.ImageList_SetOverlayImage.handler([list, 0, 15]), 1, 'up to fifteen');
    for (const [image, overlay] of [[0, 0], [0, 16], [2, 1], [-2, 1]])
    {
        assert.equal(m.fns.ImageList_SetOverlayImage.handler([list, image, overlay]), 0,
            `${image} as ${overlay}`);
    }
    assert.equal(m.fns.ImageList_SetOverlayImage.handler([0xdeadbeef, 0, 1]), 0);
    assert.equal(argBytesOf(m.fns.ImageList_SetOverlayImage), 12);
});

test('ImageList_ReplaceIcon draws an icon\'s colours through its mask, a monochrome one\'s halves, '
    + 'and one of another size to the list\'s', ()=>{
    /** @type {any} */
    const m = machine({ user32: name=>(name === 'GetIconInfo' ? { handler: ([icon, info])=>{
        const picture = icons.get(icon);
        if (!picture)
        {
            return 0;
        }
        // ICONINFO at 32 bits: fIcon, the hot spot, hbmMask at 12, hbmColor at 16.
        m.view.setUint32(info + 12, picture.mask(), true);
        m.view.setUint32(info + 16, picture.color(), true);
        return 1;
    } } : undefined) });
    /** @param {number} width @param {number[]} rows  one byte each, the rest of its word clear */
    const mask = (width, rows)=>{
        m.bytes.set(rows.flatMap(row=>[row, 0]), BITS);
        return m.gdi32.CreateBitmap.handler([width, rows.length, 1, 1, BITS]);
    };
    const icons = new Map([
        [0x10, { color: ()=>m.section(2, 1, [0x112233, 0]).bitmap, mask: ()=>mask(2, [0x40]) }],
        // The AND rows, then the XOR rows: black, white.
        [0x20, { color: ()=>0, mask: ()=>mask(2, [0x00, 0x40]) }],
        [0x30, { color: ()=>m.section(4, 2, [1, 1, 0, 0, 1, 1, 0, 0].map(on=>on * 0x445566)).bitmap,
            mask: ()=>mask(4, [0x30, 0x30]) }],
    ]);
    const list = m.fns.ImageList_Create.handler([2, 1, ILC_COLOR32 | ILC_MASK, 1, 1]);
    const screen = m.target(2);
    /** @param {number} index */
    const drawn = index=>{
        screen.fill(0x777777);
        m.fns.ImageList_Draw.handler([list, index, screen.dc, 0, 0, ILD_TRANSPARENT]);
        return screen.pixels().map((/** @type {number} */ pixel)=>pixel & 0xffffff);
    };
    assert.equal(m.fns.ImageList_ReplaceIcon.handler([list, -1, 0x10]), 0);
    assert.deepEqual(drawn(0), [0x112233, 0x777777], 'colour, transparent');
    assert.equal(m.fns.ImageList_ReplaceIcon.handler([list, -1, 0x20]), 1);
    assert.deepEqual(drawn(1), [0x000000, 0xffffff], 'monochrome');
    assert.equal(m.fns.ImageList_ReplaceIcon.handler([list, 0, 0x30]), 0, 'in place');
    assert.deepEqual(drawn(0), [0x445566, 0x777777], 'four by two into two by one');
    assert.equal(m.fns.ImageList_ReplaceIcon.handler([list, -1, 0x99]), -1, 'no icon');
    assert.equal(m.fns.ImageList_GetImageCount.handler([list]), 2);
});

test('ImageList_Duplicate is a list of its own with the same images', ()=>{
    const m = machine();
    const list = maskedList(m, [[[0x111111, 0x222222], [false, true]],
        [[0x333333, 0x444444], [false, false]]]);
    m.fns.ImageList_SetBkColor.handler([list, 0x123456]);
    const copy = m.fns.ImageList_Duplicate.handler([list]);
    assert.notEqual(copy, 0);
    assert.notEqual(copy, list);
    assert.equal(m.fns.ImageList_GetImageCount.handler([copy]), 2);
    assert.equal(m.fns.ImageList_GetBkColor.handler([copy]), 0x123456);
    m.fns.ImageList_Destroy.handler([list]);
    const screen = m.target(2);
    screen.fill(0x777777);
    assert.equal(m.fns.ImageList_Draw.handler([copy, 0, screen.dc, 0, 0, ILD_TRANSPARENT]), 1);
    assert.deepEqual(screen.pixels().map(pixel=>pixel & 0xffffff), [0x111111, 0x777777]);
    m.fns.ImageList_Draw.handler([copy, 1, screen.dc, 0, 0, ILD_TRANSPARENT]);
    assert.deepEqual(screen.pixels().map(pixel=>pixel & 0xffffff), [0x333333, 0x444444]);
    assert.equal(m.fns.ImageList_Duplicate.handler([0xdeadbeef]), 0);
    assert.equal(argBytesOf(m.fns.ImageList_Duplicate), 4);
});

test('ImageList_Copy moves or swaps images within one list, and refuses between two', ()=>{
    const m = machine();
    const list = maskedList(m, [[[0x111111, 0x222222], [false, true]],
        [[0x333333, 0x444444], [false, false]]]);
    const other = maskedList(m, [[[0x555555, 0x666666], [false, false]]]);
    assert.equal(m.fns.ImageList_Copy.handler([other, 0, list, 1, 0]), 0, 'between two lists');
    assert.equal(m.fns.ImageList_Copy.handler([list, 0, list, 2, 0]), 0, 'past the end');
    const screen = m.target(2);
    const drawn = (/** @type {number} */ index)=>{
        screen.fill(0x777777);
        m.fns.ImageList_Draw.handler([list, index, screen.dc, 0, 0, ILD_TRANSPARENT]);
        return screen.pixels().map(pixel=>pixel & 0xffffff);
    };
    assert.equal(m.fns.ImageList_Copy.handler([list, 0, list, 1, 1]), 1, 'ILCF_SWAP');
    assert.deepEqual(drawn(0), [0x333333, 0x444444]);
    assert.deepEqual(drawn(1), [0x111111, 0x777777], 'the mask went with it');
    assert.equal(m.fns.ImageList_Copy.handler([list, 0, list, 1, 0]), 1, 'ILCF_MOVE');
    assert.deepEqual(drawn(0), [0x111111, 0x777777]);
    assert.equal(m.fns.ImageList_GetFlags.handler([list]) & ILC_MASK, ILC_MASK);
    assert.equal(argBytesOf(m.fns.ImageList_Copy), 20);
});

/**
 * A list's image's bits a pixel and colour table, 0xRRGGBB, as Wine's
 * test_color_table reads them: through GetImageInfo's bitmap.
 *
 * @param {ReturnType<typeof machine>} m @param {number} list
 */
function imageOf(m, list){
    if (m.fns.ImageList_GetImageCount.handler([list]) === 0)
    {
        // GetImageInfo answers for an image there: a 32-bit one, no colours of its own.
        m.fns.ImageList_Add.handler([list, m.section(16, 16, Array(256).fill(0)).bitmap, 0]);
    }
    assert.equal(m.fns.ImageList_GetImageInfo.handler([list, 0, OUT]), 1);
    const bitmap = m.view.getUint32(OUT, true);
    const dc = m.gdi32.CreateCompatibleDC.handler([0]);
    m.gdi32.SelectObject.handler([dc, bitmap]);
    const count = m.gdi32.GetDIBColorTable.handler([dc, 0, 256, BITS]);
    m.gdi32.DeleteDC.handler([dc]);
    m.gdi32.GetObjectA.handler([bitmap, 24, PARAMS]);
    return { bits: m.view.getUint16(PARAMS + 18, true), colors: Array.from({ length: count },
        (_, index)=>m.view.getUint32(BITS + index * 4, true) & 0xffffff) };
}

test('a list of four or eight bits a pixel keeps its image at that depth, with the VGA or the '
    + 'system\'s table', ()=>{
    // test_color_table: the defaults Windows gives each depth.
    const m = machine();
    const four = imageOf(m, m.fns.ImageList_Create.handler([16, 16, 0x0004, 1, 1]));
    assert.equal(four.bits, 4);
    assert.deepEqual(four.colors.slice(0, 9),
        [0x000000, 0x800000, 0x008000, 0x808000, 0x000080, 0x800080, 0x008080, 0xc0c0c0, 0x808080]);
    const eight = imageOf(m, m.fns.ImageList_Create.handler([16, 16, 0x0008, 1, 1]));
    assert.equal(eight.bits, 8);
    assert.equal(eight.colors.length, 256);
    assert.equal(eight.colors[9], 0x000033, 'the cube starts at 000033');
    assert.equal(imageOf(m, m.fns.ImageList_Create.handler([16, 16, 0x0018, 1, 1])).bits, 24);
});

test('ImageList_SetColorTable sets the entries a palette of the list\'s depth has, in its '
    + 'image', ()=>{
    const m = machine();
    const four = m.fns.ImageList_Create.handler([1, 1, 0x0004, 1, 1]);
    const deep = m.fns.ImageList_Create.handler([1, 1, ILC_COLOR32, 1, 1]);
    // cc0000 and 0000cc, as RGBQUADs.
    m.view.setUint32(PARAMS + 0x40, 0x00cc0000, true);
    m.view.setUint32(PARAMS + 0x44, 0x000000cc, true);
    assert.equal(m.fns['#390'].handler([four, 0, 2, PARAMS + 0x40]), 2);
    assert.deepEqual(imageOf(m, four).colors.slice(0, 3), [0xcc0000, 0x0000cc, 0x008000]);
    assert.equal(m.fns['#390'].handler([four, 14, 8, PARAMS + 0x40]), 2, 'no further than sixteen');
    assert.equal(m.fns['#390'].handler([deep, 0, 2, PARAMS + 0x40]), 0, 'no palette at 32 bits');
    assert.equal(m.fns.ImageList_GetFlags.handler([four]), 0x0004);
});

test('the first bitmap a list of a palette is given brings its colour table', ()=>{
    // test_color_table's "add 4": a four-bit DIB's colours become the list's.
    const m = machine();
    const list = m.fns.ImageList_Create.handler([1, 1, 0x0004, 1, 1]);
    m.bytes.fill(0, INFO, INFO + 40 + 64);
    m.view.setUint32(INFO, 40, true);
    m.view.setInt32(INFO + 4, 1, true);
    m.view.setInt32(INFO + 8, 1, true);
    m.view.setUint16(INFO + 12, 1, true);
    m.view.setUint16(INFO + 14, 4, true);
    [0xff00ff, 0xffff00, 0x00ffff].forEach((rgb, index)=>m.view.setUint32(INFO + 40 + index * 4,
        rgb, true));
    const bitmap = m.gdi32.CreateDIBSection.handler([0, INFO, 0, POINTER, 0, 0]);
    assert.equal(m.fns.ImageList_Add.handler([list, bitmap, 0]), 0);
    assert.deepEqual(imageOf(m, list).colors.slice(0, 3), [0xff00ff, 0xffff00, 0x00ffff]);
});

test('IImageList::GetItemFlags says which images of a 32-bit list came with alpha', ()=>{
    // Wine's test_alpha and test_IImageList_GetItemFlags.
    /** @type {Map<number, any>} */
    const published = new Map();
    let next = 0x9000;
    const m = machine({ vtables: { publish: object=>{
        published.set(next, object);
        return (next += 0x10) - 0x10;
    } } });
    const list = m.fns.ImageList_Create.handler([2, 1, ILC_COLOR32 | 0x0001, 0, 4]);
    const flags = (/** @type {number} */ index, /** @type {number} */ out = OUT)=>published
        .get(list).interfaceFor(IID_IIMAGELIST2).methods
        .find((/** @type {any} */ x)=>x.name === 'GetItemFlags')
        .invoke(published.get(list), [index, out]);
    m.fns.ImageList_Add.handler([list, m.section(2, 1, [0x00654321, 0x00abcdef]).bitmap, 0]);
    m.fns.ImageList_Add.handler([list, m.section(2, 1, [0x00654321, 0x89abcdef]).bitmap, 0]);
    assert.equal(flags(0), 0);
    assert.equal(m.view.getUint32(OUT, true), 0, 'no alpha');
    assert.equal(flags(1), 0);
    assert.equal(m.view.getUint32(OUT, true), 1, 'ILIF_ALPHA');
    assert.equal(flags(2) | 0, 0x80070057 | 0, 'no such image: E_INVALIDARG');
    assert.equal(flags(0, 0) | 0, 0x80070057 | 0, 'nowhere to answer');
    m.fns.ImageList_Remove.handler([list, 0]);
    flags(0);
    assert.equal(m.view.getUint32(OUT, true), 1, 'the flag moves down with its image');
});

test('a list\'s colour table is set once: later bitmaps, an emptied list\'s included, leave it',
    ()=>{
        // test_color_table's "remove all, add 4" and "SetColorTable".
        const m = machine();
        /** A four-bit DIB whose first three colours are these. @param {number[]} colors */
        const dib = colors=>{
            m.bytes.fill(0, INFO, INFO + 40 + 64);
            m.view.setUint32(INFO, 40, true);
            m.view.setInt32(INFO + 4, 1, true);
            m.view.setInt32(INFO + 8, 1, true);
            m.view.setUint16(INFO + 12, 1, true);
            m.view.setUint16(INFO + 14, 4, true);
            colors.forEach((rgb, index)=>m.view.setUint32(INFO + 40 + index * 4, rgb, true));
            return m.gdi32.CreateDIBSection.handler([0, INFO, 0, POINTER, 0, 0]);
        };
        const list = m.fns.ImageList_Create.handler([1, 1, 0x0004, 1, 1]);
        m.fns.ImageList_Add.handler([list, dib([0xff0000, 0x00ff00, 0x0000ff]), 0]);
        m.fns.ImageList_Remove.handler([list, -1]);
        m.fns.ImageList_Add.handler([list, dib([0xff00ff, 0xffff00, 0x00ffff]), 0]);
        assert.deepEqual(imageOf(m, list).colors.slice(0, 3), [0xff0000, 0x00ff00, 0x0000ff],
            'the first table stays');

        const set = m.fns.ImageList_Create.handler([1, 1, 0x0004, 1, 1]);
        m.view.setUint32(PARAMS + 0x40, 0x00cc0000, true);
        m.view.setUint32(PARAMS + 0x44, 0x000000cc, true);
        assert.equal(m.fns['#390'].handler([set, 0, 2, PARAMS + 0x40]), 2, 'before any image');
        m.fns.ImageList_Add.handler([set, dib([0xff00ff, 0xffff00, 0x00ffff]), 0]);
        assert.deepEqual(imageOf(m, set).colors.slice(0, 4),
            [0xcc0000, 0x0000cc, 0x008000, 0x808000], 'the set entries, the defaults after');
    });

test('ImageList_LoadImageW loads through user32\'s wide LoadImage', ()=>{
    /** @type {string[]} */
    const asked = [];
    /** @type {any} */
    let made = null;
    made = machine({
        user32: name=>{
            asked.push(name);
            return name === 'LoadImageW'
                ? { handler: ()=>made.section(4, 2, Array(8).fill(0x00ff00ff)).bitmap }
                : undefined;
        },
    });
    const list = made.fns.ImageList_LoadImageW.handler([0x400000, 0x71, 2, 10, 0xff00ff, 0, 0]);
    assert.notEqual(list, 0);
    assert.deepEqual(asked, ['LoadImageW']);
    assert.equal(made.fns.ImageList_GetImageCount.handler([list]), 2);
    assert.equal(argBytesOf(made.fns.ImageList_LoadImageW), 28);
});

test('ImageList_GetIcon makes an icon of the image and its mask through CreateIcon', ()=>{
    const m = machine();
    const list = maskedList(m, [[[0x112233, 0x445566], [true, false]]]);
    /** @type {{ args: number[], and: number[], xor: number[] }[]} */
    const icons = [];
    let next = 0x30000;
    /** @type {number[]} */
    const released = [];
    const icon = createImageListIcons({
        guest: guestOver(m.bytes),
        allocate: bytes=>{
            const at = next;
            next += (bytes + 15) & ~15;
            return at;
        },
        release: address=>released.push(address),
        user32: name=>(name === 'CreateIcon' ? { handler: args=>{
            icons.push({ args, and: [...m.bytes.slice(args[5], args[5] + 2)],
                xor: [...m.bytes.slice(args[6], args[6] + 8)] });
            return 0x7777;
        } } : undefined),
    }, m.lists).ImageList_GetIcon;
    assert.equal(icon.handler([list, 0, 0]), 0x7777);
    const [made] = icons;
    assert.deepEqual(made.args.slice(1, 5), [2, 1, 1, 32]);
    assert.equal(made.and[0] & 0xc0, 0x80, 'transparent, then opaque');
    assert.deepEqual(made.xor.slice(0, 3), [0, 0, 0], 'black where it is transparent');
    assert.deepEqual(made.xor.slice(4, 7), [0x66, 0x55, 0x44]);
    assert.equal(released.length, 1,
        'one block, the planes drawn in it made the icon where they lie, given back');
    assert.equal(icon.handler([list, 1, 0]), 0, 'no such image');
    assert.equal(icon.handler([0xdeadbeef, 0, 0]), 0);
    assert.equal(argBytesOf(icon), 12);
});

test('IMAGELISTDRAWPARAMS and IMAGEINFO are as commctrl.h has them at either width', ()=>{
    for (const [width, version3, size, info] of /** @type {[4 | 8, number, number, number][]} */ ([
        [4, 56, 68, 32], [8, 72, 88, 40]]))
    {
        const drawn = structs.IMAGELISTDRAWPARAMS.at(width);
        assert.deepEqual([drawn.fState, drawn.SIZE, structs.IMAGEINFO.sizeOf(width)],
            [version3, size, info]);
    }
});
