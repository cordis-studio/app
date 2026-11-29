import json as _control_json,sys as _control_sys
CTRL=globals().get('_CORDISS_CONTROL')
if CTRL is None: CTRL=_control_json.loads(_control_sys.argv.pop())
#!/usr/bin/env python3
"""Bounded maintenance for the prepared single-origin Google candidate.

Only the named containers and newly created snapshot are touched.  A durable
gate prevents the existing watchdog from starting the old container during the
window.  Unknown outcomes require inspection; commands are not replayed.
"""
import base64
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import shutil
import sqlite3
import ssl
import stat
import subprocess
import sys
import tarfile
import time
import urllib.request
import uuid

OPS = Path('/data/cordiss/ops')
TLS = Path('/data/cordiss/tls')
CLI = CTRL['dockerCli']
CONFIG = str(OPS / '.empty-docker-config')
OLD = CTRL['oldCid']
GATEWAY = CTRL['gatewayCid']
GATE = OPS / 'nas-maintenance.gate'
TIMERS = ('cordiss-nas-watchdog.timer', 'cordiss-data-volume.timer')
SERVICES = ('cordiss-nas-watchdog.service', 'cordiss-data-volume.service')
DOCKER = [CLI, '--config', CONFIG, '--host', 'unix:///run/docker.sock']
VOLUME_ID = (''+CTRL['volumeId']+'')
TARGET_DATA = Path('/run/cordiss-volume-' + VOLUME_ID) / 'state'
OLD_WRITER = Path(('/run/cordiss-volume-'+CTRL['volumeId']+'/state/.cordiss-writer.lock'))
TARGET_WRITER = TARGET_DATA / '.cordiss-writer.lock'
VOLUME_START_SHA = CTRL['volumeStartSha']


class Blocked(Exception):
    pass


def require(value, reason):
    if not value:
        raise Blocked(reason)


_held_fds = ()

def command(args, timeout=30, *, check=True):
    try:
        result = subprocess.run(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, timeout=timeout, check=False, pass_fds=_held_fds)
    except (OSError, subprocess.TimeoutExpired):
        raise Blocked('command_outcome_unknown') from None
    if check and result.returncode:
        raise Blocked('command_failed')
    return result


def docker(*args, timeout=30, check=True):
    return command(DOCKER + list(args), timeout, check=check)


def inspect(cid):
    result = docker('container', 'inspect', cid, timeout=10)
    item = json.loads(result.stdout)[0]
    require(item['Id'] == cid, 'container_identity_changed')
    return item


