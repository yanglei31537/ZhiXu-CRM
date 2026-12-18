#define UNICODE
#define _UNICODE
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <wintrust.h>
#include <softpub.h>
#include <bcrypt.h>
#include <string>
#include <vector>
#include <cwchar>

// This launcher is compiled /MT. Its PE import table is audited after linking and may contain
// only KnownDLL bootstrap dependencies (KERNEL32/USER32). WinTrust, BCrypt and Advapi32 are
// loaded by absolute System32 path only after SetDefaultDllDirectories is active.

struct BoundFile { const wchar_t* relative; BYTE sha256[32]; };
static const BYTE kPublisherSha256[32] = { __PUBLISHER_SHA256_BYTES__ };
static const wchar_t* kScriptRelativePath = L"__SCRIPT_RELATIVE_PATH__";
static const wchar_t* kProductLabel = L"__PRODUCT_LABEL__";
#define ZHIXU_REQUIRE_AUTHENTICODE_SELF __REQUIRE_AUTHENTICODE_SELF__
static const wchar_t* kLauncherPolicy = L"__LAUNCHER_POLICY__";
static const wchar_t* kFixedArguments = L"__FIXED_ARGUMENTS__";
static const BoundFile kBoundFiles[] = {
__BOUND_FILES__
};
static const wchar_t* kStageFiles[] = {
__STAGE_FILES__
    NULL
};

typedef LONG (WINAPI *PFN_WinVerifyTrust)(HWND, GUID*, LPVOID);
typedef CRYPT_PROVIDER_DATA* (WINAPI *PFN_WTHelperProvDataFromStateData)(HANDLE);
typedef CRYPT_PROVIDER_SGNR* (WINAPI *PFN_WTHelperGetProvSignerFromChain)(CRYPT_PROVIDER_DATA*, DWORD, BOOL, DWORD);
typedef NTSTATUS (WINAPI *PFN_BCryptOpenAlgorithmProvider)(BCRYPT_ALG_HANDLE*, LPCWSTR, LPCWSTR, ULONG);
typedef NTSTATUS (WINAPI *PFN_BCryptGetProperty)(BCRYPT_HANDLE, LPCWSTR, PUCHAR, ULONG, ULONG*, ULONG);
typedef NTSTATUS (WINAPI *PFN_BCryptCreateHash)(BCRYPT_ALG_HANDLE, BCRYPT_HASH_HANDLE*, PUCHAR, ULONG, PUCHAR, ULONG, ULONG);
typedef NTSTATUS (WINAPI *PFN_BCryptHashData)(BCRYPT_HASH_HANDLE, PUCHAR, ULONG, ULONG);
typedef NTSTATUS (WINAPI *PFN_BCryptFinishHash)(BCRYPT_HASH_HANDLE, PUCHAR, ULONG, ULONG);
typedef NTSTATUS (WINAPI *PFN_BCryptDestroyHash)(BCRYPT_HASH_HANDLE);
typedef NTSTATUS (WINAPI *PFN_BCryptCloseAlgorithmProvider)(BCRYPT_ALG_HANDLE, ULONG);
typedef NTSTATUS (WINAPI *PFN_BCryptGenRandom)(BCRYPT_ALG_HANDLE, PUCHAR, ULONG, ULONG);

struct ApiSet {
    HMODULE wintrust;
    HMODULE bcrypt;
    PFN_WinVerifyTrust WinVerifyTrust;
    PFN_WTHelperProvDataFromStateData WTHelperProvDataFromStateData;
    PFN_WTHelperGetProvSignerFromChain WTHelperGetProvSignerFromChain;
    PFN_BCryptOpenAlgorithmProvider BCryptOpenAlgorithmProvider;
    PFN_BCryptGetProperty BCryptGetProperty;
    PFN_BCryptCreateHash BCryptCreateHash;
    PFN_BCryptHashData BCryptHashData;
    PFN_BCryptFinishHash BCryptFinishHash;
    PFN_BCryptDestroyHash BCryptDestroyHash;
    PFN_BCryptCloseAlgorithmProvider BCryptCloseAlgorithmProvider;
    PFN_BCryptGenRandom BCryptGenRandom;
};

