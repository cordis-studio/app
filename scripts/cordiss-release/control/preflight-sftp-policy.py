import sys as _control_sys
from pathlib import Path as _ControlPath
_control_sys.path.insert(0, str(_ControlPath(__file__).resolve().parent))
from control_runtime import CTRL, install_ssh_wrapper
install_ssh_wrapper()
#!/usr/bin/env python3
"""Read-only verification of the exact existing SFTP policy inputs."""
import json,os,re,shlex,stat,subprocess
from pathlib import Path
ROOT=Path(__file__).resolve().parent
def private(name):
 fd=os.open(ROOT/name,os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC)
 with os.fdopen(fd,'r') as f:
  s=os.fstat(f.fileno());assert stat.S_ISREG(s.st_mode) and s.st_uid==os.getuid() and stat.S_IMODE(s.st_mode)==0o600
  return json.load(f)
source=private('source-public.json');current=private('current-private.json')
value={k:source['source'][k] for k in ('id','host','port','username','fingerprint','publicKey')};value['subjects']=source['subjects']
node="""import assert from 'node:assert/strict';import {createSftpPolicyFileVerifier} from '/app/src/sftp-policy-file.js';
let data='';for await(const chunk of process.stdin)data+=chunk;const input=JSON.parse(data);
assert.equal(process.env.CORDISS_SFTP_POLICY_PATH,'/run/cordiss-sftp-policy/attestations.json');
const result=await createSftpPolicyFileVerifier(process.env.CORDISS_SFTP_POLICY_PATH)(input);
assert.equal(result.allowed,true);assert.match(result.stamp,/^[a-f0-9]{64}$/);console.log('ok');"""
remote=r'''# CORDISS_CONTROL_REQUIRED
import json as _control_json,sys as _control_sys
CTRL=_control_json.loads(_control_sys.argv.pop())

import json,re,subprocess,sys
p=json.load(sys.stdin);cid=p['cid'];assert re.fullmatch(r'[0-9a-f]{64}',cid)
b=[CTRL['dockerCli'],'--config','/data/cordiss/ops/.empty-docker-config','--host','unix:///run/docker.sock']
before=json.loads(subprocess.check_output(b+['inspect',cid],stderr=subprocess.DEVNULL,timeout=8))[0]['State'];assert before['Running']
r=subprocess.run(b+['exec','-i',cid,'node','--input-type=module','-e',p['code']],input=json.dumps(p['source']).encode(),stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=30)
after=json.loads(subprocess.check_output(b+['inspect',cid],stderr=subprocess.DEVNULL,timeout=8))[0]['State']
assert r.returncode==0 and r.stdout.strip()==b'ok' and (before['Pid'],before['StartedAt'])==(after['Pid'],after['StartedAt'])
print(json.dumps({'status':'sftp_policy_preflight_verified'}))
'''
cmd='sudo -n /usr/bin/python3 -I -S -B -c '+shlex.quote(remote)
try:
 r=subprocess.run(['ssh','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ConnectTimeout=8','-o','LogLevel=ERROR',CTRL['sshAlias'],cmd],
  input=json.dumps({'cid':current['cid'],'code':node,'source':value}).encode(),stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=45)
 result=json.loads(r.stdout);assert r.returncode==0 and result=={'status':'sftp_policy_preflight_verified'};print(json.dumps(result))
except Exception:print(json.dumps({'status':'sftp_policy_preflight_unverified'}));raise SystemExit(1)
