/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The WebBrowser control's interfaces as exdisp.h, oleidl.h, ocidl.h and
 * docobj.h publish them: each IID and its methods' signatures after
 * IUnknown's, in vtable order. Data, not behaviour: `browser.js` gives the
 * methods their meaning.
 */

/**
 * @typedef {{ iid: string, methods: readonly string[], aliases?: string[] }} BrowserInterface
 */

/** IDispatch's four, which IWebBrowser2 begins with. */
const DISPATCH = Object.freeze([
    'HRESULT GetTypeInfoCount(UINT *pctinfo)',
    'HRESULT GetTypeInfo(UINT iTInfo, LCID lcid, ITypeInfo **ppTInfo)',
    'HRESULT GetIDsOfNames(REFIID riid, LPOLESTR *rgszNames, UINT cNames, LCID lcid, DISPID '
        + '*rgDispId)',
    'HRESULT Invoke(DISPID dispIdMember, REFIID riid, LCID lcid, WORD wFlags, DISPPARAMS '
        + '*pDispParams, VARIANT *pVarResult, EXCEPINFO *pExcepInfo, UINT *puArgErr)',
]);

/** IOleWindow's two, which the in-place interfaces begin with. */
const OLE_WINDOW = Object.freeze([
    'HRESULT GetWindow(HWND *phwnd)',
    'HRESULT ContextSensitiveHelp(BOOL fEnterMode)',
]);

