"""Validate the private, root-owned configuration for NAS recovery helpers."""
import json
import os
import re
import stat


def _fail():
    raise ValueError('invalid_config')


def _fields(value, names):
    if type(value) is not dict or set(value) != set(names):
        _fail()


def _path(value):
    if (not isinstance(value, str) or not value.startswith('/') or value == '/' or
            os.path.normpath(value) != value or ',' in value or
            any(ord(c) < 32 or ord(c) == 127 for c in value)):
        _fail()
    return value


def _name(value, pattern):
    if not isinstance(value, str) or not re.fullmatch(pattern, value):
        _fail()
    return value


def _uid(value):
    if type(value) is not int or not 0 < value < 2 ** 31:
        _fail()
    return value


def validate_config(config):
    if type(config) is not dict or config.get('version') != 1 or set(config) - {'version', 'volume', 'photo', 'guard'}:
        _fail()
    if 'volume' in config:
        v = config['volume']
        _fields(v, ['id', 'poolPath', 'poolFilesystem', 'dockerDataRoot', 'dockerRootName',
                    'stateUid', 'stateGid', 'volumeService', 'volumeTimer', 'watchdogTimer'])
        _name(v['id'], r'[0-9a-f]{32}')
        for key in ('poolPath', 'dockerDataRoot'):
            _path(v[key])
        _name(v['poolFilesystem'], r'[a-zA-Z0-9_.-]{1,64}')
        _name(v['dockerRootName'], r'[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}')
        for key in ('stateUid', 'stateGid'):
            _uid(v[key])
        _name(v['volumeService'], r'[a-zA-Z0-9_.@-]{1,120}\.service')
        for key in ('volumeTimer', 'watchdogTimer'):
            _name(v[key], r'[a-zA-Z0-9_.@-]{1,120}\.timer')
    if 'photo' in config:
        q = config['photo']
        _fields(q, ['opsPath', 'ipcPath', 'dockerBinary', 'containerName', 'componentLabel',
                    'imageId', 'serviceUid', 'serviceGid', 'mediaGid', 'roots'])
        if 'volume' not in config:
            _fail()
        for key in ('opsPath', 'ipcPath', 'dockerBinary'):
            _path(q[key])
        if len(os.fsencode(q['ipcPath'] + '/service.sock')) > 100:
            _fail()
        for key in ('containerName', 'componentLabel'):
            _name(q[key], r'[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}')
        _name(q['imageId'], r'sha256:[0-9a-f]{64}')
        for key in ('serviceUid', 'serviceGid', 'mediaGid'):
            _uid(q[key])
        if type(q['roots']) is not list or not 1 <= len(q['roots']) <= 16:
            _fail()
        ids, paths = set(), set()
        for row in q['roots']:
            _fields(row, ['id', 'hostPath'])
            _name(row['id'], r'[a-zA-Z0-9_-]{1,128}')
            _path(row['hostPath'])
            if row['id'] in ids or row['hostPath'] in paths:
                _fail()
            ids.add(row['id'])
            paths.add(row['hostPath'])
    if 'guard' in config:
        g = config['guard']
        _fields(g, ['timer', 'service', 'scriptPath', 'helperPath', 'timerSha256', 'serviceSha256', 'scriptSha256', 'helperSha256'])
        _name(g['timer'], r'[a-zA-Z0-9_.@-]{1,120}\.timer')
        _name(g['service'], r'[a-zA-Z0-9_.@-]{1,120}\.service')
        _path(g['scriptPath'])
        _path(g['helperPath'])
        if g['helperPath'] != os.path.join(os.path.dirname(g['scriptPath']), 'nas_recovery_config.py'):
            _fail()
        for key in ('timerSha256', 'serviceSha256', 'scriptSha256', 'helperSha256'):
            _name(g[key], r'[0-9a-f]{64}')
    return config


def load_config(path):
    _path(path)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_nlink != 1 or
                stat.S_IMODE(info.st_mode) != 0o600 or info.st_size > 32768):
            _fail()
        with os.fdopen(fd, 'r', encoding='utf-8') as stream:
            fd = None
            value = json.load(stream)
    finally:
        if fd is not None:
            os.close(fd)
    return validate_config(value)
