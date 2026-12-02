import sys as _control_sys
from pathlib import Path as _ControlPath
_control_sys.path.insert(0, str(_ControlPath(__file__).resolve().parent))
from control_runtime import CTRL, install_ssh_wrapper
install_ssh_wrapper()
#!/usr/bin/env python3
"""Create stopped media-fix and forward-rollback candidates on current data."""
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import textwrap
import uuid

root = Path(__file__).resolve().parent
previous = json.loads((root / 'previous-release.json').read_text())
live, volume = previous['finalCid'], previous['volume']
candidate = json.loads((root / 'candidate-fixed/target-release-image.json').read_text())['targetConfigId']
rollback = previous['image']
stage = json.loads((root / 'files-config-plan.json').read_text())['directory']
ident = uuid.uuid4().hex
payload = {'live':live,'volume':volume,'candidate':candidate,'rollback':rollback,'stage':stage,'run':ident}
intent = root / 'candidates.json'
fd = os.open(intent, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
with os.fdopen(fd, 'w') as stream:
    json.dump({'status':'create_unknown','run':ident},stream);stream.flush();os.fsync(stream.fileno())
remote = r'''# CORDISS_CONTROL_REQUIRED
import json as _control_json,sys as _control_sys
CTRL=_control_json.loads(_control_sys.argv.pop())

import copy,http.client,json,os,re,socket,subprocess,sys
p=json.load(sys.stdin);assert set(p)=={'live','volume','candidate','rollback','stage','run'}
assert re.fullmatch(r'[0-9a-f]{64}',p['live']) and all(re.fullmatch(r'[0-9a-f]{32}',p[k]) for k in ('volume','run'))
assert all(re.fullmatch(r'sha256:[0-9a-f]{64}',p[k]) for k in ('candidate','rollback'))
assert re.fullmatch(r'/data/cordiss/ops/single-gallery-speed-[0-9a-f]{32}',p['stage'])
ops='/data/cordiss/ops/volume-'+p['volume'];state='/run/cordiss-volume-'+p['volume']+'/state'
ready=subprocess.run(['/usr/bin/python3','-I','-S','-B',ops+'/volume-start.py',ops+'/config.json'],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,check=True,timeout=30)
assert json.loads(ready.stdout)=={'status':'volume_ready'}
cli=CTRL['dockerCli'];cfg='/data/cordiss/ops/.empty-docker-config';base=[cli,'--config',cfg,'--host','unix:///run/docker.sock']
def inspect(kind,name):
 return json.loads(subprocess.run(base+[kind,'inspect',name],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,check=True,timeout=10).stdout)[0]
old=inspect('container',p['live']);before=old['State'];host=copy.deepcopy(old['HostConfig']);config=copy.deepcopy(old['Config'])
assert before['Running'] and before.get('Health',{}).get('Status')=='healthy' and host['NetworkMode']=='host' and host['ReadonlyRootfs']
assert set(host['GroupAdd'])=={'999','902'} and 'ALL' in host['CapDrop'] and config['Cmd']==['node','/app/scripts/start-google-only-egress.mjs']
assert not os.path.lexists('/data/cordiss/ops/nas-maintenance.gate')
for key in ('candidate','rollback'):assert inspect('image',p[key])['Id']==p[key]
mounts=host['Mounts'];assert len({x['Target'] for x in mounts})==len(mounts)
policy=[x for x in mounts if x['Target']=='/run/cordiss-sftp-policy'];assert len(policy)==1 and policy[0]['Source']==CTRL['sftpPolicySource'] and policy[0].get('ReadOnly') is True
data=next(x for x in mounts if x['Target']=='/data');assert data['Source']==state and not data.get('ReadOnly')
for path,rw in [('/data/storage',True),('/nas/pool0',True),('/nas/mnt/pa0',False),('/nas/mnt/pa1',False)]:
 m=[x for x in mounts if x['Target']==path];assert len(m)==1 and (not m[0].get('ReadOnly',False))==rw
config['Hostname']='';config['Domainname']='';labels=copy.deepcopy(config.get('Labels') or {})
labels['io.cordiss.nas.deployment']='single-gallery-speed-'+p['run'];config['Labels']=labels
env=dict(x.split('=',1) for x in config.get('Env',[]) if '=' in x);assert len(env)==len(config.get('Env',[])) and 'CORDISS_CLOUD_BACKUP_MAINTENANCE' not in env
assert env.get('CORDISS_GOOGLE_GUARD_API_RESOLUTION')=='gateway-v1'
assert isinstance(env.get('CORDISS_GOOGLE_GATEWAY_DNS_TCP'),str) and env['CORDISS_GOOGLE_GATEWAY_DNS_TCP']
assert env.get('CORDISS_GOOGLE_GUARD_IMAGE_RESOLUTION')=='gateway-image-v1'
assert env.get('CORDISS_SFTP_POLICY_PATH')=='/run/cordiss-sftp-policy/attestations.json'
host['RestartPolicy']={'Name':'no','MaximumRetryCount':0}
class UnixHTTP(http.client.HTTPConnection):
 def connect(self):
  self.sock=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM);self.sock.settimeout(20);self.sock.connect('/run/docker.sock')
def create(name,image,maintenance):
 body=copy.deepcopy(config);values=dict(env);body['Image']=image
 if image==p['candidate']:values['CORDISS_FISH_MCP_EGRESS']='1'
 if maintenance:values['CORDISS_CLOUD_BACKUP_MAINTENANCE']='1'
 body['Env']=[k+'='+v for k,v in values.items()];body['HostConfig']=host
 conn=UnixHTTP('localhost',timeout=20)
 try:
  data=json.dumps(body,separators=(',',':')).encode();conn.request('POST','/v1.41/containers/create?name='+name,data,{'Content-Type':'application/json'})
  response=conn.getresponse();value=json.loads(response.read(1024*1024));assert response.status==201
 finally:conn.close()
 cid=value['Id'];assert re.fullmatch(r'[0-9a-f]{64}',cid)
 item=inspect('container',cid);h=item['HostConfig'];c=item['Config'];actual={x['Target']:x for x in h['Mounts']}
 assert item['Image']==image and item['State']['Status']=='created' and item['State']['Pid']==0
 assert h['NetworkMode']=='host' and h['ReadonlyRootfs'] and h['RestartPolicy']['Name']=='no' and h['Tmpfs']==host['Tmpfs']
 assert len(actual)==len(mounts) and all(actual[x['Target']]['Source']==x['Source'] and bool(actual[x['Target']].get('ReadOnly'))==bool(x.get('ReadOnly')) for x in mounts)
 assert h.get('ExtraHosts')==host.get('ExtraHosts') and dict(x.split('=',1) for x in c['Env'] if '=' in x)==values
 return cid
a=create('cordiss-speed-maint-'+p['run'],p['candidate'],True);b=create('cordiss-speed-final-'+p['run'],p['candidate'],False)
r=create('cordiss-speed-rollback-'+p['run'],p['rollback'],True)
after=inspect('container',p['live']);assert (after['Id'],after['State']['Pid'],after['State']['StartedAt'])==(old['Id'],before['Pid'],before['StartedAt'])
assert after['State']['Running'] and after['State'].get('Health',{}).get('Status')=='healthy'
print(json.dumps({'status':'candidates_created','maintenanceCid':a,'finalCid':b,'rollbackCid':r,'oldGenerationUnchanged':True}))
'''
remote=("import json,sys,traceback\ntry:\n"+textwrap.indent(remote,' ')+"\nexcept BaseException as error:\n"
        " print(json.dumps({'status':'candidate_creation_failed','type':type(error).__name__,'line':traceback.extract_tb(error.__traceback__)[-1].lineno}))\n sys.exit(1)\n")
path=stage+'/create-candidates-'+ident+'.py'
receiver=r'''
import hashlib,json,os,re,stat,sys
path,expected=sys.argv[1:];assert re.fullmatch(r'/data/cordiss/ops/single-gallery-speed-[0-9a-f]{32}/create-candidates-[0-9a-f]{32}\.py',path)
s=os.lstat(os.path.dirname(path));assert stat.S_ISDIR(s.st_mode) and s.st_uid==0 and stat.S_IMODE(s.st_mode)==0o700
data=sys.stdin.buffer.read(65537);assert len(data)<=65536 and hashlib.sha256(data).hexdigest()==expected
fd=os.open(path,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o500)
try:
 view=memoryview(data)
 while view:n=os.write(fd,view);assert n>0;view=view[n:]
 os.fsync(fd)
finally:os.close(fd)
print(json.dumps({'status':'candidate_creator_staged'}))
'''
ssh=['ssh','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ConnectTimeout=8','-o','LogLevel=ERROR',CTRL['sshAlias']]
try:
    cmd='sudo -n /usr/bin/python3 -I -S -B -c '+shlex.quote(receiver)+' '+shlex.quote(path)+' '+shlex.quote(hashlib.sha256(remote.encode()).hexdigest())
    staged=subprocess.run(ssh+[cmd],input=remote.encode(),stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=25)
    assert staged.returncode==0 and json.loads(staged.stdout)=={'status':'candidate_creator_staged'}
    result=subprocess.run(ssh+['sudo -n /usr/bin/python3 -I -S -B '+shlex.quote(path)+' '+shlex.quote(json.dumps(CTRL['target']))],input=json.dumps(payload).encode(),stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=70)
    outcome=json.loads(result.stdout)
    if result.returncode!=0 or outcome.get('status')!='candidates_created':print(json.dumps(outcome));raise SystemExit(1)
    assert outcome.get('oldGenerationUnchanged') is True and all(re.fullmatch(r'[0-9a-f]{64}',outcome[k]) for k in ('maintenanceCid','finalCid','rollbackCid'))
    fd=os.open(intent,os.O_WRONLY|os.O_TRUNC|os.O_NOFOLLOW)
    with os.fdopen(fd,'w') as stream:
        json.dump({'status':'candidates_created','run':ident,'image':candidate,'rollbackImage':rollback,'oldCid':live,'volume':volume,
                   **{k:outcome[k] for k in ('maintenanceCid','finalCid','rollbackCid')}},stream,sort_keys=True)
        stream.flush();os.fsync(stream.fileno())
    print(json.dumps({'status':'candidates_created','oldGenerationUnchanged':True}))
except (OSError,ValueError,AssertionError,subprocess.TimeoutExpired):
    print(json.dumps({'status':'candidate_creation_unknown','run':ident}));raise SystemExit(1)
