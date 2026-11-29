#!/usr/bin/env python3
"""Relocate only verified duplicate historical backup archives to the encrypted volume."""
import fcntl
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import stat
import subprocess
import sys
import tarfile
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
from legacy_archives_mount import HEX, NAME, exact_mounts, mount_archives, private_file, require, volume_root

OPS = Path('/data/cordiss/ops')
SNAPSHOTS = Path('/data/cordiss/snapshots')
DROPIN_DIR = Path('/etc/systemd/system/cordiss-data-volume.service.d')
DROPIN = DROPIN_DIR / '10-cordiss-legacy-archives.conf'


def stamp(path):
    s = os.lstat(path)
    return [s.st_dev, s.st_ino, s.st_mode, s.st_uid, s.st_gid, s.st_nlink,
            s.st_size, s.st_mtime_ns, s.st_ctime_ns]


def digest(path):
    h = hashlib.sha256()
    with open(path, 'rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            h.update(block)
    return h.hexdigest()


def sync_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def write_json(path, value):
    temp = path.with_name('.' + path.name + '.new')
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        with os.fdopen(fd, 'w') as out:
            json.dump(value, out, sort_keys=True)
            out.flush()
            os.fsync(out.fileno())
        os.replace(temp, path)
        sync_directory(path.parent)
    finally:
        try:
            temp.unlink()
        except FileNotFoundError:
            pass


def inventory(snapshot, *, owner=0):
    """Fingerprint the independent data tree, without following links or mounts."""
    base = os.lstat(snapshot)
    require(stat.S_ISDIR(base.st_mode) and base.st_uid == owner and
            stat.S_IMODE(base.st_mode) == 0o700, 'snapshot_invalid')
    names = {'metadata.json'}
    for root_name in ('data', 'storage'):
        root = snapshot / root_name
        require(stat.S_ISDIR(os.lstat(root).st_mode), 'snapshot_invalid')
        for current, directories, files in os.walk(root, topdown=True, followlinks=False):
            names.add(str(Path(current).relative_to(snapshot)))
            names.update(str((Path(current) / name).relative_to(snapshot)) for name in files)
            for name in directories + files:
                info = os.lstat(Path(current) / name)
                require(info.st_dev == base.st_dev and
                        (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode)),
                        'snapshot_entry_invalid')
    h = hashlib.sha256()
    for name in sorted(names):
        h.update(json.dumps([name, stamp(snapshot / name)], separators=(',', ':')).encode() + b'\n')
    return names, h.hexdigest()


def verify_tree(snapshot, archive, *, owner=0):
    """Verify that the archive and the retained on-system snapshot contain the same data."""
    names, before = inventory(snapshot, owner=owner)
    found = set()
    with tarfile.open(archive, mode='r:') as source:
        for item in source:
            name = item.name.rstrip('/')
            parts = PurePosixPath(name).parts
            require(name and not name.startswith('/') and '..' not in parts and
                    name in names and name not in found, 'archive_contents_invalid')
            path = snapshot / name
            actual = os.lstat(path)
            require((item.uid, item.gid, item.mode, int(item.mtime)) ==
                    (actual.st_uid, actual.st_gid, stat.S_IMODE(actual.st_mode), int(actual.st_mtime)),
                    'archive_metadata_mismatch')
            if item.isdir():
                require(stat.S_ISDIR(actual.st_mode), 'archive_type_mismatch')
            elif item.isfile() or item.islnk():
                require(stat.S_ISREG(actual.st_mode), 'archive_type_mismatch')
                a, b = hashlib.sha256(), hashlib.sha256()
                with source.extractfile(item) as left, open(path, 'rb') as right:
                    for block in iter(lambda: left.read(1024 * 1024), b''):
                        a.update(block)
                    for block in iter(lambda: right.read(1024 * 1024), b''):
                        b.update(block)
                require(a.digest() == b.digest(), 'archive_content_mismatch')
            else:
                raise RuntimeError('archive_type_invalid')
            found.add(name)
    require(found == names and inventory(snapshot, owner=owner)[1] == before, 'archive_tree_changed')
    return before


