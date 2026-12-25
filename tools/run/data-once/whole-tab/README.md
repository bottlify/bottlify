# A WebKitGTK tab taken whole, and named

Scripts of a hunt, kept by the hash of this commit, not a tool of the tree: WebKitGTK 2.52.6 for x86-64 alone (`capture.sh` holds addresses of that build). They read a stopped process and change nothing in it, but for `fullgc`, a diagnosis: it tells every JavaScript heap that a full collection is due.

What is read: the tables of WebKit's allocator (libpas) in the tab's memory, so every piece given out with its address and size, and every resident page (`/proc/PID/pagemap`, `mem`); then the cells of each heap, and from each cell and each record of compiled code the pieces it points to. Not the footprint and not the engine's counters.

    gcc -O2 -o pasread pasread.c; gcc -O2 -o snap snap.c; gcc -O2 -o fullgc fullgc.c
    nm -C <libjavascriptcoregtk's .debug, package libjavascriptcoregtk-6.0-1-dbgsym> > nm-all.txt
    # PID: the larger WebKitWebProcess of tools/run/webkit.mjs, a minute after the program settled
    ./fullgc PID; sleep 5; ./fullgc PID; sleep 5
    bash capture.sh PID OUT bottle        # the tab stands for about a second; ~0.8 GB; `bottle` leaves the program's memory out
    N="node --max-old-space-size=9000"
    $N owners.mjs OUT nm-all.txt 60       # the tab by kind, by thread and by the class that owns
    $N fn.mjs OUT nm-all.txt              # fn.json: each function's code, records and bytecode
    # the names: S/TREE is the shipped build's tree, S/TREEm the same one built with source maps (sourcemap 'inline' in modules/core/scripts/build.mjs, or BOTTLIFY_SOURCE_MAPS=1 on cloud/load-what-runs)
    S=... TREE=... $N place.mjs OUT
    ALL=1 $N report.mjs OUT               # functions.tsv, all.json
    $N bymod.mjs OUT                      # compiled code by module and thread: `translator cork: emitter` is the emitter's line
    $N form.mjs OUT nm-all.txt            # what stands under what, old versions, the forty largest
    $N inl.mjs OUT                        # what is inlined where

`h0`, `h1`, `h2`: the engine's thread, graphics', the translator's, told by the count of their blocks; look that it is so. A few pools of the engine's own are laid to a chance function (rows of 2 to 4 MB with no text to speak of).
