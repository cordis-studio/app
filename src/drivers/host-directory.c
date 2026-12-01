#define _POSIX_C_SOURCE 200809L
#ifdef __APPLE__
#define _DARWIN_C_SOURCE
#else
#define _GNU_SOURCE
#endif

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#ifdef __APPLE__
#include <sys/mount.h>
#else
#include <sys/statvfs.h>
#include <sys/syscall.h>
#endif
#include <sys/stat.h>
#include <unistd.h>

enum {
    directory_unavailable = 1,
    invalid_path = 2,
    listing_too_large = 3,
    access_denied = 4,
    name_conflict = 5,
    file_too_large = 6,
    io_failure = 7,
    insufficient_space = 8,
    cleanup_unconfirmed = 9,
    published_cleanup_unconfirmed = 10
};

enum {
    root_descriptor = 3,
    max_visible_entries = 4096,
    max_examined_entries = 16384,
    max_file_bytes = 16 * 1024 * 1024
};

#define staging_prefix ".cordiss-upload-"
// The HTTP/JavaScript protocol carries exact byte lengths as safe integers.
#define max_stream_file_bytes UINT64_C(9007199254740991)
#define status_descriptor 4
#define control_descriptor 5

struct mount_boundary {
#ifdef __APPLE__
    struct statfs filesystem;
#else
    uintmax_t mount_id;
#endif
};

static volatile sig_atomic_t stopping;

static void stop(int signal)
{
    (void)signal;
    stopping = 1;
}

static int filesystem_failure(void)
{
    switch (errno) {
    case ENOENT: case ENOTDIR: case ELOOP: case EXDEV:
        return directory_unavailable;
    case EACCES: case EPERM: case EROFS:
        return access_denied;
    case EEXIST: case ENOTEMPTY: case EBUSY: case EISDIR: case EINVAL:
        return name_conflict;
    case ENAMETOOLONG:
        return invalid_path;
    case EFBIG:
        return file_too_large;
    default:
        // The caller must distinguish a missing name from an I/O failure.
        return io_failure;
    }
}

static int directory_flags(void)
{
    return O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC;
}

static int metadata_flags(void)
{
#ifdef __APPLE__
    return O_EVTONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC;
#else
    return O_PATH | O_NOFOLLOW | O_CLOEXEC;
#endif
}

static int valid_component(const char *name)
{
    return name && *name && !strchr(name, '/') && strcmp(name, ".") && strcmp(name, "..") &&
           strncmp(name, staging_prefix, sizeof(staging_prefix) - 1) != 0;
}

#ifndef __APPLE__
// The fd's mount ID distinguishes bind mounts of the same device.
static int read_mount_id(int descriptor, uintmax_t *id)
{
    char path[64], row[128];
    snprintf(path, sizeof(path), "/proc/self/fdinfo/%d", descriptor);
    FILE *info = fopen(path, "r");
    if (!info)
        return 0;
    int found = 0;
    while (fgets(row, sizeof(row), info)) {
        if (sscanf(row, "mnt_id: %" SCNuMAX, id) == 1) {
            found = 1;
            break;
        }
    }
    fclose(info);
    return found;
}
#endif

static int read_mount(int descriptor, struct mount_boundary *mount)
{
#ifdef __APPLE__
    return fstatfs(descriptor, &mount->filesystem) == 0;
#else
    return read_mount_id(descriptor, &mount->mount_id);
#endif
}

static int same_mount(int descriptor, const struct mount_boundary *root)
{
    struct mount_boundary current;
    if (!read_mount(descriptor, &current))
        return 0;
#ifdef __APPLE__
    // macOS can expose the system and data volume with the same st_dev.
    return memcmp(&current.filesystem.f_fsid, &root->filesystem.f_fsid, sizeof(root->filesystem.f_fsid)) == 0 &&
           strcmp(current.filesystem.f_mntonname, root->filesystem.f_mntonname) == 0;
#else
    return current.mount_id == root->mount_id;
#endif
}

static int can_add_entries(int descriptor)
{
#ifdef __APPLE__
    struct statfs volume;
    if (fstatfs(descriptor, &volume) != 0 || (volume.f_flags & MNT_RDONLY))
        return 0;
#else
    struct statvfs volume;
    if (fstatvfs(descriptor, &volume) != 0 || (volume.f_flag & ST_RDONLY))
        return 0;
#endif
    return faccessat(descriptor, ".", W_OK | X_OK, AT_EACCESS) == 0;
}

