/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Direct3D for a test as the product has it where there is no graphics thread: see
 * `machine-here.fixture.js`. Its factories take what `createDirect3D9` and the others take; the
 * program's memory is `machineHere`'s, as both sides read it in a run's. What a machine has is
 * given back as the test that made it ends.
 */

import { afterEach, beforeEach } from 'node:test';
import { machineHere as machine } from './machine-here.fixture.js';

/** What is given back as a test ends, the last made first. @type {(() => void)[]} */
let made = [];
let inTest = false;
beforeEach(()=>{
    inTest = true;
});
afterEach(()=>{
    inTest = false;
    made.splice(0).reverse().forEach(close=>close());
});
/** One made outside any test is the file's, to its end. @param {() => void} close */
const closing = close=>void (inTest && made.push(close));

/** @param {Parameters<typeof machine>[0]} options  as `machine-here.fixture.js` has them */
export const machineHere = options=>machine({ ...options, closing });
