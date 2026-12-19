/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * One arm of the stand: a checkout's cork host and translator. The page loads
 * this file from the checkout as it is; `build.mjs` bundles it from each tree it
 * is given into `arm-<name>.js`, so a page can hold two versions of cork. A
 * host is made with its own tree's run account (`createRunAccount(sizes)`), which a
 * tree from before the account has none of and its host does not ask for.
 */

export { createCorkHost } from '../../modules/core/src/layers/cpu/internal/cork-host.js';
export { testAccount as createRunAccount } from '../../modules/core/src/layers/cpu/testing.fixture.js';
export * as engine from '../../modules/cork/src/index.js';
import { placeTestWorkspace } from '../../modules/cork/src/testing/workspace.fixture.js';

// This thread translates in a workspace of a run of its own (`emit/workspace.js`).
await placeTestWorkspace();