static int can_remove_entry(const struct stat *parent, const struct stat *entry)
{
    uid_t actor = geteuid();
    if (actor != 0 && (parent->st_mode & S_ISVTX) &&
        actor != parent->st_uid && actor != entry->st_uid)
        return 0;
#ifdef __APPLE__
    if ((entry->st_flags | parent->st_flags) & (UF_IMMUTABLE | SF_IMMUTABLE | UF_APPEND | SF_APPEND))
        return 0;
#endif
    return S_ISDIR(entry->st_mode) || entry->st_nlink == 1;
}

static int open_directory(char **parts, int count, const struct mount_boundary *root, int *failure)
{
    // Open a fresh description so concurrent listings never share an offset.
    int directory = openat(root_descriptor, ".", directory_flags());
    if (directory == -1) {
        *failure = filesystem_failure();
        return -1;
    }

    for (int index = 0; index < count; ++index) {
        if (!valid_component(parts[index])) {
            *failure = invalid_path;
            close(directory);
            return -1;
        }
        int next = openat(directory, parts[index], directory_flags());
        if (next == -1) {
            *failure = filesystem_failure();
            close(directory);
            return -1;
        }
        close(directory);
        if (!same_mount(next, root)) {
            *failure = directory_unavailable;
            close(next);
            return -1;
        }
        directory = next;
    }
    return directory;
}

// Examine an actual anchored entry. O_PATH is metadata-only on Linux.
static int entry_info(int parent, const char *name, const struct mount_boundary *root, struct stat *details,
                      int *failure)
{
    if (!valid_component(name)) {
        *failure = invalid_path;
        return -1;
    }
    int entry = openat(parent, name, metadata_flags());
    if (entry == -1) {
        *failure = filesystem_failure();
        return -1;
    }
    if (!same_mount(entry, root) || fstat(entry, details) != 0 ||
        (!S_ISDIR(details->st_mode) && !S_ISREG(details->st_mode))) {
        close(entry);
        *failure = directory_unavailable;
        return -1;
    }
    return entry;
}

static int list_directory(int directory, const struct mount_boundary *root, int streaming)
{
    // fdopendir takes ownership, including on all iteration failures below.
    DIR *entries = fdopendir(directory);
    if (!entries) {
        close(directory);
        return io_failure;
    }
    struct stat parent;
    if (fstat(directory, &parent) != 0) {
        closedir(entries);
        return io_failure;
    }
    int writable = can_add_entries(directory);
    if (printf("c\t%d%c", writable, '\0') < 0) {
        closedir(entries);
        return io_failure;
    }

    int examined = 0;
    int visible = 0;
    int result = 0;
    for (;;) {
        errno = 0;
        struct dirent *candidate = readdir(entries);
        if (!candidate) {
            if (errno)
                result = filesystem_failure();
            break;
        }
        if (!valid_component(candidate->d_name))
            continue;
        if (++examined > max_examined_entries) {
            result = listing_too_large;
            break;
        }

        struct stat details;
        int failure;
        int entry = entry_info(directory, candidate->d_name, root, &details, &failure);
        if (entry == -1)
            continue;
        close(entry);
        if (++visible > max_visible_entries) {
            result = listing_too_large;
            break;
        }

        int is_directory = S_ISDIR(details.st_mode);
        uintmax_t limit = streaming && sizeof(off_t) >= 8 && sizeof(size_t) >= 8 ? max_stream_file_bytes : max_file_bytes;
        int download = !is_directory && details.st_nlink == 1 && details.st_size >= 0 &&
                       (uintmax_t)details.st_size <= limit &&
                       faccessat(directory, candidate->d_name, R_OK, AT_EACCESS | AT_SYMLINK_NOFOLLOW) == 0;
        int mutate = writable && can_remove_entry(&parent, &details);

        // Filenames can contain tabs and newlines. Only NUL ends a record.
        if (printf("%c\t%" PRIdMAX "\t%" PRIuMAX "\t%d\t%s%c", is_directory ? 'd' : 'f',
                   (intmax_t)details.st_mtime, is_directory ? (uintmax_t)0 : (uintmax_t)details.st_size,
                   download + (mutate ? 2 : 0), candidate->d_name, '\0') < 0) {
            result = io_failure;
            break;
        }
    }

    if (closedir(entries) != 0 || fflush(stdout) != 0)
        return io_failure;
    return result;
}

