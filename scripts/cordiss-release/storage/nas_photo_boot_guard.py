#!/usr/bin/python3
"""Start the pinned photo timer after the NAS's persistent /etc is available.

The vendor's initial systemd transaction can precede the persistent /etc
overlay. A separate cron entry retries this guard; it does not modify or
restart SSH, Docker, or the main application.
"""
import hashlib
import os
import stat
import subprocess

PINNED = {
    '/etc/systemd/system/cordiss-local-photo-bridge.timer':
        ('6ce20f7eb73e78e8bfd20605f1b915c7f28e59cb6d913867dad153b861ffb6ae', 0o644),
    '/etc/systemd/system/cordiss-local-photo-bridge.service':
        ('835d0d979ff4a91cf7bac4eba2030cd8db0b0f3fb7d929526ebe3df8fb28328e', 0o644),
    '/data/cordiss/ops/local-photo-bridge-20261202/reconcile.py':
        ('01010aa7f3810ed6ab399e724f4a24a323f02e486401643922466b3621a60fa9', 0o500),
}
TIMER = 'cordiss-local-photo-bridge.timer'


def matches(path, expected_hash, expected_mode):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
        try:
            before = os.fstat(fd)
            if not stat.S_ISREG(before.st_mode) or before.st_uid != 0 or before.st_nlink != 1 or \
                    stat.S_IMODE(before.st_mode) != expected_mode or before.st_size > 262144:
                return False
            digest = hashlib.sha256()
            while True:
                data = os.read(fd, 65536)
                if not data:
                    break
                digest.update(data)
            after = os.fstat(fd)
            named = os.lstat(path)
            stamp = lambda value: (value.st_dev, value.st_ino, value.st_size, value.st_mtime_ns, value.st_ctime_ns)
            return stamp(before) == stamp(after) == stamp(named) and digest.hexdigest() == expected_hash
        finally:
            os.close(fd)
    except OSError:
        return False


def main():
    if os.geteuid() != 0 or not all(matches(path, *identity) for path, identity in PINNED.items()):
        return 'waiting_for_verified_photo_config'
    check = subprocess.run(['/usr/bin/systemctl', 'is-active', '--quiet', TIMER],
                           stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10)
    if check.returncode == 0:
        return 'photo_timer_ready'
    start = subprocess.run(['/usr/bin/systemctl', 'start', TIMER], stdin=subprocess.DEVNULL,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=25)
    if start.returncode != 0:
        return 'waiting_for_photo_timer'
    return 'photo_timer_started'


if __name__ == '__main__':
    try:
        print(main())
    except (OSError, subprocess.TimeoutExpired):
        print('waiting_for_photo_timer')
