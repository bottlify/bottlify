/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The corpus on code flat over a run, its data and stack in a frame elsewhere
 * (`testing/away-corpus.js`): a slice of it here, the whole with `CORPUS_AWAY=whole`, four
 * minutes of one core and way.
 */

import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testAwayCorpus } from '../testing/away-corpus.js';

const [first, last, of] = process.env.CORPUS_AWAY === 'whole' ? [0, 5, 6] : [5, 5, 24];
for (let part = first; part <= last; part++)
{
    testAwayCorpus(part, of, false);
    testAwayCorpus(part, of, true);
}

// The corpus's copies have their source and target on one page, so a bulk path that forgets
// the source is not seen above: no emitter names the one flag but through `shut`.
test('the emitters test a page by what closes it to their code, never by INACCESSIBLE alone', ()=>{
    const here = new URL('.', import.meta.url);
    const naming = readdirSync(here).filter(name=>/^[^.]+\.js$/.test(name)
        && /^(?!\s*(\*|\/\/)).*PageFlag\.INACCESSIBLE/m.test(
            readFileSync(new URL(name, here), 'utf8')));
    assert.deepEqual(naming, []);
});