// Photo browsing is windowed. The cursor counts directory entries rather than
// visible photographs, so directories containing unrelated files still make
// bounded progress. A changed directory never advertises a stable version.
static int photo_list(int directory, const struct mount_boundary *root, uintmax_t start)
{
    DIR *entries = fdopendir(directory);
    if (!entries) { close(directory); return io_failure; }
    struct stat before, after;
    if (fstat(directory, &before) != 0 || printf("c\t0%c", '\0') < 0) {
        closedir(entries); return io_failure;
    }
    uintmax_t position = 0, examined = 0, visible = 0;
    int more = 0, result = 0;
    for (;;) {
        errno = 0;
        struct dirent *candidate = readdir(entries);
        if (!candidate) { if (errno) result = filesystem_failure(); break; }
        if (!valid_component(candidate->d_name)) continue;
        if (position < start) { position++; continue; }
        if (visible >= 500 || examined >= 5000) { more = 1; break; }
        position++; examined++;
        struct stat details;
        int failure;
        int entry = entry_info(directory, candidate->d_name, root, &details, &failure);
        if (entry == -1) continue;
        close(entry);
        int is_directory = S_ISDIR(details.st_mode);
        if (!is_directory && (details.st_size < 0 || (uintmax_t)details.st_size > max_stream_file_bytes)) continue;
        visible++;
        if (printf("%c\t%" PRIdMAX "\t%" PRIuMAX "\t0\t%s%c", is_directory ? 'd' : 'f',
                   (intmax_t)details.st_mtime, is_directory ? (uintmax_t)0 : (uintmax_t)details.st_size,
                   candidate->d_name, '\0') < 0) { result = io_failure; break; }
    }
    after = before;
    if (fstat(directory, &after) != 0) result = io_failure;
#ifdef __APPLE__
    struct timespec bm = before.st_mtimespec, am = after.st_mtimespec;
    struct timespec bc = before.st_ctimespec, ac = after.st_ctimespec;
#else
    struct timespec bm = before.st_mtim, am = after.st_mtim;
    struct timespec bc = before.st_ctim, ac = after.st_ctim;
#endif
    int stable = !result && before.st_dev == after.st_dev && before.st_ino == after.st_ino &&
        before.st_size == after.st_size && bm.tv_sec == am.tv_sec && bm.tv_nsec == am.tv_nsec &&
        bc.tv_sec == ac.tv_sec && bc.tv_nsec == ac.tv_nsec;
    if (printf("v\t%d\t%" PRIuMAX "\t%d\t%" PRIuMAX "\t%" PRIuMAX "\t%" PRIdMAX
               "\t%" PRIdMAX "\t%ld\t%" PRIdMAX "\t%ld%c", more, position, stable,
               (uintmax_t)before.st_dev, (uintmax_t)before.st_ino, (intmax_t)before.st_size,
               (intmax_t)bm.tv_sec, bm.tv_nsec, (intmax_t)bc.tv_sec, bc.tv_nsec, '\0') < 0) result = io_failure;
    if (closedir(entries) != 0 || fflush(stdout) != 0) result = io_failure;
    return result;
}

static int write_all(int destination, const char *bytes, size_t length)
{
    for (size_t offset = 0; offset < length;) {
        if (stopping)
            return io_failure;
        ssize_t written = write(destination, bytes + offset, length - offset);
        if (written <= 0)
            return filesystem_failure();
        offset += (size_t)written;
    }
    return 0;
}

static int copy_file(int source, int destination, size_t expected)
{
    char buffer[32 * 1024];
    size_t total = 0;
    while (!stopping) {
        ssize_t amount = read(source, buffer, sizeof(buffer));
        if (amount == 0)
            return expected == SIZE_MAX || expected == total ? 0 : invalid_path;
        if (amount < 0)
            return filesystem_failure();
        total += (size_t)amount;
        if (total > max_file_bytes)
            return file_too_large;
        if (expected != SIZE_MAX && total > expected)
            return invalid_path;
        int result = write_all(destination, buffer, (size_t)amount);
        if (result)
            return result;
    }
    return io_failure;
}

