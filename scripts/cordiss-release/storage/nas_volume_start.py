#!/usr/bin/env python3
"""Open and validate one pre-created CordisS encrypted data volume.

This program never formats a device or initializes application data. Its only
input is a root-owned per-volume configuration created during provisioning.
"""
import fcntl
import json
import os
from pathlib import Path
import re
import stat
import struct
import subprocess
import sys

ENV = {'LC_ALL': 'C', 'PATH': '/usr/sbin:/usr/bin:/sbin:/bin'}

def require(value, reason):
    if not value:
        raise RuntimeError(reason)

def command(args, *, fds=(), allowed=(0,), timeout=30):
    try:
        result = subprocess.run(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                env=ENV, pass_fds=fds, timeout=timeout, check=False)
    except (OSError, subprocess.TimeoutExpired):
        raise RuntimeError('command_unverified') from None
    require(result.returncode in allowed, 'command_failed')
    return result

def checked_file(path, mode, *, size=None):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    s = os.fstat(fd)
    require(stat.S_ISREG(s.st_mode) and s.st_uid == 0 and s.st_gid == 0 and
            stat.S_IMODE(s.st_mode) == mode and s.st_nlink == 1, 'file_identity')
    if size is not None: require(s.st_size == size, 'file_size')
    return fd, s

def loop_identity(loop, image):
    require(re.fullmatch(r'/dev/loop[0-9]+', loop) is not None, 'loop_identity')
    fd = os.open(loop, os.O_RDONLY | os.O_CLOEXEC)
    try:
        data = bytearray(232)
        fcntl.ioctl(fd, 0x4C05, data, True)
        require(struct.unpack_from('=QQ', data) == (image.st_dev, image.st_ino), 'loop_backing')
    finally:
        os.close(fd)

def mounts():
    for line in Path('/proc/self/mountinfo').read_text().splitlines():
        left, right = line.split(' - ', 1)
        a, b = left.split(), right.split()
        yield {'target': a[4], 'device': a[2], 'options': a[5].split(','), 'root': a[3], 'type': b[0]}

