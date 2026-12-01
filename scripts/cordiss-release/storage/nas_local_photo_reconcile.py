#!/usr/bin/python3
import fcntl
import http.client
import json
import os
from pathlib import Path
import socket
import subprocess
import time

OPS = Path('/data/cordiss/ops/local-photo-bridge-20261202')
STATE = Path('/run/cordiss-volume-00000000000000000000000000000000/state')
IPC = Path('/nas/pool0/cordiss/.local-photo-bridge-ipc')
DOCKER = '/data/docker/docker'
NAME = 'cordiss-local-photo-bridge-20261202'
ROOTS = {
    'local-nas-album': '/nas/pool0/u0000000000/data/我的照片',
    'local-photo-backup': '/nas/pool0/u0000000000/data/旅行/photo-backup',
}
CONTAINER_ROOTS = {'local-nas-album': '/roots/primary', 'local-photo-backup': '/roots/backup'}
IMAGE = json.loads((OPS / 'deployment.json').read_text())['image']


def command(args, timeout=15, check=True):
    return subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout, check=check)


def docker(*args, timeout=15, check=True):
    return command([DOCKER, *args], timeout, check)


def mounted(path, target, kind):
    result = command(['/usr/bin/findmnt', '-n', '-o', 'TARGET,FSTYPE', '-T', str(path)], check=False)
    return result.returncode == 0 and result.stdout.decode().split() == [target, kind]


def roots_ready():
    if not mounted(STATE, str(STATE.parent), 'ext4'):
        return False
    info = STATE.stat()
    if info.st_uid != 1000 or info.st_gid != 1000:
        return False
    ipc = IPC.lstat()
    if not mounted(IPC, '/nas/pool0', 'fuse.cfs') or not IPC.is_dir() or IPC.is_symlink() or ipc.st_uid != 1000 or ipc.st_gid != 1000 or ipc.st_mode & 0o077:
        return False
    for root in ROOTS.values():
        if os.path.realpath(root) != root or not mounted(root, '/nas/pool0', 'fuse.cfs'):
            return False
        info = os.stat(root)
        if not os.path.isdir(root) or info.st_gid != 39345:
            return False
    return True


def inspect():
    result = docker('inspect', NAME, check=False)
    if result.returncode:
        return None
    values = json.loads(result.stdout)
    if len(values) != 1:
        raise RuntimeError('unexpected bridge inspection')
    return values[0]


def assert_owned(container):
    config, host = container['Config'], container['HostConfig']
    mounts = {m['Destination']: m for m in container['Mounts']}
    expected = {'/bridge': (str(OPS / 'code'), False), '/config': (str(OPS / 'config'), False),
                '/ipc': (str(IPC), True), '/roots/primary': (ROOTS['local-nas-album'], True),
                '/roots/backup': (ROOTS['local-photo-backup'], True)}
    if (container['Image'] != IMAGE or config.get('User') != '1000:39345' or
        (config.get('Labels') or {}).get('io.cordiss.component') != 'local-photo-bridge-20261202' or
        host.get('NetworkMode') != 'none' or not host.get('ReadonlyRootfs') or
        'ALL' not in (host.get('CapDrop') or []) or 'no-new-privileges:true' not in (host.get('SecurityOpt') or []) or
        host.get('RestartPolicy', {}).get('Name') != 'no' or set(mounts) != set(expected)):
        raise RuntimeError('bridge configuration mismatch')
    for destination, (source, writable) in expected.items():
        if mounts[destination]['Source'] != source or mounts[destination]['RW'] != writable:
            raise RuntimeError('bridge mount mismatch')


def create():
    args = ['create', '--name', NAME, '--label', 'io.cordiss.component=local-photo-bridge-20261202',
            '--network', 'none', '--user', '1000:39345', '--read-only', '--cap-drop', 'ALL',
            '--security-opt', 'no-new-privileges:true', '--pids-limit', '96', '--memory', '256m',
            '--restart', 'no', '--no-healthcheck', '--tmpfs', '/tmp:rw,exec,nosuid,nodev,size=64m,mode=1777',
            '--mount', f'type=bind,src={OPS / "code"},dst=/bridge,readonly',
            '--mount', f'type=bind,src={OPS / "config"},dst=/config,readonly',
            '--mount', f'type=bind,src={IPC},dst=/ipc',
            '--mount', f'type=bind,src={ROOTS["local-nas-album"]},dst=/roots/primary',
            '--mount', f'type=bind,src={ROOTS["local-photo-backup"]},dst=/roots/backup',
            '--entrypoint', 'node', IMAGE, '/bridge/scripts/start-local-photo-bridge.mjs']
    docker(*args, timeout=30)
    container = inspect()
    if container is None:
        raise RuntimeError('bridge was not created')
    assert_owned(container)
    return container


class UnixHTTP(http.client.HTTPConnection):
    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(3)
        self.sock.connect(str(IPC / 'service.sock'))


def healthy():
    try:
        con = UnixHTTP('localhost', timeout=3)
        body = b'{"operation":"health"}'
        con.request('POST', '/rpc', body, {'content-type': 'application/json'})
        response = con.getresponse()
        value = json.loads(response.read(2048))
        con.close()
        if response.status != 200 or value.get('result') != {'version': 1, 'locations': list(ROOTS)}:
            return False
        expression = 'const fs=require("fs");process.stdout.write(JSON.stringify(process.argv.slice(1).map(p=>{let s=fs.statSync(p,{bigint:true});return [String(s.dev),String(s.ino)]})))'
        result = docker('exec', NAME, 'node', '-e', expression, *CONTAINER_ROOTS.values(), timeout=8)
        observed = json.loads(result.stdout)
        expected = [[str(os.stat(path).st_dev), str(os.stat(path).st_ino)] for path in ROOTS.values()]
        return observed == expected
    except (OSError, ValueError, subprocess.SubprocessError, http.client.HTTPException):
        return False


def main():
    with open(OPS / 'reconcile.lock', 'a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        container = inspect()
        if container is not None:
            assert_owned(container)
        if not roots_ready():
            if container and container['State']['Running']:
                docker('stop', '--time', '10', NAME, timeout=20)
            print('waiting for the photo and data volumes')
            return
        if container is None:
            container = create()
        if container['State']['Running'] and healthy():
            print('local photo bridge ready')
            return
        if container['State']['Running']:
            time.sleep(1)
            if healthy():
                print('local photo bridge ready')
                return
            docker('stop', '--time', '10', NAME, timeout=20)
        docker('start', NAME, timeout=20)
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            if healthy():
                print('local photo bridge started')
                return
            time.sleep(0.5)
        raise RuntimeError('local photo bridge did not become ready')


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        print('local photo bridge unavailable:', type(error).__name__)
        raise SystemExit(1)
