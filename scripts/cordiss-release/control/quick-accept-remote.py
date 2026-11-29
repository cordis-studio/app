import json as _control_json,sys as _control_sys
CTRL=globals().get('_CORDISS_CONTROL')
if CTRL is None: CTRL=_control_json.loads(_control_sys.argv.pop())
import fcntl,json,os,re,stat,subprocess,sys,time

def private(path):
 fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC)
 try:
  s=os.fstat(fd);assert stat.S_ISREG(s.st_mode) and s.st_uid==0 and stat.S_IMODE(s.st_mode)==0o600 and s.st_nlink==1 and s.st_size<1048576
  data=b''
  while len(data)<=1048576:
   b=os.read(fd,65536)
   if not b:break
   data+=b
  assert len(data)==s.st_size
  return json.loads(data)
 finally:os.close(fd)
def context(stage,run,phase):
 gate=private('/data/cordiss/ops/nas-maintenance.gate');state=private(stage+'/cutover-status.json')
 assert gate.get('run')==run and gate.get('purpose')=='single-gallery-speed'
 assert state.get('run')==run and state.get('phase')==phase
def acquire():
 fd=os.open('/data/cordiss/ops/nas-supervisor.lock',os.O_RDWR|os.O_NOFOLLOW|os.O_CLOEXEC)
 info=os.fstat(fd);assert stat.S_ISREG(info.st_mode) and info.st_uid==0 and stat.S_IMODE(info.st_mode)==0o600
 fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
 return fd

stage,cid,mode,run=sys.argv[1:]
assert re.fullmatch(r'/data/cordiss/ops/single-gallery-speed-[0-9a-f]{32}',stage)
assert re.fullmatch(r'[0-9a-f]{64}',cid) and re.fullmatch(r'[0-9a-f]{32}',run) and mode in ('maintenance','verify')
held=acquire()
phase={'maintenance':'maintenance_ready','verify':'final_ready'}[mode]
context(stage,run,phase)
payload=sys.stdin.buffer.read(16385);assert len(payload)<=16384
base=[CTRL['dockerCli'],'--config','/data/cordiss/ops/.empty-docker-config','--host','unix:///run/docker.sock']
item=json.loads(subprocess.check_output(base+['inspect',cid],stderr=subprocess.DEVNULL,timeout=8,pass_fds=(held,)))[0]
assert item['State']['Running'] and item['State']['Pid']>0
matches=[x for x in item['Mounts'] if x.get('Destination')=='/run/cordiss-sftp-policy']
assert len(matches)==1 and matches[0]['Type']=='bind' and matches[0]['RW'] is False and matches[0]['Propagation']=='rprivate'
host=os.lstat(matches[0]['Source']);inside=os.stat('/proc/'+str(item['State']['Pid'])+'/root/run/cordiss-sftp-policy')
assert stat.S_ISDIR(host.st_mode) and host.st_uid==0 and not host.st_mode&0o022 and (host.st_dev,host.st_ino)==(inside.st_dev,inside.st_ino)
node="""import assert from 'node:assert/strict';import {createSftpPolicyFileVerifier} from '/app/src/sftp-policy-file.js';
let data='';for await(const chunk of process.stdin)data+=chunk;const source=JSON.parse(data);
assert.equal(process.env.CORDISS_SFTP_POLICY_PATH,'/run/cordiss-sftp-policy/attestations.json');
const result=await createSftpPolicyFileVerifier(process.env.CORDISS_SFTP_POLICY_PATH)(source);
assert.equal(result.allowed,true);assert.match(result.stamp,/^[a-f0-9]{64}$/);console.log('ok');"""
context(stage,run,phase)
r=subprocess.run(base+['exec','-i',cid,'node','--input-type=module','-e',node],input=payload,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=30,pass_fds=(held,))
assert r.returncode==0 and r.stdout.strip()==b'ok'
context(stage,run,phase)
marker={'maintenance':'maintenance-verified.json','verify':'final-verified.json'}[mode]
fd=os.open(stage+'/'+marker,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600)
try:os.write(fd,(json.dumps({'version':1,'run':run,'status':'verified'},sort_keys=True)+'\n').encode());os.fsync(fd)
finally:os.close(fd)
fd=os.open(stage,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
try:os.fsync(fd)
finally:os.close(fd)
os.close(held)
print(json.dumps({'status':'quick_policy_verified'}))
