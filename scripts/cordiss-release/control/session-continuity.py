import sys as _control_sys
from pathlib import Path as _ControlPath
_control_sys.path.insert(0, str(_ControlPath(__file__).resolve().parent))
from control_runtime import CTRL, install_ssh_wrapper
install_ssh_wrapper()
#!/usr/bin/env python3
"""Use a separate short-lived real session to check cutover continuity."""
import http.cookiejar
import json
import os
from pathlib import Path
import re
import ssl
import stat
import sys
import urllib.request

ROOT = Path(__file__).resolve().parent
SECRET = ROOT / 'session-before.json'
CREDS = Path(CTRL['loginFile'])
CA = CTRL['caFile']
ORIGIN = CTRL['origin']
subject = json.loads((ROOT / 'file-subject.json').read_text())['subject']
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}),
    urllib.request.HTTPSHandler(context=ssl.create_default_context(cafile=CA)))


def request(path, *, method='GET', body=None, cookie=None):
    headers = {'Origin': ORIGIN}
    if cookie:
        headers['Cookie'] = cookie
    if body is not None:
        headers['Content-Type'] = 'application/json'
    req = urllib.request.Request(ORIGIN + path, data=None if body is None else json.dumps(body).encode(),
                                 method=method, headers=headers)
    with opener.open(req, timeout=10) as response:
        return response.status, response.headers, json.loads(response.read(1024 * 1024))


def field(text, pattern):
    matches = re.findall(pattern, text, flags=re.I | re.M)
    assert len(matches) == 1 and matches[0].strip()
    return matches[0].strip()


try:
    assert sys.argv[1:] in (['begin'], ['verify'], ['discard'])
    action = sys.argv[1]
    if action == 'begin':
        info = CREDS.stat()
        assert info.st_uid == os.getuid() and stat.S_IMODE(info.st_mode) == 0o600
        text = CREDS.read_text()
        status, headers, value = request('/v1/plugins/identity/login', method='POST', body={
            'username': field(text, r'^\s*(?:用户名|username)\s*[:：=]\s*(.+?)\s*$'),
            'password': field(text, r'^\s*(?:密码|password)\s*[:：=]\s*(.+?)\s*$')})
        assert status == 200 and value.get('principal', {}).get('id') == subject
        cookie = headers.get('Set-Cookie', '').split(';', 1)[0]
        assert cookie.startswith('__Host-cordiss-session=')
        fd = os.open(SECRET, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, 'w') as stream:
            json.dump({'cookie': cookie, 'subject': subject}, stream)
            stream.write('\n')
            stream.flush()
            os.fsync(stream.fileno())
        print(json.dumps({'status': 'independent_session_started'}))
    else:
        fd = os.open(SECRET, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
        with os.fdopen(fd, 'r') as stream:
            info = os.fstat(stream.fileno())
            assert stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and stat.S_IMODE(info.st_mode) == 0o600
            saved = json.load(stream)
        assert saved['subject'] == subject and saved['cookie'].startswith('__Host-cordiss-session=')
        verified = False
        if action == 'verify':
            status, _, value = request('/v1/plugins/identity/me', cookie=saved['cookie'])
            verified = status == 200 and value.get('principal', {}).get('id') == subject
        logout = False
        try:
            status, _, _ = request('/v1/plugins/identity/logout', method='POST', body={}, cookie=saved['cookie'])
            logout = status == 200
        finally:
            SECRET.unlink()
        print(json.dumps({'status': 'independent_session_verified' if verified else 'independent_session_discarded',
                          'logoutEndpointAccepted': logout}))
        if action == 'verify' and not verified:
            raise SystemExit(1)
except Exception:
    print(json.dumps({'status': 'independent_session_unverified'}))
    raise SystemExit(1)
