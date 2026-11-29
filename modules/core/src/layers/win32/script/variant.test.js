/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { createFakeGuest } from './guest.fixture.js';
import { testAtWidths } from '../common/guest.fixture.js';
import { createVariantCodec } from './variant.js';
import {
    ForeignValue, NOTHING, arrayValue, dateValue, errorValue, variantArray,
} from './values.js';

/**
 * A codec over a fake guest whose interfaces are tagged plain objects.
 *
 * @param {4 | 8} pointerSize
 */
function setup(pointerSize){
    const guest = createFakeGuest(undefined, pointerSize);
    /** @type {{ pointer: number, kind: string, owned: boolean }[]} */
    const imported = [];
    const codec = createVariantCodec(guest.com, {
        import: (pointer, kind, owned)=>{
            imported.push({ pointer, kind, owned });
            return { imported: pointer };
        },
        export: value=>value.exportAs,
    });
    const variant = guest.allocate(guest.variantBytes);
    return { guest, codec, imported, variant };
}

testAtWidths('values are written as the VARIANTs JScript passes', async pointerSize=>{
    const { guest, codec, variant } = setup(pointerSize);
    /** @type {[any, number, any][]} value, vt, what the guest reads */
    const cases = [
        [undefined, 0, undefined], [null, 1, null], [true, 11, true], [false, 11, false],
        [7, 3, 7], [-2147483648, 3, -2147483648], [1.5, 5, 1.5], [2 ** 31, 5, 2 ** 31],
        [-0, 5, -0], ['text', 8, 'text'], ['', 8, ''],
        [dateValue(36526.5), 7, { date: 36526.5 }],
    ];
    for (const [value, vt, read] of cases)
    {
        await codec.write(variant, value);
        assert.equal(guest.memory.u16(variant), vt, String(value));
        assert.deepEqual(guest.readVariant(variant), read, String(value));
        await guest.com.oleaut32('VariantClear', [variant]);
    }
    await codec.write(variant, errorValue(0x80020004 | 0));
    assert.equal(guest.memory.u16(variant), 10);
    assert.equal(guest.memory.i32(variant + 8), 0x80020004 | 0);
    await codec.write(variant, { exportAs: 0x1234 });
    assert.deepEqual(guest.readVariant(variant), { pointer: 0x1234 });
});

testAtWidths('a VARIANT the guest hands over is read and what it held is freed',
    async pointerSize=>{
        const { guest, codec, variant, imported } = setup(pointerSize);
        const before = guest.live.size;
        await guest.writeVariant(variant, 'owned text');
        assert.equal(guest.live.size, before + 1);
        assert.equal(await codec.read(variant, true), 'owned text');
        assert.equal(guest.live.size, before, 'the BSTR was freed');
        await guest.writeVariant(variant, 'lent text');
        assert.equal(await codec.read(variant, false), 'lent text');
        assert.equal(guest.live.size, before + 1, 'a lent BSTR is left to its owner');

        // An interface past 4 GiB in a 64-bit process, whole.
        const object = guest.base + 0x4444;
        guest.memory.setU16(variant, 9);
        guest.guest.setPtr(variant + 8, object);
        assert.deepEqual(await codec.read(variant, true), { imported: object });
        assert.deepEqual(imported.at(-1), { pointer: object, kind: 'dispatch', owned: true });
        guest.guest.setPtr(variant + 8, 0);
        assert.equal(await codec.read(variant, true), null);
    });

testAtWidths('the numeric VARTYPEs, BYREF and DECIMAL', async pointerSize=>{
    const { guest, codec, variant } = setup(pointerSize);
    const { memory, guest: port, variantBytes } = guest;
    /** @param {number} vt @param {(at: number) => void} fill */
    const read = (vt, fill)=>{
        port.fill(variant, 0, variantBytes);
        memory.setU16(variant, vt);
        fill(variant + 8);
        return codec.read(variant, false);
    };
    assert.equal(await read(2, at=>port.set16(at, -5)), -5);
    assert.equal(await read(17, at=>port.set8(at, 200)), 200);
    assert.equal(await read(16, at=>port.set8(at, -3)), -3);
    assert.equal(await read(19, at=>memory.setU32(at, 0xffffffff)), 4294967295);
    assert.equal(await read(4, at=>port.setF32(at, 0.5)), 0.5);
    assert.equal(await read(6, at=>port.set64(at, 123456n)), 12.3456);
    const long = await read(20, at=>port.set64(at, 5n));
    assert.ok(long instanceof ForeignValue && long.value === 5);
    // DECIMAL fills the VARIANT: scale 2, negative, 12345.
    port.fill(variant, 0, variantBytes);
    memory.setU16(variant, 14);
    port.set8(variant + 2, 2);
    port.set8(variant + 3, 0x80);
    port.set64(variant + 8, 12345n);
    assert.equal(await codec.read(variant, false), -123.45);
    // VT_BYREF | VT_I4, and VT_BYREF | VT_VARIANT.
    const target = guest.allocate(variantBytes);
    port.set32(target, 99);
    port.fill(variant, 0, variantBytes);
    memory.setU16(variant, 0x4003);
    port.setPtr(variant + 8, target);
    assert.equal(await codec.read(variant, true), 99);
    await guest.writeVariant(target, 'inner');
    memory.setU16(variant, 0x400c);
    assert.equal(await codec.read(variant, true), 'inner');
    assert.equal(guest.readVariant(target), 'inner', 'a reference owns nothing');
});