/** @type {Record<string, BrowserInterface>} */
export const INTERFACES = {
    IWebBrowser2: {
        iid: '{D30C1661-CDAF-11D0-8A3E-00C04FC9E26E}',
        // IWebBrowser and IWebBrowserApp are its first parts, and IDispatch
        // its first four methods: one table answers for all four.
        aliases: ['{EAB22AC1-30C1-11CF-A7EB-0000C05BAE0B}',
            '{0002DF05-0000-0000-C000-000000000046}', '{00020400-0000-0000-C000-000000000046}'],
        methods: [
            ...DISPATCH,
            'HRESULT GoBack(void)',
            'HRESULT GoForward(void)',
            'HRESULT GoHome(void)',
            'HRESULT GoSearch(void)',
            'HRESULT Navigate(BSTR URL, VARIANT *Flags, VARIANT *TargetFrameName, VARIANT '
                + '*PostData, VARIANT *Headers)',
            'HRESULT Refresh(void)',
            'HRESULT Refresh2(VARIANT *Level)',
            'HRESULT Stop(void)',
            'HRESULT get_Application(IDispatch **ppApplication)',
            'HRESULT get_Parent(IDispatch **ppParent)',
            'HRESULT get_Container(IDispatch **ppContainer)',
            'HRESULT get_Document(IDispatch **ppDocument)',
            'HRESULT get_TopLevelContainer(VARIANT_BOOL *pTopLevelContainer)',
            'HRESULT get_Type(BSTR *pType)',
            'HRESULT get_Left(long *pLeft)',
            'HRESULT put_Left(long Left)',
            'HRESULT get_Top(long *pTop)',
            'HRESULT put_Top(long Top)',
            'HRESULT get_Width(long *pWidth)',
            'HRESULT put_Width(long Width)',
            'HRESULT get_Height(long *pHeight)',
            'HRESULT put_Height(long Height)',
            'HRESULT get_LocationName(BSTR *pLocationName)',
            'HRESULT get_LocationURL(BSTR *pLocationURL)',
            'HRESULT get_Busy(VARIANT_BOOL *pBusy)',
            'HRESULT Quit(void)',
            'HRESULT ClientToWindow(int *pcx, int *pcy)',
            'HRESULT PutProperty(BSTR Property, VARIANT vtValue)',
            'HRESULT GetProperty(BSTR Property, VARIANT *pvtValue)',
            'HRESULT get_Name(BSTR *pName)',
            'HRESULT get_HWND(SHANDLE_PTR *pHWND)',
            'HRESULT get_FullName(BSTR *pFullName)',
            'HRESULT get_Path(BSTR *pPath)',
            'HRESULT get_Visible(VARIANT_BOOL *pVisible)',
            'HRESULT put_Visible(VARIANT_BOOL Visible)',
            'HRESULT get_StatusBar(VARIANT_BOOL *pStatusBar)',
            'HRESULT put_StatusBar(VARIANT_BOOL StatusBar)',
            'HRESULT get_StatusText(BSTR *pStatusText)',
            'HRESULT put_StatusText(BSTR StatusText)',
            'HRESULT get_ToolBar(int *pToolBar)',
            'HRESULT put_ToolBar(int ToolBar)',
            'HRESULT get_MenuBar(VARIANT_BOOL *pMenuBar)',
            'HRESULT put_MenuBar(VARIANT_BOOL MenuBar)',
            'HRESULT get_FullScreen(VARIANT_BOOL *pFullScreen)',
            'HRESULT put_FullScreen(VARIANT_BOOL FullScreen)',
            'HRESULT Navigate2(VARIANT *URL, VARIANT *Flags, VARIANT *TargetFrameName, VARIANT '
                + '*PostData, VARIANT *Headers)',
            'HRESULT QueryStatusWB(OLECMDID cmdID, OLECMDF *pcmdf)',
            'HRESULT ExecWB(OLECMDID cmdID, OLECMDEXECOPT cmdexecopt, VARIANT *pvaIn, VARIANT '
                + '*pvaOut)',
            'HRESULT ShowBrowserBar(VARIANT *pvaClsid, VARIANT *pvarShow, VARIANT *pvarSize)',
            'HRESULT get_ReadyState(READYSTATE *pReadyState)',
            'HRESULT get_Offline(VARIANT_BOOL *pOffline)',
            'HRESULT put_Offline(VARIANT_BOOL Offline)',
            'HRESULT get_Silent(VARIANT_BOOL *pSilent)',
            'HRESULT put_Silent(VARIANT_BOOL Silent)',
            'HRESULT get_RegisterAsBrowser(VARIANT_BOOL *pRegisterAsBrowser)',
            'HRESULT put_RegisterAsBrowser(VARIANT_BOOL RegisterAsBrowser)',
            'HRESULT get_RegisterAsDropTarget(VARIANT_BOOL *pRegisterAsDropTarget)',
            'HRESULT put_RegisterAsDropTarget(VARIANT_BOOL RegisterAsDropTarget)',
            'HRESULT get_TheaterMode(VARIANT_BOOL *pTheaterMode)',
            'HRESULT put_TheaterMode(VARIANT_BOOL TheaterMode)',
            'HRESULT get_AddressBar(VARIANT_BOOL *pAddressBar)',
            'HRESULT put_AddressBar(VARIANT_BOOL AddressBar)',
            'HRESULT get_Resizable(VARIANT_BOOL *pResizable)',
            'HRESULT put_Resizable(VARIANT_BOOL Resizable)',
        ],
    },
    IOleObject: {
        iid: '{00000112-0000-0000-C000-000000000046}',
        methods: [
            'HRESULT SetClientSite(IOleClientSite *pClientSite)',
            'HRESULT GetClientSite(IOleClientSite **ppClientSite)',
            'HRESULT SetHostNames(LPCOLESTR szContainerApp, LPCOLESTR szContainerObj)',
            'HRESULT Close(DWORD dwSaveOption)',
            'HRESULT SetMoniker(DWORD dwWhichMoniker, IMoniker *pmk)',
            'HRESULT GetMoniker(DWORD dwAssign, DWORD dwWhichMoniker, IMoniker **ppmk)',
            'HRESULT InitFromData(IDataObject *pDataObject, BOOL fCreation, DWORD dwReserved)',
            'HRESULT GetClipboardData(DWORD dwReserved, IDataObject **ppDataObject)',
            'HRESULT DoVerb(LONG iVerb, LPMSG lpmsg, IOleClientSite *pActiveSite, LONG lindex, '
                + 'HWND hwndParent, LPCRECT lprcPosRect)',
            'HRESULT EnumVerbs(IEnumOLEVERB **ppEnumOleVerb)',
            'HRESULT Update(void)',
            'HRESULT IsUpToDate(void)',
            'HRESULT GetUserClassID(CLSID *pClsid)',
            'HRESULT GetUserType(DWORD dwFormOfType, LPOLESTR *pszUserType)',
            'HRESULT SetExtent(DWORD dwDrawAspect, SIZEL *psizel)',
            'HRESULT GetExtent(DWORD dwDrawAspect, SIZEL *psizel)',
            'HRESULT Advise(IAdviseSink *pAdvSink, DWORD *pdwConnection)',
            'HRESULT Unadvise(DWORD dwConnection)',
            'HRESULT EnumAdvise(IEnumSTATDATA **ppenumAdvise)',
            'HRESULT GetMiscStatus(DWORD dwAspect, DWORD *pdwStatus)',
            'HRESULT SetColorScheme(LOGPALETTE *pLogpal)',
        ],
    },
    IOleInPlaceObject: {
        iid: '{00000113-0000-0000-C000-000000000046}',
        aliases: ['{00000114-0000-0000-C000-000000000046}'],
        methods: [
            ...OLE_WINDOW,
            'HRESULT InPlaceDeactivate(void)',
            'HRESULT UIDeactivate(void)',
            'HRESULT SetObjectRects(LPCRECT lprcPosRect, LPCRECT lprcClipRect)',
            'HRESULT ReactivateAndUndo(void)',
        ],
    },
    IOleInPlaceActiveObject: {
        iid: '{00000117-0000-0000-C000-000000000046}',
        methods: [
            ...OLE_WINDOW,
            'HRESULT TranslateAccelerator(LPMSG lpmsg)',
            'HRESULT OnFrameWindowActivate(BOOL fActivate)',
            'HRESULT OnDocWindowActivate(BOOL fActivate)',
            'HRESULT ResizeBorder(LPCRECT prcBorder, IOleInPlaceUIWindow *pUIWindow, BOOL '
                + 'fFrameWindow)',
            'HRESULT EnableModeless(BOOL fEnable)',
        ],
    },
    IOleControl: {
        iid: '{B196B288-BAB4-101A-B69C-00AA00341D07}',
        methods: [
            'HRESULT GetControlInfo(CONTROLINFO *pCI)',
            'HRESULT OnMnemonic(MSG *pMsg)',
            'HRESULT OnAmbientPropertyChange(DISPID dispID)',
            'HRESULT FreezeEvents(BOOL bFreeze)',
        ],
    },
    IViewObject2: {
        iid: '{00000127-0000-0000-C000-000000000046}',
        aliases: ['{0000010D-0000-0000-C000-000000000046}'],
        methods: [
            'HRESULT Draw(DWORD dwDrawAspect, LONG lindex, void *pvAspect, DVTARGETDEVICE '
                + '*ptd, HDC hdcTargetDev, HDC hdcDraw, LPCRECTL lprcBounds, LPCRECTL '
                + 'lprcWBounds, BOOL (STDMETHODCALLTYPE *pfnContinue)(ULONG_PTR), ULONG_PTR '
                + 'dwContinue)',
            'HRESULT GetColorSet(DWORD dwDrawAspect, LONG lindex, void *pvAspect, '
                + 'DVTARGETDEVICE *ptd, HDC hicTargetDev, LOGPALETTE **ppColorSet)',
            'HRESULT Freeze(DWORD dwDrawAspect, LONG lindex, void *pvAspect, DWORD *pdwFreeze)',
            'HRESULT Unfreeze(DWORD dwFreeze)',
            'HRESULT SetAdvise(DWORD aspects, DWORD advf, IAdviseSink *pAdvSink)',
            'HRESULT GetAdvise(DWORD *pAspects, DWORD *pAdvf, IAdviseSink **ppAdvSink)',
            'HRESULT GetExtent(DWORD dwDrawAspect, LONG lindex, DVTARGETDEVICE *ptd, LPSIZEL '
                + 'lpsizel)',
        ],
    },
    IPersistStreamInit: {
        iid: '{7FD52380-4E07-101B-AE2D-08002B2EC713}',
        aliases: ['{0000010C-0000-0000-C000-000000000046}'],
        methods: [
            'HRESULT GetClassID(CLSID *pClassID)',
            'HRESULT IsDirty(void)',
            'HRESULT Load(IStream *pStm)',
            'HRESULT Save(IStream *pStm, BOOL fClearDirty)',
            'HRESULT GetSizeMax(ULARGE_INTEGER *pCbSize)',
            'HRESULT InitNew(void)',
        ],
    },
    IPersistStorage: {
        iid: '{0000010A-0000-0000-C000-000000000046}',
        methods: [
            'HRESULT GetClassID(CLSID *pClassID)',
            'HRESULT IsDirty(void)',
            'HRESULT InitNew(IStorage *pStg)',
            'HRESULT Load(IStorage *pStg)',
            'HRESULT Save(IStorage *pStgSave, BOOL fSameAsLoad)',
            'HRESULT SaveCompleted(IStorage *pStgNew)',
            'HRESULT HandsOffStorage(void)',
        ],
    },
    IProvideClassInfo2: {
        iid: '{A6BC3AC0-DBAA-11CE-9DE3-00AA004BB851}',
        aliases: ['{B196B283-BAB4-101A-B69C-00AA00341D07}'],
        methods: [
            'HRESULT GetClassInfo(ITypeInfo **ppTI)',
            'HRESULT GetGUID(DWORD dwGuidKind, GUID *pGUID)',
        ],
    },
    IConnectionPointContainer: {
        iid: '{B196B284-BAB4-101A-B69C-00AA00341D07}',
        methods: [
            'HRESULT EnumConnectionPoints(IEnumConnectionPoints **ppEnum)',
            'HRESULT FindConnectionPoint(REFIID riid, IConnectionPoint **ppCP)',
        ],
    },
    IServiceProvider: {
        iid: '{6D5140C1-7436-11CE-8034-00AA006009FA}',
        methods: [
            'HRESULT QueryService(REFGUID guidService, REFIID riid, void **ppvObject)',
        ],
    },
    IOleCommandTarget: {
        iid: '{B722BCCB-4E68-101B-A2BC-00AA00404770}',
        methods: [
            'HRESULT QueryStatus(const GUID *pguidCmdGroup, ULONG cCmds, OLECMD *prgCmds, '
                + 'OLECMDTEXT *pCmdText)',
            'HRESULT Exec(const GUID *pguidCmdGroup, DWORD nCmdID, DWORD nCmdexecopt, VARIANT '
                + '*pvaIn, VARIANT *pvaOut)',
        ],
    },
};

