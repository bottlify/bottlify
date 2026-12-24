/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { SHLWAPI_NAMED_ORDINALS } from './ordinals.js';
import { DATABLOCK_ORDINALS } from './datablocks.js';
import { partsOf } from '../../../system/signature.js';

/**
 * The exports of shlwapi that are nothing but another library's function under
 * a number: the "Wrap" functions a program of the Windows 9x era imports by
 * ordinal to call a wide-character API that system did not have, which here
 * (and on every system since) are the library's own function.
 *
 * Each is [ordinal, the library whose function it is, its signature, and the name
 * it has there where that is not the wrapper's own without "Wrap"]. The signature is
 * the target's prototype under the wrapper's name.
 *
 * @type {readonly (readonly [number, string, string, string?])[]}
 */
const WRAPPERS = [
    [25, 'USER32.dll', 'BOOL IsCharAlphaWrapW(WCHAR ch)'],
    [26, 'USER32.dll', 'BOOL IsCharUpperWrapW(WCHAR ch)'],
    [27, 'USER32.dll', 'BOOL IsCharLowerWrapW(WCHAR ch)'],
    [28, 'USER32.dll', 'BOOL IsCharAlphaNumericWrapW(WCHAR ch)'],
    [36, 'USER32.dll', 'BOOL AppendMenuWrapW(HMENU hMenu, UINT uFlags, UINT_PTR uIDNewItem, '
        + 'LPCWSTR lpNewItem)'],
    [37, 'USER32.dll', 'LRESULT CallWindowProcWrapW(WNDPROC lpPrevWndFunc, HWND hWnd, UINT Msg, '
        + 'WPARAM wParam, LPARAM lParam)'],
    [38, 'USER32.dll', 'LPWSTR CharLowerWrapW(LPWSTR lpsz)'],
    [39, 'USER32.dll', 'DWORD CharLowerBuffWrapW(LPWSTR lpsz, DWORD cchLength)'],
    [40, 'USER32.dll', 'LPWSTR CharNextWrapW(LPCWSTR lpsz)'],
    [41, 'USER32.dll', 'LPWSTR CharPrevWrapW(LPCWSTR lpszStart, LPCWSTR lpszCurrent)'],
    [42, 'USER32.dll', 'BOOL CharToOemWrapW(LPCWSTR pSrc, LPSTR pDst)'],
    [43, 'USER32.dll', 'LPWSTR CharUpperWrapW(LPWSTR lpsz)'],
    [44, 'USER32.dll', 'DWORD CharUpperBuffWrapW(LPWSTR lpsz, DWORD cchLength)'],
    [45, 'KERNEL32.dll', 'int CompareStringWrapW(LCID Locale, DWORD dwCmpFlags, LPCWSTR lpString1, '
        + 'int cchCount1, LPCWSTR lpString2, int cchCount2)'],
    [46, 'USER32.dll', 'int CopyAcceleratorTableWrapW(HACCEL hAccelSrc, LPACCEL lpAccelDst, '
        + 'int cAccelEntries)'],
    [47, 'USER32.dll', 'HACCEL CreateAcceleratorTableWrapW(LPACCEL paccel, int cAccel)'],
    [48, 'GDI32.dll', 'HDC CreateDCWrapW(LPCWSTR pwszDriver, LPCWSTR pwszDevice, LPCWSTR pszPort, '
        + 'const DEVMODEW *pdm)'],
    [49, 'USER32.dll', 'HWND CreateDialogParamWrapW(HINSTANCE hInstance, LPCWSTR lpTemplateName, '
        + 'HWND hWndParent, DLGPROC lpDialogFunc, LPARAM dwInitParam)'],
    [50, 'KERNEL32.dll', 'BOOL CreateDirectoryWrapW(LPCWSTR lpPathName, '
        + 'LPSECURITY_ATTRIBUTES lpSecurityAttributes)'],
    [51, 'KERNEL32.dll', 'HANDLE CreateEventWrapW(LPSECURITY_ATTRIBUTES lpEventAttributes, '
        + 'BOOL bManualReset, BOOL bInitialState, LPCWSTR lpName)'],
    [52, 'KERNEL32.dll', 'HANDLE CreateFileWrapW(LPCWSTR lpFileName, DWORD dwDesiredAccess, '
        + 'DWORD dwShareMode, LPSECURITY_ATTRIBUTES lpSecurityAttributes, '
        + 'DWORD dwCreationDisposition, DWORD dwFlagsAndAttributes, HANDLE hTemplateFile)'],
    [53, 'GDI32.dll', 'HFONT CreateFontIndirectWrapW(const LOGFONTW *lplf)'],
    [54, 'GDI32.dll', 'HDC CreateICWrapW(LPCWSTR pszDriver, LPCWSTR pszDevice, LPCWSTR pszPort, '
        + 'const DEVMODEW *pdm)'],
    [55, 'USER32.dll', 'HWND CreateWindowExWrapW(DWORD dwExStyle, LPCWSTR lpClassName, '
        + 'LPCWSTR lpWindowName, DWORD dwStyle, int X, int Y, int nWidth, int nHeight, '
        + 'HWND hWndParent, HMENU hMenu, HINSTANCE hInstance, LPVOID lpParam)'],
    [56, 'USER32.dll', 'LRESULT DefWindowProcWrapW(HWND hWnd, UINT Msg, WPARAM wParam, '
        + 'LPARAM lParam)'],
    [57, 'KERNEL32.dll', 'BOOL DeleteFileWrapW(LPCWSTR lpFileName)'],
    [58, 'USER32.dll', 'INT_PTR DialogBoxIndirectParamWrapW(HINSTANCE hInstance, '
        + 'LPCDLGTEMPLATEW hDialogTemplate, HWND hWndParent, DLGPROC lpDialogFunc, '
        + 'LPARAM dwInitParam)'],
    [59, 'USER32.dll', 'INT_PTR DialogBoxParamWrapW(HINSTANCE hInstance, LPCWSTR lpTemplateName, '
        + 'HWND hWndParent, DLGPROC lpDialogFunc, LPARAM dwInitParam)'],
    [60, 'USER32.dll', 'LRESULT DispatchMessageWrapW(const MSG *lpMsg)'],
    [61, 'USER32.dll', 'int DrawTextWrapW(HDC hdc, LPCWSTR lpchText, int cchText, LPRECT lprc, '
        + 'UINT format)'],
    [62, 'GDI32.dll', 'int EnumFontFamiliesWrapW(HDC hdc, LPCWSTR lpLogfont, FONTENUMPROCW lpProc, '
        + 'LPARAM lParam)'],
    [63, 'GDI32.dll', 'int EnumFontFamiliesExWrapW(HDC hdc, LPLOGFONTW lpLogfont, '
        + 'FONTENUMPROCW lpProc, LPARAM lParam, DWORD dwFlags)'],
    [64, 'KERNEL32.dll', 'BOOL EnumResourceNamesWrapW(HMODULE hModule, LPCWSTR lpType, '
        + 'ENUMRESNAMEPROCW lpEnumFunc, LONG_PTR lParam)'],
    [65, 'KERNEL32.dll', 'HANDLE FindFirstFileWrapW(LPCWSTR lpFileName, '
        + 'LPWIN32_FIND_DATAW lpFindFileData)'],
    [66, 'KERNEL32.dll', 'HRSRC FindResourceWrapW(HMODULE hModule, LPCWSTR lpName, '
        + 'LPCWSTR lpType)'],
    [67, 'USER32.dll', 'HWND FindWindowWrapW(LPCWSTR lpClassName, LPCWSTR lpWindowName)'],
    [68, 'KERNEL32.dll', 'DWORD FormatMessageWrapW(DWORD dwFlags, LPCVOID lpSource, '
        + 'DWORD dwMessageId, DWORD dwLanguageId, LPWSTR lpBuffer, DWORD nSize, '
        + 'va_list *Arguments)'],
    [69, 'USER32.dll', 'BOOL GetClassInfoWrapW(HINSTANCE hInstance, LPCWSTR lpClassName, '
        + 'LPWNDCLASSW lpWndClass)'],
    [70, 'USER32.dll', 'DWORD GetClassLongWrapW(HWND hWnd, int nIndex)'],
    [71, 'USER32.dll', 'int GetClassNameWrapW(HWND hWnd, LPWSTR lpClassName, int nMaxCount)'],
    [72, 'USER32.dll', 'int GetClipboardFormatNameWrapW(UINT format, LPWSTR lpszFormatName, '
        + 'int cchMaxCount)'],
    [73, 'KERNEL32.dll', 'DWORD GetCurrentDirectoryWrapW(DWORD nBufferLength, LPWSTR lpBuffer)'],
    [74, 'USER32.dll', 'UINT GetDlgItemTextWrapW(HWND hDlg, int nIDDlgItem, LPWSTR lpString, '
        + 'int cchMax)'],
    [75, 'KERNEL32.dll', 'DWORD GetFileAttributesWrapW(LPCWSTR lpFileName)'],
    [76, 'KERNEL32.dll', 'DWORD GetFullPathNameWrapW(LPCWSTR lpFileName, DWORD nBufferLength, '
        + 'LPWSTR lpBuffer, LPWSTR *lpFilePart)'],
    [77, 'KERNEL32.dll', 'int GetLocaleInfoWrapW(LCID Locale, LCTYPE LCType, LPWSTR lpLCData, '
        + 'int cchData)'],
    [78, 'USER32.dll', 'int GetMenuStringWrapW(HMENU hMenu, UINT uIDItem, LPWSTR lpString, '
        + 'int cchMax, UINT flags)'],
    [79, 'USER32.dll', 'BOOL GetMessageWrapW(LPMSG lpMsg, HWND hWnd, UINT wMsgFilterMin, '
        + 'UINT wMsgFilterMax)'],
    [80, 'KERNEL32.dll', 'DWORD GetModuleFileNameWrapW(HMODULE hModule, LPWSTR lpFilename, '
        + 'DWORD nSize)'],
    [81, 'KERNEL32.dll', 'UINT GetSystemDirectoryWrapW(LPWSTR lpBuffer, UINT uSize)'],
    [82, 'KERNEL32.dll', 'DWORD SearchPathWrapW(LPCWSTR lpPath, LPCWSTR lpFileName, '
        + 'LPCWSTR lpExtension, DWORD nBufferLength, LPWSTR lpBuffer, LPWSTR *lpFilePart)'],
    [83, 'KERNEL32.dll', 'HMODULE GetModuleHandleWrapW(LPCWSTR lpModuleName)'],
    [84, 'GDI32.dll', 'int GetObjectWrapW(HANDLE h, int c, LPVOID pv)'],
    [85, 'KERNEL32.dll', 'UINT GetPrivateProfileIntWrapW(LPCWSTR lpAppName, LPCWSTR lpKeyName, '
        + 'INT nDefault, LPCWSTR lpFileName)'],
    [86, 'KERNEL32.dll', 'DWORD GetProfileStringWrapW(LPCWSTR lpAppName, LPCWSTR lpKeyName, '
        + 'LPCWSTR lpDefault, LPWSTR lpReturnedString, DWORD nSize)'],
    [87, 'USER32.dll', 'HANDLE GetPropWrapW(HWND hWnd, LPCWSTR lpString)'],
    [88, 'KERNEL32.dll', 'BOOL GetStringTypeExWrapW(LCID Locale, DWORD dwInfoType, '
        + 'LPCWCH lpSrcStr, int cchSrc, LPWORD lpCharType)'],
    [89, 'KERNEL32.dll', 'UINT GetTempFileNameWrapW(LPCWSTR lpPathName, LPCWSTR lpPrefixString, '
        + 'UINT uUnique, LPWSTR lpTempFileName)'],
    [90, 'KERNEL32.dll', 'DWORD GetTempPathWrapW(DWORD nBufferLength, LPWSTR lpBuffer)'],
    [91, 'GDI32.dll', 'BOOL GetTextExtentPoint32WrapW(HDC hdc, LPCWSTR lpString, int c, '
        + 'LPSIZE psizl)'],
    [92, 'GDI32.dll', 'int GetTextFaceWrapW(HDC hdc, int c, LPWSTR lpName)'],
    [93, 'GDI32.dll', 'BOOL GetTextMetricsWrapW(HDC hdc, LPTEXTMETRICW lptm)'],
    [94, 'USER32.dll', 'LONG GetWindowLongWrapW(HWND hWnd, int nIndex)'],
    [95, 'USER32.dll', 'int GetWindowTextWrapW(HWND hWnd, LPWSTR lpString, int nMaxCount)'],
    [96, 'USER32.dll', 'int GetWindowTextLengthWrapW(HWND hWnd)'],
    [97, 'KERNEL32.dll', 'UINT GetWindowsDirectoryWrapW(LPWSTR lpBuffer, UINT uSize)'],
    [98, 'USER32.dll', 'BOOL InsertMenuWrapW(HMENU hMenu, UINT uPosition, UINT uFlags, '
        + 'UINT_PTR uIDNewItem, LPCWSTR lpNewItem)'],
    [99, 'USER32.dll', 'BOOL IsDialogMessageWrapW(HWND hDlg, LPMSG lpMsg)'],
    [100, 'USER32.dll', 'HACCEL LoadAcceleratorsWrapW(HINSTANCE hInstance, LPCWSTR lpTableName)'],
    [101, 'USER32.dll', 'HBITMAP LoadBitmapWrapW(HINSTANCE hInstance, LPCWSTR lpBitmapName)'],
    [102, 'USER32.dll', 'HCURSOR LoadCursorWrapW(HINSTANCE hInstance, LPCWSTR lpCursorName)'],
    [103, 'USER32.dll', 'HICON LoadIconWrapW(HINSTANCE hInstance, LPCWSTR lpIconName)'],
    [104, 'USER32.dll', 'HANDLE LoadImageWrapW(HINSTANCE hInst, LPCWSTR name, UINT type, int cx, '
        + 'int cy, UINT fuLoad)'],
    [105, 'KERNEL32.dll', 'HMODULE LoadLibraryExWrapW(LPCWSTR lpLibFileName, HANDLE hFile, '
        + 'DWORD dwFlags)'],
    [106, 'USER32.dll', 'HMENU LoadMenuWrapW(HINSTANCE hInstance, LPCWSTR lpMenuName)'],
    [107, 'USER32.dll', 'int LoadStringWrapW(HINSTANCE hInstance, UINT uID, LPWSTR lpBuffer, '
        + 'int cchBufferMax)'],
    [108, 'USER32.dll', 'int MessageBoxIndirectWrapW(const MSGBOXPARAMSW *lpmbp)'],
    [109, 'USER32.dll', 'BOOL ModifyMenuWrapW(HMENU hMnu, UINT uPosition, UINT uFlags, '
        + 'UINT_PTR uIDNewItem, LPCWSTR lpNewItem)'],
    [110, 'GDI32.dll', 'BOOL GetCharWidth32WrapW(HDC hdc, UINT iFirst, UINT iLast, '
        + 'LPINT lpBuffer)'],
    [111, 'GDI32.dll', 'DWORD GetCharacterPlacementWrapW(HDC hdc, LPCWSTR lpString, int nCount, '
        + 'int nMexExtent, LPGCP_RESULTSW lpResults, DWORD dwFlags)'],
    [112, 'KERNEL32.dll', 'BOOL CopyFileWrapW(LPCWSTR lpExistingFileName, LPCWSTR lpNewFileName, '
        + 'BOOL bFailIfExists)'],
    [113, 'KERNEL32.dll', 'BOOL MoveFileWrapW(LPCWSTR lpExistingFileName, LPCWSTR lpNewFileName)'],
    [114, 'USER32.dll', 'BOOL OemToCharWrapW(LPCSTR pSrc, LPWSTR pDst)'],
    [115, 'KERNEL32.dll', 'void OutputDebugStringWrapW(LPCWSTR lpOutputString)'],
    [116, 'USER32.dll', 'BOOL PeekMessageWrapW(LPMSG lpMsg, HWND hWnd, UINT wMsgFilterMin, '
        + 'UINT wMsgFilterMax, UINT wRemoveMsg)'],
    [117, 'USER32.dll', 'BOOL PostMessageWrapW(HWND hWnd, UINT Msg, WPARAM wParam, LPARAM lParam)'],
    [118, 'USER32.dll', 'BOOL PostThreadMessageWrapW(DWORD idThread, UINT Msg, WPARAM wParam, '
        + 'LPARAM lParam)'],
    [119, 'ADVAPI32.dll', 'LSTATUS RegCreateKeyWrapW(HKEY hKey, LPCWSTR lpSubKey, '
        + 'PHKEY phkResult)'],
    [120, 'ADVAPI32.dll', 'LSTATUS RegCreateKeyExWrapW(HKEY hKey, LPCWSTR lpSubKey, '
        + 'DWORD Reserved, LPWSTR lpClass, DWORD dwOptions, REGSAM samDesired, '
        + 'const LPSECURITY_ATTRIBUTES lpSecurityAttributes, PHKEY phkResult, '
        + 'LPDWORD lpdwDisposition)'],
    [121, 'ADVAPI32.dll', 'LSTATUS RegDeleteKeyWrapW(HKEY hKey, LPCWSTR lpSubKey)'],
    [122, 'ADVAPI32.dll', 'LSTATUS RegEnumKeyWrapW(HKEY hKey, DWORD dwIndex, LPWSTR lpName, '
        + 'DWORD cchName)'],
    [123, 'ADVAPI32.dll', 'LSTATUS RegEnumKeyExWrapW(HKEY hKey, DWORD dwIndex, LPWSTR lpName, '
        + 'LPDWORD lpcchName, LPDWORD lpReserved, LPWSTR lpClass, LPDWORD lpcchClass, '
        + 'PFILETIME lpftLastWriteTime)'],
    [124, 'ADVAPI32.dll', 'LSTATUS RegOpenKeyWrapW(HKEY hKey, LPCWSTR lpSubKey, PHKEY phkResult)'],
    [125, 'ADVAPI32.dll', 'LSTATUS RegOpenKeyExWrapW(HKEY hKey, LPCWSTR lpSubKey, DWORD ulOptions, '
        + 'REGSAM samDesired, PHKEY phkResult)'],
    [126, 'ADVAPI32.dll', 'LSTATUS RegQueryInfoKeyWrapW(HKEY hKey, LPWSTR lpClass, '
        + 'LPDWORD lpcchClass, LPDWORD lpReserved, LPDWORD lpcSubKeys, LPDWORD lpcbMaxSubKeyLen, '
        + 'LPDWORD lpcbMaxClassLen, LPDWORD lpcValues, LPDWORD lpcbMaxValueNameLen, '
        + 'LPDWORD lpcbMaxValueLen, LPDWORD lpcbSecurityDescriptor, PFILETIME lpftLastWriteTime)'],
    [127, 'ADVAPI32.dll', 'LSTATUS RegQueryValueWrapW(HKEY hKey, LPCWSTR lpSubKey, LPWSTR lpData, '
        + 'PLONG lpcbData)'],
    [128, 'ADVAPI32.dll', 'LSTATUS RegQueryValueExWrapW(HKEY hKey, LPCWSTR lpValueName, '
        + 'LPDWORD lpReserved, LPDWORD lpType, LPBYTE lpData, LPDWORD lpcbData)'],
    [129, 'ADVAPI32.dll', 'LSTATUS RegSetValueWrapW(HKEY hKey, LPCWSTR lpSubKey, DWORD dwType, '
        + 'LPCWSTR lpData, DWORD cbData)'],
    [130, 'ADVAPI32.dll', 'LSTATUS RegSetValueExWrapW(HKEY hKey, LPCWSTR lpValueName, '
        + 'DWORD Reserved, DWORD dwType, const BYTE *lpData, DWORD cbData)'],
    [131, 'USER32.dll', 'ATOM RegisterClassWrapW(const WNDCLASSW *lpWndClass)'],
    [132, 'USER32.dll', 'UINT RegisterClipboardFormatWrapW(LPCWSTR lpszFormat)'],
    [133, 'USER32.dll', 'UINT RegisterWindowMessageWrapW(LPCWSTR lpString)'],
    [134, 'USER32.dll', 'HANDLE RemovePropWrapW(HWND hWnd, LPCWSTR lpString)'],
    [135, 'USER32.dll', 'LRESULT SendDlgItemMessageWrapW(HWND hDlg, int nIDDlgItem, UINT Msg, '
        + 'WPARAM wParam, LPARAM lParam)'],
    [136, 'USER32.dll', 'LRESULT SendMessageWrapW(HWND hWnd, UINT Msg, WPARAM wParam, '
        + 'LPARAM lParam)'],
    [137, 'KERNEL32.dll', 'BOOL SetCurrentDirectoryWrapW(LPCWSTR lpPathName)'],
    [138, 'USER32.dll', 'BOOL SetDlgItemTextWrapW(HWND hDlg, int nIDDlgItem, LPCWSTR lpString)'],
    [139, 'USER32.dll', 'BOOL SetMenuItemInfoWrapW(HMENU hmenu, UINT item, BOOL fByPositon, '
        + 'LPCMENUITEMINFOW lpmii)'],
    [140, 'USER32.dll', 'BOOL SetPropWrapW(HWND hWnd, LPCWSTR lpString, HANDLE hData)'],
    [141, 'USER32.dll', 'LONG SetWindowLongWrapW(HWND hWnd, int nIndex, LONG dwNewLong)'],
    [142, 'USER32.dll', 'HHOOK SetWindowsHookExWrapW(int idHook, HOOKPROC lpfn, HINSTANCE hmod, '
        + 'DWORD dwThreadId)'],
    [143, 'USER32.dll', 'BOOL SetWindowTextWrapW(HWND hWnd, LPCWSTR lpString)'],
    [144, 'GDI32.dll', 'int StartDocWrapW(HDC hdc, const DOCINFOW *lpdi)'],
    [145, 'USER32.dll', 'BOOL SystemParametersInfoWrapW(UINT uiAction, UINT uiParam, '
        + 'PVOID pvParam, UINT fWinIni)'],
    [146, 'USER32.dll', 'int TranslateAcceleratorWrapW(HWND hWnd, HACCEL hAccTable, LPMSG lpMsg)'],
    [147, 'USER32.dll', 'BOOL UnregisterClassWrapW(LPCWSTR lpClassName, HINSTANCE hInstance)'],
    [148, 'USER32.dll', 'SHORT VkKeyScanWrapW(WCHAR ch)'],
    [149, 'USER32.dll', 'BOOL WinHelpWrapW(HWND hWndMain, LPCWSTR lpszHelp, UINT uCommand, '
        + 'ULONG_PTR dwData)'],
    [150, 'USER32.dll', 'int wvsprintfWrapW(LPWSTR lpOutput, LPCWSTR lpFmt, va_list arglist)'],
    [159, 'KERNEL32.dll', 'int CompareStringAltW(LCID Locale, DWORD dwCmpFlags, LPCWSTR lpString1, '
        + 'int cchCount1, LPCWSTR lpString2, int cchCount2)', 'CompareStringW'],
    [298, 'KERNEL32.dll', 'BOOL WritePrivateProfileStringWrapW(LPCWSTR lpAppName, '
        + 'LPCWSTR lpKeyName, LPCWSTR lpString, LPCWSTR lpFileName)'],
    [299, 'GDI32.dll', 'BOOL ExtTextOutWrapW(HDC hdc, int x, int y, UINT options, '
        + 'const RECT *lprect, LPCWSTR lpString, UINT c, const INT *lpDx)'],
    [300, 'GDI32.dll', 'HFONT CreateFontWrapW(int cHeight, int cWidth, int cEscapement, '
        + 'int cOrientation, int cWeight, DWORD bItalic, DWORD bUnderline, DWORD bStrikeOut, '
        + 'DWORD iCharSet, DWORD iOutPrecision, DWORD iClipPrecision, DWORD iQuality, '
        + 'DWORD iPitchAndFamily, LPCWSTR pszFaceName)'],
    [301, 'USER32.dll', 'int DrawTextExWrapW(HDC hdc, LPWSTR lpchText, int cchText, LPRECT lprc, '
        + 'UINT format, LPDRAWTEXTPARAMS lpdtp)'],
    [302, 'USER32.dll', 'BOOL GetMenuItemInfoWrapW(HMENU hmenu, UINT item, BOOL fByPosition, '
        + 'LPMENUITEMINFOW lpmii)'],
    [303, 'USER32.dll', 'BOOL InsertMenuItemWrapW(HMENU hmenu, UINT item, BOOL fByPosition, '
        + 'LPCMENUITEMINFOW lpmi)'],
    [304, 'GDI32.dll', 'HDC CreateMetaFileWrapW(LPCWSTR pszFile)'],
    [305, 'KERNEL32.dll', 'HANDLE CreateMutexWrapW(LPSECURITY_ATTRIBUTES lpMutexAttributes, '
        + 'BOOL bInitialOwner, LPCWSTR lpName)'],
    [306, 'KERNEL32.dll', 'DWORD ExpandEnvironmentStringsWrapW(LPCWSTR lpSrc, LPWSTR lpDst, '
        + 'DWORD nSize)'],
    [307, 'KERNEL32.dll', 'HANDLE CreateSemaphoreWrapW('
        + 'LPSECURITY_ATTRIBUTES lpSemaphoreAttributes, LONG lInitialCount, '
        + 'LONG lMaximumCount, LPCWSTR lpName)'],
    [308, 'KERNEL32.dll', 'BOOL IsBadStringPtrWrapW(LPCWSTR lpsz, UINT_PTR ucchMax)'],
    [309, 'KERNEL32.dll', 'HMODULE LoadLibraryWrapW(LPCWSTR lpLibFileName)'],
    [310, 'KERNEL32.dll', 'int GetTimeFormatWrapW(LCID Locale, DWORD dwFlags, '
        + 'const SYSTEMTIME *lpTime, LPCWSTR lpFormat, LPWSTR lpTimeStr, int cchTime)'],
    [311, 'KERNEL32.dll', 'int GetDateFormatWrapW(LCID Locale, DWORD dwFlags, '
        + 'const SYSTEMTIME *lpDate, LPCWSTR lpFormat, LPWSTR lpDateStr, int cchDate)'],
    [312, 'KERNEL32.dll', 'DWORD GetPrivateProfileStringWrapW(LPCWSTR lpAppName, '
        + 'LPCWSTR lpKeyName, LPCWSTR lpDefault, LPWSTR lpReturnedString, DWORD nSize, '
        + 'LPCWSTR lpFileName)'],
    [314, 'USER32.dll', 'ATOM RegisterClassExWrapW(const WNDCLASSEXW *lpwcx)'],
    [315, 'USER32.dll', 'BOOL GetClassInfoExWrapW(HINSTANCE hInstance, LPCWSTR lpszClass, '
        + 'LPWNDCLASSEXW lpwcx)'],
    [319, 'USER32.dll', 'HWND FindWindowExWrapW(HWND hWndParent, HWND hWndChildAfter, '
        + 'LPCWSTR lpszClass, LPCWSTR lpszWindow)'],
    [289, 'WINMM.dll', 'BOOL PlaySoundWrapW(LPCWSTR pszSound, HMODULE hmod, DWORD fdwSound)'],
    [313, 'SHELL32.dll', 'DWORD_PTR SHGetFileInfoWrapW(LPCWSTR pszPath, DWORD dwFileAttributes, '
        + 'SHFILEINFOW *psfi, UINT cbFileInfo, UINT uFlags)'],
    [318, 'SHELL32.dll', 'UINT DragQueryFileWrapW(HDROP hDrop, UINT iFile, LPWSTR lpszFile, '
        + 'UINT cch)'],
    [332, 'USER32.dll', 'BOOL CallMsgFilterWrapW(LPMSG lpMsg, int nCode)'],
    [333, 'SHELL32.dll', 'PIDLIST_ABSOLUTE SHBrowseForFolderWrapW(LPBROWSEINFOW lpbi)'],
    [334, 'SHELL32.dll', 'BOOL SHGetPathFromIDListWrapW(PCIDLIST_ABSOLUTE pidl, LPWSTR pszPath)'],
    [335, 'SHELL32.dll', 'BOOL ShellExecuteExWrapW(SHELLEXECUTEINFOW *pExecInfo)'],
    [336, 'SHELL32.dll', 'int SHFileOperationWrapW(LPSHFILEOPSTRUCTW lpFileOp)'],
    [337, 'USER32.dll', 'UINT ExtractIconExWrapW(LPCWSTR lpszFile, int nIconIndex, '
        + 'HICON *phiconLarge, HICON *phiconSmall, UINT nIcons)', 'PrivateExtractIconExW'],
    [338, 'KERNEL32.dll', 'BOOL SetFileAttributesWrapW(LPCWSTR lpFileName, '
        + 'DWORD dwFileAttributes)'],
    [339, 'KERNEL32.dll', 'int GetNumberFormatWrapW(LCID Locale, DWORD dwFlags, LPCWSTR lpValue, '
        + 'const NUMBERFMTW *lpFormat, LPWSTR lpNumberStr, int cchNumber)'],
    [340, 'USER32.dll', 'int MessageBoxWrapW(HWND hWnd, LPCWSTR lpText, LPCWSTR lpCaption, '
        + 'UINT uType)'],
    [341, 'KERNEL32.dll', 'BOOL FindNextFileWrapW(HANDLE hFindFile, '
        + 'LPWIN32_FIND_DATAW lpFindFileData)'],
    [347, 'ADVAPI32.dll', 'LSTATUS RegDeleteValueWrapW(HKEY hKey, LPCWSTR lpValueName)'],
    [350, 'VERSION.dll', 'DWORD GetFileVersionInfoSizeWrapW(LPCWSTR lptstrFilename, '
        + 'LPDWORD lpdwHandle)'],
    [351, 'VERSION.dll', 'BOOL GetFileVersionInfoWrapW(LPCWSTR lptstrFilename, DWORD dwHandle, '
        + 'DWORD dwLen, LPVOID lpData)'],
    [352, 'VERSION.dll', 'BOOL VerQueryValueWrapW(LPCVOID pBlock, LPCWSTR lpSubBlock, '
        + 'LPVOID *lplpBuffer, PUINT puLen)'],
    [357, 'SHELL32.dll', 'BOOL SHGetNewLinkInfoWrapW(LPCWSTR pszLinkTo, LPCWSTR pszDir, '
        + 'LPWSTR pszName, BOOL *pfMustCopy, UINT uFlags)'],
    [358, 'SHELL32.dll', 'HRESULT SHDefExtractIconWrapW(LPCWSTR pszIconFile, int iIndex, '
        + 'UINT uFlags, HICON *phiconLarge, HICON *phiconSmall, UINT nIconSize)'],
    [359, 'KERNEL32.dll', 'HANDLE OpenEventWrapW(DWORD dwDesiredAccess, BOOL bInheritHandle, '
        + 'LPCWSTR lpName)'],
    [360, 'KERNEL32.dll', 'BOOL RemoveDirectoryWrapW(LPCWSTR lpPathName)'],
    [361, 'KERNEL32.dll', 'DWORD GetShortPathNameWrapW(LPCWSTR lpszLongPath, LPWSTR lpszShortPath, '
        + 'DWORD cchBuffer)'],
    [362, 'ADVAPI32.dll', 'BOOL GetUserNameWrapW(LPWSTR lpBuffer, LPDWORD pcbBuffer)'],
    [366, 'ADVAPI32.dll', 'LSTATUS RegEnumValueWrapW(HKEY hKey, DWORD dwIndex, LPWSTR lpValueName, '
        + 'LPDWORD lpcchValueName, LPDWORD lpReserved, LPDWORD lpType, LPBYTE lpData, '
        + 'LPDWORD lpcbData)'],
    [367, 'KERNEL32.dll', 'BOOL WritePrivateProfileStructWrapW(LPCWSTR lpszSection, '
        + 'LPCWSTR lpszKey, LPVOID lpStruct, UINT uSizeStruct, LPCWSTR szFile)'],
    [368, 'KERNEL32.dll', 'BOOL GetPrivateProfileStructWrapW(LPCWSTR lpszSection, LPCWSTR lpszKey, '
        + 'LPVOID lpStruct, UINT uSizeStruct, LPCWSTR szFile)'],
    [369, 'KERNEL32.dll', 'BOOL CreateProcessWrapW(LPCWSTR lpApplicationName, '
        + 'LPWSTR lpCommandLine, LPSECURITY_ATTRIBUTES lpProcessAttributes, '
        + 'LPSECURITY_ATTRIBUTES lpThreadAttributes, BOOL bInheritHandles, DWORD dwCreationFlags, '
        + 'LPVOID lpEnvironment, LPCWSTR lpCurrentDirectory, LPSTARTUPINFOW lpStartupInfo, '
        + 'LPPROCESS_INFORMATION lpProcessInformation)'],
    [370, 'SHELL32.dll', 'HICON ExtractIconWrapW(HINSTANCE hInst, LPCWSTR pszExeFileName, '
        + 'UINT nIconIndex)'],
    [371, 'USER32.dll', 'UINT DdeInitializeWrapW(LPDWORD pidInst, PFNCALLBACK pfnCallback, '
        + 'DWORD afCmd, DWORD ulRes)'],
    [372, 'USER32.dll', 'HSZ DdeCreateStringHandleWrapW(DWORD idInst, LPCWSTR psz, int iCodePage)'],
    [373, 'USER32.dll', 'DWORD DdeQueryStringWrapW(DWORD idInst, HSZ hsz, LPWSTR psz, '
        + 'DWORD cchMax, int iCodePage)'],
    [376, 'KERNEL32.dll', 'LANGID MLGetUILanguage(void)', 'GetUserDefaultUILanguage'],
    [389, 'COMDLG32.dll', 'BOOL GetSaveFileNameWrapW(LPOPENFILENAMEW lpofn)'],
    [392, 'USER32.dll', 'BOOL EndDialogWrap(HWND hDlg, INT_PTR nResult)'],
    [393, 'USER32.dll', 'HWND CreateDialogIndirectParamWrapW(HINSTANCE hInstance, '
        + 'LPCDLGTEMPLATEW lpTemplate, HWND hWndParent, DLGPROC lpDialogFunc, LPARAM dwInitParam)'],
    [394, 'SHELL32.dll', 'void SHChangeNotifyWrap(LONG wEventId, UINT uFlags, LPCVOID dwItem1, '
        + 'LPCVOID dwItem2)'],
    [401, 'COMDLG32.dll', 'BOOL PageSetupDlgWrapW(LPPAGESETUPDLGW lppsd)'],
    [402, 'COMDLG32.dll', 'BOOL PrintDlgWrapW(LPPRINTDLGW lppd)'],
    [403, 'COMDLG32.dll', 'BOOL GetOpenFileNameWrapW(LPOPENFILENAMEW lpofn)'],
    [425, 'USER32.dll', 'BOOL DeleteMenuWrap(HMENU hMenu, UINT uPosition, UINT uFlags)'],
    [426, 'USER32.dll', 'BOOL DestroyMenuWrap(HMENU hMenu)'],
    [427, 'USER32.dll', 'BOOL TrackPopupMenuWrap(HMENU hMenu, UINT uFlags, int x, int y, '
        + 'int nReserved, HWND hWnd, const RECT *prcRect)'],
    [428, 'USER32.dll', 'BOOL TrackPopupMenuExWrap(HMENU hMenu, UINT uFlags, int x, int y, '
        + 'HWND hwnd, LPTPMPARAMS lptpm)'],
    [434, 'USER32.dll', 'LRESULT SendMessageTimeoutWrapW(HWND hWnd, UINT Msg, WPARAM wParam, '
        + 'LPARAM lParam, UINT fuFlags, UINT uTimeout, PDWORD_PTR lpdwResult)'],
    [435, 'ole32.dll', 'HRESULT CLSIDFromProgIDWrap(LPCOLESTR lpszProgID, LPCLSID lpclsid)'],
    [436, 'ole32.dll', 'HRESULT CLSIDFromStringWrap(LPCOLESTR lpsz, LPCLSID pclsid)'],
    [442, 'KERNEL32.dll', 'DWORD GetEnvironmentVariableWrapW(LPCWSTR lpName, LPWSTR lpBuffer, '
        + 'DWORD nSize)'],
    [443, 'KERNEL32.dll', 'UINT SHGetSystemWindowsDirectoryA(LPSTR lpBuffer, '
        + 'UINT uSize)', 'GetSystemWindowsDirectoryA'],
    [444, 'KERNEL32.dll', 'UINT SHGetSystemWindowsDirectoryW(LPWSTR lpBuffer, '
        + 'UINT uSize)', 'GetSystemWindowsDirectoryW'],
    [457, 'KERNEL32.dll', 'DWORD GetLongPathNameWrapW(LPCWSTR lpszShortPath, LPWSTR lpszLongPath, '
        + 'DWORD cchBuffer)'],
    [458, 'KERNEL32.dll', 'DWORD GetLongPathNameWrapA(LPCSTR lpszShortPath, LPSTR lpszLongPath, '
        + 'DWORD cchBuffer)'],
    [459, 'KERNEL32.dll', 'DWORD SHExpandEnvironmentStringsA(LPCSTR lpSrc, LPSTR lpDst, '
        + 'DWORD nSize)', 'ExpandEnvironmentStringsA'],
    [460, 'KERNEL32.dll', 'DWORD SHExpandEnvironmentStringsW(LPCWSTR lpSrc, LPWSTR lpDst, '
        + 'DWORD nSize)', 'ExpandEnvironmentStringsW'],
    [463, 'USERENV.dll', 'BOOL SHExpandEnvironmentStringsForUserA(HANDLE hToken, LPCSTR lpSrc, '
        + 'LPSTR lpDest, DWORD dwSize)', 'ExpandEnvironmentStringsForUserA'],
    [464, 'USERENV.dll', 'BOOL SHExpandEnvironmentStringsForUserW(HANDLE hToken, LPCWSTR lpSrc, '
        + 'LPWSTR lpDest, DWORD dwSize)', 'ExpandEnvironmentStringsForUserW'],
    [480, 'WININET.dll', 'BOOL UrlCrackW(LPCWSTR lpszUrl, DWORD dwUrlLength, DWORD dwFlags, '
        + 'LPURL_COMPONENTSW lpUrlComponents)', 'InternetCrackUrlW'],
    [489, 'KERNEL32.dll', 'ATOM GlobalAddAtomWrapW(LPCWSTR lpString)'],
    [490, 'KERNEL32.dll', 'ATOM GlobalFindAtomWrapW(LPCWSTR lpString)'],
    [543, 'GDI32.dll', 'HCOLORSPACE CreateColorSpaceWrapW(LPLOGCOLORSPACEW lplcs)'],
];

