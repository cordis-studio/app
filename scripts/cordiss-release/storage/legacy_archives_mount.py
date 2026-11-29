#!/usr/bin/env python3
"""Restore the historical archive bind mounts after the encrypted volume is ready."""
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys

NAME = re.compile(r'(?:single-(?:vault-preview|av-preview|google-image|cloud-files|unlimited-files|large-files|google-tcp|google-dns|gateway-v1)|legacy-google-files)-[a-f0-9]{32}')
HEX = re.compile(r'[a-f0-9]{32}')
SHA = re.compile(r'[a-f0-9]{64}')


def require(value, message):
    if not value:
        raise RuntimeError(message)


def private_file(path):
    info = os.lstat(path)
    require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and
            stat.S_IMODE(info.st_mode) == 0o600 and info.st_nlink == 1,
            'private_file_invalid')
    return info


def validate_manifest(value):
    require(isinstance(value, dict) and value.get('version') == 1 and
            HEX.fullmatch(value.get('volumeId', '')) and HEX.fullmatch(value.get('transaction', '')),
            'manifest_invalid')
    entries = value.get('archives')
    require(isinstance(entries, list) and 1 <= len(entries) <= 32, 'manifest_invalid')
    names = set()
    for item in entries:
        require(isinstance(item, dict) and NAME.fullmatch(item.get('name', '')) and
                SHA.fullmatch(item.get('sha256', '')) and type(item.get('size')) is int and
                item['size'] > 0 and type(item.get('copyInode')) is int and item['copyInode'] > 0,
                'manifest_invalid')
        require(item['name'] not in names, 'manifest_invalid')
        names.add(item['name'])
    return value


def exact_mounts(path):
    found = []
    for line in Path('/proc/self/mountinfo').read_text().splitlines():
        left, sep, right = line.partition(' - ')
        if not sep:
            continue
        fields = left.split()
        if len(fields) >= 5 and fields[4] == str(path):
            found.append((fields, right.split()))
    return found


def volume_root(volume_id):
    require(HEX.fullmatch(volume_id), 'volume_invalid')
    root = Path('/run/cordiss-volume-' + volume_id)
    mapper = Path('/dev/mapper/cordiss-volume-' + volume_id)
    root_info = os.stat(root)
    device = os.stat(mapper)
    entries = exact_mounts(root)
    require(stat.S_ISBLK(device.st_mode) and root_info.st_dev == device.st_rdev and
            len(entries) == 1 and entries[0][1][0] == 'ext4', 'volume_not_ready')
    return root


def mount_archives(manifest, *, check_only=False):
    value = validate_manifest(manifest)
    volume = volume_root(value['volumeId'])
    source_root = volume / ('cordiss-legacy-archives-' + value['transaction'])
    source_dir = os.lstat(source_root)
    require(stat.S_ISDIR(source_dir.st_mode) and source_dir.st_uid == 0 and
            stat.S_IMODE(source_dir.st_mode) == 0o700 and
            source_dir.st_dev == os.stat(volume).st_dev, 'archive_directory_invalid')
    snapshot_root = Path('/data/cordiss/snapshots')
    root_info = os.lstat(snapshot_root)
    require(stat.S_ISDIR(root_info.st_mode) and root_info.st_uid == 0 and
            stat.S_IMODE(root_info.st_mode) == 0o700, 'snapshot_directory_invalid')
    for item in value['archives']:
        source = source_root / (item['name'] + '.tar')
        target_parent = snapshot_root / item['name']
        target = target_parent / 'backup.tar'
        parent_info = os.lstat(target_parent)
        require(stat.S_ISDIR(parent_info.st_mode) and parent_info.st_uid == 0 and
                stat.S_IMODE(parent_info.st_mode) == 0o700 and
                parent_info.st_dev == root_info.st_dev, 'snapshot_directory_invalid')
        src = private_file(source)
        require(src.st_dev == source_dir.st_dev and src.st_ino == item['copyInode'] and
                src.st_size == item['size'], 'archive_identity_changed')
        mounts = exact_mounts(target)
        require(len(mounts) <= 1, 'archive_mount_ambiguous')
        if not mounts:
            require(not check_only, 'archive_mount_missing')
            placeholder = os.lstat(target)
            require(stat.S_ISREG(placeholder.st_mode) and placeholder.st_uid == 0 and
                    stat.S_IMODE(placeholder.st_mode) == 0 and placeholder.st_size == 0 and
                    placeholder.st_nlink == 1 and placeholder.st_dev == root_info.st_dev,
                    'archive_placeholder_invalid')
            subprocess.run(['/usr/bin/mount', '--bind', str(source), str(target)],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                           timeout=15, check=True)
        actual = os.stat(target)
        require(len(exact_mounts(target)) == 1 and (actual.st_dev, actual.st_ino) ==
                (src.st_dev, src.st_ino), 'archive_mount_invalid')
    return len(value['archives'])


def main():
    require(len(sys.argv) in (2, 3) and (len(sys.argv) == 2 or sys.argv[2] == '--check'), 'arguments_invalid')
    path = Path(sys.argv[1])
    require(path.is_absolute(), 'manifest_invalid')
    private_file(path)
    value = json.loads(path.read_text())
    count = mount_archives(value, check_only=len(sys.argv) == 3)
    print(json.dumps({'status': 'legacy_archives_mounted', 'count': count}))


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        print(json.dumps({'status': 'legacy_archives_unavailable', 'reason': str(error)}))
        sys.exit(1)
