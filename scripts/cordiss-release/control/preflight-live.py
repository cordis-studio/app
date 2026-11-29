import sys as _control_sys
from pathlib import Path as _ControlPath
_control_sys.path.insert(0, str(_ControlPath(__file__).resolve().parent))
from control_runtime import CTRL, install_ssh_wrapper
install_ssh_wrapper()
#!/usr/bin/env python3
"""Inspect the current release, mounts and task states without mutating them."""
import json,os,re,shlex,stat,subprocess
from pathlib import Path
ROOT=Path(__file__).resolve().parent;current=json.loads((ROOT/'current-private.json').read_text())
remote=r'''# CORDISS_CONTROL_REQUIRED
import json as _control_json,sys as _control_sys
CTRL=_control_json.loads(_control_sys.argv.pop())

import collections,hashlib,json,os,re,stat,subprocess,sys
p=json.load(sys.stdin);cid=p['cid'];assert re.fullmatch(r'[0-9a-f]{64}',cid)
ops='/data/cordiss/ops';base=[CTRL['dockerCli'],'--config',ops+'/.empty-docker-config','--host','unix:///run/docker.sock']
def inspect(kind,value):return json.loads(subprocess.check_output(base+[kind,'inspect',value],stderr=subprocess.DEVNULL,timeout=8))[0]
item=inspect('container',cid);state=item['State'];image=inspect('image',item['Image'])
assert state['Running'] and state['Pid']>0 and item['Id']==cid
env=dict(x.split('=',1) for x in item['Config'].get('Env',[]) if '=' in x);data=env.get('CORDISS_DATA_DIR');assert data=='/data'
pid=state['Pid'];mounts=item.get('Mounts',[])
def same_mount(destination):
 found=[x for x in mounts if x.get('Destination')==destination and x.get('Type')=='bind']
 if len(found)!=1:return False
 try:
  a=os.stat(found[0]['Source']);b=os.stat('/proc/'+str(pid)+'/root'+destination)
  return (a.st_dev,a.st_ino)==(b.st_dev,b.st_ino)
 except OSError:return False
directory='/proc/'+str(pid)+'/root'+data+'/tasks';counts=collections.Counter();types=collections.Counter();unstable=0;unknown=0
allowed={'queued','running','cancelling','succeeded','failed','cancelled','interrupted'}
try:
 entries=list(os.scandir(directory));files=[x for x in entries if x.name.startswith('task-') and x.name.endswith('.json')]
 assert len(files)<=10000
 for entry in files:
  try:
   fd=os.open(entry.path,os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC)
   try:
    before=os.fstat(fd);assert stat.S_ISREG(before.st_mode) and before.st_size<1048576
    raw=b''
    while len(raw)<=1048576:
     chunk=os.read(fd,65536)
     if not chunk:break
     raw+=chunk
    after=os.fstat(fd);named=os.lstat(entry.path)
    stamp=lambda s:(s.st_dev,s.st_ino,s.st_size,s.st_mtime_ns,s.st_ctime_ns)
    if stamp(before)!=stamp(after) or stamp(before)!=stamp(named):unstable+=1;continue
    task=json.loads(raw).get('task',{});status=task.get('status');assert status in allowed;counts[status]+=1
    if status in ('queued','running','cancelling'):
     kind=task.get('type','');types[kind if kind in ('external-storage.backup','external-storage.import','downloads.fetch','backups.create','backups.restore') else 'other']+=1
   finally:os.close(fd)
  except Exception:unknown+=1
 task_ok=True
except Exception:task_ok=False
release='/proc/'+str(pid)+'/root/app/scripts/google-only-release.json'
try:
 with open(release,'rb') as f:seal=hashlib.sha256(f.read()).hexdigest()
except OSError:seal=None
def active(name):
 r=subprocess.run(['/bin/systemctl','is-active','--quiet',name],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=5)
 return r.returncode==0
snap=('/run/cordiss-volume-'+CTRL['volumeId']+'/cordiss-snapshots')
def free(path):
 v=os.statvfs(path);return round(v.f_bavail*v.f_frsize/(1024**3),1)
out={'status':'preflight_observed','image':item['Image'],'layers':len(image.get('RootFS',{}).get('Layers',[])),
 'releaseSealSha256':seal,'hostHealthy':state.get('Health',{}).get('Status')=='healthy',
 'dataMountMatches':same_mount('/data'),'storageMountMatches':same_mount('/data/storage'),
 'hostReadonlyRoot':item['HostConfig'].get('ReadonlyRootfs') is True,
 'taskSnapshotReadable':task_ok,'taskStatusCounts':dict(counts),'activeTaskKinds':dict(types),'unstableTaskRecords':unstable,'unreadableTaskRecords':unknown,
 'watchdogActive':active('cordiss-nas-watchdog.timer'),'volumeTimerActive':active('cordiss-data-volume.timer'),
 'backupFreeGiB':free(snap),'dockerFreeGiB':free('/data/docker_data'),
 'noMaintenanceGate':not os.path.lexists(ops+'/nas-maintenance.gate')}
after=inspect('container',cid)['State'];out['hostGenerationUnchanged']=(state['Pid'],state['StartedAt'])==(after['Pid'],after['StartedAt']) and after['Running']
print(json.dumps(out,sort_keys=True))
'''
cmd='sudo -n /usr/bin/python3 -I -S -B -c '+shlex.quote(remote)
try:
 r=subprocess.run(['ssh','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ConnectTimeout=8','-o','LogLevel=ERROR',CTRL['sshAlias'],cmd],
  input=json.dumps({'cid':current['cid']}).encode(),stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=30)
 result=json.loads(r.stdout);assert r.returncode==0 and result.get('status')=='preflight_observed'
 fd=os.open(ROOT/'preflight-summary.json',os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o600)
 with os.fdopen(fd,'w') as out:json.dump(result,out,sort_keys=True);out.write('\n');out.flush();os.fsync(out.fileno())
 print(json.dumps(result,sort_keys=True))
except Exception:print(json.dumps({'status':'preflight_unverified'}));raise SystemExit(1)
