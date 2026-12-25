# The emitter in Rust against the JavaScript, measured

Scripts of a trial, kept by the hash of this commit, not a tool of the tree. The arms do one work: they form, emit and encode the same regions, a module each, under the plainest options, and `one.mjs ARM check` tells the SHA-256 of all the modules, which is one and the same.

    export WORK=<an empty folder> OTHER=<another checkout, its node_modules in place>
    node regions.mjs; node build.mjs
    for a in head other rust; do node one.mjs $a check; done
    for r in 1 2 3 4 5; do for e in node bun; do for a in head other rust; do echo "$e $($e one.mjs $a run 10)"; done; done; done > rounds.txt
    node table.mjs rounds.txt
    node --expose-gc --min-semi-space-size=256 --max-semi-space-size=256 one.mjs rust garbage
    # the tab: WebKitGTK 2.52.6 and Xvfb; WHOLE_TAB is whole-tab of 11401550c with fullgc built
    WHOLE_TAB=<folder> node webkit.mjs rust 6

`webkit.mjs` reads the page's process (the largest of the browser's) after two full collections, ends the worker, waits, collects and reads again: what left with the worker is the emitter's, less what leaves with a worker that has none (`none`).
