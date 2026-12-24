/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The corpus on translated code made for its process's range at 0 and given where the
 * range lies as it is instantiated (`placedLayout`): an address of the range that misses
 * the place reaches the case's own bytes. The same cases as `corpus-N.itest.js`, which
 * judge the fixed layout.
 */

import { testTranslatedCorpus } from '../testing/translated-corpus.js';

for (let part = 0; part < 12; part++)
{
    testTranslatedCorpus(part, 12, { placed: true });
}
for (let part = 4; part < 12; part += 6)
{
    testTranslatedCorpus(part, 12, { executor: 1, shared: true, atomic: true, placed: true });
}
