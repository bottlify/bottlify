/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** Images made for tests: several frames, dense relocations, both widths. */

/** A seeded generator, so a failure names a case that comes back. @param {number} seed */
export const random = seed=>()=>{
    seed = (seed * 1103515245 + 12345) >>> 0;
    return seed / 2 ** 32;
};

/**
 * An image of several frames with a dense relocation directory - the fixtures are a
 * page or two with hardly a fixup: sections of any size, BSS, raw data past the
 * virtual size, a flat image aligned below a page, and fixups at every page's and
 * frame's edge, both widths.
 *
 * @param {number} seed
 */
export function syntheticImage(seed){
    const next = random(seed);
    const pick = (/** @type {number} */ n)=>Math.floor(next() * n);
    const bits = seed % 2 === 0 ? 32 : 64;
    const flat = seed % 5 === 4;
    const sectionAlignment = flat ? 0x200 : 0x1000;
    const headers = 0x400;
    const optionalSize = bits === 64 ? 0xf0 : 0xe0;
    /** @type {{ va: number, vs: number, raw: number, rawSize: number }[]} */
    const sections = [];
    let va = flat ? headers : 0x1000;
    let raw = headers;
    for (let k = 0; k < 3 + pick(3); k++)
    {
        const vs = 0x800 + pick(0x30000);
        const bss = !flat && pick(5) === 0;
        const stored = flat ? vs : vs + pick(0x3000) - 0x1000;
        const rawSize = bss ? 0 : Math.ceil(stored / 0x200) * 0x200;
        sections.push({ va, vs: flat ? rawSize : vs, raw: bss ? 0 : raw, rawSize });
        raw += rawSize;
        va = Math.ceil((va + (flat ? rawSize : vs)) / sectionAlignment) * sectionAlignment;
        if (flat)
        {
            va = raw;
        }
    }
    const imageEnd = va;
    /** Relocation blocks, then the section that holds them. @type {number[]} */
    const reloc = [];
    for (let page = 0; page < imageEnd; page += 0x1000)
    {
        if (pick(3) === 0)
        {
            continue;
        }
        const entries = [];
        for (let k = 0; k < 1 + pick(24); k++)
        {
            const wide = bits === 64 && pick(4) !== 0;
            const edge = [0xffe, 0xffc, 0xffd, 0xff9][pick(4)];
            const offset = pick(3) === 0 ? edge : pick(0x1000);
            if (page + offset + 8 <= imageEnd)
            {
                entries.push((wide ? 10 : 3) << 12 | offset);
            }
        }
        if (entries.length % 2 === 1)
        {
            entries.push(0);
        }
        reloc.push(page, 8 + entries.length * 2, ...entries);
    }
    const relocBytes = new Uint8Array(reloc.length * 4);
    const relocView = new DataView(relocBytes.buffer);
    let at = 0;
    for (let k = 0; k < reloc.length;)
    {
        relocView.setUint32(at, reloc[k], true);
        relocView.setUint32(at + 4, reloc[k + 1], true);
        const count = (reloc[k + 1] - 8) / 2;
        for (let e = 0; e < count; e++)
        {
            relocView.setUint16(at + 8 + e * 2, reloc[k + 2 + e], true);
        }
        at += reloc[k + 1];
        k += 2 + count;
    }
    const relocSize = at;
    const relocRaw = Math.ceil(relocSize / 0x200) * 0x200;
    const relocVa = imageEnd;
    sections.push({ va: relocVa, vs: relocSize, raw, rawSize: relocRaw });
    const size = Math.ceil((relocVa + Math.max(relocSize, 1)) / sectionAlignment)
        * sectionAlignment;
    const file = new Uint8Array(raw + relocRaw);
    for (let k = headers; k < raw; k++)
    {
        file[k] = pick(256);
    }
    file.set(relocBytes.subarray(0, relocSize), raw);
    const view = new DataView(file.buffer);
    view.setUint16(0, 0x5a4d, true);
    view.setUint32(0x3c, 0x80, true);
    view.setUint32(0x80, 0x4550, true);
    view.setUint16(0x84, bits === 64 ? 0x8664 : 0x14c, true);
    view.setUint16(0x86, sections.length, true);
    view.setUint16(0x94, optionalSize, true);
    view.setUint16(0x96, bits === 64 ? 0x22 : 0x102, true);
    const optional = 0x98;
    view.setUint16(optional, bits === 64 ? 0x20b : 0x10b, true);
    view.setUint32(optional + 16, sections[0].va, true);
    if (bits === 64)
    {
        view.setBigUint64(optional + 24, 0x140000000n, true);
    }
    else
    {
        view.setUint32(optional + 28, 0x400000, true);
    }
    view.setUint32(optional + 32, sectionAlignment, true);
    view.setUint32(optional + 36, 0x200, true);
    view.setUint32(optional + 56, size, true);
    view.setUint32(optional + 60, headers, true);
    const tail = bits === 64 ? 16 : 0;
    view.setUint32(optional + 92 + tail, 16, true);
    view.setUint32(optional + 96 + tail + 5 * 8, relocVa, true);
    view.setUint32(optional + 96 + tail + 5 * 8 + 4, relocSize, true);
    sections.forEach(({ va: address, vs, raw: offset, rawSize }, k)=>{
        const entry = optional + optionalSize + k * 40;
        view.setUint32(entry + 8, vs, true);
        view.setUint32(entry + 12, address, true);
        view.setUint32(entry + 16, rawSize, true);
        view.setUint32(entry + 20, offset, true);
        view.setUint32(entry + 36, 0x40000040 | (k === 0 ? 0x20000000 : 0x80000000), true);
    });
    return { name: `synthetic ${seed} (${bits}-bit${flat ? ', flat' : ''})`, file };
}