static int Fail(const wchar_t* message) {
    wchar_t audit[2] = {};
    if (GetEnvironmentVariableW(L"ZHIXU_LAUNCHER_AUDIT_NO_UI", audit, ARRAYSIZE(audit)) && audit[0] == L'1') return 1;
    MessageBoxW(NULL, message, kProductLabel, MB_OK | MB_ICONERROR | MB_SETFOREGROUND);
    return 1;
}

static HMODULE LoadSystemDll(const wchar_t* name) {
    wchar_t path[32768];
    UINT length = GetSystemDirectoryW(path, ARRAYSIZE(path));
    if (!length || length + 1 + lstrlenW(name) >= ARRAYSIZE(path)) return NULL;
    path[length++] = L'\\';
    lstrcpyW(path + length, name);
    return LoadLibraryExW(path, NULL, LOAD_LIBRARY_SEARCH_SYSTEM32);
}

static bool LoadApis(ApiSet& api) {
    ZeroMemory(&api, sizeof(api));
    api.wintrust = LoadSystemDll(L"wintrust.dll");
    api.bcrypt = LoadSystemDll(L"bcrypt.dll");
    if (!api.wintrust || !api.bcrypt) return false;
#define RESOLVE(module, member, type, symbol) api.member = reinterpret_cast<type>(GetProcAddress(module, symbol)); if (!api.member) return false
    RESOLVE(api.wintrust, WinVerifyTrust, PFN_WinVerifyTrust, "WinVerifyTrust");
    RESOLVE(api.wintrust, WTHelperProvDataFromStateData, PFN_WTHelperProvDataFromStateData, "WTHelperProvDataFromStateData");
    RESOLVE(api.wintrust, WTHelperGetProvSignerFromChain, PFN_WTHelperGetProvSignerFromChain, "WTHelperGetProvSignerFromChain");
    RESOLVE(api.bcrypt, BCryptOpenAlgorithmProvider, PFN_BCryptOpenAlgorithmProvider, "BCryptOpenAlgorithmProvider");
    RESOLVE(api.bcrypt, BCryptGetProperty, PFN_BCryptGetProperty, "BCryptGetProperty");
    RESOLVE(api.bcrypt, BCryptCreateHash, PFN_BCryptCreateHash, "BCryptCreateHash");
    RESOLVE(api.bcrypt, BCryptHashData, PFN_BCryptHashData, "BCryptHashData");
    RESOLVE(api.bcrypt, BCryptFinishHash, PFN_BCryptFinishHash, "BCryptFinishHash");
    RESOLVE(api.bcrypt, BCryptDestroyHash, PFN_BCryptDestroyHash, "BCryptDestroyHash");
    RESOLVE(api.bcrypt, BCryptCloseAlgorithmProvider, PFN_BCryptCloseAlgorithmProvider, "BCryptCloseAlgorithmProvider");
    RESOLVE(api.bcrypt, BCryptGenRandom, PFN_BCryptGenRandom, "BCryptGenRandom");
#undef RESOLVE
    return true;
}

static bool FixedEqual(const BYTE* a, const BYTE* b, DWORD length) {
    BYTE diff = 0;
    for (DWORD i = 0; i < length; ++i) diff |= static_cast<BYTE>(a[i] ^ b[i]);
    return diff == 0;
}

static bool HashBuffer(ApiSet& api, const BYTE* data, DWORD length, BYTE output[32]) {
    BCRYPT_ALG_HANDLE algorithm = NULL;
    BCRYPT_HASH_HANDLE hash = NULL;
    DWORD objectLength = 0, resultLength = 0;
    std::vector<BYTE> object;
    bool ok = false;
    if (api.BCryptOpenAlgorithmProvider(&algorithm, BCRYPT_SHA256_ALGORITHM, NULL, 0) < 0) goto done;
    if (api.BCryptGetProperty(algorithm, BCRYPT_OBJECT_LENGTH, reinterpret_cast<PUCHAR>(&objectLength), sizeof(objectLength), &resultLength, 0) < 0 || !objectLength) goto done;
    object.resize(objectLength);
    if (api.BCryptCreateHash(algorithm, &hash, object.data(), objectLength, NULL, 0, 0) < 0) goto done;
    if (length && api.BCryptHashData(hash, const_cast<PUCHAR>(data), length, 0) < 0) goto done;
    if (api.BCryptFinishHash(hash, output, 32, 0) < 0) goto done;
    ok = true;
done:
    if (hash) api.BCryptDestroyHash(hash);
    if (algorithm) api.BCryptCloseAlgorithmProvider(algorithm, 0);
    return ok;
}

