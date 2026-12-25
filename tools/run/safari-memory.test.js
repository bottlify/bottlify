/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { footprintOf, lineOf, processesOf } from './safari-memory.mjs';

const MIB = 1048576;
/** In the form of macOS's own manual page: no Mac has run this test. */
const PRINTED = `======================================================================
com.apple.WebKit.WebContent [812]: 64-bit    Footprint: 1536 MB (16384 bytes per page)
======================================================================

  Dirty      Clean  Reclaimable    Regions    Category
    ---        ---          ---        ---    ---
 120 MB        0 B          0 B        234    WebKit malloc
   1 GB     512 KB         4 MB          3    JS VM Gigacage (reserved)
2048 KB        0 B          0 B         12    stack
    ---        ---          ---        ---    ---
1536 MB     512 KB         4 MB        249    TOTAL
`;

test('a footprint is read with its kinds, the largest first, and no text is no zero', ()=>{
    const read = footprintOf(PRINTED);
    assert.equal(read?.total, 1536 * MIB);
    assert.deepEqual(read?.kinds, [{ name: 'JS VM Gigacage (reserved)', dirty: 1024 * MIB },
        { name: 'WebKit malloc', dirty: 120 * MIB }, { name: 'stack', dirty: 2 * MIB }]);
    assert.equal(footprintOf('not measured: footprint 812: must be root'), null);
});

test('the page is the largest of the browser\'s pages, the GPU\'s process its own', ()=>{
    const path = '/System/Volumes/Preboot/WebKit/XPCServices/';
    const list = `  700  90000 ${path}com.apple.WebKit.WebContent
  812 900000 ${path}com.apple.WebKit.WebContent
  813 300000 ${path}com.apple.WebKit.GPU
  900 999999 /Applications/Other.app/Contents/MacOS/Other
`;
    assert.deepEqual(processesOf(list), { page: 812, gpu: 813 });
    assert.deepEqual(processesOf('  900 999999 /Applications/Other'), { page: null, gpu: null });
});

test('a point is told by the median of its reads, or as not measured', ()=>{
    const at = (/** @type {number} */ mb)=>({ page: { total: mb * MIB, kinds: [
        { name: 'WebKit malloc', dirty: 120 * MIB }] }, gpu: null });
    assert.equal(lineOf('the menu', [at(900), at(1100), at(1000)]),
        'the menu: the page 1000 MB (900 to 1100 in 3 reads); GPU process not measured;'
        + ' largest: WebKit malloc 120');
    assert.equal(lineOf('the menu', [{ page: null, gpu: null }]), 'the menu: not measured');
});
