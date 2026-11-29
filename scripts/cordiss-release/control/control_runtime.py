"""Read private run parameters and pass nonsecret target parameters to SSH."""
import json,os,re,shlex,stat,subprocess
from pathlib import Path
from urllib.parse import urlsplit

path=Path(__file__).resolve().parent/'runtime.json'
fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC)
try:
 info=os.fstat(fd)
 if not stat.S_ISREG(info.st_mode) or info.st_uid!=os.getuid() or stat.S_IMODE(info.st_mode)!=0o600 or info.st_nlink!=1 or info.st_size>32768:raise ValueError('invalid control parameters')
 CTRL=json.loads(os.read(fd,info.st_size+1))
finally:os.close(fd)
for key in ('oldCid','gatewayCid'):
 if not re.fullmatch(r'[a-f0-9]{64}',CTRL.get(key,'')):raise ValueError('invalid control parameters')
if not re.fullmatch(r'[a-f0-9]{32}',CTRL.get('volumeId','')):raise ValueError('invalid control parameters')
for key in ('manualSha256','volumeStartSha'):
 if not re.fullmatch(r'[a-f0-9]{64}',CTRL.get(key,'')):raise ValueError('invalid control parameters')
for key in ('dockerCli','storageSource','sftpPolicySource','caFile','loginFile','backupRoot'):
 if not isinstance(CTRL.get(key),str) or not os.path.isabs(CTRL[key]):raise ValueError('invalid control parameters')
origin=urlsplit(CTRL.get('origin',''))
if origin.scheme!='https' or not origin.hostname or origin.username or origin.password or origin.path or origin.query or origin.fragment:raise ValueError('invalid control parameters')
if not re.fullmatch(r'[A-Za-z0-9_.-]+',CTRL.get('sshAlias','')):raise ValueError('invalid control parameters')
CTRL['originHost']=origin.netloc
CTRL['target']={key:CTRL[key] for key in ('oldCid','gatewayCid','volumeId','dockerCli','storageSource','sftpPolicySource','origin','originHost','manualSha256','volumeStartSha')}
_run=subprocess.run

def install_ssh_wrapper():
 def controlled(args,*pos,**kwargs):
  if isinstance(args,list) and args and args[0]=='ssh' and isinstance(args[-1],str) and 'CORDISS_CONTROL_REQUIRED' in args[-1]:
   args=args.copy();args[-1]+=' '+shlex.quote(json.dumps(CTRL['target'],separators=(',',':')))
  return _run(args,*pos,**kwargs)
 subprocess.run=controlled
