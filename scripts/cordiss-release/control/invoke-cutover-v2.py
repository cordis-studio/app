import sys as _control_sys
from pathlib import Path as _ControlPath
_control_sys.path.insert(0, str(_ControlPath(__file__).resolve().parent))
from control_runtime import CTRL, install_ssh_wrapper
install_ssh_wrapper()
#!/usr/bin/env python3
"""Invoke one explicit step of the staged, pinned maintenance helper."""
import json
from pathlib import Path
import shlex
import subprocess
import sys

actions = {'check', 'stop-backup', 'start-maintenance', 'start-final', 'finish', 'restore-old'}
assert len(sys.argv) == 2 and sys.argv[1] in actions
action = sys.argv[1]
root = Path(__file__).resolve().parent
stage = json.loads((root / 'files-config-plan.json').read_text())['directory']
code = r'''# CORDISS_CONTROL_REQUIRED
import json as _control_json,sys as _control_sys
CTRL=_control_json.loads(_control_sys.argv.pop())

import hashlib,os,stat,sys
script,plan,action=sys.argv[1:]
fd=os.open(script,os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC)
returncode = 1
returncode = 1
try:
 s=os.fstat(fd);assert stat.S_ISREG(s.st_mode) and s.st_uid==0 and stat.S_IMODE(s.st_mode)==0o500
 data=bytearray()
 while True:
  part=os.read(fd,65536)
  if not part:break
  data.extend(part)
 assert hashlib.sha256(data).hexdigest()==CTRL['manualSha256']
finally:os.close(fd)
os.execv('/usr/bin/python3',['python3','-I','-S','-B',script,action,plan,_control_json.dumps(CTRL)])
'''
command = ('sudo -n /usr/bin/python3 -I -S -B -c ' + shlex.quote(code) + ' ' +
           shlex.quote(stage + '/manual-cutover-v2.py') + ' ' + shlex.quote(stage + '/cutover-plan-v2.json') + ' ' +
           shlex.quote(action))
try:
    result = subprocess.run(['ssh', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
                             '-o', 'ConnectTimeout=8', '-o', 'LogLevel=ERROR', CTRL['sshAlias'], command],
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=420, check=False)
    returncode = result.returncode
    outcome = json.loads(result.stdout)
    if result.returncode != 0 and outcome.get('status') != 'blocked':
        outcome = {'status': 'operation_unknown'}
except (OSError, ValueError, subprocess.TimeoutExpired):
    outcome = {'status': 'operation_unknown'}
print(json.dumps(outcome, sort_keys=True))
raise SystemExit(0 if returncode == 0 and outcome.get('status') not in ('blocked', 'operation_unknown') else 1)