static int download_entry(int directory, const char *name, const struct mount_boundary *root)
{
    struct stat original;
    int result;
    int metadata = entry_info(directory, name, root, &original, &result);
    if (metadata == -1)
        return result;
    if (!S_ISREG(original.st_mode) || original.st_nlink != 1) {
        close(metadata);
        return access_denied;
    }
    if (original.st_size > max_file_bytes) {
        close(metadata);
        return file_too_large;
    }
#ifdef __APPLE__
    int file = openat(directory, name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
#else
    // Reopen the checked regular inode. This cannot race a name replacement.
    char path[64];
    snprintf(path, sizeof(path), "/proc/self/fd/%d", metadata);
    int file = open(path, O_RDONLY | O_NONBLOCK | O_CLOEXEC);
#endif
    if (file == -1) {
        result = filesystem_failure();
    } else {
        struct stat current;
        if (fstat(file, &current) != 0 || !S_ISREG(current.st_mode) || current.st_nlink != 1 ||
            current.st_dev != original.st_dev || current.st_ino != original.st_ino || !same_mount(file, root))
            result = access_denied;
        else
            result = copy_file(file, STDOUT_FILENO, SIZE_MAX);
        close(file);
    }
    close(metadata);
    return result;
}

static int require_mutable_source(int directory, const char *name, const struct mount_boundary *root, struct stat *details)
{
    int result;
    int entry = entry_info(directory, name, root, details, &result);
    if (entry == -1)
        return result;
    struct stat parent;
    result = can_add_entries(directory) && fstat(directory, &parent) == 0 && can_remove_entry(&parent, details)
        ? 0 : access_denied;
    close(entry);
    return result;
}

static int rename_exclusive(int source, const char *name, int destination, const char *target)
{
#ifdef __APPLE__
    return renameatx_np(source, name, destination, target, RENAME_EXCL);
#elif defined(SYS_renameat2)
    return (int)syscall(SYS_renameat2, source, name, destination, target, 1 /* RENAME_NOREPLACE */);
#else
    (void)source;
    (void)name;
    (void)destination;
    (void)target;
    errno = ENOSYS;
    return -1;
#endif
}

static int valid_staging_name(const char *name)
{
    size_t prefix = sizeof(staging_prefix) - 1;
    return strncmp(name, staging_prefix, prefix) == 0 && strlen(name + prefix) == 32 &&
           strspn(name + prefix, "0123456789abcdef") == 32;
}

static int stream_space_available(int directory, uint64_t expected)
{
#ifdef __APPLE__
    struct statfs volume;
    if (fstatfs(directory, &volume) != 0 || volume.f_bsize <= 0) return 0;
    uint64_t blocks = (uint64_t)volume.f_bavail, block_size = (uint64_t)volume.f_bsize;
#else
    struct statvfs volume;
    if (fstatvfs(directory, &volume) != 0 || volume.f_frsize == 0) return 0;
    uint64_t blocks = (uint64_t)volume.f_bavail, block_size = (uint64_t)volume.f_frsize;
#endif
    uint64_t available = blocks > UINT64_MAX / block_size ? UINT64_MAX : blocks * block_size;
    return expected <= available;
}

static int stream_copy(int source, int destination, uint64_t expected)
{
    char buffer[32 * 1024];
    uint64_t total = 0;
    while (!stopping) {
        ssize_t amount = read(source, buffer, sizeof(buffer));
        if (amount == 0) return total == expected ? 0 : invalid_path;
        if (amount < 0) return filesystem_failure();
        if ((uint64_t)amount > expected - total) return invalid_path;
        total += (uint64_t)amount;
        int result = write_all(destination, buffer, (size_t)amount);
        if (result) return result;
    }
    return io_failure;
}

static int install_stream_signals(void)
{
    struct sigaction handler;
    memset(&handler, 0, sizeof(handler));
    handler.sa_handler = stop;
    sigemptyset(&handler.sa_mask);
    if (sigaction(SIGTERM, &handler, NULL) == -1) return 0;
    handler.sa_handler = SIG_IGN;
    return sigaction(SIGPIPE, &handler, NULL) == 0;
}

static int same_entry(const struct stat *a, const struct stat *b)
{
    return a->st_dev == b->st_dev && a->st_ino == b->st_ino;
}

static int unchanged_file(const struct stat *a, const struct stat *b)
{
#ifdef __APPLE__
    const struct timespec *a_mtime = &a->st_mtimespec, *b_mtime = &b->st_mtimespec;
    const struct timespec *a_ctime = &a->st_ctimespec, *b_ctime = &b->st_ctimespec;
#else
    const struct timespec *a_mtime = &a->st_mtim, *b_mtime = &b->st_mtim;
    const struct timespec *a_ctime = &a->st_ctim, *b_ctime = &b->st_ctim;
#endif
    return same_entry(a, b) && S_ISREG(b->st_mode) && b->st_nlink == 1 &&
           a->st_size == b->st_size && a_mtime->tv_sec == b_mtime->tv_sec &&
           a_mtime->tv_nsec == b_mtime->tv_nsec && a_ctime->tv_sec == b_ctime->tv_sec &&
           a_ctime->tv_nsec == b_ctime->tv_nsec;
}

static int photo_fingerprint(const struct stat *info, char *output, size_t size)
{
#ifdef __APPLE__
    struct timespec mt = info->st_mtimespec, ct = info->st_ctimespec;
#else
    struct timespec mt = info->st_mtim, ct = info->st_ctim;
#endif
    int count = snprintf(output, size, "%" PRIuMAX "_%" PRIuMAX "_%" PRIdMAX "_%" PRIdMAX
                         "_%ld_%" PRIdMAX "_%ld", (uintmax_t)info->st_dev, (uintmax_t)info->st_ino,
                         (intmax_t)info->st_size, (intmax_t)mt.tv_sec, mt.tv_nsec, (intmax_t)ct.tv_sec, ct.tv_nsec);
    return count > 0 && (size_t)count < size;
}

// Open the requested file relative to the pinned root, without following links.
// Range reads recheck the same inode and metadata both before and after reading.
static int photo_file(int directory, const char *name, const struct mount_boundary *root,
                      const char *expected, const char *offset_text, const char *length_text)
{
    int failure, entry = entry_info(directory, name, root, &(struct stat){0}, &failure);
    if (entry == -1) return failure;
    close(entry);
    int file = openat(directory, name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
    if (file == -1) return filesystem_failure();
    struct stat before, after;
    char fingerprint[256], current[256];
    int result = io_failure;
    if (same_mount(file, root) && fstat(file, &before) == 0 && S_ISREG(before.st_mode) && before.st_nlink == 1 &&
        before.st_size >= 0 && (uintmax_t)before.st_size <= max_stream_file_bytes &&
        photo_fingerprint(&before, fingerprint, sizeof(fingerprint))) {
        if (!expected) {
            result = printf("%" PRIdMAX "\t%" PRIdMAX "\t%s\n", (intmax_t)before.st_size,
                            (intmax_t)before.st_mtime, fingerprint) < 0 ? io_failure : 0;
        } else {
            char *end_offset, *end_length;
            errno = 0;
            uintmax_t offset = strtoumax(offset_text, &end_offset, 10);
            uintmax_t length = strtoumax(length_text, &end_length, 10);
            if (errno || !*offset_text || !*length_text || *offset_text == '-' || *length_text == '-' ||
                *end_offset || *end_length || length > 65536 || offset > (uintmax_t)before.st_size ||
                length > (uintmax_t)before.st_size - offset) result = invalid_path;
            else if (strcmp(expected, fingerprint) != 0) result = name_conflict;
            else {
                char buffer[65536]; size_t done = 0;
                while (done < length) {
                    ssize_t n = pread(file, buffer + done, (size_t)length - done, (off_t)(offset + done));
                    if (n <= 0) break;
                    done += (size_t)n;
                }
                if (done == length && fstat(file, &after) == 0 && photo_fingerprint(&after, current, sizeof(current)) &&
                    !strcmp(fingerprint, current) && unchanged_file(&before, &after))
                    result = write_all(STDOUT_FILENO, buffer, done) == 0 ? 0 : io_failure;
                else result = name_conflict;
            }
        }
    }
    close(file);
    return result;
}

static int stream_upload(int directory, char **parent_parts, int parent_count, const char *name,
                         const char *staging, const char *length, const struct mount_boundary *root, int shared)
{
    char *end;
    errno = 0;
    uintmax_t parsed = strtoumax(length, &end, 10);
    if (sizeof(off_t) < 8 || sizeof(size_t) < 8 || !valid_staging_name(staging) ||
        !*length || *length == '-' || end == length || *end || errno || parsed > max_stream_file_bytes) return invalid_path;
    uint64_t expected = (uint64_t)parsed;
    if (!stream_space_available(directory, expected)) return insufficient_space;
    if (!install_stream_signals()) return io_failure;
    struct stat directory_info;
    if (fstat(directory, &directory_info) != 0) return io_failure;
    if (mkdirat(directory, staging, 0700) != 0) return filesystem_failure();
    int parent = openat(directory, staging, directory_flags()), file = -1;
    int result = io_failure, published = 0, parent_known = 0, file_known = 0, clean = 1;
    struct stat parent_info, file_info, sealed, current;
    if (parent != -1 && fstat(parent, &parent_info) == 0 && same_mount(parent, root) &&
        parent_info.st_uid == geteuid() && (parent_info.st_mode & 0777) == 0700) parent_known = 1;
    if (parent_known) {
        file = openat(parent, "payload", O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
        if (file >= 0 && fstat(file, &file_info) == 0 && S_ISREG(file_info.st_mode) && file_info.st_nlink == 1) {
            file_known = 1;
            result = stream_copy(STDIN_FILENO, file, expected);
            if (!result && shared && fchmod(file, 0660) != 0) result = filesystem_failure();
            if (!result && fsync(file) != 0) result = filesystem_failure();
            if (!result && (fstat(file, &sealed) != 0 || !same_entry(&file_info, &sealed) ||
                            !S_ISREG(sealed.st_mode) || sealed.st_nlink != 1 ||
                            sealed.st_size < 0 || (uintmax_t)sealed.st_size != expected)) result = io_failure;
            if (!result && write_all(status_descriptor, "R\n", 2) != 0) result = io_failure;
            if (!result) {
                char command = 0;
                ssize_t received = read(control_descriptor, &command, 1);
                if (received != 1 || command != 'C' || stopping) result = io_failure;
                else {
                    int failure, verified = open_directory(parent_parts, parent_count, root, &failure);
                    struct stat check, payload, current_file;
                    if (verified == -1 || fstat(verified, &check) != 0 || !same_entry(&directory_info, &check) ||
                        fstat(file, &current_file) != 0 || !unchanged_file(&sealed, &current_file) ||
                        fstatat(parent, "payload", &payload, AT_SYMLINK_NOFOLLOW) != 0 ||
                        !unchanged_file(&sealed, &payload)) result = access_denied;
                    else if (rename_exclusive(parent, "payload", directory, name) != 0) result = filesystem_failure();
                    else { published = 1; result = 0; }
                    if (verified != -1) close(verified);
                }
            }
        }
    }
    if (file != -1 && close(file) != 0 && !result) result = io_failure;
    if (!parent_known) clean = 0;
    if (parent_known && !published && file_known) {
        if (fstatat(parent, "payload", &current, AT_SYMLINK_NOFOLLOW) != 0 || !same_entry(&file_info, &current) ||
            unlinkat(parent, "payload", 0) != 0) clean = 0;
    } else if (parent_known && !published && file != -1 && !file_known) clean = 0;
    if (parent_known && (fstatat(directory, staging, &current, AT_SYMLINK_NOFOLLOW) != 0 ||
        !same_entry(&parent_info, &current) || unlinkat(directory, staging, AT_REMOVEDIR) != 0)) clean = 0;
    if (parent != -1) close(parent);
    if (!clean || (published && result)) return published ? published_cleanup_unconfirmed : cleanup_unconfirmed;
    if (published) {
        if (write_all(status_descriptor, "D\n", 2) != 0) return io_failure;
        return 0;
    }
    return result;
}

static int stream_download(int directory, const char *name, const struct mount_boundary *root)
{
    if (sizeof(off_t) < 8 || sizeof(size_t) < 8 || !install_stream_signals()) return io_failure;
    struct stat original, current, after;
    int result, metadata = entry_info(directory, name, root, &original, &result);
    if (metadata == -1) return result;
    if (!S_ISREG(original.st_mode) || original.st_nlink != 1 || original.st_size < 0) { close(metadata); return access_denied; }
    if ((uintmax_t)original.st_size > max_stream_file_bytes) { close(metadata); return file_too_large; }
#ifdef __APPLE__
    int file = openat(directory, name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
#else
    char path[64];
    snprintf(path, sizeof(path), "/proc/self/fd/%d", metadata);
    int file = open(path, O_RDONLY | O_NONBLOCK | O_CLOEXEC);
#endif
    if (file == -1) result = filesystem_failure();
    else if (fstat(file, &current) != 0 || !S_ISREG(current.st_mode) || current.st_nlink != 1 ||
             !same_entry(&current, &original) || !same_mount(file, root)) result = access_denied;
    else {
        char status[64];
        int count = snprintf(status, sizeof(status), "S%" PRIuMAX "\n", (uintmax_t)current.st_size);
        result = count > 0 && (size_t)count < sizeof(status) ? write_all(status_descriptor, status, (size_t)count) : io_failure;
        if (!result) result = stream_copy(file, STDOUT_FILENO, (uint64_t)current.st_size);
        if (!result && (fstat(file, &after) != 0 || !unchanged_file(&current, &after))) result = io_failure;
    }
    if (file != -1) close(file);
    close(metadata);
    return result;
}

static int upload_entry(int directory, const char *name, const char *staging, const char *length,
                        const struct mount_boundary *root, int shared)
{
    char *end;
    unsigned long expected = strtoul(length, &end, 10);
    if (!valid_staging_name(staging) || end == length || *end || expected > max_file_bytes)
        return invalid_path;

    struct sigaction handler;
    memset(&handler, 0, sizeof(handler));
    handler.sa_handler = stop;
    sigemptyset(&handler.sa_mask);
    if (sigaction(SIGTERM, &handler, NULL) == -1)
        return io_failure;

    // The temporary directory is private to the service user. Publication
    // links the finished inode without replacing an existing name.
    if (mkdirat(directory, staging, 0700) == -1)
        return filesystem_failure();
    int parent = openat(directory, staging, directory_flags());
    int result = io_failure;
    struct stat details;
    int private_parent = parent != -1 && fstat(parent, &details) == 0 && same_mount(parent, root) &&
                         details.st_uid == geteuid() && (details.st_mode & 0777) == 0700;
    if (private_parent) {
        int file = openat(parent, "payload", O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
        if (file == -1) {
            result = filesystem_failure();
        } else {
            result = copy_file(STDIN_FILENO, file, (size_t)expected);
            if (!result && shared && fchmod(file, 0660) != 0) result = filesystem_failure();
            if (!result && fsync(file) == -1)
                result = filesystem_failure();
            if (close(file) == -1 && !result)
                result = filesystem_failure();
            if (!result && stopping)
                result = io_failure;
            if (!result && linkat(parent, "payload", directory, name, 0) != 0)
                result = filesystem_failure();
            unlinkat(parent, "payload", 0);
        }
    }
    struct stat current;
    if (private_parent && fstatat(directory, staging, &current, AT_SYMLINK_NOFOLLOW) == 0 &&
        details.st_ino == current.st_ino && details.st_dev == current.st_dev)
        unlinkat(directory, staging, AT_REMOVEDIR);
    if (parent != -1)
        close(parent);
    return result;
}

static int move_entry(char **arguments, int count, const struct mount_boundary *root)
{
    // move <source-component-count> <source-path...> <target-path...>
    if (count < 3)
        return invalid_path;
    char *end;
    long source_count = strtol(arguments[0], &end, 10);
    if (*end || source_count < 1 || source_count >= count - 1)
        return invalid_path;
    int target_count = count - 1 - (int)source_count;
    char **source = arguments + 1;
    char **target = source + source_count;
    const char *source_name = source[source_count - 1];
    const char *target_name = target[target_count - 1];
    if (!valid_component(source_name) || !valid_component(target_name))
        return invalid_path;

    int result;
    int from = open_directory(source, (int)source_count - 1, root, &result);
    if (from == -1)
        return result;
    int to = open_directory(target, target_count - 1, root, &result);
    if (to != -1) {
        struct stat details;
        result = require_mutable_source(from, source_name, root, &details);
        if (!result && !can_add_entries(to))
            result = access_denied;
        if (!result && rename_exclusive(from, source_name, to, target_name) == -1)
            result = filesystem_failure();
        close(to);
    }
    close(from);
    return result;
}

int main(int argc, char **argv)
{
    struct mount_boundary root;
    if (argc < 2)
        return invalid_path;
    if (argc == 2 && strcmp(argv[1], "stream-capabilities") == 0)
        return printf("%d\n", sizeof(off_t) >= 8 && sizeof(size_t) >= 8) < 0 ? io_failure : 0;
    if (!read_mount(root_descriptor, &root))
        return io_failure;

    const char *operation = argv[1];
    char **arguments = argv + 2;
    int count = argc - 2;
    int result;
    if (strcmp(operation, "list") == 0 || strcmp(operation, "list-stream") == 0) {
        int directory = open_directory(arguments, count, &root, &result);
        return directory == -1 ? result : list_directory(directory, &root, strcmp(operation, "list-stream") == 0);
    }
    if (strcmp(operation, "photo-list") == 0 && count >= 1) {
        char *end;
        errno = 0;
        uintmax_t start = strtoumax(arguments[0], &end, 10);
        if (errno || !*arguments[0] || *arguments[0] == '-' || *end || start > max_stream_file_bytes) return invalid_path;
        int directory = open_directory(arguments + 1, count - 1, &root, &result);
        return directory == -1 ? result : photo_list(directory, &root, start);
    }
    if (strcmp(operation, "move") == 0)
        return move_entry(arguments, count, &root);

    const char *staging = NULL;
    const char *length = NULL;
    const char *photo_expected = NULL, *photo_offset = NULL, *photo_length = NULL;
    int shared = strcmp(operation, "upload-shared") == 0 || strcmp(operation, "upload-stream-shared") == 0 ||
                 strcmp(operation, "mkdir-shared") == 0;
    int streaming = strcmp(operation, "upload-stream") == 0 || strcmp(operation, "upload-stream-shared") == 0;
    if ((strcmp(operation, "upload") == 0 || strcmp(operation, "upload-shared") == 0 || streaming) && count >= 2) {
        staging = arguments[0];
        length = arguments[1];
        arguments += 2;
        count -= 2;
    } else if (strcmp(operation, "photo-read") == 0 && count >= 4) {
        photo_expected = arguments[0]; photo_offset = arguments[1]; photo_length = arguments[2];
        arguments += 3; count -= 3;
    }
    if (!count || !valid_component(arguments[count - 1]))
        return invalid_path;
    const char *name = arguments[count - 1];
    int directory = open_directory(arguments, count - 1, &root, &result);
    if (directory == -1)
        return result;

    if (strcmp(operation, "download") == 0) {
        result = download_entry(directory, name, &root);
    } else if (strcmp(operation, "download-stream") == 0) {
        result = stream_download(directory, name, &root);
    } else if (strcmp(operation, "photo-info") == 0 || photo_expected) {
        result = photo_file(directory, name, &root, photo_expected, photo_offset, photo_length);
    } else if (!can_add_entries(directory)) {
        result = access_denied;
    } else if (strcmp(operation, "mkdir") == 0 || strcmp(operation, "mkdir-shared") == 0) {
        if (shared) umask(0);
        result = mkdirat(directory, name, shared ? 0770 : 0700) == 0 ? 0 : filesystem_failure();
    } else if (strcmp(operation, "remove") == 0) {
        struct stat details;
        result = require_mutable_source(directory, name, &root, &details);
        if (!result && unlinkat(directory, name, S_ISDIR(details.st_mode) ? AT_REMOVEDIR : 0) == -1)
            result = filesystem_failure();
    } else if (staging && streaming) {
        result = stream_upload(directory, arguments, count - 1, name, staging, length, &root, shared);
    } else if (staging) {
        result = upload_entry(directory, name, staging, length, &root, shared);
    } else {
        result = invalid_path;
    }
    close(directory);
    return result;
}
