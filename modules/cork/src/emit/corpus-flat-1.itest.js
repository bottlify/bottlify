/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The corpus on translated code flat over its process's run (`flatLayout`): the guest's
 * bytes a constant past their addresses, no frame's entry read. What lies where the address
 * alone would reach is all ones, so an access that misses the constant is seen. The same
 * cases as `corpus-N.itest.js`.
 */

import { testTranslatedCorpus } from '../testing/translated-corpus.js';

for (let part = 0; part < 24; part++)
{
    testTranslatedCorpus(part, 24, { flat: true });
}
for (let part = 4; part < 12; part += 6)
{
    testTranslatedCorpus(part, 12, { executor: 1, shared: true, atomic: true, flat: true });
}
