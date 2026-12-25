/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The engine's worker for a run whose program runs in it (`concurrency` 1): the layers of a
 * process's machine are fetched with it, not a wait for the network later.
 */

import '../system/last-words.js';
import { haveMachine } from '../layers/index.js';
import * as machine from '../layers/machine.js';
import './engine.worker.js';

haveMachine(machine);
