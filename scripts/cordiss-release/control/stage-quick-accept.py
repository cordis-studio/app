import sys as _control_sys
from pathlib import Path as _ControlPath
_control_sys.path.insert(0, str(_ControlPath(__file__).resolve().parent))
from control_runtime import CTRL, install_ssh_wrapper
install_ssh_wrapper()
#!/usr/bin/env python3
"""Stage the exact bounded policy acceptance helper."""
import hashlib,json,re,shlex,subprocess
from pathlib import Path
root=Path(__file__).resolve().parent
stage=json.loads((root/'files-config-plan.json').read_text())['directory']
assert re.fullmatch(r'/data/cordiss/ops/single-gallery-speed-[0-9a-f]{32}',stage)
code=(root/'quick-accept-remote.py').read_bytes();digest=hashlib.sha256(code).hexdigest()
remote=r'''
import hashlib,json,os,re,stat,sys
root,expected=sys.argv[1:];assert re.fullmatch(r'/data/cordiss/ops/single-gallery-speed-[0-9a-f]{32}',root)
s=os.lstat(root);assert stat.S_ISDIR(s.st_mode) and s.st_uid==0 and stat.S_IMODE(s.st_mode)==0o700
data=sys.stdin.buffer.read(65537);assert len(data)<65536 and hashlib.sha256(data).hexdigest()==expected
fd=os.open(root+'/quick-accept.py',os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o500)
try:
 view=memoryview(data)
 while view:n=os.write(fd,view);assert n>0;view=view[n:]
 os.fchmod(fd,0o500);os.fsync(fd)
finally:os.close(fd)
fd=os.open(root,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
try:os.fsync(fd)
finally:os.close(fd)
print(json.dumps({'status':'quick_accept_staged'}))
'''
cmd='sudo -n /usr/bin/python3 -I -S -B -c '+shlex.quote(remote)+' '+shlex.quote(stage)+' '+shlex.quote(digest)
try:
    r=subprocess.run(['ssh','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ConnectTimeout=8','-o','LogLevel=ERROR',CTRL['sshAlias'],cmd],input=code,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=25)
    value=json.loads(r.stdout);assert r.returncode==0 and value=={'status':'quick_accept_staged'};print(json.dumps(value))
except (OSError,ValueError,AssertionError,subprocess.TimeoutExpired):
    print(json.dumps({'status':'quick_accept_stage_unknown'}));raise SystemExit(1)
