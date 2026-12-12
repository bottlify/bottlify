/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * gdiplus -- startup and shutdown, and nothing drawn yet.
 *
 * GdiplusStartup is the gate: a program that is refused it usually gives up
 * on everything after, though most use GDI+ for a splash or an icon, if at
 * all. So it succeeds, hands out a token and, when asked, the hook pair a
 * program calls itself when it suppresses the background thread. Any
 * drawing call that is not here fails as an unresolved import, by name,
 * which says what to implement next.
 */

/** Status.Ok and the two refusals Startup documents. */
const Ok = 0;
const InvalidParameter = 2;
const UnsupportedGdiplusVersion = 17;


/**
 * @param {{
 *   readMemory: (address: number, length: number) => Uint8Array,
 *   writeMemory: (address: number, bytes: Uint8Array) => void,
 * }} host
 */
export function createGdiplusFunctions(host){
    let started = 0;
    const u32 = (/** @type {number} */ at)=>new DataView(host.readMemory(at, 4).slice().buffer).getUint32(0, true);
    const put = (/** @type {number} */ at, /** @type {number[]} */ values)=>{
        const bytes = new Uint8Array(values.length * 4);
        const view = new DataView(bytes.buffer);
        values.forEach((value, index)=>view.setUint32(index * 4, value >>> 0, true));
        host.writeMemory(at, bytes);
    };
    return {
        /**
         * Status GdiplusStartup(ULONG_PTR *token, const GdiplusStartupInput *input,
         *   GdiplusStartupOutput *output)
         *
         * Versions 1 and 2 (GDI+ 1.0 and 1.1). With SuppressBackgroundThread
         * the output, when given, is two hooks; there is no background thread
         * to suppress, so both are null and a program that calls them through
         * a null check (as the SDK's samples do) skips them.
         */
        GdiplusStartup: {
            argBytes: 12,
            /** @param {number[]} args */
            handler: ([token, input, output])=>{
                if ((token >>> 0) === 0 || (input >>> 0) === 0)
                {
                    return InvalidParameter;
                }
                const version = u32(input >>> 0);
                if (version !== 1 && version !== 2)
                {
                    return UnsupportedGdiplusVersion;
                }
                const suppress = u32((input >>> 0) + 8) !== 0;
                if (suppress && (output >>> 0) === 0)
                {
                    return InvalidParameter;
                }
                if ((output >>> 0) !== 0)
                {
                    put(output >>> 0, [0, 0]);
                }
                started++;
                put(token >>> 0, [started]);
                return Ok;
            },
        },

        /** void GdiplusShutdown(ULONG_PTR token) */
        GdiplusShutdown: { argBytes: 4, handler: ()=>0 },
    };
}


