import sys as _control_sys
from pathlib import Path as _ControlPath
_control_sys.path.insert(0, str(_ControlPath(__file__).resolve().parent))
from control_runtime import CTRL, install_ssh_wrapper
install_ssh_wrapper()
#!/usr/bin/env python3
"""Read-only acceptance of the existing session and real authorised gallery."""
import json,os,shlex,stat,subprocess
from pathlib import Path
ROOT=Path(__file__).resolve().parent
def private(name):
 fd=os.open(ROOT/name,os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC)
 with os.fdopen(fd,'r') as f:
  s=os.fstat(f.fileno());assert stat.S_ISREG(s.st_mode) and s.st_uid==os.getuid() and stat.S_IMODE(s.st_mode)==0o600
  return json.load(f)
session=private('session-before.json');candidate=private('candidates.json');stage=private('files-config-plan.json')['directory'];binding=private('photo-source-binding.json')
assert session['subject']==binding['owner']
payload={'cookie':session['cookie'],'principal':session['subject'],'source':binding['photoSourceId'],
 'cid':candidate['maintenanceCid'],'run':candidate['run'],'stage':stage}
remote=r'''# CORDISS_CONTROL_REQUIRED
import json as _control_json,sys as _control_sys
CTRL=_control_json.loads(_control_sys.argv.pop())

import fcntl,http.client,json,os,re,stat,subprocess,sys,urllib.parse
p=json.load(sys.stdin);assert re.fullmatch(r'[0-9a-f]{32}',p['run']) and re.fullmatch(r'[0-9a-f]{64}',p['cid'])
assert re.fullmatch(r'/data/cordiss/ops/single-gallery-speed-[0-9a-f]{32}',p['stage'])
ops='/data/cordiss/ops';fd=os.open(ops+'/nas-supervisor.lock',os.O_RDWR|os.O_NOFOLLOW|os.O_CLOEXEC)
def read(path):
 d=os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC)
 try:
  s=os.fstat(d);assert stat.S_ISREG(s.st_mode) and s.st_uid==0 and stat.S_IMODE(s.st_mode)==0o600 and s.st_size<1048576
  value=b''
  while len(value)<=1048576:
   b=os.read(d,65536)
   if not b:break
   value+=b
  assert len(value)==s.st_size;return json.loads(value)
 finally:os.close(d)
def request(path,auth=True):
 c=http.client.HTTPConnection('127.0.0.1',13080,timeout=22)
 try:
  headers={'Host':CTRL['originHost'],'Origin':CTRL['origin'],'Cache-Control':'no-store'}
  if auth:headers['Cookie']=p['cookie']
  c.request('GET',path,headers=headers);r=c.getresponse();body=r.read(2*1024*1024+1);assert len(body)<=2*1024*1024
  try:value=json.loads(body)
  except ValueError:value=None
  return r.status,value
 finally:c.close()
try:
 s=os.fstat(fd);assert stat.S_ISREG(s.st_mode) and s.st_uid==0 and stat.S_IMODE(s.st_mode)==0o600
 fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
 gate=read(ops+'/nas-maintenance.gate');state=read(p['stage']+'/cutover-status.json')
 assert gate.get('run')==p['run'] and gate.get('purpose')=='single-gallery-speed'
 assert state.get('run')==p['run'] and state.get('phase')=='maintenance_ready'
 b=[CTRL['dockerCli'],'--config',ops+'/.empty-docker-config','--host','unix:///run/docker.sock']
 item=json.loads(subprocess.check_output(b+['inspect',p['cid']],stderr=subprocess.DEVNULL,timeout=8))[0]
 assert item['State']['Running'] and item['State']['Pid']>0
 status,who=request('/v1/plugins/identity/me');assert status==200 and who.get('principal',{}).get('id')==p['principal']
 status,src=request('/v1/plugins/media/photo-sources');assert status==200 and any(x.get('id')==p['source'] for x in src.get('sources',[]))
 q=urllib.parse.urlencode({'source':p['source']})
 status,dirs=request('/v1/plugins/media/photo-directories?'+q);assert status==200 and isinstance(dirs.get('entries'),list)
 status,photos=request('/v1/plugins/media/photos?'+q+'&limit=1');assert status==200 and isinstance(photos.get('entries'),list)
 library,_=request('/v1/plugins/media/library');resume,_=request('/v1/plugins/media/resume')
 assert library==404 and resume==404
 denied,_=request('/v1/plugins/media/shared-photo-sources',auth=False);assert denied in (401,403)
 latest=read(p['stage']+'/cutover-status.json');assert latest.get('run')==p['run'] and latest.get('phase')=='maintenance_ready'
 print(json.dumps({'status':'gallery_runtime_verified','sessionValid':True,'existingSourceVisible':True,
  'rootDirectoryEntries':len(dirs['entries']),'rootPhotoEntries':len(photos['entries']),
  'legacyEndpointsRemoved':True,'anonymousSharedDenied':True}))
finally:os.close(fd)
'''
cmd='sudo -n /usr/bin/python3 -I -S -B -c '+shlex.quote(remote)
try:
 r=subprocess.run(['ssh','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ConnectTimeout=8','-o','LogLevel=ERROR',CTRL['sshAlias'],cmd],
  input=json.dumps(payload).encode(),stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=75)
 result=json.loads(r.stdout);assert r.returncode==0 and result.get('status')=='gallery_runtime_verified'
 print(json.dumps(result,sort_keys=True))
except Exception:print(json.dumps({'status':'gallery_runtime_unverified'}));raise SystemExit(1)