def sync_dir(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def write_json(path, value, *, exclusive=False):
    parent = path.parent
    temp = parent / ('.cutover-' + uuid.uuid4().hex)
    target = path if exclusive else temp
    fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        data = (json.dumps(value, sort_keys=True, separators=(',', ':')) + '\n').encode()
        view = memoryview(data)
        while view:
            count = os.write(fd, view)
            require(count > 0, 'journal_write_failed')
            view = view[count:]
        os.fsync(fd)
    finally:
        os.close(fd)
    if not exclusive:
        os.replace(temp, path)
    sync_dir(parent)


def read_private(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        item = os.fstat(fd)
        require(stat.S_ISREG(item.st_mode) and item.st_uid == 0 and stat.S_IMODE(item.st_mode) == 0o600 and
                item.st_nlink == 1 and item.st_size <= 1024 * 1024, 'private_record_unverified')
        data = bytearray()
        while len(data) <= 1024 * 1024:
            block = os.read(fd, 65536)
            if not block:
                break
            data.extend(block)
        require(len(data) == item.st_size, 'private_record_unverified')
        return bytes(data)
    finally:
        os.close(fd)


def load_plan(path):
    require(re.fullmatch(r'/data/cordiss/ops/single-gallery-speed-[0-9a-f]{32}/cutover-plan-v2.json', str(path)), 'plan_unverified')
    plan = json.loads(read_private(path))
    require(plan.get('version') == 1 and re.fullmatch(r'[0-9a-f]{32}', plan.get('run', '')) and
            all(re.fullmatch(r'[0-9a-f]{64}', plan.get(k, '')) for k in ('maintenanceCid', 'finalCid', 'rollbackCid')) and
            all(re.fullmatch(r'sha256:[0-9a-f]{64}', plan.get(k, '')) for k in ('image', 'rollbackImage')) and
            plan.get('directory') == str(path.parent), 'plan_unverified')
    return plan


def status(plan, value):
    write_json(Path(plan['directory']) / 'cutover-status.json', {'version': 1, 'run': plan['run'], **value})
    try:
        event = {'phase': value.get('phase'), 'wallNs': time.time_ns(), 'monotonicNs': time.monotonic_ns()}
        path = Path(plan['directory']) / 'phase-events.jsonl'
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
        try:
            item = os.fstat(fd)
            require(stat.S_ISREG(item.st_mode) and item.st_uid == 0 and stat.S_IMODE(item.st_mode) == 0o600 and item.st_nlink == 1, 'phase_journal_unverified')
            view = memoryview((json.dumps(event, sort_keys=True) + '\n').encode())
            while view:
                count = os.write(fd, view)
                require(count > 0, 'phase_journal_unverified')
                view = view[count:]
            os.fsync(fd)
        finally:
            os.close(fd)
    except Exception:
        pass  # The diagnostic journal must never block a verified recovery.


def locks():
    global _held_fds
    watch = os.open(OPS / 'nas-supervisor.lock', os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        a = os.fstat(watch)
        require(stat.S_ISREG(a.st_mode) and a.st_uid == 0 and stat.S_IMODE(a.st_mode) == 0o600, 'lock_unverified')
        try: fcntl.flock(watch, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError: raise Blocked('lock_busy') from None
        tls = os.open(TLS, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        try:
            b = os.fstat(tls)
            require(stat.S_ISDIR(b.st_mode) and b.st_uid == 0, 'lock_unverified')
            try: fcntl.flock(tls, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError: raise Blocked('lock_busy') from None
            _held_fds = (watch, tls)
            return watch, tls
        except BaseException:
            os.close(tls)
            raise
    except BaseException:
        os.close(watch)
        raise


def release(held):
    global _held_fds
    _held_fds = ()
    for fd in reversed(held):
        os.close(fd)


def timer_active(name):
    return command(['/bin/systemctl', 'is-active', '--quiet', name], 5, check=False).returncode == 0


def unit_state(name):
    result = command(['/bin/systemctl', 'show', '--property=ActiveState', '--property=SubState',
                      '--property=Job', '--property=MainPID', '--property=ControlPID', '--property=UnitFileState', name], 5)
    fields = dict(line.split('=', 1) for line in result.stdout.decode().splitlines() if '=' in line)
    require(all(key in fields for key in ('ActiveState', 'SubState', 'Job')), 'unit_state_unverified')
    return fields


def stop_timers():
    for timer in TIMERS:
        state = unit_state(timer)
        require(state['ActiveState'] == 'active' and state.get('UnitFileState') == 'enabled' and not state['Job'], 'timer_state_changed')
    stopped = []
    try:
        for timer in TIMERS:
            command(['/bin/systemctl', 'stop', timer], 10)
            stopped.append(timer)
            state = unit_state(timer)
            require(state['ActiveState'] == 'inactive' and not state['Job'], 'timer_stop_unverified')
        end = time.monotonic() + 15
        while time.monotonic() < end:
            states = [unit_state(service) for service in SERVICES]
            if all(value['ActiveState'] == 'inactive' and value.get('MainPID') == '0' and
                   value.get('ControlPID') == '0' and not value['Job'] for value in states):
                return
            time.sleep(0.2)
        raise Blocked('timer_service_busy')
    except Exception:
        # A timed-out systemctl call may still have stopped its unit.  Inspect
        # each previously active timer independently; never let one failure
        # prevent an attempt to restore the other.
        for timer in TIMERS:
            try:
                state = unit_state(timer)
                if state['ActiveState'] == 'inactive' and not state['Job']:
                    command(['/bin/systemctl', 'start', timer], 10, check=False)
            except Exception:
                pass
        raise


def mount_backing(path):
    resolved = os.path.realpath(path)
    fd = os.open(resolved, os.O_PATH | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        info = Path('/proc/self/fdinfo/' + str(fd)).read_text()
        match = re.search(r'^mnt_id:\s+(\d+)$', info, re.MULTILINE)
        require(match is not None, 'writer_check_unverified')
        rows = [line for line in Path('/proc/self/mountinfo').read_text().splitlines() if line.split()[0] == match[1]]
        require(len(rows) == 1, 'writer_check_unverified')
        fields = rows[0].split(' - ', 1)[0].split()
        escapes = {'040': ' ', '011': '\t', '012': '\n', '134': '\\'}
        def unescape(value):
            return re.sub(r'\\([0-7]{3})', lambda item: escapes.get(item[1], '\0'), value)
        root, point = unescape(fields[3]), unescape(fields[4])
        require('\0' not in root + point and os.path.commonpath((resolved, point)) == point,
                'writer_check_unverified')
        return fields[2], os.path.normpath(os.path.join(root, os.path.relpath(resolved, point)))
    finally:
        os.close(fd)


def check_other_containers():
    ids = docker('ps', '-q', '--no-trunc', timeout=10).stdout.decode().split()
    roots = (('/run/cordiss-volume-'+CTRL['volumeId']+'/state'), CTRL['storageSource'],
             '/nas/mnt/pa0/cordiss/storage', '/nas/mnt/pa1/cordiss/storage')
    backing_roots = [mount_backing(path) for path in roots]
    for cid in ids:
        if cid in (OLD, GATEWAY):
            continue
        item = inspect(cid)
        for mount in item.get('Mounts', []):
            if mount.get('RW') is not True:
                continue
            source = os.path.realpath(mount.get('Source', ''))
            source_device, source_path = mount_backing(source)
            for root, (device, physical) in zip(roots, backing_roots):
                try:
                    common = os.path.commonpath((source, root))
                    physical_common = os.path.commonpath((source_path, physical))
                except ValueError:
                    raise Blocked('writer_check_unverified') from None
                require(common not in (source, root), 'other_container_writer')
                if source_device == device:
                    require(physical_common not in (source_path, physical), 'other_container_writer')


def source_identity(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        opened, named = os.fstat(fd), os.lstat(path)
        require(stat.S_ISDIR(named.st_mode) and (opened.st_dev, opened.st_ino) == (named.st_dev, named.st_ino),
                'source_changed')
        info = Path('/proc/self/fdinfo/' + str(fd)).read_text()
        match = re.search(r'^mnt_id:\s+(\d+)$', info, re.MULTILINE)
        require(match is not None, 'source_unverified')
        lines = Path('/proc/self/mountinfo').read_text().splitlines()
        rows = [line for line in lines if line.split()[0] == match[1]]
        require(len(rows) == 1, 'source_unverified')
        fs_type = rows[0].split(' - ', 1)[1].split()[0]
        escapes = {'040': ' ', '011': '\t', '012': '\n', '134': '\\'}
        for line in lines:
            raw = line.split(' - ', 1)[0].split()[4]
            mount = re.sub(r'\\([0-7]{3})', lambda item: escapes.get(item[1], '\0'), raw)
            require('\0' not in mount and not mount.startswith(path + '/'), 'nested_mount_unverified')
        return {'device': str(opened.st_dev), 'inode': str(opened.st_ino), 'mountId': match[1], 'fsType': fs_type}
    finally:
        os.close(fd)


def verify_sources(plan):
    expected = plan.get('sourceFacts')
    require(type(expected) is dict and set(expected) == {'data', 'storage'}, 'source_unverified')
    require(source_identity(('/run/cordiss-volume-'+CTRL['volumeId']+'/state')) == expected['data'] and
            source_identity(CTRL['storageSource']) == expected['storage'] and
            expected['data']['fsType'] == 'ext4' and expected['storage']['fsType'] == 'fuse.cfs', 'source_changed')


def verify_backup_parent(plan):
    expected = plan.get('backupFacts')
    require(type(expected) is dict and source_identity(('/run/cordiss-volume-'+CTRL['volumeId']+'/cordiss-snapshots')) == expected and
            expected.get('fsType') == 'ext4' and expected.get('device') == plan['sourceFacts']['data']['device'] and
            expected.get('mountId') == plan['sourceFacts']['data']['mountId'], 'backup_parent_unverified')
    item = os.lstat(('/run/cordiss-volume-'+CTRL['volumeId']+'/cordiss-snapshots'))
    require(stat.S_ISDIR(item.st_mode) and item.st_uid == 0 and stat.S_IMODE(item.st_mode) == 0o700,
            'backup_parent_unverified')


def verify_running_bind(plan, cid):
    """Compare current sources with the exact running container's mounted roots."""
    item = inspect(cid)
    state = item['State']
    require(state['Running'] and state['Pid'] > 0, 'host_exited')
    pid, started = state['Pid'], state['StartedAt']
    epoch = Path('/proc/{}/stat'.format(pid)).read_text().rsplit(')', 1)[1].split()[19]
    mounts = item.get('Mounts', [])
    for target, source, label in (('/data', str(TARGET_DATA), 'data'),
                                   ('/data/storage', CTRL['storageSource'], 'storage')):
        exact = [m for m in mounts if m.get('Destination') == target]
        require(len(exact) == 1 and exact[0].get('Type') == 'bind' and exact[0].get('Source') == source and
                exact[0].get('RW') is True and exact[0].get('Propagation') == 'rprivate', 'running_bind_unverified')
        host = os.stat(source)
        inside = os.stat('/proc/{}/root{}'.format(pid, target))
        expected = plan['sourceFacts'][label]
        require((str(host.st_dev), str(host.st_ino)) == (expected['device'], expected['inode']) ==
                (str(inside.st_dev), str(inside.st_ino)), 'running_bind_changed')
    text = Path('/proc/{}/mountinfo'.format(pid)).read_text()
    for target, fs in (('/data', 'ext4'), ('/data/storage', 'fuse.cfs')):
        rows = [line for line in text.splitlines() if line.split(' - ', 1)[0].split()[4] == target]
        require(len(rows) == 1 and rows[0].split(' - ', 1)[1].split()[0] == fs and
                'rw' in rows[0].split(' - ', 1)[0].split()[5].split(','), 'running_bind_unverified')
    if cid in (plan['maintenanceCid'], plan['finalCid']):
        source = CTRL['sftpPolicySource']
        target = '/run/cordiss-sftp-policy'
        exact = [m for m in mounts if m.get('Destination') == target]
        require(len(exact) == 1 and exact[0].get('Type') == 'bind' and exact[0].get('Source') == source and
                exact[0].get('RW') is False and exact[0].get('Propagation') == 'rprivate', 'policy_bind_unverified')
        host, inside = os.lstat(source), os.stat('/proc/{}/root{}'.format(pid, target))
        require(stat.S_ISDIR(host.st_mode) and host.st_uid == 0 and not host.st_mode & 0o022 and
                (host.st_dev, host.st_ino) == (inside.st_dev, inside.st_ino), 'policy_bind_changed')
        rows = [line for line in text.splitlines() if line.split(' - ', 1)[0].split()[4] == target]
        require(len(rows) == 1 and 'ro' in rows[0].split(' - ', 1)[0].split()[5].split(','), 'policy_bind_unverified')
    verify_sources(plan)
    again = inspect(cid)['State']
    require(again['Running'] and again['Pid'] == pid and again['StartedAt'] == started and
            Path('/proc/{}/stat'.format(pid)).read_text().rsplit(')', 1)[1].split()[19] == epoch,
            'host_generation_changed')


def verify_ui_overlay(watch_fd):
    helper = OPS / 'nas-ui-persist-964537ec.py'
    config = OPS / 'nas-ui-persist-v2.json'
    config_sha = hashlib.sha256(read_private(config)).hexdigest()
    module = runpy.run_path(str(helper), run_name='ui_review')
    ops_fd = os.open(OPS, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    state_fd = None
    try:
        settings = module['config_read'](str(config), config_sha)
        state_fd = module['open_state'](ops_fd, False)
        state = module['read_state'](state_fd, config_sha)
        require(module['inspect_status'](settings, str(config), config_sha, ops_fd, watch_fd, state) == 'matched',
                'ui_overlay_unverified')
    finally:
        if state_fd is not None:
            os.close(state_fd)
        os.close(ops_fd)


def ui_overlay_status():
    config = OPS / 'nas-ui-persist-v2.json'
    config_sha = hashlib.sha256(read_private(config)).hexdigest()
    result = command(['/usr/bin/python3', '-I', '-S', '-B', str(OPS / 'nas-ui-persist-964537ec.py'),
                      'status', '--config', str(config), '--sha256', config_sha], 20, check=False)
    try:
        return result.returncode == 0 and json.loads(result.stdout).get('status') == 'matched'
    except ValueError:
        return False


def check_source_types():
    count = 0
    for root in (('/run/cordiss-volume-'+CTRL['volumeId']+'/state'), CTRL['storageSource']):
        for directory, dirs, files in os.walk(root, followlinks=False):
            for name in dirs + files:
                item = os.lstat(os.path.join(directory, name))
                require(stat.S_ISDIR(item.st_mode) or stat.S_ISREG(item.st_mode), 'unsupported_backup_file_type')
                count += 1
                require(count <= 100000, 'backup_size_unverified')


def verify_volume(require_empty=False):
    directory = OPS / ('volume-' + VOLUME_ID)
    script = directory / 'volume-start.py'
    fd = os.open(script, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        item = os.fstat(fd)
        require(stat.S_ISREG(item.st_mode) and item.st_uid == 0 and stat.S_IMODE(item.st_mode) == 0o500 and
                item.st_size < 65536, 'volume_guard_unverified')
        data = os.read(fd, item.st_size + 1)
        require(len(data) == item.st_size and hashlib.sha256(data).hexdigest() == VOLUME_START_SHA, 'volume_guard_unverified')
    finally:
        os.close(fd)
    result = command(['/usr/bin/python3', '-I', '-S', '-B', str(script), str(directory / 'config.json')], 30)
    require(json.loads(result.stdout) == {'status': 'volume_ready'}, 'volume_unavailable')
    item = os.lstat(TARGET_DATA)
    require(stat.S_ISDIR(item.st_mode) and (item.st_uid, item.st_gid, stat.S_IMODE(item.st_mode)) ==
            (1000, 1000, 0o700), 'volume_state_unverified')
    if require_empty:
        require(not os.listdir(TARGET_DATA), 'volume_not_empty')


def fsync_tree(root):
    count = 0
    for directory, dirs, files in os.walk(root, topdown=False, followlinks=False):
        for name in files:
            path = Path(directory) / name
            item = os.lstat(path)
            require(stat.S_ISREG(item.st_mode), 'migration_file_type')
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
            try: os.fsync(fd)
            finally: os.close(fd)
            count += 1
        for name in dirs:
            require(stat.S_ISDIR(os.lstat(Path(directory) / name).st_mode), 'migration_file_type')
        fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        try: os.fsync(fd)
        finally: os.close(fd)
        count += len(dirs) + 1
        require(count <= 100000, 'migration_size_unverified')


def compare_trees(source, target, *, exclude_lock=False):
    args = ['/usr/bin/rsync', '-aHAXnci', '--numeric-ids', '--delete', '--one-file-system']
    if exclude_lock: args += ['--exclude=/.cordiss-writer.lock']
    result = command(args + ['--', str(source) + '/', str(target) + '/'], 120)
    require(not result.stdout.strip(), 'migration_comparison_failed')


def copy_tree(source, target, *, delete=False, exclude_lock=False):
    args = ['/usr/bin/rsync', '-aHAX', '--fsync', '--numeric-ids', '--one-file-system']
    if delete: args += ['--delete']
    if exclude_lock: args += ['--exclude=/.cordiss-writer.lock']
    command(args + ['--', str(source) + '/', str(target) + '/'], 120)
    fsync_tree(target)
    compare_trees(source, target, exclude_lock=exclude_lock)


def ensure_no_active_tasks():
    # Read only published task snapshots. A transient or changing snapshot is
    # not evidence of idleness; retry the whole cutover later instead.
    directory = TARGET_DATA / 'tasks'
    try:
        first = set(os.listdir(directory))
        require(not any(name.startswith('snapshot-') and name.endswith('.tmp') for name in first), 'task_state_changing')
        files = [name for name in first if name.startswith('task-') and name.endswith('.json')]
        require(len(files) <= 10000, 'task_state_unverified')
        for name in files:
            path = directory / name
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
            try:
                before = os.fstat(fd)
                require(stat.S_ISREG(before.st_mode) and before.st_size < 1024 * 1024, 'task_state_unverified')
                raw = bytearray()
                while len(raw) <= 1024 * 1024:
                    block = os.read(fd, 65536)
                    if not block: break
                    raw.extend(block)
                after, named = os.fstat(fd), os.lstat(path)
                stamp = lambda s: (s.st_dev, s.st_ino, s.st_size, s.st_mtime_ns, s.st_ctime_ns)
                require(len(raw) == before.st_size and stamp(before) == stamp(after) == stamp(named), 'task_state_changing')
                task = json.loads(raw).get('task', {})
                status_value = task.get('status')
                require(status_value in ('queued', 'running', 'cancelling', 'succeeded', 'failed', 'cancelled', 'interrupted'), 'task_state_unverified')
                require(status_value not in ('queued', 'running', 'cancelling'), 'active_tasks')
            finally:
                os.close(fd)
        require(set(os.listdir(directory)) == first, 'task_state_changing')
    except Blocked:
        raise
    except Exception:
        raise Blocked('task_state_unverified') from None


def precheck(plan):
    ensure_no_active_tasks()
    require(not os.path.lexists(GATE), 'gate_already_present')
    old = inspect(OLD)
    require(old['State']['Running'] and old['State'].get('Health', {}).get('Status') == 'healthy' and
            old['State']['Pid'] == plan['oldPid'] and old['State']['StartedAt'] == plan['oldStartedAt'], 'old_unhealthy')
    gateway = inspect(GATEWAY)
    require(gateway['State']['Running'] and gateway['Name'] == '/cordiss-lan-gateway', 'gateway_unavailable')
    for key in ('maintenanceCid', 'finalCid'):
        item = inspect(plan[key])
        require(item['State']['Status'] == 'created' and item['State']['Pid'] == 0 and item['Image'] == plan['image'],
                'candidate_changed')
    rollback = inspect(plan['rollbackCid'])
    require(rollback['State']['Status'] == 'created' and rollback['State']['Pid'] == 0 and rollback['Image'] == plan['rollbackImage'], 'candidate_changed')
    require(read_private(OPS / 'supervisor.json') == read_private(Path(plan['directory']) / 'supervisor-old.json'),
            'supervisor_changed')
    verify_sources(plan)
    verify_volume()
    check_source_types()
    check_other_containers()
    size = 0
    for path in (('/run/cordiss-volume-'+CTRL['volumeId']+'/state'), CTRL['storageSource']):
        result = command(['/usr/bin/du', '-sx', '--apparent-size', '-B1', path], 30)
        size += int(result.stdout.split()[0])
    verify_backup_parent(plan)
    free = os.statvfs(('/run/cordiss-volume-'+CTRL['volumeId']+'/cordiss-snapshots')).f_bavail * os.statvfs(('/run/cordiss-volume-'+CTRL['volumeId']+'/cordiss-snapshots')).f_frsize
    require(free > 2 * size + 1024 ** 3, 'insufficient_backup_space')


def backup_pair(data, storage, destination):
    destination.mkdir(mode=0o700)
    for label, source in (('data', data), ('storage', storage)):
        target = destination / label
        target.mkdir(mode=0o700)
        command(['/usr/bin/rsync', '-aHAX', '--numeric-ids', '--one-file-system', '--', source + '/', str(target) + '/'], 120)
        result = command(['/usr/bin/rsync', '-aHAXnci', '--numeric-ids', '--delete', '--one-file-system', '--',
                          source + '/', str(target) + '/'], 120)
        require(not result.stdout.strip(), 'backup_comparison_failed')
    metadata = {}
    for label in ('data', 'storage'):
        root = destination / label
        for directory, dirs, files in os.walk(root, followlinks=False):
            for path in [Path(directory), *(Path(directory) / name for name in dirs + files)]:
                relative = path.relative_to(destination).as_posix()
                if relative in metadata:
                    continue
                item = os.lstat(path)
                require(stat.S_ISDIR(item.st_mode) or stat.S_ISREG(item.st_mode), 'backup_file_type_unverified')
                attrs = {}
                for name in os.listxattr(path, follow_symlinks=False):
                    attrs[name] = base64.b64encode(os.getxattr(path, name, follow_symlinks=False)).decode('ascii')
                metadata[relative] = {'mode': stat.S_IMODE(item.st_mode), 'uid': item.st_uid, 'gid': item.st_gid,
                                      'mtimeNs': item.st_mtime_ns, 'xattrs': attrs}
    write_json(destination / 'metadata.json', {'version': 1, 'entries': metadata}, exclusive=True)
    tar = shutil.which('tar', path='/usr/bin:/bin:/usr/local/bin')
    require(tar is not None, 'backup_tar_unavailable')
    archive = destination / 'backup.tar'
    command([tar, '-cf', str(archive), '-C', str(destination), 'data', 'storage', 'metadata.json'], 120)
    os.chmod(archive, 0o600)
    fd = os.open(archive, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        before = os.fstat(fd)
        require(stat.S_ISREG(before.st_mode) and before.st_uid == 0 and stat.S_IMODE(before.st_mode) == 0o600 and
                before.st_nlink == 1 and before.st_size > 0, 'backup_unverified')
        expected = set(metadata) | {'metadata.json'}
        with os.fdopen(os.dup(fd), 'rb') as archive_stream, tarfile.open(fileobj=archive_stream, mode='r:') as contents:
            seen = set()
            for member in contents:
                name = member.name.rstrip('/')
                require(name in expected and name not in seen and not name.startswith('/') and '..' not in Path(name).parts,
                        'backup_archive_unverified')
                seen.add(name)
                source = destination / name
                item = os.lstat(source)
                if stat.S_ISDIR(item.st_mode):
                    require(member.isdir(), 'backup_archive_unverified')
                else:
                    require(stat.S_ISREG(item.st_mode) and (member.isfile() or member.islnk()) and
                            ((member.isfile() and member.size == item.st_size) or (member.islnk() and member.size == 0)),
                            'backup_archive_unverified')
                    a, b = hashlib.sha256(), hashlib.sha256()
                    with source.open('rb') as left, contents.extractfile(member) as right:
                        for block in iter(lambda: left.read(1024 * 1024), b''):
                            a.update(block)
                        for block in iter(lambda: right.read(1024 * 1024), b''):
                            b.update(block)
                    require(a.digest() == b.digest(), 'backup_archive_unverified')
                require(member.uid == item.st_uid and member.gid == item.st_gid and
                        member.mode == stat.S_IMODE(item.st_mode) and int(member.mtime) == int(item.st_mtime),
                        'backup_archive_unverified')
            require(seen == expected, 'backup_archive_unverified')
        # The stopped source must still match both verified snapshot roots after the archive is complete.
        for label, source in (('data', data), ('storage', storage)):
            result = command(['/usr/bin/rsync', '-aHAXnci', '--numeric-ids', '--delete', '--one-file-system', '--',
                              source + '/', str(destination / label) + '/'], 120)
            require(not result.stdout.strip(), 'backup_source_changed')
        os.fsync(fd)
        os.lseek(fd, 0, os.SEEK_SET)
        digest = hashlib.sha256()
        while True:
            block = os.read(fd, 1024 * 1024)
            if not block:
                break
            digest.update(block)
        after, named = os.fstat(fd), os.lstat(archive)
        stamp = lambda s: (s.st_dev, s.st_ino, s.st_mode, s.st_uid, s.st_size, s.st_mtime_ns, s.st_ctime_ns)
        require(stamp(before) == stamp(after) == stamp(named), 'backup_unverified')
        identity = {'archive': str(archive), 'archiveSha256': digest.hexdigest(), 'archiveBytes': before.st_size,
                    'archiveDevice': str(before.st_dev), 'archiveInode': str(before.st_ino)}
    finally:
        os.close(fd)
    sync_dir(destination)
    sync_dir(destination.parent)
    return identity


def stop_and_backup(plan):
    require_controller_deadline(plan)
    precheck(plan)
    stop_timers()
    held = None
    try:
        held = locks()
        precheck(plan)
        verify_volume()
        require_controller_deadline(plan)
        write_json(GATE, {'version': 1, 'run': plan['run'], 'purpose': 'single-gallery-speed'}, exclusive=True)
        status(plan, {'phase': 'gate_created'})
        dispatch_intent(plan, 'gate_created', 'gateway_stop_intent')
        docker('stop', '--time', '20', GATEWAY, timeout=35)
        status(plan, {'phase': 'gateway_stopped'})
        dispatch_intent(plan, 'gateway_stopped', 'old_stop_intent')
        try:
            ensure_no_active_tasks()
        except Blocked:
            status(plan, {'phase': 'gateway_stopped'})
            raise
        docker('stop', '--time', '20', OLD, timeout=35)
        require(not inspect(OLD)['State']['Running'] and inspect(OLD)['State']['Pid'] == 0, 'old_stop_unverified')
        require(not inspect(GATEWAY)['State']['Running'], 'gateway_stop_unverified')
        check_other_containers()
        status(plan, {'phase': 'old_stopped'})
        verify_sources(plan)
        writer = os.open(('/run/cordiss-volume-'+CTRL['volumeId']+'/state/.cordiss-writer.lock'), os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC)
        try:
            writer_info = os.fstat(writer)
            require(stat.S_ISREG(writer_info.st_mode) and writer_info.st_uid == 1000, 'writer_lock_unverified')
            fcntl.flock(writer, fcntl.LOCK_EX | fcntl.LOCK_NB)
            verify_backup_parent(plan)
            parent = Path(('/run/cordiss-volume-'+CTRL['volumeId']+'/cordiss-snapshots'))
            item = os.lstat(parent)
            require(stat.S_ISDIR(item.st_mode) and item.st_uid == 0 and not item.st_mode & 0o077, 'backup_parent_unverified')
            destination = parent / ('single-gallery-speed-' + plan['run'])
            require(not os.path.lexists(destination), 'backup_already_exists')
            dispatch_intent(plan, 'old_stopped', 'backup_copy_intent')
            identity = backup_pair(('/run/cordiss-volume-'+CTRL['volumeId']+'/state'), CTRL['storageSource'], destination)
            verify_sources(plan)
            check_other_containers()
        finally:
            os.close(writer)
        status(plan, {'phase': 'backup_ready', **identity})
        return {'status': 'backup_ready'}
    finally:
        if held is not None:
            release(held)
        if not os.path.lexists(GATE):
            for timer in TIMERS:
                try:
                    command(['/bin/systemctl', 'start', timer], 10, check=False)
                except Exception:
                    pass


def wait_host(cid):
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    end = time.monotonic() + 35
    while time.monotonic() < end:
        require(inspect(cid)['State']['Running'], 'host_exited')
        try:
            with opener.open('http://127.0.0.1:13080/v1/status', timeout=2) as response:
                if response.status == 200:
                    return
        except OSError:
            pass
        time.sleep(0.25)
    raise Blocked('host_ready_timeout')


def wait_https():
    context = ssl.create_default_context(cafile='/data/cordiss/public-ca/root.pem')
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPSHandler(context=context))
    end = time.monotonic() + 20
    while time.monotonic() < end:
        require(inspect(GATEWAY)['State']['Running'], 'gateway_exited')
        try:
            with opener.open((CTRL['origin']+'/v1/status'), timeout=3) as response:
                if response.status == 200:
                    return
        except OSError:
            pass
        time.sleep(0.25)
    raise Blocked('https_ready_timeout')


def compatible_current_data(plan):
    snapshot = Path(('/run/cordiss-volume-'+CTRL['volumeId']+'/cordiss-snapshots')) / ('single-gallery-speed-' + plan['run']) / 'data'
    for relative in ('plugin-state/master.key', 'identity/identity.sqlite.credential-key'):
        require((Path(('/run/cordiss-volume-'+CTRL['volumeId']+'/state')) / relative).read_bytes() == (snapshot / relative).read_bytes(),
                'current_keys_changed')
    db = sqlite3.connect(('file:/run/cordiss-volume-'+CTRL['volumeId']+'/state/identity/identity.sqlite?mode=ro'), uri=True, timeout=3)
    try:
        require(db.execute('PRAGMA user_version').fetchone()[0] == 11, 'identity_schema_changed')
    finally:
        db.close()
    base = Path(('/run/cordiss-volume-'+CTRL['volumeId']+'/state/plugin-manager/proxy-services'))
    record = json.loads((base / 'installed.json').read_bytes())
    revision = record.get('packageRevision')
    require(revision is None or re.fullmatch(r'revision-[A-Za-z0-9]{6}', revision), 'proxy_record_unverified')
    package = (base / revision / 'package') if revision else (base / 'package')
    require(os.path.realpath(package) == str(package) and str(package).startswith(str(base) + '/'), 'proxy_record_unverified')
    manifest = json.loads((package / 'cordiss.plugin.json').read_bytes())
    version = manifest.get('version')
    choices = {'1.10.3-cordiss-google.15':'oldProxyFiles', '1.10.3-cordiss-google.17':'newProxyFiles',
               '1.10.3-cordiss-google.18':'rollbackProxyFiles'}
    require(manifest.get('id') == 'proxy-services' and version in choices, 'proxy_version_unverified')
    expected = plan[choices[version]]
    for name, digest in expected.items():
        if name == 'cordiss.plugin.json':
            continue  # the manager stores its normalized manifest
        require(re.fullmatch(r'[A-Za-z0-9_./-]+', name) and '..' not in Path(name).parts, 'proxy_record_unverified')
        require(hashlib.sha256((package / name).read_bytes()).hexdigest() == digest, 'proxy_version_unverified')

    media = TARGET_DATA / 'plugin-manager/media-subscriptions'
    record = json.loads((media / 'installed.json').read_bytes())
    revision = record.get('packageRevision')
    require(revision is None or re.fullmatch(r'revision-[A-Za-z0-9]{6}', revision), 'media_record_unverified')
    package = (media / revision / 'package') if revision else (media / 'package')
    require(os.path.realpath(package) == str(package) and str(package).startswith(str(media) + '/'), 'media_record_unverified')
    manifest = json.loads((package / 'cordiss.plugin.json').read_bytes())
    require(manifest.get('id') == 'media-subscriptions' and manifest.get('version') == '0.2.3', 'media_version_unverified')
    for name, digest in plan['mediaFiles'].items():
        if name == 'cordiss.plugin.json': continue
        require(re.fullmatch(r'[A-Za-z0-9_./-]+', name) and '..' not in Path(name).parts, 'media_record_unverified')
        require(hashlib.sha256((package / name).read_bytes()).hexdigest() == digest, 'media_version_unverified')


def owns_writer_lock(pid, path=TARGET_WRITER):
    target = os.stat(path)
    for name in os.listdir('/proc/' + str(pid) + '/fd'):
        try:
            item = os.stat('/proc/' + str(pid) + '/fd/' + name)
            if (item.st_dev, item.st_ino) != (target.st_dev, target.st_ino):
                continue
            info = Path('/proc/' + str(pid) + '/fdinfo/' + name).read_text()
            if 'FLOCK' in info and 'WRITE' in info:
                return True
        except OSError:
            continue
    return False


def container_owns_writer(cid):
    item = inspect(cid)
    init = item['State']['Pid']
    require(item['State']['Running'] and init > 0, 'host_exited')
    group = Path('/proc/' + str(init) + '/cgroup').read_bytes()
    for entry in os.listdir('/proc'):
        if not entry.isdigit():
            continue
        try:
            if Path('/proc/' + entry + '/cgroup').read_bytes() == group and owns_writer_lock(int(entry)):
                return True
        except OSError:
            continue
    return False


def require_gate(plan):
    gate = json.loads(read_private(GATE))
    require(gate.get('run') == plan['run'] and gate.get('purpose') == 'single-gallery-speed', 'gate_unverified')


def require_marker(plan, name):
    value = json.loads(read_private(Path(plan['directory']) / name))
    require(value.get('run') == plan['run'], 'receipt_unverified')


def free_writer_lock(path=TARGET_WRITER):
    fd = os.open(path, os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    finally:
        os.close(fd)


def start_maintenance(plan):
    held = locks()
    try:
        require_controller_phase(plan, 'backup_ready')
        require_marker(plan, 'mac-backup-verified.json')
        require_marker(plan, 'private-copies-verified.json')
        require(not inspect(OLD)['State']['Running'] and not inspect(GATEWAY)['State']['Running'], 'old_stop_unverified')
        require(inspect(plan['maintenanceCid'])['State']['Status'] == 'created' and
                inspect(plan['finalCid'])['State']['Status'] == 'created', 'candidate_changed')
        verify_sources(plan)
        check_other_containers()
        verify_volume()
        snapshot = Path(('/run/cordiss-volume-'+CTRL['volumeId']+'/cordiss-snapshots')) / ('single-gallery-speed-' + plan['run']) / 'data'
        compare_trees(snapshot, TARGET_DATA)
        free_writer_lock(OLD_WRITER)
        free_writer_lock()
        dispatch_intent(plan, 'backup_ready', 'maintenance_start_intent')
        docker('start', plan['maintenanceCid'], timeout=25)
        verify_running_bind(plan, plan['maintenanceCid'])
        wait_host(plan['maintenanceCid'])
        verify_running_bind(plan, plan['maintenanceCid'])
        require(container_owns_writer(plan['maintenanceCid']), 'writer_lock_unverified')
        status(plan, {'phase': 'maintenance_ready'})
        return {'status': 'maintenance_ready'}
    finally:
        release(held)


def start_final(plan):
    held = locks()
    try:
        require_controller_phase(plan, 'maintenance_ready')
        require_marker(plan, 'maintenance-verified.json')
        require(inspect(plan['maintenanceCid'])['State']['Running'] and
                not inspect(OLD)['State']['Running'] and not inspect(GATEWAY)['State']['Running'], 'host_state_unverified')
        dispatch_intent(plan, 'maintenance_ready', 'maintenance_stop_intent')
        docker('stop', '--time', '20', plan['maintenanceCid'], timeout=35)
        require(not inspect(plan['maintenanceCid'])['State']['Running'] and
                inspect(plan['finalCid'])['State']['Status'] == 'created', 'candidate_stop_unverified')
        verify_sources(plan)
        verify_volume()
        free_writer_lock(OLD_WRITER)
        free_writer_lock()
        status(plan, {'phase': 'restore_candidate_stopped', 'candidateRole': 'maintenanceCid'})
        dispatch_intent(plan, 'restore_candidate_stopped', 'final_start_intent')
        docker('start', plan['finalCid'], timeout=25)
        verify_running_bind(plan, plan['finalCid'])
        wait_host(plan['finalCid'])
        verify_running_bind(plan, plan['finalCid'])
        require(container_owns_writer(plan['finalCid']), 'writer_lock_unverified')
        status(plan, {'phase': 'final_ready'})
        return {'status': 'final_ready'}
    finally:
        release(held)


def start_rollback(plan):
    held = locks()
    try:
        require_gate(plan)
        require(not inspect(OLD)['State']['Running'] and not inspect(GATEWAY)['State']['Running'], 'old_stop_unverified')
        for key in ('maintenanceCid', 'finalCid'):
            item = inspect(plan[key])
            if item['State']['Running']:
                docker('stop', '--time', '20', plan[key], timeout=35)
            require(not inspect(plan[key])['State']['Running'], 'candidate_stop_unverified')
        require(inspect(plan['rollbackCid'])['State']['Status'] == 'created', 'candidate_changed')
        verify_sources(plan)
        verify_volume()
        free_writer_lock()
        compatible_current_data(plan)
        base = TARGET_DATA / 'plugin-manager/proxy-services'
        record = json.loads((base / 'installed.json').read_bytes())
        revision = record.get('packageRevision')
        package = (base / revision / 'package') if revision else (base / 'package')
        require(json.loads((package / 'cordiss.plugin.json').read_bytes()).get('version') == '1.10.3-cordiss-google.17',
                'rollback_version_unverified')
        status(plan, {'phase': 'rollback_start_intent'})
        docker('start', plan['rollbackCid'], timeout=25)
        wait_host(plan['rollbackCid'])
        require(container_owns_writer(plan['rollbackCid']), 'writer_lock_unverified')
        status(plan, {'phase': 'rollback_ready'})
        return {'status': 'rollback_ready'}
    finally:
        release(held)


def stop_rollback(plan):
    held = locks()
    try:
        require_gate(plan)
        current = json.loads(read_private(Path(plan['directory']) / 'cutover-status.json'))
        require(current.get('run') == plan['run'] and current.get('phase') == 'rollback_ready', 'phase_unverified')
        require_marker(plan, 'rollback-verified.json')
        require(inspect(plan['rollbackCid'])['State']['Running'], 'host_state_unverified')
        status(plan, {'phase': 'rollback_stop_intent'})
        docker('stop', '--time', '20', plan['rollbackCid'], timeout=35)
        require(not inspect(plan['rollbackCid'])['State']['Running'], 'candidate_stop_unverified')
        free_writer_lock()
        status(plan, {'phase': 'rollback_stopped'})
        return {'status': 'rollback_stopped'}
    finally:
        release(held)


def finish(plan):
    held = locks()
    gate_removed = False
    journal_ok = True
    watchdog_ok = False
    try:
        require_controller_phase(plan, 'final_ready')
        require_marker(plan, 'final-verified.json')
        require(inspect(plan['finalCid'])['State']['Running'] and container_owns_writer(plan['finalCid']) and
                not inspect(OLD)['State']['Running'] and not inspect(plan['maintenanceCid'])['State']['Running'],
                'host_state_unverified')
        verify_sources(plan)
        verify_volume()
        verify_running_bind(plan, plan['finalCid'])
        old_config = read_private(Path(plan['directory']) / 'supervisor-old.json')
        new_config = read_private(Path(plan['directory']) / 'supervisor-new.json')
        require(read_private(OPS / 'supervisor.json') == old_config, 'supervisor_changed')
        require_controller_phase(plan, 'final_ready')
        temporary = OPS / ('.supervisor-new-' + plan['run'])
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        try:
            view = memoryview(new_config)
            while view:
                count = os.write(fd, view)
                require(count > 0, 'supervisor_write_failed')
                view = view[count:]
            os.fsync(fd)
        finally:
            os.close(fd)
        require_controller_phase(plan, 'final_ready')
        os.replace(temporary, OPS / 'supervisor.json')
        sync_dir(OPS)
        status(plan, {'phase': 'supervisor_updated'})
        require_controller_phase(plan, 'supervisor_updated')
        require_controller_phase(plan, 'supervisor_updated')
        status(plan, {'phase': 'gateway_start_intent'})
        docker('start', GATEWAY, timeout=25)
        wait_https()
        status(plan, {'phase': 'gateway_ready'})
        require_controller_phase(plan, 'gateway_ready')
        os.unlink(GATE)
        gate_removed = True
        try:
            sync_dir(OPS)
            status(plan, {'phase': 'finished'})
        except Exception:
            journal_ok = False
    finally:
        release(held)
        if gate_removed:
            try:
                watchdog_ok = True
                for timer in TIMERS:
                    result = command(['/bin/systemctl', 'start', timer], 10, check=False)
                    watchdog_ok = watchdog_ok and result.returncode == 0 and unit_state(timer)['ActiveState'] == 'active'
            except Exception:
                watchdog_ok = False
    wait_https()
    return {'status': 'finished' if watchdog_ok and journal_ok else 'finished_attention', 'httpsVerified': True,
            'watchdogActive': watchdog_ok, 'journalVerified': journal_ok}


def current_boot_id():
    return Path('/proc/sys/kernel/random/boot_id').read_text().strip()


def read_guard_deadline(plan):
    deadline = json.loads(read_private(Path(plan['directory']) / 'recovery-deadline.json'))
    boot = current_boot_id()
    require(deadline.get('version') == 1 and deadline.get('run') == plan['run'] and
            isinstance(deadline.get('bootId'), str) and deadline['bootId'] == boot and
            type(deadline.get('deadlineNs')) is int and deadline['deadlineNs'] > 0, 'guard_deadline_unverified')
    return deadline['deadlineNs']


def require_guard_deadline(plan):
    deadline = read_guard_deadline(plan)
    require(time.monotonic_ns() >= deadline, 'guard_deadline_unexpired')


def require_controller_deadline(plan):
    # The streamlined release has no independent deadline timer.
    return None


def require_controller_phase(plan, phase):
    require_gate(plan)
    require_controller_deadline(plan)
    current = json.loads(read_private(Path(plan['directory']) / 'cutover-status.json'))
    require(current.get('run') == plan['run'] and current.get('phase') == phase, 'phase_unverified')
    return current


def dispatch_intent(plan, prior, intent):
    previous = require_controller_phase(plan, prior)
    status(plan, {'phase': intent})
    try:
        require_controller_phase(plan, intent)
    except Blocked as error:
        if str(error) == 'controller_deadline_expired':
            status(plan, {key: value for key, value in previous.items() if key not in ('version', 'run')})
        raise


def restore_old(plan, *, timeout_guard=False, confirmed_guard=False):
    held = locks()
    try:
        require(os.path.lexists(GATE), 'gate_unverified')
        gate = json.loads(read_private(GATE))
        require(gate.get('run') == plan['run'] and gate.get('purpose') == 'single-gallery-speed', 'gate_unverified')
        if timeout_guard or confirmed_guard:
            if timeout_guard:
                require_guard_deadline(plan)
            current_status = json.loads(read_private(Path(plan['directory']) / 'cutover-status.json'))
            require(current_status.get('run') == plan['run'] and current_status.get('phase') in
                    ('gate_created', 'gateway_stopped', 'old_stopped', 'backup_ready', 'maintenance_ready', 'final_ready', 'restore_candidate_stopped'), 'guard_checkpoint_unverified')
            guarded = {key: inspect(plan[key]) for key in ('maintenanceCid', 'finalCid', 'rollbackCid')}
            require(guarded['maintenanceCid']['Image'] == plan['image'] and guarded['finalCid']['Image'] == plan['image'] and
                    guarded['rollbackCid']['Image'] == plan['rollbackImage'], 'guard_candidate_unverified')
            def never_started(item):
                state = item['State']
                return state['Status'] == 'created' and state['Pid'] == 0 and state.get('StartedAt') in ('', '0001-01-01T00:00:00Z')
            phase = current_status['phase']
            require(never_started(guarded['rollbackCid']), 'guard_candidate_unverified')
            if phase in ('gate_created', 'gateway_stopped', 'old_stopped', 'backup_ready'):
                require(never_started(guarded['maintenanceCid']) and never_started(guarded['finalCid']), 'guard_candidate_unverified')
                if phase != 'backup_ready':
                    old_state, gateway_state = inspect(OLD)['State'], inspect(GATEWAY)['State']
                    require(old_state['Running'] == (phase != 'old_stopped') and
                            gateway_state['Running'] == (phase == 'gate_created'), 'guard_generation_unverified')
            elif phase == 'maintenance_ready':
                require(never_started(guarded['finalCid']) and guarded['maintenanceCid']['State'].get('StartedAt') not in
                        ('', '0001-01-01T00:00:00Z'), 'guard_candidate_unverified')
            elif phase == 'final_ready':
                require(guarded['finalCid']['State'].get('StartedAt') not in ('', '0001-01-01T00:00:00Z') and
                        not guarded['maintenanceCid']['State']['Running'], 'guard_candidate_unverified')
            else:
                require(current_status.get('candidateRole') in ('maintenanceCid', 'finalCid', 'rollbackCid') and
                        all(not value['State']['Running'] and value['State']['Pid'] == 0 for value in guarded.values()),
                        'guard_candidate_unverified')
        any_started = False
        for key in ('maintenanceCid', 'finalCid', 'rollbackCid'):
            item = inspect(plan[key])
            any_started |= item['State'].get('StartedAt') not in ('', '0001-01-01T00:00:00Z')
            if item['State']['Running']:
                status(plan, {'phase': 'restore_candidate_stop_intent', 'candidateRole': key})
                docker('stop', '--time', '20', plan[key], timeout=35)
                item = inspect(plan[key])
                require(not item['State']['Running'] and item['State']['Pid'] == 0, 'candidate_stop_unverified')
                status(plan, {'phase': 'restore_candidate_stopped', 'candidateRole': key})
            require(not item['State']['Running'] and item['State']['Pid'] == 0, 'candidate_stop_unverified')
        verify_sources(plan)
        check_other_containers()
        if any_started:
            compatible_current_data(plan)
        old = inspect(OLD)
        generation_path = Path(plan['directory']) / 'restore-generation.json'
        if old['State']['Running']:
            known = old['State']['Pid'] == plan['oldPid'] and old['State']['StartedAt'] == plan['oldStartedAt']
            if not known and os.path.lexists(generation_path):
                generation = json.loads(read_private(generation_path))
                known = (generation.get('run') == plan['run'] and generation.get('cid') == OLD and
                         generation.get('pid') == old['State']['Pid'] and generation.get('startedAt') == old['State']['StartedAt'])
            require(known and owns_writer_lock(old['State']['Pid'], OLD_WRITER), 'old_generation_unverified')
        else:
            require(not os.path.lexists(generation_path), 'old_restart_requires_review')
            writer = os.open(('/run/cordiss-volume-'+CTRL['volumeId']+'/state/.cordiss-writer.lock'), os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC)
            try:
                fcntl.flock(writer, fcntl.LOCK_EX | fcntl.LOCK_NB)
            finally:
                os.close(writer)
        old_config = read_private(Path(plan['directory']) / 'supervisor-old.json')
        new_config = read_private(Path(plan['directory']) / 'supervisor-new.json')
        current = read_private(OPS / 'supervisor.json')
        require(current in (old_config, new_config), 'supervisor_changed')
        if current != old_config:
            temporary = OPS / ('.supervisor-restore-' + plan['run'])
            fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
            try:
                view = memoryview(old_config)
                while view:
                    count = os.write(fd, view)
                    require(count > 0, 'supervisor_restore_failed')
                    view = view[count:]
                os.fsync(fd)
            finally:
                os.close(fd)
            os.replace(temporary, OPS / 'supervisor.json')
            sync_dir(OPS)
        if not old['State']['Running']:
            status(plan, {'phase': 'restore_start_intent'})
            docker('start', OLD, timeout=25)
            old = inspect(OLD)
            require(old['State']['Running'] and old['State']['Pid'] > 0, 'old_restart_unverified')
            write_json(generation_path, {'version': 1, 'run': plan['run'], 'cid': OLD,
                                        'pid': old['State']['Pid'], 'startedAt': old['State']['StartedAt']}, exclusive=True)
        verify_running_bind(plan, OLD)
        wait_host(OLD)
        verify_running_bind(plan, OLD)
        if not inspect(GATEWAY)['State']['Running']:
            status(plan, {'phase': 'restore_gateway_intent'})
            docker('start', GATEWAY, timeout=25)
        wait_https()
        os.unlink(GATE)
        sync_dir(OPS)
        try:
            status(plan, {'phase': 'old_restored'})
        except Exception:
            pass
    finally:
        release(held)
    timers_ok = True
    for timer in TIMERS:
        try:
            result = command(['/bin/systemctl', 'start', timer], 10, check=False)
            timers_ok = timers_ok and result.returncode == 0 and unit_state(timer)['ActiveState'] == 'active'
        except Exception:
            timers_ok = False
    wait_https()
    return {'status': 'old_restored' if timers_ok else 'old_restored_attention',
            'timersActive': timers_ok, 'httpsVerified': True}


def main():
    require(os.geteuid() == 0 and len(sys.argv) == 3, 'invalid_input')
    action, path = sys.argv[1], Path(sys.argv[2])
    plan = load_plan(path)
    if action == 'check':
        precheck(plan)
        return {'status': 'precheck_passed'}
    if action == 'stop-backup':
        return stop_and_backup(plan)
    if action == 'start-maintenance':
        return start_maintenance(plan)
    if action == 'start-final':
        return start_final(plan)
    if action == 'finish':
        return finish(plan)
    if action == 'restore-old':
        return restore_old(plan, confirmed_guard=True)
    raise Blocked('invalid_action')


if __name__ == '__main__':
    try:
        print(json.dumps(main(), sort_keys=True))
    except Exception as error:
        reason = str(error) if isinstance(error, Blocked) else 'operation_unknown'
        print(json.dumps({'status': 'blocked', 'reason': reason}, sort_keys=True))
        raise SystemExit(1)