testAtWidths('a SAFEARRAY of VARIANTs goes out and comes back the same', async pointerSize=>{
    const { guest, codec, variant } = setup(pointerSize);
    const before = guest.live.size;
    await codec.write(variant, variantArray([1, 'two', 3.5, null]));
    assert.equal(guest.memory.u16(variant), 0x200c);
    const array = guest.guest.ptr(variant + 8);
    assert.equal(guest.memory.u16(array), 1);
    // The bounds after cDims, fFeatures, cbElements, cLocks and pvData.
    assert.equal(guest.memory.u32(array + (pointerSize === 8 ? 24 : 16)), 4,
        'one bound of four elements');
    const back = await codec.read(variant, true);
    assert.ok(back instanceof ForeignValue && back.isArray);
    assert.deepEqual(back.value.items, [1, 'two', 3.5, null]);
    assert.deepEqual(back.value.bounds, [{ lower: 0, count: 4 }]);
    assert.equal(guest.live.size, before, 'the array and its strings were destroyed');

    const grid = arrayValue({ elementType: 12, bounds: [{ lower: 0, count: 2 },
        { lower: 1, count: 3 }], items: [1, 2, 3, 4, 5, 6] });
    await codec.write(variant, grid);
    const copy = await codec.read(variant, true);
    assert.deepEqual(copy.value.bounds, grid.value.bounds);
    assert.deepEqual(copy.value.items, grid.value.items);

    const strings = arrayValue({ elementType: 8, bounds: [{ lower: 0, count: 2 }],
        items: ['a', 'b'] });
    await codec.write(variant, strings);
    assert.equal(guest.memory.u16(variant), 0x2008);
    assert.deepEqual((await codec.read(variant, true)).value.items, ['a', 'b']);
    assert.equal(guest.live.size, before);
});

testAtWidths('a language\'s wrapper is unwrapped before it is written', async pointerSize=>{
    const guest = createFakeGuest(undefined, pointerSize);
    const codec = createVariantCodec(guest.com, {
        import: ()=>null,
        export: ()=>0,
        prepare: value=>(value?.wrapped !== undefined ? value.wrapped : value),
    });
    const variant = guest.allocate(guest.variantBytes);
    await codec.write(variant, { wrapped: 'inside' });
    assert.equal(guest.readVariant(variant), 'inside');
});

testAtWidths('a number held with its subtype is written as that VARTYPE, Nothing as no object',
    async pointerSize=>{
        const { guest, codec, variant } = setup(pointerSize);
        /** @type {[any, number, number][]} value, vt, the bytes read back */
        const cases = [
            [new ForeignValue(2, -2), 2, 0xfffe], [new ForeignValue(3, 70000), 3, 70000],
            [new ForeignValue(17, 200), 17, 200],
        ];
        for (const [value, vt, bits] of cases)
        {
            await codec.write(variant, value);
            assert.equal(guest.memory.u16(variant), vt);
            assert.equal(guest.memory.u32(variant + 8) & (vt === 17 ? 0xff : vt === 2 ? 0xffff
                : 0xffffffff), bits);
        }
        await codec.write(variant, new ForeignValue(5, 2));
        assert.equal(guest.memory.u16(variant), 5, 'a whole double stays VT_R8');
        assert.equal(guest.memory.f64(variant + 8), 2);
        await codec.write(variant, new ForeignValue(4, 1.5));
        assert.equal(guest.memory.u16(variant), 4);
        assert.equal(guest.guest.f32(variant + 8), 1.5);
        await codec.write(variant, new ForeignValue(6, 12.3456));
        assert.equal(guest.memory.u16(variant), 6);
        assert.equal(guest.guest.i64(variant + 8), 123456n);
        await codec.write(variant, new ForeignValue(14, -1.25));
        assert.equal(guest.memory.u16(variant), 14);
        assert.equal(await codec.read(variant, false), -1.25);
        await codec.write(variant, NOTHING);
        assert.deepEqual([guest.memory.u16(variant), guest.guest.ptr(variant + 8)], [9, 0]);
    });

testAtWidths('adopt says what a scalar read out of a VARIANT is to the language',
    async pointerSize=>{
        const guest = createFakeGuest(undefined, pointerSize);
        /** @type {[number, any][]} */
        const adopted = [];
        const codec = createVariantCodec(guest.com, {
            import: pointer=>({ imported: pointer }),
            export: ()=>0,
            adopt: (vt, value)=>{
                adopted.push([vt, value]);
                return { vt, value };
            },
        });
        const variant = guest.allocate(guest.variantBytes);
        await guest.writeVariant(variant, 7);
        assert.deepEqual(await codec.read(variant, false), { vt: 3, value: 7 });
        guest.memory.setU16(variant, 9);
        guest.guest.setPtr(variant + 8, 0);
        assert.deepEqual(await codec.read(variant, false), { vt: 9, value: null });
        guest.guest.setPtr(variant + 8, guest.base + 0x4444);
        assert.deepEqual(await codec.read(variant, false), { imported: guest.base + 0x4444 },
            'an interface that points at something is the interface codec\'s');
        assert.deepEqual(adopted, [[3, 7], [9, null]]);
    });