/** The wrappers, each with its name and its target's. */
export const SHLWAPI_FORWARDS = Object.freeze(WRAPPERS.map(([ordinal, home, sig, other])=>{
    const { name } = partsOf(sig);
    return { ordinal, name, home, target: other ?? name.replace('Wrap', ''), sig };
}));

/** The ordinals, as the name each stands for, in the shape the loader is told them in. */
export const SHLWAPI_ORDINALS = Object.freeze(Object.fromEntries([
    ...SHLWAPI_FORWARDS.map(({ ordinal, name })=>[ordinal, name]),
    ...SHLWAPI_NAMED_ORDINALS,
    ...DATABLOCK_ORDINALS,
]));

/**
 * The functions of the table above, each answering as its target does.
 *
 * @param {(library: string, use: (exports: Record<string, { handler: (args: number[]) => any }>
 *     | undefined) => any) => any} arrived
 *     What `use` makes of another library's exports, waited for where the library is not
 *     here yet: the one that is not there is said so, and answers nothing.
 * @param {(api: string, detail: string) => void} [report]
 * @returns {Record<string, { sig: string, handler: (args: number[]) => any }>}
 */
export function createForwards(arrived, report){
    return Object.fromEntries(SHLWAPI_FORWARDS.map(({ ordinal, name, home, target, sig })=>[name, {
        sig,
        /** @param {number[]} args */
        handler: args=>{
            return arrived(home, library=>{
                const entry = library?.[target];
                if (!entry)
                {
                    report?.('SHLWAPI', `#${ordinal} ${name} is ${home}!${target}, which is not`
                        + ' implemented, and answered 0');
                    return 0;
                }
                return entry.handler(args);
            });
        },
    }]));
}
