import sys as _control_sys
from pathlib import Path as _ControlPath
_control_sys.path.insert(0, str(_ControlPath(__file__).resolve().parent))
from control_runtime import CTRL, install_ssh_wrapper
install_ssh_wrapper()
#!/usr/bin/env python3
"""Create one private, empty target stage and retain an explicit local intent."""
import json
import os
from pathlib import Path
import shlex
import subprocess
import uuid

ROOT = Path(__file__).resolve().parent
previous = json.loads((ROOT / 'previous-release.json').read_text())
identifier = uuid.uuid4().hex
directory = '/data/cordiss/ops/single-gallery-speed-' + identifier
record = ROOT / 'files-config-plan.json'
value = {'status': 'directory_creation_unknown', 'directory': directory}
fd = os.open(record, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
with os.fdopen(fd, 'w') as stream:
    json.dump(value, stream, sort_keys=True)
    stream.flush()
    os.fsync(stream.fileno())

remote = r'''# CORDISS_CONTROL_REQUIRED
import json as _control_json,sys as _control_sys
CTRL=_control_json.loads(_control_sys.argv.pop())

import json,os,re,stat,subprocess,sys
p=json.load(sys.stdin);d=p['directory'];cid=p['cid'];assert re.fullmatch(r'/data/cordiss/ops/single-gallery-speed-[0-9a-f]{32}',d)
assert re.fullmatch(r'[0-9a-f]{64}',cid);parent='/data/cordiss/ops';s=os.lstat(parent)
assert stat.S_ISDIR(s.st_mode) and s.st_uid==0 and stat.S_IMODE(s.st_mode)==0o700
assert not os.path.lexists(parent+'/nas-maintenance.gate')
b=[CTRL['dockerCli'],'--config',parent+'/.empty-docker-config','--host','unix:///run/docker.sock']
x=json.loads(subprocess.run(b+['inspect',cid],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=8,check=True).stdout)[0]
assert x['Id']==cid and x['State']['Running'] and x['State'].get('Health',{}).get('Status')=='healthy'
os.mkdir(d,0o700);fd=os.open(parent,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
try:os.fsync(fd)
finally:os.close(fd)
s=os.lstat(d);assert stat.S_ISDIR(s.st_mode) and s.st_uid==0 and stat.S_IMODE(s.st_mode)==0o700 and not os.listdir(d)
print(json.dumps({'status':'directory_created'}))
'''
command = 'sudo -n /usr/bin/python3 -I -S -B -c ' + shlex.quote(remote)
try:
    result = subprocess.run(['ssh', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
                             '-o', 'ConnectTimeout=8', '-o', 'LogLevel=ERROR', CTRL['sshAlias'], command],
                            input=json.dumps({'directory': directory, 'cid': previous['finalCid']}).encode(),
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=20, check=False)
    assert result.returncode == 0 and json.loads(result.stdout) == {'status': 'directory_created'}
    value['status'] = 'directory_created'
    fd = os.open(record, os.O_WRONLY | os.O_TRUNC | os.O_NOFOLLOW)
    with os.fdopen(fd, 'w') as stream:
        json.dump(value, stream, sort_keys=True)
        stream.flush()
        os.fsync(stream.fileno())
    print(json.dumps({'status': 'directory_created'}))
except (OSError, ValueError, AssertionError, subprocess.TimeoutExpired):
    print(json.dumps({'status': 'directory_creation_unknown'}))
    raise SystemExit(1)
