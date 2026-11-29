import sys as _control_sys
from pathlib import Path as _ControlPath
_control_sys.path.insert(0, str(_ControlPath(__file__).resolve().parent))
from control_runtime import CTRL, install_ssh_wrapper
install_ssh_wrapper()
#!/usr/bin/env python3
"""Read-only audit after the CR2 cutover."""
import json,os,shlex,ssl,stat,subprocess,urllib.request
from pathlib import Path
ROOT=Path(__file__).resolve().parent
ORIGIN=CTRL['origin'];CA = CTRL['caFile']
record=json.loads((ROOT/'files-config-plan.json').read_text());binding=json.loads((ROOT/'photo-source-binding.json').read_text())
fd=os.open(ROOT/'session-before.json',os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC)
with os.fdopen(fd,'r') as stream:
 info=os.fstat(stream.fileno());assert stat.S_ISREG(info.st_mode) and info.st_uid==os.getuid() and stat.S_IMODE(info.st_mode)==0o600
 session=json.load(stream)
assert session['subject']==binding['owner'] and session['cookie'].startswith('__Host-cordiss-session=')
opener=urllib.request.build_opener(urllib.request.ProxyHandler({}),urllib.request.HTTPSHandler(context=ssl.create_default_context(cafile=CA)))
def get(path,authenticated=False):
 headers={'Origin':ORIGIN,'Cache-Control':'no-store'}
 if authenticated:headers['Cookie']=session['cookie']
 with opener.open(urllib.request.Request(ORIGIN+path,headers=headers),timeout=15) as response:
  data=response.read(2*1024*1024+1);assert len(data)<=2*1024*1024;return response.status,json.loads(data)
checks={};phase='https'
try:
 status,_=get('/v1/status');checks['httpsStatusOk']=status==200
 phase='session';status,value=get('/v1/plugins/identity/me',True);checks['existingSessionValid']=status==200 and value.get('principal',{}).get('id')==binding['owner']
 phase='source';status,value=get('/v1/plugins/media/photo-sources',True);checks['originalPhotoSourceVisible']=status==200 and any(x.get('id')==binding['photoSourceId'] for x in value.get('sources',[]))
 phase='preferences';status,value=get('/v1/system/preferences',True);checks['sortingPreferencesReadable']=status==200 and value.get('subjectId')==binding['owner'] and isinstance(value.get('preferences',{}).get('fileQuickOrder'),list)
 phase='mounts'
 remote=r'''# CORDISS_CONTROL_REQUIRED
import json as _control_json,sys as _control_sys
CTRL=_control_json.loads(_control_sys.argv.pop())

import json,os,re,stat,sys
p=json.load(sys.stdin);stage=p['stage'];assert re.fullmatch(r'/data/cordiss/ops/single-gallery-speed-[0-9a-f]{32}',stage)
with open(stage+'/cutover-plan-v2.json','rb') as f:plan=json.load(f)
def identity(path):
 fd=os.open(path,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC)
 try:
  s=os.fstat(fd);n=os.lstat(path);assert stat.S_ISDIR(n.st_mode) and (s.st_dev,s.st_ino)==(n.st_dev,n.st_ino)
  fdinfo=open('/proc/self/fdinfo/'+str(fd)).read();m=re.search(r'^mnt_id:\s+(\d+)$',fdinfo,re.M);assert m
  rows=[x for x in open('/proc/self/mountinfo') if x.split()[0]==m[1]];assert len(rows)==1
  return {'device':str(s.st_dev),'inode':str(s.st_ino),'mountId':m[1],'fsType':rows[0].split(' - ',1)[1].split()[0]}
 finally:os.close(fd)
current={'data':identity(('/run/cordiss-volume-'+CTRL['volumeId']+'/state')),
         'storage':identity(CTRL['storageSource'])}
print(json.dumps({'dataMountsMatchPrecutover':current==plan['sourceFacts']}))
'''
 cmd='sudo -n /usr/bin/python3 -I -S -B -c '+shlex.quote(remote)
 r=subprocess.run(['ssh','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ConnectTimeout=8','-o','LogLevel=ERROR',CTRL['sshAlias'],cmd],
  input=json.dumps({'stage':record['directory']}).encode(),stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=20)
 assert r.returncode==0;checks.update(json.loads(r.stdout));result={'status':'postcutover_readonly_audit_complete',**checks}
except Exception:
 result={'status':'postcutover_readonly_audit_incomplete','phase':phase,**checks}
fd=os.open(ROOT/'postcutover-audit.json',os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600)
with os.fdopen(fd,'w') as out:json.dump(result,out);out.write('\n');out.flush();os.fsync(out.fileno())
print(json.dumps(result));raise SystemExit(0 if result['status']=='postcutover_readonly_audit_complete' and all(checks.values()) else 1)