def read_settings(directory):
    private_file(directory / 'settings.json')
    value = json.loads((directory / 'settings.json').read_text())
    require(value.get('version') == 1 and HEX.fullmatch(value.get('transaction', '')) and
            HEX.fullmatch(value.get('volumeId', '')) and directory ==
            OPS / ('legacy-archive-relocation-' + value['transaction']), 'settings_invalid')
    require(re.fullmatch(r'[a-f0-9]{64}', value.get('liveCid', '')) and
            re.fullmatch(r'[a-f0-9]{64}', value.get('gatewayCid', '')) and
            re.fullmatch(r'sha256:[a-f0-9]{64}', value.get('liveImage', '')) and
            isinstance(value.get('dockerCli'), str) and value['dockerCli'].startswith('/'), 'settings_invalid')
    return value


def host_generation(settings):
    base = [settings['dockerCli'], '--config', str(OPS / '.empty-docker-config'),
            '--host', 'unix:///run/docker.sock']
    def inspect(cid):
        return json.loads(subprocess.check_output(base + ['inspect', cid], stderr=subprocess.DEVNULL, timeout=15))[0]
    host, gateway = inspect(settings['liveCid']), inspect(settings['gatewayCid'])
    require(host['Image'] == settings['liveImage'] and host['State']['Running'] and
            host['State'].get('Health', {}).get('Status') == 'healthy' and gateway['State']['Running'] and
            not os.path.lexists(OPS / 'nas-maintenance.gate'), 'live_service_changed')
    ids = subprocess.check_output(base + ['ps', '-q', '--no-trunc'], stderr=subprocess.DEVNULL, timeout=15).decode().split()
    require(settings['liveCid'] in ids and settings['gatewayCid'] in ids, 'live_service_changed')
    running = [inspect(cid) for cid in sorted(ids)]
    require(all(x['State']['Running'] for x in running), 'live_service_changed')
    return [[x['Id'], x['State']['Pid'], x['State']['StartedAt']] for x in running]


def check_open_files(paths):
    targets = {str(p) for p in paths}
    for pid in os.listdir('/proc'):
        if not pid.isdigit():
            continue
        try:
            for fd in os.listdir('/proc/' + pid + '/fd'):
                try:
                    require(os.readlink('/proc/' + pid + '/fd/' + fd) not in targets, 'archive_in_use')
                except FileNotFoundError:
                    pass
        except FileNotFoundError:
            pass


def lock_supervisor():
    path = OPS / 'nas-supervisor.lock'
    fd = os.open(path, os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC)
    s = os.fstat(fd)
    require(stat.S_ISREG(s.st_mode) and s.st_uid == 0 and stat.S_IMODE(s.st_mode) == 0o600,
            'supervisor_lock_invalid')
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    return fd


def prepare(directory, settings):
    require(not (directory / 'manifest.json').exists(), 'already_prepared')
    volume = volume_root(settings['volumeId'])
    baseline = host_generation(settings)
    root_info = os.lstat(SNAPSHOTS)
    require(stat.S_ISDIR(root_info.st_mode) and root_info.st_uid == 0 and
            stat.S_IMODE(root_info.st_mode) == 0o700 and not exact_mounts(SNAPSHOTS), 'snapshots_invalid')
    chosen = []
    for name in sorted(os.listdir(SNAPSHOTS)):
        if not NAME.fullmatch(name):
            continue
        path = SNAPSHOTS / name / 'backup.tar'
        source = private_file(path)
        require(source.st_dev == root_info.st_dev and source.st_size > 0 and
                source.st_mtime < time.time() - 48 * 3600 and not exact_mounts(path), 'archive_invalid')
        chosen.append((name, path, stamp(path)))
    require(1 <= len(chosen) <= 32, 'archive_selection_invalid')
    total = sum(x[2][6] for x in chosen)
    free = os.statvfs(volume).f_bavail * os.statvfs(volume).f_frsize
    require(free > total * 2 + 1024 ** 3, 'volume_space_insufficient')
    target = volume / ('cordiss-legacy-archives-' + settings['transaction'])
    os.mkdir(target, 0o700)
    sync_directory(volume)
    state = {'status': 'preparing', 'count': len(chosen), 'copied': 0}
    write_json(directory / 'progress.json', state)
    entries = []
    for name, original, original_stamp in chosen:
        signature = verify_tree(original.parent, original)
        require(stamp(original) == original_stamp, 'archive_changed')
        copy = target / (name + '.tar')
        require(not os.path.lexists(copy), 'copy_already_exists')
        subprocess.run(['/usr/bin/rsync', '-aAX', '--numeric-ids', '--fsync', '--', str(original), str(copy)],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=240, check=True)
        copy_info = private_file(copy)
        sha = digest(original)
        require(stamp(original) == original_stamp and copy_info.st_dev == os.stat(volume).st_dev and
                copy_info.st_size == original_stamp[6] and digest(copy) == sha and
                inventory(original.parent)[1] == signature, 'archive_copy_mismatch')
        compare = subprocess.run(['/usr/bin/rsync', '-aAXnci', '--numeric-ids', '--', str(original), str(copy)],
                                 stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=240)
        require(compare.returncode == 0 and not compare.stdout, 'archive_attributes_mismatch')
        sync_directory(target)
        entries.append({'name': name, 'sha256': sha, 'size': copy_info.st_size,
                        'copyInode': copy_info.st_ino, 'copyStamp': stamp(copy),
                        'originalStamp': original_stamp, 'treeSignature': signature})
        state['copied'] = len(entries)
        write_json(directory / 'progress.json', state)
    require(host_generation(settings) == baseline, 'live_service_changed')
    manifest = {'version': 1, 'transaction': settings['transaction'], 'volumeId': settings['volumeId'],
                'baseline': baseline, 'archives': entries}
    write_json(directory / 'manifest.json', manifest)
    write_json(directory / 'progress.json', {'status': 'prepared', 'count': len(entries), 'bytes': total})
    return {'status': 'prepared', 'count': len(entries), 'bytes': total}


