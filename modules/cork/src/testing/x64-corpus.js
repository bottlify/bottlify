/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What an x86-64 processor answered, for the model, the interpreter and translated code to be
 * judged by: the integer set to SSE3, and SSSE3 to SSE4.2 (`tools/generators/x64-corpus.mjs`).
 */

import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

const [whole, sse4] = ['x64-corpus', 'x64-sse4-corpus'].map(name=>JSON.parse(gunzipSync(
    readFileSync(new URL(`../${name}.json.gz`, import.meta.url))).toString('utf8')));

/** Both, one file's shape: the areas are the same. */
export const CORPUS = { ...whole, cases: [...whole.cases, ...sse4.cases] };