def start(config_path):
    require(os.geteuid() == 0, 'not_root')
    match = re.fullmatch(r'/data/cordiss/ops/volume-([0-9a-f]{32})/config.json', config_path)
    require(match is not None, 'config_path')
    ident = match[1]
    directory = str(Path(config_path).parent)
    d = os.lstat(directory)
    require(stat.S_ISDIR(d.st_mode) and d.st_uid == 0 and stat.S_IMODE(d.st_mode) == 0o700, 'config_directory')
    fd, _ = checked_file(config_path, 0o600)
    try:
        with os.fdopen(fd, 'r') as stream: config = json.load(stream)
    except Exception:
        raise RuntimeError('config_invalid') from None
    require(set(config) == {'version', 'id', 'kind', 'bytes', 'luksUuid', 'filesystemUuid'} and
            config['version'] == 1 and config['id'] == ident and config['kind'] in ('fixture', 'app') and
            config['bytes'] == (256 * 1024**2 if config['kind'] == 'fixture' else 105 * 1024**3) and
            all(re.fullmatch(r'[0-9a-f-]{36}', config[k]) for k in ('luksUuid', 'filesystemUuid')), 'config_invalid')
    image_path = '/nas/pool0/cordiss/.cordiss-volume-' + ident + '/data.img'
    key_path = directory + '/key.bin'
    mount_path = '/run/cordiss-volume-' + ident
    state_path = mount_path + '/state'
    mapper = 'cordiss-volume-' + ident
    require(os.path.realpath(os.path.dirname(image_path)) == os.path.dirname(image_path), 'image_directory')
    pool = [item for item in mounts() if item['target'] == '/nas/pool0']
    require(len(pool) == 1 and pool[0]['type'] == 'fuse.cfs', 'pool_unavailable')
    image_dir = os.lstat(os.path.dirname(image_path))
    require(stat.S_ISDIR(image_dir.st_mode) and image_dir.st_uid == 0 and
            stat.S_IMODE(image_dir.st_mode) == 0o700, 'image_directory')
    image_fd, image = checked_file(image_path, 0o600, size=config['bytes'])
    key_fd, _ = checked_file(key_path, 0o600, size=64)
    lock_fd = os.open('/run/lock/cordiss-volume-' + ident + '.lock',
                      os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        lock = os.fstat(lock_fd)
        require(stat.S_ISREG(lock.st_mode) and lock.st_uid == 0 and stat.S_IMODE(lock.st_mode) == 0o600, 'lock_identity')
        fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        listed = command(['/usr/sbin/losetup', '-j', image_path]).stdout.decode().splitlines()
        loops = [m[1] for line in listed if (m := re.match(r'^(/dev/loop[0-9]+):', line))]
        require(len(loops) == len(listed) and len(loops) <= 1, 'loop_ambiguous')
        if loops:
            loop = loops[0]
        else:
            loop = command(['/usr/sbin/losetup', '--find', '--show', '--nooverlap', image_path]).stdout.decode().strip()
        loop_identity(loop, image)
        luks_uuid = command(['/usr/sbin/cryptsetup', 'luksUUID', loop]).stdout.decode().strip().lower()
        require(luks_uuid == config['luksUuid'], 'luks_identity')
        status = command(['/usr/sbin/cryptsetup', 'status', mapper], allowed=(0, 4))
        if status.returncode == 4:
            os.lseek(key_fd, 0, os.SEEK_SET)
            command(['/usr/sbin/cryptsetup', 'open', '--key-file', '/proc/self/fd/' + str(key_fd), loop, mapper], fds=(key_fd,))
            status = command(['/usr/sbin/cryptsetup', 'status', mapper])
        matches = re.findall(r'^\s*device:\s+(\S+)\s*$', status.stdout.decode(), re.M)
        require(matches == [loop], 'mapper_identity')
        loop_identity(loop, image)
        mapper_path = '/dev/mapper/' + mapper
        block = os.stat(mapper_path)
        require(stat.S_ISBLK(block.st_mode), 'mapper_identity')
        fs_uuid = command(['/usr/sbin/blkid', '-s', 'UUID', '-o', 'value', mapper_path]).stdout.decode().strip().lower()
        require(fs_uuid == config['filesystemUuid'], 'filesystem_identity')
        os.makedirs(mount_path, mode=0o700, exist_ok=True)
        existing = [item for item in mounts() if item['target'] == mount_path]
        if not existing:
            m = os.lstat(mount_path)
            require(stat.S_ISDIR(m.st_mode) and m.st_uid == 0 and not os.listdir(mount_path), 'mountpoint_invalid')
            command(['/usr/bin/mount', '-t', 'ext4', '-o', 'rw,nosuid,nodev', mapper_path, mount_path])
            existing = [item for item in mounts() if item['target'] == mount_path]
        device = f'{os.major(block.st_rdev)}:{os.minor(block.st_rdev)}'
        require(len(existing) == 1 and existing[0]['type'] == 'ext4' and existing[0]['device'] == device and
                existing[0]['root'] == '/' and {'rw', 'nosuid', 'nodev'} <= set(existing[0]['options']) and
                'noexec' not in existing[0]['options'], 'mount_identity')
        marker_fd, marker = checked_file(mount_path + '/.cordiss-volume-id', 0o444)
        try: require(os.read(marker_fd, 128) == (ident + '\n').encode(), 'marker_identity')
        finally: os.close(marker_fd)
        state = os.lstat(state_path)
        require(stat.S_ISDIR(state.st_mode) and (state.st_uid, state.st_gid, stat.S_IMODE(state.st_mode)) ==
                (1000, 1000, 0o700) and state.st_dev == os.stat(mount_path).st_dev, 'state_identity')
        image_after = os.stat(image_path, follow_symlinks=False)
        require((image_after.st_dev, image_after.st_ino, image_after.st_size) ==
                (image.st_dev, image.st_ino, image.st_size), 'image_changed')
        print(json.dumps({'status': 'volume_ready'}))
    finally:
        os.close(lock_fd)
        os.close(key_fd)
        os.close(image_fd)

try:
    require(len(sys.argv) == 2, 'arguments')
    start(sys.argv[1])
except Exception as error:
    reason = str(error) if isinstance(error, RuntimeError) and re.fullmatch(r'[a-z_]+', str(error)) else 'unexpected_error'
    print(json.dumps({'status': 'volume_unavailable', 'reason': reason}))
    raise SystemExit(1)
