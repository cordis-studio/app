#!/usr/bin/env python3
"""Install a private cache-transport proof on the existing NAS TLS gateway."""
import base64
import fcntl
import json
import os
from pathlib import Path
import re
import secrets
import ssl
import stat
import subprocess
import sys
import time
import urllib.parse
import urllib.request
import uuid

TOKEN_FILE = '.trusted-https-proxy'
HEADER = 'X-Cordiss-Proxy-Proof'


def valid_token(token):
    if not isinstance(token, str) or not re.fullmatch(r'[A-Za-z0-9_-]{43}', token):
        return False
    try:
        raw = base64.urlsafe_b64decode(token + '=')
        return len(raw) == 32 and base64.urlsafe_b64encode(raw).decode().rstrip('=') == token
    except (ValueError, TypeError):
        return False


def render_config(original, host, token):
    if not isinstance(original, str) or not valid_token(token) or not isinstance(host, str):
        raise ValueError('invalid_config')
    existing = re.findall(r'^\s*proxy_set_header\s+' + HEADER + r'\s+"([A-Za-z0-9_-]+)";\s*$', original, re.I | re.M)
    if existing:
        if len(existing) == 1 and existing[0] == token:
            return original
        raise ValueError('conflicting_proof')
    if re.search(r'proxy_set_header\s+' + HEADER + r'\b', original, re.I):
        raise ValueError('conflicting_proof')
    if original.count('proxy_pass http://cordiss_app;') != 1:
        raise ValueError('unexpected_upstream')
    match = list(re.finditer(r'^(?P<indent>[ \t]*)proxy_set_header Host "' + re.escape(host) + r'";[ \t]*$', original, re.M))
    if len(match) != 1:
        raise ValueError('unexpected_host')
    point = match[0].end()
    return original[:point] + '\n' + match[0].group('indent') + f'proxy_set_header {HEADER} "{token}";' + original[point:]


def read_private(path, uid):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != uid or info.st_nlink != 1 or stat.S_IMODE(info.st_mode) != 0o400:
            raise ValueError('unsafe_private_file')
        data = b''
        while len(data) <= 65536:
            chunk = os.read(fd, 65536)
            if not chunk:
                break
            data += chunk
        if len(data) != info.st_size or len(data) > 65536:
            raise ValueError('invalid_private_file')
        return data
    finally:
        os.close(fd)


def write_private(path, data, uid, gid):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o400)
    try:
        os.fchown(fd, uid, gid)
        view = memoryview(data)
        while view:
            count = os.write(fd, view)
            if count <= 0:
                raise OSError('short_write')
            view = view[count:]
        os.fsync(fd)
    except Exception:
        try:
            os.unlink(path)
        except OSError:
            pass
        raise
    finally:
        os.close(fd)


