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
    io_failure = 7
};

enum {
    root_descriptor = 3,
    max_visible_entries = 4096,
    max_examined_entries = 16384,
    max_file_bytes = 16 * 1024 * 1024
};

#define staging_prefix ".cordiss-upload-"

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

static int list_directory(int directory, const struct mount_boundary *root)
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
        int download = !is_directory && details.st_nlink == 1 && details.st_size <= max_file_bytes &&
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

static int upload_entry(int directory, const char *name, const char *staging, const char *length,
                        const struct mount_boundary *root)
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
    if (!read_mount(root_descriptor, &root))
        return io_failure;

    const char *operation = argv[1];
    char **arguments = argv + 2;
    int count = argc - 2;
    int result;
    if (strcmp(operation, "list") == 0) {
        int directory = open_directory(arguments, count, &root, &result);
        return directory == -1 ? result : list_directory(directory, &root);
    }
    if (strcmp(operation, "move") == 0)
        return move_entry(arguments, count, &root);

    const char *staging = NULL;
    const char *length = NULL;
    if (strcmp(operation, "upload") == 0 && count >= 2) {
        staging = arguments[0];
        length = arguments[1];
        arguments += 2;
        count -= 2;
    }
    if (!count || !valid_component(arguments[count - 1]))
        return invalid_path;
    const char *name = arguments[count - 1];
    int directory = open_directory(arguments, count - 1, &root, &result);
    if (directory == -1)
        return result;

    if (strcmp(operation, "download") == 0) {
        result = download_entry(directory, name, &root);
    } else if (!can_add_entries(directory)) {
        result = access_denied;
    } else if (strcmp(operation, "mkdir") == 0) {
        result = mkdirat(directory, name, 0700) == 0 ? 0 : filesystem_failure();
    } else if (strcmp(operation, "remove") == 0) {
        struct stat details;
        result = require_mutable_source(directory, name, &root, &details);
        if (!result && unlinkat(directory, name, S_ISDIR(details.st_mode) ? AT_REMOVEDIR : 0) == -1)
            result = filesystem_failure();
    } else if (staging) {
        result = upload_entry(directory, name, staging, length, &root);
    } else {
        result = invalid_path;
    }
    close(directory);
    return result;
}