/** IConnectionPoint, each of the control's event sources. */
export const CONNECTION_POINT = /** @type {BrowserInterface} */ ({
    iid: '{B196B286-BAB4-101A-B69C-00AA00341D07}',
    methods: [
        'HRESULT GetConnectionInterface(IID *pIID)',
        'HRESULT GetConnectionPointContainer(IConnectionPointContainer **ppCPC)',
        'HRESULT Advise(IUnknown *pUnkSink, DWORD *pdwCookie)',
        'HRESULT Unadvise(DWORD dwCookie)',
        'HRESULT EnumConnections(IEnumConnections **ppEnum)',
    ],
});

/** The classes: the control, and the version 1 control IE 3 made. */
export const CLSID_WEB_BROWSER = '{8856F961-340A-11D0-A96B-00C04FD705A2}';
export const CLSID_WEB_BROWSER_V1 = '{EAB22AC3-30C1-11CF-A7EB-0000C05BAE0B}';

/** The event interfaces a sink is advised on. */
export const DIID_DWEB_BROWSER_EVENTS2 = '{34A715A0-6587-11D0-924A-0020AFC7AC4D}';
export const DIID_DWEB_BROWSER_EVENTS = '{EAB22AC2-30C1-11CF-A7EB-0000C05BAE0B}';
export const IID_IPROPERTY_NOTIFY_SINK = '{9BFBBC02-EFF1-101A-84ED-00AA00341D07}';

