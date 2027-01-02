# Limits

What is missing, and where the engine answers differently from Windows. A call that answers
differently raises a `divergence` event naming the API, a warning in the journal; one whose work
did not happen at all -- a draw or a frame lost, an object the GPU refused -- raises a `loss`
event, an error. Neither stops the program.

## Programs

- The browser's engine needs WebAssembly SIMD: without it the start is refused, naming it.
- 32-bit x86 programs: a PE32 image for i386. A 64-bit (PE32+) image runs in its space, below
  4 GiB and past it, as far as console programs on msvcrt or
  vcruntime140 go, structured and C++ exceptions, floating-point arguments and results, and a window program's classes,
  windows, messages, hooks and painting, and Direct3D 9, OpenGL and DirectSound included, every
  call into them a trap: dialogs, MDI, DirectDraw and the other Direct3D versions are not there yet at
  64 bits (`roadmap/x64.md`), nor a program's own RPC stubs that call `NdrClientCall2` and
  `NdrServerCall2` (at either width; a COM interface's MIDL proxy and stub are interpreted). A message
  sent to another process keeps 32 bits of its WPARAM and LPARAM there. A run whose
  first program is 64-bit is on a 64-bit Windows, where a 32-bit child runs under WOW64.
  A 64-bit process's space (its RAM 16 GiB at most, past 4 GiB a memory64) has 16 GiB of
  addresses, the space past 4 GiB handed out by reservation; an image linked past 4 GiB with no
  relocations lies at its own base there. A bottle past 16 GiB, the most a memory64 holds on the
  engines measured (Cellar's `createMemory`), is refused before anything is built.
  The exports that are
  i386 code alone (`_chkesp`, `_EH_prolog`, `RtlInterlockedPushListSList`) are not in a 64-bit
  process's modules. `PEB->GdiSharedHandleTable` is null: GDI's handles here are the kernel's and
  carry no type, so a table of them would answer falsely. A 16-bit (NE) image is refused when it
  is loaded.
- Only user mode. There is no kernel underneath; the engine's layers answer every system call.
- Below `0x10000` a write or running code faults, as an access violation, as on Windows; a read
  there finds zeros where Windows would fault too (`roadmap/decisions.md` A79).
- The processor a program finds is a Nehalem (SSE4.2, POPCNT): AVX, AVX2, FMA, BMI, AES-NI and
  AVX-512 are not announced and fault as on that processor.
- SSE computes with numbers below the least normal one where a program asks for zero in their place
  (MXCSR's FTZ and DAZ); the first time a program asks, a `divergence` says so.
- The engine has no .NET runtime of its own: the runtime and its assembly cache (`fusion.dll`)
  are the .NET Framework's, which a bottle has as a layer mounted under it (`bundle.layers`): a
  managed program on a volume without it, or a Framework 4 setup a program starts, asks the
  embedder for that layer (`layer-needed`), and the setup itself succeeds in its place (A249).
  A bottle whose own installation put a Framework in keeps it. On Windows 7 and 10 the shim,
  `mscoree.dll`, is the system's, as there: the engine's, which hands every call to the
  Framework 4's `mscoreei.dll` (`roadmap/decisions.md` A247); without the Framework a managed
  program ends at its start, and the loss is said. On XP the shim is the Framework's own file;
  where a Framework 4 is there without it (one installed on 7), the engine's stands in. A managed
  program in an XP bottle with neither does not start: `mscoree.dll` is not found, as on an XP
  without .NET. A 64-bit managed program has no shim of the engine's yet.
- With less RAM than 2 GiB the system's shared page (`0x7FFE0000`) is there all the same, kept in
  RAM's last 128 KiB, and the heap ends below it.
- The C runtime's `_popen` and `system` start nothing and answer a failure: there is no command
  interpreter to run. `_open_osfhandle` makes a descriptor of a file's, a pipe's, the console's or
  the null device's handle; for a socket it answers -1 with EBADF, and for a pipe in a Unicode
  translation -1 with EINVAL, where Windows makes one. A write through the runtime to a pipe of
  `CreatePipe`'s is queued whole and never waits for its reader (`roadmap/decisions.md` A397). A read of
  the console finds the end at once: it has no input.
- shlwapi looks up no file association: AssocQueryString, AssocQueryKey and AssocQueryStringByKey
  answer that nothing is associated, AssocCreate makes no IQueryAssociations object, and
  AssocIsDangerous answers from a fixed list of types (`roadmap/decisions.md` A260). UrlFixupW
  mends no mistyped scheme. SHCreateThread runs its callback on the caller's thread and gives the
  new thread no reference or COM apartment of the caller's. Each is said once.
- The Internet security and zone managers know the five zones as Windows sets them up: a file is the
  local machine's, anything else the Internet's. An action is allowed in the first three zones and
  refused in the Internet and restricted ones; a policy, attribute or mapping a program sets is
  refused (E_NOTIMPL) and said once.
- The WebBrowser control (ieframe, shdocvw) is there without an HTML engine
  (`roadmap/decisions.md` A240): a program embeds it, navigates and hears its events, but the
  page is not drawn and has no document; each address not drawn is said once as a loss. The
  InternetExplorer application object is not there.
- A library Windows carries in its system directory and the engine does not recreate (in Wine's
  list of them, `loader/internal/windows-libraries.js`, from the Windows that first carries it,
  `libraries-since.js`) is missing, not absent: a program that
  imports one still starts, and fails where it calls in. A static import of a library in no list
  and on no volume ends the process at its start with STATUS_DLL_NOT_FOUND (0xC0000135), as on
  Windows (`roadmap/decisions.md` A256).
- Common Controls 6 is bound where a manifest asks for it (`roadmap/decisions.md` A257), but of the
  exports only it has, GetWindowSubclass, HIMAGELIST_QueryInterface, ImageList_CoCreateInstance and
  ImageList_WriteEx are there and TaskDialog, TaskDialogIndirect, DrawShadowText, LoadIconMetric,
  LoadIconWithScaleDown, DPA_GetSize, DSA_Clone, DSA_GetSize and DllInstall are not. An image
  list is the IImageList its handle points at in both libraries; of IImageList2's own methods only
  Resize and Initialize are there, the rest answer E_NOTIMPL and say so.
  Version 6's button keeps what its BCM_ messages set (image list, text margin, split part,
  command-link note) and answers BCM_GETIDEALSIZE by its own layout - the text in its font, the
  image where the style puts it, its frame - which holds the content but is not Windows' pixel
  for pixel. No button draws the image BM_SETIMAGE gives it, and version 6's draws neither the
  split part, the image list nor the note.
- The month calendar (`SysMonthCal32`) shows only its month view: a click on a title's month or
  year offers no menu or spinner, MCM_SETCURRENTVIEW takes only MCMV_MONTH, MCN_VIEWCHANGE is not
  sent, and "today" is the clock when the calendar was made, not moved on at midnight.
- The date and time picker (`SysDateTimePick32`) drops its calendar down until a day is chosen,
  the button or F4 is pressed again, Escape or Enter is pressed or DTM_CLOSEMONTHCAL comes - not
  when the focus moves elsewhere. Its DTS_UPDOWN arrows are drawn in the control, not an up-down
  child; callback fields (X) are written as they stand, with no DTN_FORMAT or DTN_FORMATQUERY, and
  DTM_GETDATETIMEPICKERINFO and DTM_GETIDEALSIZE are not answered; each is said once.
- The extended combo box (`ComboBoxEx32`) keeps its items' images, indents and values, but its
  combo box's list shows only their text, in the ANSI code page: user32's combo box draws an
  owner-drawn item's string itself rather than asking its parent with WM_DRAWITEM.
- The common controls' window classes are there without comctl32 being loaded: a program that
  makes one, or asks GetClassInfo for it, does not load comctl32, where Windows' user32 loads it
  to register the class, so GetModuleHandle("comctl32") stays 0 until the program loads it.
- Where no font engine draws (node, a page without a canvas), a string's width in Tahoma or
  Microsoft Sans Serif at a size other than 8 points is its 8-point hinted widths scaled to the
  em, and may be a pixel a character off Windows' (`roadmap/decisions.md` A266); other faces with
  no file here measure at one fixed pitch.
- An import nothing implements returns 0 when its argument size is known (a decorated name, a cdecl
  library, a library the program brought), and is a `loss` in the report where the library is the
  engine's. Otherwise the program stops with `unimplemented import`
  and the function's name.
- The run's memory is one account, bounded by `machineMemory` where it is named and by the RAM (`memorySize`) and page file (the RAM alone where the run has no disk for one). What a process is given past the RAM lies in the page file and is slower: a program that works over more than its RAM reads the disk all the time. A gift past both fails with `ERROR_COMMITMENT_LIMIT`, wherever in its address space it lies
  ([configuration.md](../configuration.md#memory-zones)). Not every pool of the engine's own heaps
  is in it yet: the zones' table names each, by its bytes or `not measured`, under `notAccounted`.
- A process's frames that find no free page in the RAM ask the others for one through Cellar's
  room (`withRoom`): the processes on the same thread are made to put their cold frames out, those
  on other threads are waited for on its bell, a second at most. Where no page comes, the commit
  is refused as at the commit limit (`HeapAlloc` and `VirtualAlloc` answer NULL), and an access to
  a committed frame that finds none is a loss in the journal and the access's fault; nothing waits
  for a page without end. Cellar gives a page only at the next call of the space that holds it, so
  a process whose threads all sleep gives none.

## Sound

- 64 voices play at once.
- DirectSound 3D keeps every parameter but does not position the sound: a 3D buffer plays as with
  3D processing off.
- A DirectSound buffer's effects (SetFX) are made and driven as on Windows - a program's own DMO
  runs over what it plays - but the standard ones (echo, chorus, reverb, the equalizer and the
  rest) keep their parameters and pass the sound through unchanged, said once each
  (`roadmap/decisions.md` A264). Effects run over a span when it is unlocked and over the whole
  buffer at Play, not as the cursor reaches it. A buffer whose last reference goes does not
  release its effects: a program's own DMO keeps one reference more than on Windows.
- No capture: recording answers `DSERR_NODRIVER`.
- PlaySound plays a WAVE file, resource or image in memory of PCM (8 to 32 bits, or 32-bit float),
  A-law, mu-law, Microsoft or IMA ADPCM; GSM and MPEG audio, which Windows decodes through ACM
  codecs this build does not have, answer FALSE. No system sound is defined: a name
  (`SystemAsterisk`) is played only as a file of that name, one given by `SND_ALIAS_ID` not at all,
  and the default sound never stands in for one not found. Each is said once.
- MCI has two drivers: `waveaudio`, which plays a WAVE file (or a device named by the file, as
  `play sound.wav` opens and closes one) from and to a position in milliseconds, bytes or samples,
  with `notify` and `wait`; and the digital-video devices, for films, which go back to their start
  (`seek to start`, `play from 0`, `play repeat`) and to no other place: `seek` and `play from` refuse
  one with `MCIERR_UNSUPPORTED_FUNCTION`. A play's notice waits through
  a pause, on both. Every other type Windows
  registers (`cdaudio`, `sequencer`, `mpegvideo`) fails to load its driver, as on a machine without
  that hardware. With no capture device `record` answers `MCIERR_WAVE_INPUTSUNSUITABLE`; `save` and
  `delete` are refused and said, and `sound` answers `MCIERR_HARDWARE`, as with no default sound.
- WASAPI (`IMMDevice::Activate` for `IAudioClient`) plays in shared mode only, as XAudio2's
  redistributable and FMOD do on Vista and later: exclusive mode answers
  `AUDCLNT_E_EXCLUSIVE_MODE_NOT_ALLOWED`, as on a machine whose user has not allowed it, and a
  loopback stream is refused. Session notifications are kept and never sent: nothing outside the
  program changes its session.
  The enumerator is there from Vista on; on XP it is not registered, so a program that would play
  to an endpoint plays through DirectSound, as on XP. The endpoint is activated as IAudioClient,
  IAudioSessionManager, IAudioEndpointVolume (its master and channel levels and mute, which every
  stream plays at; -65.25 to 0 dB, `roadmap/decisions.md` A265; change notifications kept and not
  sent), and as DirectSound or DirectShow's DirectSound renderer, made through COM; IAudioClient2
  and 3, IDeviceTopology and spatial audio are not, and answer E_NOINTERFACE. DirectShow's
  renderer is made without quartz.dll being loaded as a module, as the engine's built-in classes
  are.
- Media Foundation describes media and decodes none (`roadmap/decisions.md` A238): `mfplat`'s
  attributes, media types, memory buffers, samples and events are there, and `propsys`'s
  PROPVARIANT conversions, but no source, decoder, transform or work queue. A source reader
  (`MFCreateSourceReaderFromURL`, `MFCreateSourceReaderFromByteStream`) is refused and the loss
  is said with the file's name: XNA's songs and videos through FNA (WMA, WMV) and FAudio's xWMA do
  not play. Registering a transform is refused with `E_ACCESSDENIED`.
- Video for Windows has the codecs Windows installs - Cinepak (`cvid`, decoded only), Microsoft
  Video 1 (`MSVC`, decoded only) and Microsoft RLE (`mrle`, both ways) - and a codec a game installs
  (a `Drivers32` registry value, a `[drivers32]` line of `system.ini`, or a function given to
  `ICInstall`) is loaded and sent its messages through its own `DriverProc`. DrawDib draws through
  StretchDIBits on a true-colour display: it realizes no palette. There is no MCI video device, so
  an MCIWnd is never made.

## Input

- Only keyboard, mouse and gamepads reach the program. The page's focus, visibility and lifecycle
  never do.
- A mouse or keyboard DirectInput 8 holds is registered for raw input to its hidden `DIEmWin`
  window as on Windows, over the program's own registration, which is gone once the device is let
  go of. The registration is what a program reads back; the device's own reading does not go
  through WM_INPUT. An earlier DirectInput registers nothing, as on Windows.
- DirectInput's BuildActionMap answers no dwCRC, and a key pressed with no scan code is not kept
  as byte 0 of the keyboard's state.
- A game controller made by a driver of the program's own is not there: a driver runs in the kernel,
  which there is none of. Wine's tests of DirectInput make theirs so, and check nothing here.

## Accessibility

- No UI Automation client runs beside a program (no screen reader, no test driver): in
  `UIAutomationCore.dll`, clients are never listening, events raised reach nobody, a window
  answers `WM_GETOBJECT` for UI Automation with nothing, and the provider a window is hosted
  with knows only its handle. Identifiers are answered by GUID for properties, patterns, events
  and control types; text attributes, landmarks, annotations, changes and styles answer 0.

## Displays

- The one display monitor is one physical monitor (`dxva2`'s monitor configuration API), a
  "Generic PnP Monitor" with no DDC/CI: its brightness, contrast and other settings cannot be
  read or set (`ERROR_GRAPHICS_I2C_ERROR_TRANSMITTING_DATA`).

## Network

- No raw TCP or UDP. Sockets go through the relay over WebSocket; without `network` only the
  loopback adapter exists.
- A name resolves to IPv4 addresses alone: of `getaddrinfo` and `GetAddrInfoW`'s hints, those of
  IPv6 and of the DNS (AI_V4MAPPED, AI_ALL, AI_ADDRCONFIG, AI_DNS_ONLY) are taken and change
  nothing. A name in letters past ASCII is asked as it is written, not in its DNS form. What a
  refused address leaves in the output (`inet_pton`, `WSAStringToAddress`) is not Windows'.
- The relay links tabs in one room and reaches outside hosts only from its server's allow list.
- crypt32 builds a certificate chain from the certificates it was given and the ROOT store
  (`win32.trustedRoots`); it fetches nothing, so a missing intermediate is a partial chain and
  revocation, when asked, is unknown and offline (`CRYPT_E_REVOCATION_OFFLINE` under the SSL
  policy). Only RSA signatures are verified: a certificate signed with an ECDSA key fails as
  not signature valid.
- WebKit seems to drop what came and was not read yet when a connection breaks, so a bundle's
  request goes on from further back: a server on the same machine that broke at every megabyte of
  16 MiB cost up to 393 KB a break, and sending as fast as it could it was given up on after 6
  attempts (WebKitGTK 2.52.6, one run a speed; Chrome lost nothing).
- A thread that goes round a word another is to write gives its turn, but not where it also reads
  the time-stamp counter as it looks: on one processor it may hold a thread below it for four seconds.
- `SetEvent` by a thread on the second executor does not wait for its answer: of two threads bound to
  that one processor, the one woken has the processor soon after and not by the setter's next
  instruction, though it is of a higher priority.
- `WSAPoll` waits without running an APC queued to its thread, which Windows runs during the wait;
  it runs at the thread's next alertable wait.

## Files

- The bundle is read-only. What the program writes goes into the session, kept per `id`.
- What the program writes is held in memory, all of it, where the engine's thread has no
  synchronous handle on the origin's file system (a run on the page's own thread, a browser
  without one, WebKit before 16.4): an installer that unpacks gigabytes needs them in the tab.
  Elsewhere 64 MiB of it stays in memory and the rest goes to the run's page file.
- A write larger than the memory left for it is ERROR_DISK_FULL where the run's cache has no disk.
  The unwritten pages of a mapped file make way for it, but it is held in runs of about 1 MiB,
  and pages the program keeps in place cut those short. One WriteFile of a whole mapped file, a
  machine of 128 MiB, measured in Node with no disk: 36 MiB was written and 44 MiB (64-bit) refused in a
  process in a worker of its own; 80 MiB (32-bit) and 64 MiB (64-bit) written and 88 MiB (64-bit)
  refused with one executor on the engine's thread.
- A view of 64 KiB or more of a bundle's file takes memory only for what the program touches,
  where a missing block can be had without parking: a bundle on this device, or a process in a
  worker. A smaller view, a file the program wrote and a bundle from a server read on the engine's
  own thread are read whole as they are mapped.
  Only the 64 KiB frames it may write, or wrote, count against the program's memory, so a file
  larger than the memory can be mapped whole.
- Views and handles of one file agree: a read through a handle sees every view's stores, and a
  write through one is in every view at once. What a view stores another view shows from the next
  turn of its process on, not within one. A process in a worker of its own shows what another
  process stores only in the views it maps after the other's were flushed or unmapped.
- A page of a mapped file whose bytes cannot be read, once the bundle's tries are over, is
  EXCEPTION_IN_PAGE_ERROR (STATUS_IO_DEVICE_ERROR under it) to the program and to a host call
  that reads it.

## Images (WIC)

The Windows Imaging Component (`windowscodecs.dll`, `CLSID_WICImagingFactory`) decodes, converts
and scales bitmaps for the program, .NET's WPF among them.

- Decoders: BMP, PNG, ICO, GIF, JPEG and TIFF, each frame in the pixel format Windows' decoder
  gives. A TIFF is read in strips, plain, LZW or PackBits; where a later image of it is in tiles or
  of another compression, only the images before it are frames, which is said once. DDS and JPEG XR
  are refused (`WINCODEC_ERR_COMPONENTNOTFOUND`). A decoder reads its whole stream and decodes every frame
  when it is initialized.
- Encoders: BMP, PNG, JPEG, GIF and TIFF (`roadmap/decisions.md` A263), with the resolution and
  the palette a program sets; a GIF and a TIFF have as many frames as it makes. A PNG is never
  interlaced, and its filter is ours to choose. A BMP has no V5 header, so it keeps no alpha. A JPEG
  is baseline, grey or 24 bits, at the quality and sampling asked; its other options (a turn, tables
  of the program's own, no APP0) are not done. A GIF is 8 bits by a palette the program gives, with
  no delay and no colour seen through (those are metadata). A TIFF is LZW or not compressed. What is
  not done of an option is said once as a divergence. A frame is written when it is committed.
- No JPEG XR or DDS encoder, no metadata (query readers and writers, metadata
  blocks, fast metadata encoders), no colour transforms and no embedded ICC profiles: refused, and
  said once as a divergence.
- The scaler's linear, cubic and Fant modes all average the source area under each pixel;
  nearest neighbour is the pixel under its centre. Indexed formats scale by nearest neighbour.
- Conversion covers the integer, float and half formats and CMYK (without colour management);
  fixed-point, 32bppRGBE and n-channel formats are not converted.
- The internal interfaces native WPF used on Windows (`IMILBitmap`, `IMILBitmapSource` and
  kin) are not there.