def old_path(item, transaction):
    return SNAPSHOTS / item['name'] / ('backup.tar-before-' + transaction)


def expected_copy(settings, item):
    return volume_root(settings['volumeId']) / ('cordiss-legacy-archives-' + settings['transaction']) / (item['name'] + '.tar')


def rollback_swaps(settings, entries):
    ok = True
    for item in reversed(entries):
        target = SNAPSHOTS / item['name'] / 'backup.tar'
        old = old_path(item, settings['transaction'])
        try:
            if exact_mounts(target):
                src = os.stat(expected_copy(settings, item))
                dst = os.stat(target)
                require((src.st_dev, src.st_ino) == (dst.st_dev, dst.st_ino), 'mount_changed')
                subprocess.run(['/usr/bin/umount', str(target)], timeout=15, check=True,
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            if old.exists():
                if target.exists():
                    s = os.lstat(target)
                    require(stat.S_ISREG(s.st_mode) and s.st_size == 0 and stat.S_IMODE(s.st_mode) == 0,
                            'placeholder_changed')
                    target.unlink()
                os.rename(old, target)
                sync_directory(target.parent)
        except Exception:
            ok = False
    return ok


def activate(directory, settings, manifest):
    lock = lock_supervisor()
    swapped = []
    installed = False
    try:
        require(not DROPIN.exists() and host_generation(settings) == manifest['baseline'], 'precondition_changed')
        check_open_files([SNAPSHOTS / x['name'] / 'backup.tar' for x in manifest['archives']])
        for item in manifest['archives']:
            target = SNAPSHOTS / item['name'] / 'backup.tar'
            copy = expected_copy(settings, item)
            require(stamp(target) == item['originalStamp'] and stamp(copy) == item['copyStamp'] and
                    inventory(target.parent)[1] == item['treeSignature'] and not os.path.lexists(old_path(item, settings['transaction'])),
                    'archive_changed')
        write_json(directory / 'progress.json', {'status': 'activating', 'count': len(manifest['archives'])})
        for item in manifest['archives']:
            target = SNAPSHOTS / item['name'] / 'backup.tar'
            old = old_path(item, settings['transaction'])
            os.rename(target, old)
            swapped.append(item)
            fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o000)
            os.close(fd)
            sync_directory(target.parent)
            subprocess.run(['/usr/bin/mount', '--bind', str(expected_copy(settings, item)), str(target)],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15, check=True)
        require(mount_archives(manifest, check_only=True) == len(manifest['archives']), 'mount_invalid')
        os.makedirs(DROPIN_DIR, mode=0o755, exist_ok=True)
        s = os.lstat(DROPIN_DIR)
        require(stat.S_ISDIR(s.st_mode) and s.st_uid == 0 and not s.st_mode & 0o022, 'dropin_directory_invalid')
        data = ('[Service]\nExecStartPost=/usr/bin/python3 -I -S -B ' + str(directory / 'legacy_archives_mount.py') +
                ' ' + str(directory / 'manifest.json') + '\n').encode()
        fd = os.open(DROPIN, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644)
        with os.fdopen(fd, 'wb') as out:
            out.write(data)
            out.flush()
            os.fsync(out.fileno())
        installed = True
        sync_directory(DROPIN_DIR)
        subprocess.run(['/bin/systemctl', 'daemon-reload'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30, check=True)
        first = SNAPSHOTS / manifest['archives'][0]['name'] / 'backup.tar'
        subprocess.run(['/usr/bin/umount', str(first)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15, check=True)
        subprocess.run(['/bin/systemctl', 'start', 'cordiss-data-volume.service'],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=120, check=True)
        require(mount_archives(manifest, check_only=True) == len(manifest['archives']) and
                host_generation(settings) == manifest['baseline'], 'activation_unverified')
        write_json(directory / 'progress.json', {'status': 'active', 'count': len(swapped), 'bootHookRetested': True})
        return {'status': 'active', 'count': len(swapped), 'bootHookRetested': True}
    except Exception:
        if installed:
            try:
                DROPIN.unlink()
                sync_directory(DROPIN_DIR)
                subprocess.run(['/bin/systemctl', 'daemon-reload'], stdout=subprocess.DEVNULL,
                               stderr=subprocess.DEVNULL, timeout=30, check=True)
            except Exception:
                write_json(directory / 'progress.json', {'status': 'manual_review_needed', 'reason': 'dropin_rollback_failed'})
                raise
        restored = rollback_swaps(settings, swapped)
        write_json(directory / 'progress.json', {'status': 'rolled_back' if restored else 'manual_review_needed'})
        raise
    finally:
        os.close(lock)


def finalize(directory, settings, manifest):
    lock = lock_supervisor()
    try:
        progress = json.loads((directory / 'progress.json').read_text())
        require(progress.get('status') == 'active' and progress.get('bootHookRetested') is True and
                host_generation(settings) == manifest['baseline'] and DROPIN.is_file(), 'activation_unverified')
        require(mount_archives(manifest, check_only=True) == len(manifest['archives']), 'mount_invalid')
        old_files = [old_path(x, settings['transaction']) for x in manifest['archives']]
        check_open_files(old_files)
        for item, old in zip(manifest['archives'], old_files):
            s = os.lstat(old)
            require((s.st_dev, s.st_ino, s.st_size) ==
                    (item['originalStamp'][0], item['originalStamp'][1], item['size']) and
                    stamp(expected_copy(settings, item)) == item['copyStamp'] and
                    digest(old) == item['sha256'] and inventory(old.parent)[1] == item['treeSignature'],
                    'archive_changed')
        before = os.statvfs('/data').f_bavail * os.statvfs('/data').f_frsize
        keep = max(manifest['archives'], key=lambda x: x['originalStamp'][7])['name']
        progress = {'status': 'finalizing', 'removed': 0, 'retainedOriginal': keep}
        write_json(directory / 'progress.json', progress)
        for item in manifest['archives']:
            if item['name'] == keep:
                continue
            old_path(item, settings['transaction']).unlink()
            sync_directory(SNAPSHOTS / item['name'])
            progress['removed'] += 1
            write_json(directory / 'progress.json', progress)
        after = os.statvfs('/data').f_bavail * os.statvfs('/data').f_frsize
        require(host_generation(settings) == manifest['baseline'] and
                mount_archives(manifest, check_only=True) == len(manifest['archives']), 'final_verification_failed')
        result = {'status': 'finished', 'archives': len(manifest['archives']), 'oldCopiesRemoved': progress['removed'],
                  'retainedOriginals': 1, 'beforeAvailableBytes': before, 'afterAvailableBytes': after,
                  'reclaimedBytes': after - before, 'bootHookRetested': True}
        write_json(directory / 'progress.json', result)
        return result
    finally:
        os.close(lock)


def main():
    require(len(sys.argv) == 3 and sys.argv[1] in ('prepare', 'activate', 'finalize'), 'arguments_invalid')
    directory = Path(sys.argv[2])
    settings = read_settings(directory)
    if sys.argv[1] == 'prepare':
        result = prepare(directory, settings)
    else:
        private_file(directory / 'manifest.json')
        manifest = json.loads((directory / 'manifest.json').read_text())
        result = activate(directory, settings, manifest) if sys.argv[1] == 'activate' else finalize(directory, settings, manifest)
    print(json.dumps(result, sort_keys=True))


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        print(json.dumps({'status': 'failed', 'reason': str(error)}))
        sys.exit(1)