/** The client site's interfaces the control asks for. */
export const IID_IOLE_IN_PLACE_SITE = '{00000119-0000-0000-C000-000000000046}';
export const IID_IDISPATCH = '{00020400-0000-0000-C000-000000000046}';

export const IID_IOLE_WINDOW = '{00000114-0000-0000-C000-000000000046}';
export const IID_IOLE_CONTROL_SITE = '{B196B289-BAB4-101A-B69C-00AA00341D07}';
export const IID_IOLE_COMMAND_TARGET = '{B722BCCB-4E68-101B-A2BC-00AA00404770}';

/** The in-place site's methods by vtable slot (IOleWindow's first). */
export const IN_PLACE_SITE = Object.freeze({ GetWindow: 3, CanInPlaceActivate: 5,
    OnInPlaceActivate: 6, OnUIActivate: 7, GetWindowContext: 8, OnUIDeactivate: 10,
    OnInPlaceDeactivate: 11 });

/** The client site's, the frame's (and the document window's) and the control site's. */
export const CLIENT_SITE = Object.freeze({ GetContainer: 5, ShowObject: 6 });
export const IN_PLACE_FRAME = Object.freeze({ GetWindow: 3, SetActiveObject: 8, SetMenu: 10,
    SetStatusText: 12, EnableModeless: 13 });
export const CONTROL_SITE = Object.freeze({ OnFocus: 8 });

/** The ambient properties the control reads of its site when it is given one. */
export const DISPID_AMBIENT = Object.freeze({ USERMODE: -709, OFFLINEIFNOTCONNECTED: -5501,
    SILENT: -5502 });

/** DWebBrowserEvents2's DISPIDs (exdispid.h). */
export const DISPID = Object.freeze({
    STATUSTEXTCHANGE: 102,
    DOWNLOADCOMPLETE: 104,
    COMMANDSTATECHANGE: 105,
    DOWNLOADBEGIN: 106,
    PROGRESSCHANGE: 108,
    TITLECHANGE: 113,
    BEFORENAVIGATE2: 250,
    NAVIGATECOMPLETE2: 252,
    DOCUMENTCOMPLETE: 259,
    // DWebBrowserEvents, version 1's.
    BEFORENAVIGATE: 100,
    NAVIGATECOMPLETE: 101,
    // IPropertyNotifySink's subject: the ready state.
    READYSTATE: -525,
});
