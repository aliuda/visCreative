// fs-handle-path: the open-handle facility `vis mcp --cloud --upload-root` needs on Windows and macOS (RFC C019 §9.2
// step 3). Pure Node can open without following a final link on Linux and read the kernel path from /proc/self/fd, but
// it cannot do either on Windows, nor ask macOS for a descriptor's path. Every function works on libuv file descriptors,
// so Node's own fs calls read, stat and close what this helper opens.
//
// Exports:
//   openFile(path)      Windows only. CreateFileW(GENERIC_READ, FILE_SHARE_READ, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT);
//                       refuses a reparse point, a directory or a handle that is not a disk file.
//   openDirectory(path) Windows only. Opens a directory to hold as an upload root, without delete sharing so it cannot be
//                       renamed or replaced while held; refuses a reparse point.
//   openBeneath(fd, parts) macOS only. openat() each component beneath the held root with O_NOFOLLOW (directories with
//                       O_DIRECTORY, the final file with O_NONBLOCK).
//   handlePath(fd)      The kernel path of an open descriptor: GetFinalPathNameByHandleW(FILE_NAME_NORMALIZED |
//                       VOLUME_NAME_DOS) on Windows, fcntl(F_GETPATH) on macOS, refused unless it is valid UTF-8.
// Errors carry a `code` property (ENOENT, EACCES, EBUSY, ELOOP, EISDIR, ENOTREG, EILSEQ, EIO, ENOSYS).
#include <node_api.h>
#include <uv.h>
#include <stdlib.h>
#include <string.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#elif defined(__APPLE__)
#include <fcntl.h>
#include <sys/param.h>
#include <errno.h>
#include <limits.h>
#include <stdbool.h>
#include <unistd.h>
#endif

static napi_value throw_code(napi_env env, const char *code, const char *message) {
  napi_value msg, err, code_value;
  napi_create_string_utf8(env, message, NAPI_AUTO_LENGTH, &msg);
  napi_create_error(env, NULL, msg, &err);
  napi_create_string_utf8(env, code, NAPI_AUTO_LENGTH, &code_value);
  napi_set_named_property(env, err, "code", code_value);
  napi_throw(env, err);
  return NULL;
}

static int read_int_arg(napi_env env, napi_callback_info info, int32_t *out) {
  size_t argc = 1;
  napi_value argv[1];
  napi_valuetype type;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) return 0;
  if (napi_typeof(env, argv[0], &type) != napi_ok || type != napi_number) return 0;
  return napi_get_value_int32(env, argv[0], out) == napi_ok;
}

#ifdef _WIN32

static const char *win_code(DWORD error) {
  switch (error) {
    case ERROR_FILE_NOT_FOUND: case ERROR_PATH_NOT_FOUND: case ERROR_INVALID_NAME: case ERROR_BAD_NETPATH: return "ENOENT";
    case ERROR_ACCESS_DENIED: return "EACCES";
    case ERROR_SHARING_VIOLATION: case ERROR_LOCK_VIOLATION: return "EBUSY";
    case ERROR_CANT_ACCESS_FILE: case ERROR_CANT_RESOLVE_FILENAME: return "ELOOP";
    case ERROR_NOT_SUPPORTED: case ERROR_INVALID_FUNCTION: return "ENOSYS";
    default: return "EIO";
  }
}

// Reads the first argument as a NUL-terminated UTF-16 path; the caller frees it
static wchar_t *read_path_arg(napi_env env, napi_callback_info info) {
  size_t argc = 1, length = 0;
  napi_value argv[1];
  napi_valuetype type;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) return NULL;
  if (napi_typeof(env, argv[0], &type) != napi_ok || type != napi_string) return NULL;
  if (napi_get_value_string_utf16(env, argv[0], NULL, 0, &length) != napi_ok || length == 0 || length > 32767) return NULL;
  wchar_t *path = (wchar_t *)calloc(length + 1, sizeof(wchar_t));
  if (!path) return NULL;
  if (napi_get_value_string_utf16(env, argv[0], (char16_t *)path, length + 1, &length) != napi_ok) { free(path); return NULL; }
  // An embedded NUL would let the opened name differ from the checked one
  if (wcslen(path) != length) { free(path); return NULL; }
  return path;
}

static napi_value to_fd(napi_env env, HANDLE handle) {
  // uv_open_osfhandle lives in node's libuv, so the descriptor belongs to node's own CRT table and fs.read/fs.close work on it
  int fd = uv_open_osfhandle(handle);
  if (fd < 0) {
    CloseHandle(handle);
    return throw_code(env, "EIO", "Cannot wrap the handle in a file descriptor");
  }
  napi_value result;
  napi_create_int32(env, fd, &result);
  return result;
}

