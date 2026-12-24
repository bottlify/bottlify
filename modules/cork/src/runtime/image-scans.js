/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * image-scans - which of the process's images are scanned, and when: one whose code runs hot on
 * any executor, once a process, on a translator nothing else is wanted of (`scan-job.js`), its
 * map kept in the run's cache (`code-maps.js`). Until it is there, and where it cannot be made,
 * code is formed as without one.
 */

import { PAGE_BYTES } from '@bottlify/cellar';
import { SCAN_HOT, keepCodeMap } from './code-maps.js';
import { giveSpare, sharesPages, spareCount, takeSpare } from './spare-pages.js';

/** The regions of an image an executor forms before it is worth a scan: most libraries of a
 * process never have so many. */
const HOT_REGIONS = 16;
/** What a scan is lent at once at least: it asks for its tables a piece at a time. */
const LENT_LEAST = 1 << 20;
/** How long a scan that failed waits for its next try, and how many tries it has. */
const AGAIN_MS = 5000, TRIES = 4;

/**
 * An image a process mapped from its file, as the host tells of it: its addresses; its word of
 * `words`, which all executors share (`keepCodeMap`); the bits of `changed` (`isFiles`); whether
 * it is mapped; and on the executor that can have it scanned, its file's place in the run's
 * cache, the maps' names there, and what brings back a block, answering whether it came.
 * @typedef {{ from: number, end: number, words: Int32Array, at: number, changed: Int32Array,
 *     live: () => boolean, shared?: import('@bottlify/cellar').SharedIndex,
 *     place?: import('./code-maps.js').BodiesPlace, maps?: import('./code-maps.js').CodeMaps,
 *     bring?: (key: string) => Promise<boolean> }} MappedImage
 */
/** @typedef {import('./state.js').Translator} Translator */
/** @typedef {import('./scan-job.js').ScanAnswer} ScanAnswer */

/**
 * @param {import('../emit/workspace.js').WorkspaceRun | null} run  whose pages a scan works in
 * @param {number} codeBase  what the images' addresses have over the regions'
 * @param {() => Translator | null} idle  a translator nothing is wanted of now
 */
