import sys as _control_sys
from pathlib import Path as _ControlPath
_control_sys.path.insert(0, str(_ControlPath(__file__).resolve().parent))
from control_runtime import CTRL, install_ssh_wrapper
install_ssh_wrapper()
#!/usr/bin/env python3
"""Verify the current source policy without enumerating files."""
import hashlib,json,re,shlex,subprocess,sys
from pathlib import Path
root=Path(__file__).resolve().parent
assert sys.argv[1:] in (['maintenance'],['verify']);mode=sys.argv[1]
candidates=json.loads((root/'candidates.json').read_text());stage=json.loads((root/'files-config-plan.json').read_text())['directory']
saved=json.loads((root/'source-public.json').read_text());source=saved['source']
value={k:source[k] for k in ('id','host','port','username','fingerprint','publicKey')};value['subjects']=saved['subjects']
cid=candidates['maintenanceCid' if mode=='maintenance' else 'finalCid'];digest=hashlib.sha256((root/'quick-accept-remote.py').read_bytes()).hexdigest()
dispatch=r'''
# CORDISS_CONTROL_REQUIRED
import json as _control_json,sys as _control_sys
CTRL=_control_json.loads(_control_sys.argv.pop())
import hashlib,os,stat,sys
path,expected,*args=sys.argv[1:];fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC)
try:
 s=os.fstat(fd);assert stat.S_ISREG(s.st_mode) and s.st_uid==0 and stat.S_IMODE(s.st_mode)==0o500 and s.st_nlink==1 and s.st_size<65536
 data=os.read(fd,s.st_size+1);assert len(data)==s.st_size and hashlib.sha256(data).hexdigest()==expected
finally:os.close(fd)
os.execv('/usr/bin/python3',['python3','-I','-S','-B',path,*args,_control_json.dumps(CTRL)])
'''
cmd='sudo -n /usr/bin/python3 -I -S -B -c '+shlex.quote(dispatch)+' '+' '.join(map(shlex.quote,(stage+'/quick-accept.py',digest,stage,cid,mode,candidates['run'])))
try:
    r=subprocess.run(['ssh','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ConnectTimeout=8','-o','LogLevel=ERROR',CTRL['sshAlias'],cmd],input=json.dumps(value).encode(),stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=45)
    outcome=json.loads(r.stdout);assert r.returncode==0 and outcome=={'status':'quick_policy_verified'};print(json.dumps(outcome))
except (OSError,ValueError,AssertionError,subprocess.TimeoutExpired):
    print(json.dumps({'status':'quick_policy_unverified'}));raise SystemExit(1)