static napi_value open_checked(napi_env env, napi_callback_info info, int directory) {
  wchar_t *path = read_path_arg(env, info);
  if (!path) return throw_code(env, "EINVAL", "Expected a path string");
  // A root is held without delete sharing: nobody can rename, move or replace it (or a parent) while the bridge runs
  DWORD share = directory ? (FILE_SHARE_READ | FILE_SHARE_WRITE) : FILE_SHARE_READ;
  DWORD flags = FILE_FLAG_OPEN_REPARSE_POINT | (directory ? FILE_FLAG_BACKUP_SEMANTICS : FILE_FLAG_SEQUENTIAL_SCAN);
  HANDLE handle = CreateFileW(path, GENERIC_READ, share, NULL, OPEN_EXISTING, flags, NULL);
  DWORD error = GetLastError();
  free(path);
  if (handle == INVALID_HANDLE_VALUE) {
    // Opening a directory as a file is refused by CreateFileW itself
    return throw_code(env, error == ERROR_ACCESS_DENIED && !directory ? "EACCES" : win_code(error), "Cannot open the path");
  }
  if (GetFileType(handle) != FILE_TYPE_DISK) {
    CloseHandle(handle);
    return throw_code(env, "ENOTREG", "The path is not a disk file");
  }
  FILE_BASIC_INFO basic;
  if (!GetFileInformationByHandleEx(handle, FileBasicInfo, &basic, sizeof(basic))) {
    DWORD info_error = GetLastError();
    CloseHandle(handle);
    return throw_code(env, win_code(info_error), "Cannot read the file attributes");
  }
  if (basic.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) {
    CloseHandle(handle);
    return throw_code(env, "ELOOP", "The path is a reparse point");
  }
  int is_directory = (basic.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
  if (is_directory != directory) {
    CloseHandle(handle);
    return throw_code(env, directory ? "ENOTDIR" : "EISDIR", directory ? "The path is not a directory" : "The path is a directory");
  }
  return to_fd(env, handle);
}

static napi_value open_file(napi_env env, napi_callback_info info) { return open_checked(env, info, 0); }
static napi_value open_directory(napi_env env, napi_callback_info info) { return open_checked(env, info, 1); }

static napi_value handle_path(napi_env env, napi_callback_info info) {
  int32_t fd;
  if (!read_int_arg(env, info, &fd)) return throw_code(env, "EINVAL", "Expected a file descriptor");
  HANDLE handle = (HANDLE)uv_get_osfhandle(fd);
  if (handle == INVALID_HANDLE_VALUE) return throw_code(env, "EBADF", "Not an open file descriptor");
  DWORD size = MAX_PATH + 1;
  for (int attempt = 0; attempt < 3; attempt++) {
    wchar_t *buffer = (wchar_t *)calloc(size, sizeof(wchar_t));
    if (!buffer) return throw_code(env, "EIO", "Out of memory");
    DWORD length = GetFinalPathNameByHandleW(handle, buffer, size, FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
    if (length == 0) {
      DWORD error = GetLastError();
      free(buffer);
      return throw_code(env, win_code(error), "The file system cannot report the handle path");
    }
    if (length < size) {
      napi_value result;
      napi_status status = napi_create_string_utf16(env, (const char16_t *)buffer, length, &result);
      free(buffer);
      if (status != napi_ok) return throw_code(env, "EIO", "Cannot return the handle path");
      return result;
    }
    // Too small: length is the size needed, terminator included
    free(buffer);
    size = length + 1;
  }
  return throw_code(env, "EIO", "The handle path kept growing");
}

#elif defined(__APPLE__)

static const char *posix_code(int error) {
  switch (error) {
    case ENOENT: return "ENOENT";
    case ENOTDIR: return "ENOTDIR";
    case ELOOP: return "ELOOP";
    case EACCES: case EPERM: return "EACCES";
    case EISDIR: return "EISDIR";
    case ENXIO: return "ENXIO";
    case EBADF: return "EBADF";
    default: return "EIO";
  }
}

// Strict UTF-8 (no overlongs, surrogates or values past U+10FFFF). napi_create_string_utf8 would turn invalid bytes into
// U+FFFD, which could then equal an authorized name containing U+FFFD literally.
static int valid_utf8(const unsigned char *s, size_t n) {
  size_t i = 0;
  while (i < n) {
    unsigned char c = s[i];
    size_t len;
    unsigned int cp;
    if (c < 0x80) { i++; continue; }
    if ((c & 0xe0) == 0xc0) { len = 2; cp = c & 0x1f; }
    else if ((c & 0xf0) == 0xe0) { len = 3; cp = c & 0x0f; }
    else if ((c & 0xf8) == 0xf0) { len = 4; cp = c & 0x07; }
    else return 0;
    if (i + len > n) return 0;
    for (size_t k = 1; k < len; k++) {
      if ((s[i + k] & 0xc0) != 0x80) return 0;
      cp = (cp << 6) | (s[i + k] & 0x3f);
    }
    if ((len == 2 && cp < 0x80) || (len == 3 && cp < 0x800) || (len == 4 && cp < 0x10000)) return 0;
    if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return 0;
    i += len;
  }
  return 1;
}

static napi_value handle_path(napi_env env, napi_callback_info info) {
  int32_t fd;
  if (!read_int_arg(env, info, &fd)) return throw_code(env, "EINVAL", "Expected a file descriptor");
  char buffer[MAXPATHLEN];
  if (fcntl(fd, F_GETPATH, buffer) == -1) {
    return throw_code(env, errno == EBADF ? "EBADF" : "EIO", "The file system cannot report the descriptor path");
  }
  size_t length = strnlen(buffer, sizeof(buffer));
  if (!valid_utf8((const unsigned char *)buffer, length)) return throw_code(env, "EILSEQ", "The descriptor path is not valid UTF-8");
  napi_value result;
  if (napi_create_string_utf8(env, buffer, length, &result) != napi_ok) return throw_code(env, "EIO", "Cannot return the descriptor path");
  return result;
}

// openBeneath(rootFd, parts): openat one component at a time beneath the held root. Intermediate components open as
// directories and the final one as a non-blocking file, all with O_NOFOLLOW, so no link anywhere is followed and no
// pathname outside the held root is ever looked up.
static napi_value open_beneath(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  int32_t root_fd;
  uint32_t count = 0;
  bool is_array = false;
  napi_valuetype type;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 2) return throw_code(env, "EINVAL", "Expected a descriptor and path components");
  if (napi_typeof(env, argv[0], &type) != napi_ok || type != napi_number || napi_get_value_int32(env, argv[0], &root_fd) != napi_ok) return throw_code(env, "EINVAL", "Expected a descriptor");
  if (napi_is_array(env, argv[1], &is_array) != napi_ok || !is_array || napi_get_array_length(env, argv[1], &count) != napi_ok || count == 0 || count > 256) {
    return throw_code(env, "EINVAL", "Expected 1 to 256 path components");
  }
  int dir = root_fd;
  int owned = -1;
  for (uint32_t i = 0; i < count; i++) {
    napi_value element;
    char name[NAME_MAX + 1];
    size_t length = 0;
    if (napi_get_element(env, argv[1], i, &element) != napi_ok || napi_typeof(env, element, &type) != napi_ok || type != napi_string
      || napi_get_value_string_utf8(env, element, name, sizeof(name), &length) != napi_ok || length == 0 || length >= NAME_MAX
      || strlen(name) != length || strchr(name, '/') || strcmp(name, ".") == 0 || strcmp(name, "..") == 0) {
      if (owned >= 0) close(owned);
      return throw_code(env, "EINVAL", "Invalid path component");
    }
    int last = i + 1 == count;
    int flags = O_RDONLY | O_NOFOLLOW | O_CLOEXEC | (last ? O_NONBLOCK : O_DIRECTORY);
    int fd = openat(dir, name, flags);
    int error = errno;
    if (owned >= 0) close(owned);
    if (fd < 0) return throw_code(env, posix_code(error), "Cannot open the path beneath the upload root");
    if (last) {
      napi_value result;
      napi_create_int32(env, fd, &result);
      return result;
    }
    dir = owned = fd;
  }
  return throw_code(env, "EINVAL", "Expected path components");
}

#endif

static napi_value init(napi_env env, napi_value exports) {
#ifdef _WIN32
  napi_property_descriptor properties[] = {
    { "openFile", NULL, open_file, NULL, NULL, NULL, napi_enumerable, NULL },
    { "openDirectory", NULL, open_directory, NULL, NULL, NULL, napi_enumerable, NULL },
    { "handlePath", NULL, handle_path, NULL, NULL, NULL, napi_enumerable, NULL },
  };
  napi_define_properties(env, exports, 3, properties);
#elif defined(__APPLE__)
  napi_property_descriptor properties[] = {
    { "openBeneath", NULL, open_beneath, NULL, NULL, NULL, napi_enumerable, NULL },
    { "handlePath", NULL, handle_path, NULL, NULL, NULL, napi_enumerable, NULL },
  };
  napi_define_properties(env, exports, 2, properties);
#endif
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, init)