export function createImageScans(run, codeBase, idle){
    /** @type {{ image: MappedImage, formed: number, tries: number, after: number }[]} */
    let images = [];
    /** The scan under way. @type {{ id: number, translator: Translator, lent: Uint8Array[],
     *     bring: NonNullable<MappedImage['bring']>, resolve: (map: Uint8Array | null) => void,
     *     reject: (why: Error) => void } | null} */
    let scan = null;
    let scans = 0;
    /** `ms`: what the translators worked at scans; `heldMs`: the longest this thread was held
     * by one, keeping its map; `bytes`: of the maps. */
    const counts = { made: 0, failed: 0, why: '', lentMost: 0, ms: 0, heldMs: 0, bytes: 0 };

    const giveBack = ()=>{
        for (const { byteOffset, length } of scan?.lent.splice(0) ?? [])
        {
            giveSpare(/** @type {NonNullable<typeof run>} */ (run), byteOffset, length);
        }
    };
    /** @param {string} why */
    const end = why=>{
        const { translator, id, reject } = /** @type {NonNullable<typeof scan>} */ (scan);
        translator.adapter.post({ scan: id, stop: true }, []);
        reject(new Error(why));
    };
    /** Lends the scan `bytes` more; none to spare, it ends. @param {number} bytes */
    const lend = bytes=>{
        const { translator, id, lent } = /** @type {NonNullable<typeof scan>} */ (scan);
        const of = /** @type {NonNullable<typeof run>} */ (run);
        const least = Math.ceil(bytes / PAGE_BYTES);
        const share = spareCount(of.pages);
        for (const pages of new Set([Math.max(least, LENT_LEAST / PAGE_BYTES), least]))
        {
            const at = pages > share ? null : takeSpare(of, pages);
            if (at !== null)
            {
                const range = new Uint8Array(of.memory.buffer, at, pages * PAGE_BYTES);
                lent.push(range);
                counts.lentMost = Math.max(counts.lentMost,
                    lent.reduce((sum, one)=>sum + one.length, 0));
                translator.adapter.post({ scan: id, lent: range }, []);
                return;
            }
        }
        end(`no ${bytes} bytes to spare`);
    };
    /** Has the blocks brought back, one by one: a scan is in no hurry. @param {string[]} keys */
    const bring = async keys=>{
        const asked = /** @type {NonNullable<typeof scan>} */ (scan);
        for (const key of keys)
        {
            const came = await asked.bring(key).catch(()=>false);
            if (scan !== asked)
            {
                return;
            }
            if (!came)
            {
                end(`block ${key} did not come`);
                return;
            }
        }
        asked.translator.adapter.post({ scan: asked.id, go: true }, []);
    };
    /**
     * An image's map made on `translator`, lying in what the scan was lent until the caller's
     * turn is over.
     * @param {Translator} translator @param {MappedImage} image
     * @returns {Promise<Uint8Array | null>}
     */
    const scanned = (translator, { place, shared, bring: brings })=>new Promise((resolve, reject)=>{
        const id = ++scans;
        scan = { id, translator, lent: [], resolve, reject,
            bring: /** @type {NonNullable<typeof brings>} */ (brings) };
        translator.scanning = true;
        translator.adapter.post({ scan: id, place, shared }, []);
    });

    return {
        /** An image is mapped. @param {MappedImage} image */
        mapped(image){
            images = images.filter(one=>one.image.live());
            images.push({ image, formed: 0, tries: 0, after: 0 });
        },
        /** A region is formed at `entry`. @param {number} entry */
        formed(entry){
            const address = entry + codeBase;
            const one = images.find(({ image })=>address >= image.from && address < image.end);
            if (one !== undefined && ++one.formed === HOT_REGIONS && one.image.live())
            {
                Atomics.or(one.image.words, one.image.at, SCAN_HOT);
            }
        },
        /** Begins a scan, where one is due and a translator idle. */
        step(){
            if (scan !== null || images.length === 0 || !sharesPages(run))
            {
                return;
            }
            const due = images.find(({ image, tries, after })=>image.shared !== undefined
                && tries < TRIES && Atomics.load(image.words, image.at) === SCAN_HOT
                && image.live() && performance.now() >= after);
            const translator = due === undefined ? null : idle();
            if (due === undefined || translator === null)
            {
                return;
            }
            const { place, words, at } = due.image;
            const maps = /** @type {NonNullable<MappedImage['maps']>} */ (due.image.maps);
            keepCodeMap({ look: maps.look, put: (key, map)=>{
                const began = performance.now();
                const kept = maps.put(key, map);
                counts.heldMs = Math.max(counts.heldMs, performance.now() - began);
                counts.bytes += map.length;
                return kept;
            } }, /** @type {NonNullable<typeof place>} */ (place),
            ()=>scanned(translator, due.image), words, at).then(made=>{
                counts.made += made ? 1 : 0;
            }, e=>{
                due.tries++;
                due.after = performance.now() + AGAIN_MS;
                counts.failed++;
                counts.why = String(e?.message ?? e);
            });
        },
        /** What a translator says of its scan. @param {ScanAnswer} answer */
        answered({ scan: id, room, missing, end: ending, ms = 0 }){
            if (scan === null || scan.id !== id)
            {
                return;
            }
            if (room !== undefined)
            {
                lend(room);
            }
            else if (missing !== undefined)
            {
                bring(missing);
            }
            else if (ending !== undefined)
            {
                const { translator, resolve, reject } = scan;
                counts.ms += ms;
                translator.scanning = false;
                if ('map' in ending)
                {
                    // Kept as the promise's answer is taken, before the pages go back.
                    resolve(ending.map);
                }
                else
                {
                    reject(new Error(ending.why));
                }
                const done = scan;
                setTimeout(()=>{
                    if (scan === done)
                    {
                        giveBack();
                        scan = null;
                    }
                }, 0);
            }
        },
        /** A translator is asked to go: its scan ends first. @param {Translator} translator */
        leaving(translator){
            if (scan?.translator === translator && translator.scanning)
            {
                end('the translator is called back');
            }
        },
        /** A translator went, its scan with it: it may be writing still, so what it was lent
         * stays taken rather than be handed to another. @param {Translator} translator */
        lost(translator){
            if (scan?.translator === translator && translator.scanning)
            {
                translator.scanning = false;
                scan.reject(new Error('the translator went'));
                scan = null;
            }
        },
        figures: ()=>({ ...counts, images: images.length, underWay: scan !== null }),
    };
}
