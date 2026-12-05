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
import sys
import nas_recovery_config
from nas_recovery_config import load_config


def pinned(config):
    guard = config['guard']
    return {
        '/etc/systemd/system/' + guard['timer']: (guard['timerSha256'], 0o644),
        '/etc/systemd/system/' + guard['service']: (guard['serviceSha256'], 0o644),
        guard['scriptPath']: (guard['scriptSha256'], 0o500),
        guard['helperPath']: (guard['helperSha256'], 0o500),
    }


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


def main(config_path):
    if os.geteuid() != 0:
        return 'waiting_for_verified_photo_config'
    config = load_config(config_path)
    if os.path.abspath(nas_recovery_config.__file__) != config['guard']['helperPath']:
        return 'waiting_for_verified_photo_config'
    if not all(matches(path, *identity) for path, identity in pinned(config).items()):
        return 'waiting_for_verified_photo_config'
    timer = config['guard']['timer']
    check = subprocess.run(['/usr/bin/systemctl', 'is-active', '--quiet', timer],
                           stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10)
    if check.returncode == 0:
        return 'photo_timer_ready'
    start = subprocess.run(['/usr/bin/systemctl', 'start', timer], stdin=subprocess.DEVNULL,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=25)
    if start.returncode != 0:
        return 'waiting_for_photo_timer'
    return 'photo_timer_started'


if __name__ == '__main__':
    try:
        if len(sys.argv) != 2:
            raise ValueError('config_required')
        print(main(sys.argv[1]))
    except (OSError, ValueError, KeyError, subprocess.TimeoutExpired):
        print('waiting_for_photo_timer')
