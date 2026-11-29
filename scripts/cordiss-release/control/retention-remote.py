#!/usr/bin/env python3
"""Remove only recorded, obsolete full-source release candidates."""
import datetime
import fcntl
import json
import os
import re
import stat
import subprocess
import sys
import time

CID = re.compile(r'[a-f0-9]{64}')
IMAGE = re.compile(r'sha256:[a-f0-9]{64}')
RUN = re.compile(r'[a-f0-9]{32}')
REVISION = re.compile(r'(?:[a-f0-9]{40}|[a-f0-9]{64})')
TAG = re.compile(r'cordiss-full-source-[a-f0-9]{32}:candidate')
MIN_AGE = 3600


def require(value, reason):
    if not value:
        raise RuntimeError(reason)


def age_ok(created, now):
    try:
        timestamp = datetime.datetime.fromisoformat(created.replace('Z', '+00:00')).timestamp()
        return timestamp <= now - MIN_AGE
    except (AttributeError, OverflowError, TypeError, ValueError):
        return False


class Docker:
    def __init__(self, cli):
        self.base = [cli, '--config', '/data/cordiss/ops/.empty-docker-config',
                     '--host', 'unix:///run/docker.sock']

    def inspect(self, kind, identity):
        result = subprocess.run(self.base + [kind, 'inspect', identity], stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, timeout=15)
        if result.returncode:
            return None
        value = json.loads(result.stdout)
        require(isinstance(value, list) and len(value) == 1, 'inspect_unverified')
        return value[0]

    def users(self, image):
        result = subprocess.run(self.base + ['container', 'ls', '--all', '--quiet', '--no-trunc',
                                            '--filter', 'ancestor=' + image],
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=15)
        require(result.returncode == 0, 'references_unverified')
        return result.stdout.split()

    def remove_container(self, identity):
        return subprocess.run(self.base + ['container', 'rm', identity], stdout=subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL, timeout=30).returncode == 0

    def remove_image(self, identity):
        return subprocess.run(self.base + ['image', 'rm', identity], stdout=subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL, timeout=30).returncode == 0

    def free_bytes(self):
        value = os.statvfs('/data/docker_data')
        return value.f_bavail * value.f_frsize


def protected_state(payload, engine):
    current = engine.inspect('container', payload['liveCid'])
    rollback = engine.inspect('container', payload['rollbackCid'])
    require(current and current.get('Image') == payload['liveImage'] and
            current.get('State', {}).get('Running') is True and
            current['State'].get('Health', {}).get('Status') == 'healthy' and
            rollback and rollback.get('Image') == payload['rollbackImage'] and
            rollback.get('State', {}).get('Status') in ('created', 'exited') and
            rollback['State'].get('Running') is False, 'protected_release_changed')
    return [[x['Id'], x['Image'], x['State']['Status'], x['State']['Pid'], x['State']['StartedAt']]
            for x in (current, rollback)]


def clean(payload, engine, *, now=None):
    now = time.time() if now is None else now
    require(payload.get('version') == 1 and CID.fullmatch(payload.get('liveCid', '')) and
            CID.fullmatch(payload.get('rollbackCid', '')) and IMAGE.fullmatch(payload.get('liveImage', '')) and
            IMAGE.fullmatch(payload.get('rollbackImage', '')), 'plan_invalid')
    protected_cids = set(payload.get('protectedContainers', []))
    protected_images = set(payload.get('protectedImages', []))
    require(all(CID.fullmatch(x) for x in protected_cids) and
            all(IMAGE.fullmatch(x) for x in protected_images) and
            {payload['liveCid'], payload['rollbackCid']} <= protected_cids and
            {payload['liveImage'], payload['rollbackImage']} <= protected_images, 'plan_invalid')
    containers, images = payload.get('containers'), payload.get('images')
    require(isinstance(containers, list) and len(containers) <= 12 and
            isinstance(images, list) and len(images) <= 8, 'plan_invalid')
    for item in containers:
        require(CID.fullmatch(item.get('id', '')) and RUN.fullmatch(item.get('run', '')) and
                IMAGE.fullmatch(item.get('image', '')) and item.get('role') in ('maint', 'final', 'rollback'),
                'plan_invalid')
    for item in images:
        require(IMAGE.fullmatch(item.get('id', '')) and TAG.fullmatch(item.get('tag', '')) and
                REVISION.fullmatch(item.get('revision', '')), 'plan_invalid')
    before = protected_state(payload, engine)
    available_before = engine.free_bytes()
    removed_containers = removed_images = skipped = 0
    deadline = time.monotonic() + 45
    for item in containers:
        if time.monotonic() >= deadline:
            skipped += 1
            continue
        if item['id'] in protected_cids:
            skipped += 1
            continue
        current = engine.inspect('container', item['id'])
        if current is None:
            continue
        config, state, host = current.get('Config', {}), current.get('State', {}), current.get('HostConfig', {})
        owned = (current.get('Id') == item['id'] and current.get('Image') == item['image'] and
                 current.get('Name') == '/cordiss-speed-' + item['role'] + '-' + item['run'] and
                 (config.get('Labels') or {}).get('io.cordiss.nas.deployment') == 'single-gallery-speed-' + item['run'] and
                 state.get('Status') in ('created', 'exited') and state.get('Running') is False and
                 state.get('Pid') == 0 and host.get('ReadonlyRootfs') is True and
                 (host.get('RestartPolicy') or {}).get('Name') == 'no' and
                 all(mount.get('Type') == 'bind' for mount in current.get('Mounts', [])) and
                 age_ok(current.get('Created'), now))
        if not owned or not engine.remove_container(item['id']):
            skipped += 1
        else:
            removed_containers += 1
    for item in images:
        if time.monotonic() >= deadline:
            skipped += 1
            continue
        if item['id'] in protected_images:
            skipped += 1
            continue
        image = engine.inspect('image', item['id'])
        if image is None:
            continue
        owned = (image.get('Id') == item['id'] and image.get('RepoTags') == [item['tag']] and
                 not image.get('RepoDigests') and
                 ((image.get('Config') or {}).get('Labels') or {}).get('io.cordiss.git-revision') == item['revision'] and
                 age_ok(image.get('Created'), now))
        try:
            unused = owned and not engine.users(item['id'])
        except Exception:
            unused = False
        if not unused or not engine.remove_image(item['id']):
            skipped += 1
        else:
            removed_images += 1
    require(protected_state(payload, engine) == before, 'protected_release_changed')
    return {'status': 'cleanup_complete', 'removedContainers': removed_containers,
            'removedImages': removed_images, 'skipped': skipped,
            'availableBeforeBytes': available_before, 'availableAfterBytes': engine.free_bytes()}


def main():
    payload = json.load(sys.stdin)
    cli = payload.pop('dockerCli')
    require(isinstance(cli, str) and cli.startswith('/'), 'plan_invalid')
    path = '/data/cordiss/ops/nas-supervisor.lock'
    fd = os.open(path, os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and stat.S_IMODE(info.st_mode) == 0o600,
                'lock_invalid')
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print(json.dumps({'status': 'cleanup_skipped_busy'}))
            return
        require(not os.path.lexists('/data/cordiss/ops/nas-maintenance.gate'), 'maintenance_active')
        print(json.dumps(clean(payload, Docker(cli)), sort_keys=True))
    finally:
        os.close(fd)


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        print(json.dumps({'status': 'cleanup_unverified', 'reason': str(error)}))
        sys.exit(1)
