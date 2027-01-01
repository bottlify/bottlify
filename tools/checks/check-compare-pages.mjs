/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Every page the Direct3D comparisons serve still bundles. They run by hand, before a parcel of the
 * core in Rust: seventeen of them had stopped bundling and nobody saw, the one of indexed constants
 * among them while a draw sent 32 KB of zeros.
 *
 *     node tools/checks/check-compare-pages.mjs
 */

import { readdirSync } from 'node:fs';
import { bundlePage } from '../lib/bundle-page.mjs';

const RUN = new URL('../run/', import.meta.url);
const pages = readdirSync(RUN).filter(name=>/^d3d[0-9]+.*-page\.mjs$/.test(name));
/** @type {string[]} */
const broken = [];
for (const page of pages)
{
    await bundlePage(new URL(page, RUN)).catch(e=>broken.push(`${page}: ${
        e.errors?.map((/** @type {any} */ one)=>one.text).join('; ') ?? e.message}`));
}
if (pages.length === 0 || broken.length > 0)
{
    console.error(`check-compare-pages: ${broken.length} of ${pages.length} do not bundle:\n  `
        + broken.join('\n  '));
    process.exitCode = 1;
}
else
{
    console.log(`check-compare-pages: ${pages.length} pages bundle`);
}