def sync_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def main(payload):
    required = {'sshAlias', 'dockerCli', 'gatewayCid', 'liveCid', 'volumeId', 'origin', 'caPem', 'execute'}
    if set(payload) != required or not isinstance(payload['execute'], bool):
        raise ValueError('invalid_input')
    if not all(re.fullmatch(r'[0-9a-f]{64}', payload[key]) for key in ('gatewayCid', 'liveCid')) or not re.fullmatch(r'[0-9a-f]{32}', payload['volumeId']):
        raise ValueError('invalid_identity')
    origin = urllib.parse.urlsplit(payload['origin'])
    if origin.scheme != 'https' or not origin.hostname or origin.username or origin.password or origin.path or origin.query or origin.fragment:
        raise ValueError('invalid_origin')
    if not re.fullmatch(r'/[A-Za-z0-9_./-]+', payload['dockerCli']) or '..' in Path(payload['dockerCli']).parts:
        raise ValueError('invalid_docker_cli')
    if not isinstance(payload['caPem'], str) or len(payload['caPem']) > 65536:
        raise ValueError('invalid_ca')
    state = Path('/run/cordiss-volume-' + payload['volumeId']) / 'state'
    tls = Path('/data/cordiss/tls')
    config = tls / 'nginx.conf'
    if state.resolve() != state or not state.is_dir() or tls.resolve() != tls or not tls.is_dir():
        raise ValueError('unsafe_directory')
    info = state.stat()
    if info.st_uid != 1000 or stat.S_IMODE(info.st_mode) != 0o700:
        raise ValueError('unsafe_state_directory')
    lock = os.open('/data/cordiss/ops/nas-supervisor.lock', os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        info = os.fstat(lock)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or stat.S_IMODE(info.st_mode) != 0o600:
            raise ValueError('unsafe_lock')
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if os.path.lexists('/data/cordiss/ops/nas-maintenance.gate'):
            raise ValueError('maintenance_active')
        docker = [payload['dockerCli'], '--config', '/data/cordiss/ops/.empty-docker-config', '--host', 'unix:///run/docker.sock']
        def run(args, timeout=20):
            return subprocess.run(docker + args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                  stderr=subprocess.DEVNULL, check=True, timeout=timeout).stdout
        def inspect(cid):
            return json.loads(run(['container', 'inspect', cid]))[0]
        live, gateway = inspect(payload['liveCid']), inspect(payload['gatewayCid'])
        if not live['State']['Running'] or live['State'].get('Health', {}).get('Status') != 'healthy' or not gateway['State']['Running']:
            raise ValueError('service_unavailable')
        if live['HostConfig']['NetworkMode'] != 'host' or live['Config']['User'] != '1000:1000' or gateway['Config']['User'] != '101:101':
            raise ValueError('unexpected_runtime')
        mounts = {item['Destination']: item['Source'] for item in live['Mounts']}
        gateway_mounts = {item['Destination']: item['Source'] for item in gateway['Mounts']}
        if mounts.get('/data') != str(state) or gateway_mounts.get('/run/cordiss-tls') != str(tls):
            raise ValueError('unexpected_mounts')
        tls_context = ssl.create_default_context(cadata=payload['caPem'])
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPSHandler(context=tls_context))
        def health():
            with opener.open(payload['origin'] + '/v1/status', timeout=5) as response:
                return response.status == 200 and json.load(response) == {'status': 'ok'}
        if not health():
            raise ValueError('https_unavailable')
        original = read_private(config, 101).decode('utf8')
        token_path = state / TOKEN_FILE
        created_token, needs_token = False, False
        if os.path.lexists(token_path):
            token = read_private(token_path, 1000).decode('ascii')
            if not valid_token(token):
                raise ValueError('invalid_existing_proof')
        else:
            token = secrets.token_urlsafe(32)
            if not valid_token(token):
                raise ValueError('invalid_generated_proof')
            needs_token = True
        desired = render_config(original, origin.netloc, token)
        if not payload['execute']:
            return {'status': 'ready', 'changeRequired': desired != original}
        if desired == original:
            if needs_token:
                raise ValueError('missing_proof_file')
            return {'status': 'already_configured', 'httpsOk': True}
        suffix = uuid.uuid4().hex
        candidate = tls / ('nginx-cache-proof-' + suffix + '.conf')
        backup = tls / ('nginx-cache-before-' + suffix + '.conf')
        replaced = False
        try:
            if needs_token:
                write_private(token_path, token.encode(), 1000, 1000)
                created_token = True; sync_directory(state)
            write_private(candidate, desired.encode(), 101, 101)
            write_private(backup, original.encode(), 101, 101)
            sync_directory(tls)
            run(['exec', payload['gatewayCid'], 'nginx', '-t', '-c', '/run/cordiss-tls/' + candidate.name])
            os.replace(candidate, config); sync_directory(tls); replaced = True
            run(['kill', '--signal', 'HUP', payload['gatewayCid']])
            for attempt in range(20):
                try:
                    if health() and inspect(payload['gatewayCid'])['State']['Running']:
                        return {'status': 'configured', 'httpsOk': True, 'backup': str(backup)}
                except Exception:
                    pass
                time.sleep(0.25)
            raise ValueError('reload_unverified')
        except Exception:
            if replaced:
                try:
                    restore = tls / ('nginx-cache-restore-' + suffix + '.conf')
                    write_private(restore, original.encode(), 101, 101)
                    os.replace(restore, config); sync_directory(tls)
                    run(['kill', '--signal', 'HUP', payload['gatewayCid']])
                    if not health():
                        raise ValueError('rollback_unverified')
                except Exception:
                    return {'status': 'rollback_unverified', 'backup': str(backup)}
            if created_token:
                try:
                    os.unlink(token_path); sync_directory(state)
                except OSError:
                    pass
            return {'status': 'rolled_back'}
        finally:
            try:
                os.unlink(candidate)
            except FileNotFoundError:
                pass
    finally:
        os.close(lock)


if __name__ == '__main__':
    try:
        print(json.dumps(main(json.load(sys.stdin)), sort_keys=True))
    except Exception as error:
        print(json.dumps({'status': 'not_configured', 'reason': str(error) if isinstance(error, ValueError) else type(error).__name__}))
        sys.exit(1)