static bool HashFileHandle(ApiSet& api, HANDLE file, BYTE output[32]) {
    BCRYPT_ALG_HANDLE algorithm = NULL;
    BCRYPT_HASH_HANDLE hash = NULL;
    DWORD objectLength = 0, resultLength = 0;
    std::vector<BYTE> object;
    BYTE buffer[65536];
    LARGE_INTEGER zero = {};
    bool ok = false;
    if (!SetFilePointerEx(file, zero, NULL, FILE_BEGIN)) goto done;
    if (api.BCryptOpenAlgorithmProvider(&algorithm, BCRYPT_SHA256_ALGORITHM, NULL, 0) < 0) goto done;
    if (api.BCryptGetProperty(algorithm, BCRYPT_OBJECT_LENGTH, reinterpret_cast<PUCHAR>(&objectLength), sizeof(objectLength), &resultLength, 0) < 0 || !objectLength) goto done;
    object.resize(objectLength);
    if (api.BCryptCreateHash(algorithm, &hash, object.data(), objectLength, NULL, 0, 0) < 0) goto done;
    for (;;) {
        DWORD read = 0;
        if (!ReadFile(file, buffer, sizeof(buffer), &read, NULL)) goto done;
        if (!read) break;
        if (api.BCryptHashData(hash, buffer, read, 0) < 0) goto done;
    }
    if (api.BCryptFinishHash(hash, output, 32, 0) < 0) goto done;
    ok = true;
done:
    SetFilePointerEx(file, zero, NULL, FILE_BEGIN);
    if (hash) api.BCryptDestroyHash(hash);
    if (algorithm) api.BCryptCloseAlgorithmProvider(algorithm, 0);
    return ok;
}

bool VerifySelf(ApiSet& api, const wchar_t* selfPath) {
    WINTRUST_FILE_INFO fileInfo = {};
    fileInfo.cbStruct = sizeof(fileInfo);
    fileInfo.pcwszFilePath = selfPath;
    WINTRUST_DATA data = {};
    data.cbStruct = sizeof(data);
    data.dwUIChoice = WTD_UI_NONE;
    data.fdwRevocationChecks = WTD_REVOKE_NONE;
    data.dwUnionChoice = WTD_CHOICE_FILE;
    data.pFile = &fileInfo;
    data.dwStateAction = WTD_STATEACTION_VERIFY;
    data.dwProvFlags = WTD_CACHE_ONLY_URL_RETRIEVAL;
    GUID action = WINTRUST_ACTION_GENERIC_VERIFY_V2;
    LONG status = api.WinVerifyTrust(NULL, &action, &data);
    bool ok = false;
    if (status == ERROR_SUCCESS && data.hWVTStateData) {
        CRYPT_PROVIDER_DATA* provider = api.WTHelperProvDataFromStateData(data.hWVTStateData);
        CRYPT_PROVIDER_SGNR* signer = provider ? api.WTHelperGetProvSignerFromChain(provider, 0, FALSE, 0) : NULL;
        if (signer && signer->csCertChain > 0 && signer->pasCertChain && signer->pasCertChain[0].pCert) {
            PCCERT_CONTEXT certificate = signer->pasCertChain[0].pCert;
            BYTE actual[32];
            if (HashBuffer(api, certificate->pbCertEncoded, certificate->cbCertEncoded, actual)) ok = FixedEqual(actual, kPublisherSha256, 32);
        }
    }
    data.dwStateAction = WTD_STATEACTION_CLOSE;
    api.WinVerifyTrust(NULL, &action, &data);
    return ok;
}

static bool HasReparseTag(HANDLE handle, bool expectDirectory) {
    FILE_ATTRIBUTE_TAG_INFO tag = {};
    if (!GetFileInformationByHandleEx(handle, FileAttributeTagInfo, &tag, sizeof(tag))) return true;
    if ((tag.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) return true;
    bool isDirectory = (tag.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
    return isDirectory != expectDirectory;
}

static std::wstring FinalPath(HANDLE handle) {
    DWORD required = GetFinalPathNameByHandleW(handle, NULL, 0, FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
    if (!required) return std::wstring();
    std::vector<wchar_t> buffer(required + 1);
    DWORD written = GetFinalPathNameByHandleW(handle, buffer.data(), static_cast<DWORD>(buffer.size()), FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
    if (!written || written >= buffer.size()) return std::wstring();
    return std::wstring(buffer.data(), written);
}

static bool IsUnderRoot(const std::wstring& finalPath, const std::wstring& finalRoot) {
    if (finalPath.size() <= finalRoot.size()) return false;
    if (CompareStringOrdinal(finalPath.c_str(), static_cast<int>(finalRoot.size()), finalRoot.c_str(), static_cast<int>(finalRoot.size()), TRUE) != CSTR_EQUAL) return false;
    return finalPath[finalRoot.size()] == L'\\';
}

static HANDLE OpenLockedDirectory(const std::wstring& path) {
    HANDLE handle = CreateFileW(path.c_str(), FILE_READ_ATTRIBUTES, FILE_SHARE_READ, NULL, OPEN_EXISTING,
        FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS, NULL);
    if (handle == INVALID_HANDLE_VALUE) return INVALID_HANDLE_VALUE;
    if (HasReparseTag(handle, true)) { CloseHandle(handle); return INVALID_HANDLE_VALUE; }
    return handle;
}

static std::wstring CanonicalDosPath(const std::wstring& finalPath) {
    // GetFinalPathNameByHandleW returns a \"\\?\\C:\\...\" DOS path.  Strip only the
    // documented extended-length prefix before passing it to PowerShell, so its
    // PSScriptRoot and the launcher-pinned trusted-root environment variable use
    // the same canonical DOS spelling.
    const std::wstring extendedDosPrefix = L"\\\\?\\";
    const std::wstring extendedUncPrefix = L"\\\\?\\UNC\\";
    if (finalPath.rfind(extendedUncPrefix, 0) == 0) return L"\\\\" + finalPath.substr(extendedUncPrefix.size());
    if (finalPath.rfind(extendedDosPrefix, 0) == 0) return finalPath.substr(extendedDosPrefix.size());
    return finalPath;
}

static bool SafeRelative(const wchar_t* relative) {
    if (!relative || !*relative || relative[0] == L'\\' || (relative[0] && relative[1] == L':')) return false;
    const wchar_t* segment = relative;
    for (const wchar_t* cursor = relative;; ++cursor) {
        bool separator = *cursor == L'\\' || *cursor == L'/';
        if (!separator && *cursor != 0) continue;
        size_t length = static_cast<size_t>(cursor - segment);
        if (length == 0 || (length == 1 && segment[0] == L'.') || (length == 2 && segment[0] == L'.' && segment[1] == L'.')) return false;
        if (*cursor == 0) break;
        segment = cursor + 1;
    }
    return true;
}

static bool LockRelativeDirectories(const std::wstring& canonicalRoot, const std::wstring& finalRoot, const wchar_t* relative, std::vector<HANDLE>& locks) {
    for (const wchar_t* cursor = relative; *cursor; ++cursor) {
        if (*cursor != L'\\' && *cursor != L'/') continue;
        std::wstring directory = canonicalRoot + L"\\" + std::wstring(relative, static_cast<size_t>(cursor - relative));
        HANDLE handle = OpenLockedDirectory(directory);
        if (handle == INVALID_HANDLE_VALUE) return false;
        std::wstring finalDirectory = FinalPath(handle);
        if (!IsUnderRoot(finalDirectory, finalRoot)) { CloseHandle(handle); return false; }
        locks.push_back(handle);
    }
    return true;
}

static HANDLE OpenLockedSource(ApiSet& api, const std::wstring& canonicalRoot, const std::wstring& finalRoot, const wchar_t* relative, const BYTE* expectedHash, std::vector<HANDLE>& locks) {
    if (!SafeRelative(relative)) return INVALID_HANDLE_VALUE;
    if (!LockRelativeDirectories(canonicalRoot, finalRoot, relative, locks)) return INVALID_HANDLE_VALUE;
    std::wstring path = canonicalRoot + L"\\" + relative;
    HANDLE file = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ, NULL, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_SEQUENTIAL_SCAN, NULL);
    if (file == INVALID_HANDLE_VALUE || HasReparseTag(file, false)) { if (file != INVALID_HANDLE_VALUE) CloseHandle(file); return INVALID_HANDLE_VALUE; }
    std::wstring finalPath = FinalPath(file);
    if (!IsUnderRoot(finalPath, finalRoot)) { CloseHandle(file); return INVALID_HANDLE_VALUE; }
    if (expectedHash) {
        BYTE actual[32];
        if (!HashFileHandle(api, file, actual) || !FixedEqual(actual, expectedHash, 32)) { CloseHandle(file); return INVALID_HANDLE_VALUE; }
    }
    return file;
}

int WINAPI wWinMain(HINSTANCE, HINSTANCE, LPWSTR commandLineTail, int) {
    // Must remain the first security action in this entrypoint.
    if (!SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_SYSTEM32)) return Fail(L"无法启用 System32-only DLL 搜索策略。系统未执行任何脚本。");
    ApiSet api;
    if (!LoadApis(api)) return Fail(L"无法从 System32 加载可信验证组件。系统未执行任何脚本。");
    wchar_t selfBuffer[32768];
    DWORD selfLength = GetModuleFileNameW(NULL, selfBuffer, ARRAYSIZE(selfBuffer));
    if (!selfLength || selfLength >= ARRAYSIZE(selfBuffer)) return Fail(L"无法确定启动器路径。");
    std::wstring self(selfBuffer, selfLength);
    // Formal launchers always require a publisher-pinned Authenticode signature.
    // The separately compiled Internal policy deliberately omits publisher identity,
    // while retaining all path, reparse-point, locked-handle and bound-file checks.
#if ZHIXU_REQUIRE_AUTHENTICODE_SELF
    if (!VerifySelf(api, self.c_str())) return Fail(L"启动器签名无效或发布证书与正式包固定值不一致。");
#endif
    size_t slash = self.find_last_of(L"\\/");
    if (slash == std::wstring::npos) return Fail(L"启动器目录无效。");
    std::wstring root = self.substr(0, slash);
    std::vector<HANDLE> locks;
    // The installed employee access pack deliberately lives below an ACL-sealed
    // product root.  A normal employee can read client-access but cannot inspect
    // its protected parent.  Lock the actual launcher directory itself, resolve
    // its final DOS path, and only ever reopen children below that pinned handle;
    // this preserves the reparse/delete-write snapshot guarantee without requiring
    // a non-admin launcher to enumerate protected ancestor directories.
    HANDLE rootHandle = OpenLockedDirectory(root);
    if (rootHandle == INVALID_HANDLE_VALUE) return Fail(L"启动器目录包含 junction/symlink 或无法建立一致的读取锁。");
    locks.push_back(rootHandle);
    std::wstring finalRoot = FinalPath(rootHandle);
    if (finalRoot.empty()) { CloseHandle(rootHandle); return Fail(L"无法确认启动器最终目录。"); }
    std::wstring canonicalRoot = CanonicalDosPath(finalRoot);
    if (canonicalRoot.empty()) { CloseHandle(rootHandle); return Fail(L"无法规范化启动器最终目录。"); }

    // Explorer and endpoint protection can briefly retain a newly created delivery
    // file without the sharing mode required for an atomic locked snapshot. Retry a
    // bounded number of times; every successful attempt still hashes the exact files
    // and keeps all non-write/non-delete handles open until PowerShell exits.
    const size_t rootLockCount = locks.size();
    const int kBoundFilePreparationAttempts = 20;
    bool prepared = false;
    for (int attempt = 0; attempt < kBoundFilePreparationAttempts && !prepared; ++attempt) {
        prepared = true;
        for (size_t i = 0; i < ARRAYSIZE(kBoundFiles) && prepared; ++i) {
            HANDLE source = OpenLockedSource(api, canonicalRoot, finalRoot, kBoundFiles[i].relative, kBoundFiles[i].sha256, locks);
            if (source == INVALID_HANDLE_VALUE) { prepared = false; break; }
            locks.push_back(source);
        }
        for (size_t i = 0; i < ARRAYSIZE(kStageFiles) && kStageFiles[i] && prepared; ++i) {
            HANDLE source = OpenLockedSource(api, canonicalRoot, finalRoot, kStageFiles[i], NULL, locks);
            if (source == INVALID_HANDLE_VALUE) { prepared = false; break; }
            locks.push_back(source);
        }
        if (!prepared) {
            while (locks.size() > rootLockCount) {
                CloseHandle(locks.back());
                locks.pop_back();
            }
            if (attempt + 1 < kBoundFilePreparationAttempts) Sleep(250);
        }
    }
    if (!prepared) {
        for (HANDLE handle : locks) CloseHandle(handle);
        return Fail(L"绑定文件已变化、包含 reparse point，或无法建立一致的删除/写入锁。系统未执行任何脚本。");
    }

    wchar_t systemDirectory[32768];
    UINT systemLength = GetSystemDirectoryW(systemDirectory, ARRAYSIZE(systemDirectory));
    if (!systemLength || systemLength + 49 >= ARRAYSIZE(systemDirectory)) {
        for (HANDLE handle : locks) CloseHandle(handle);
        return Fail(L"无法定位 64 位 Windows PowerShell。");
    }
    std::wstring powershell(systemDirectory, systemLength);
    powershell += L"\\WindowsPowerShell\\v1.0\\powershell.exe";
    std::wstring lockedScript = canonicalRoot + L"\\" + kScriptRelativePath;
    std::wstring command = L"\"" + powershell + L"\" -NoProfile -ExecutionPolicy Bypass -File \"" + lockedScript + L"\"";
    if (*kFixedArguments) { command += L" "; command += kFixedArguments; }
    // wWinMain supplies the command tail already separated from the executable
    // path. Re-parsing GetCommandLineW() is unreliable for some elevated
    // PowerShell/native-launcher call chains and can silently discard switches.
    const wchar_t* tail = commandLineTail ? commandLineTail : L"";
    while (*tail == L' ' || *tail == L'\t') ++tail;
    if (*tail) { command += L" "; command += tail; }
    std::vector<wchar_t> mutableCommand(command.begin(), command.end());
    mutableCommand.push_back(0);
    SetEnvironmentVariableW(L"ZHIXU_TRUSTED_SOURCE_ROOT", canonicalRoot.c_str());
    SetEnvironmentVariableW(L"ZHIXU_LAUNCHER_POLICY", kLauncherPolicy);
    STARTUPINFOW startup = {};
    startup.cb = sizeof(startup);
    PROCESS_INFORMATION process = {};
    BOOL started = CreateProcessW(powershell.c_str(), mutableCommand.data(), NULL, NULL, FALSE, CREATE_UNICODE_ENVIRONMENT, NULL, canonicalRoot.c_str(), &startup, &process);
    SetEnvironmentVariableW(L"ZHIXU_TRUSTED_SOURCE_ROOT", NULL);
    SetEnvironmentVariableW(L"ZHIXU_LAUNCHER_POLICY", NULL);
    DWORD exitCode = 1;
    if (started) {
        CloseHandle(process.hThread);
        WaitForSingleObject(process.hProcess, INFINITE);
        GetExitCodeProcess(process.hProcess, &exitCode);
        CloseHandle(process.hProcess);
    }
    for (HANDLE handle : locks) CloseHandle(handle);
    if (!started) return Fail(L"受信文件已验证，但无法启动 64 位 Windows PowerShell。");
    return static_cast<int>(exitCode);
}
