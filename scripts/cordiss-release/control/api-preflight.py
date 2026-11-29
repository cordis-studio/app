import sys as _control_sys
from pathlib import Path as _ControlPath
_control_sys.path.insert(0, str(_ControlPath(__file__).resolve().parent))
from control_runtime import CTRL, install_ssh_wrapper
install_ssh_wrapper()
#!/usr/bin/env python3
"""Verify the current user task and SFTP metadata without exposing them."""
import json,os,shlex,stat,subprocess
from pathlib import Path
ROOT=Path(__file__).resolve().parent
def read_private(path):
 fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC)
 with os.fdopen(fd,'r') as f:
  s=os.fstat(f.fileno());assert stat.S_ISREG(s.st_mode) and s.st_uid==os.getuid() and stat.S_IMODE(s.st_mode)==0o600
  return json.load(f)
session=read_private(ROOT/'session-private.json');saved=read_private(ROOT/'source-public.json')
remote=r'''# CORDISS_CONTROL_REQUIRED
import json as _control_json,sys as _control_sys
CTRL=_control_json.loads(_control_sys.argv.pop())

import collections,http.client,json,sys,urllib.parse
p=json.load(sys.stdin);origin=CTRL['origin'];host=urllib.parse.urlparse(origin).netloc
def call(method,path,body=None):
 c=http.client.HTTPConnection('127.0.0.1',13080,timeout=20)
 try:
  headers={'Host':host,'Origin':origin,'Cookie':p['cookie'],'Cache-Control':'no-store'}
  if body is not None:headers['Content-Type']='application/json'
  c.request(method,path,json.dumps(body).encode() if body is not None else None,headers)
  r=c.getresponse();raw=r.read(2*1024*1024+1);assert len(raw)<=2*1024*1024
  return r.status,json.loads(raw)
 finally:c.close()
out={'status':'api_preflight_incomplete'}
try:
 task_path='/v1/plugins/tasks/user/'+urllib.parse.quote(p['principal'],safe='')+'/items'
 status,value=call('GET',task_path);out['taskHttpStatus']=status
 if status==200 and isinstance(value,list):
  out['taskCounts']=dict(collections.Counter(x.get('status','unknown') for x in value if isinstance(x,dict)))
  out['taskListReadable']=True
 else:out['taskListReadable']=False
 status,value=call('POST','/v1/actions/external-storage.sftp-details',{'input':{'id':p['source']['id']}})
 out['sftpDetailsHttpStatus']=status
 current=value.get('result') if isinstance(value,dict) else None
 if status==200 and isinstance(current,dict):
  fields=('id','host','port','username','fingerprint','publicKey','revision')
  out['sftpChangedFields']=[k for k in fields if current.get(k)!=p['source'].get(k)]
  out['sftpConnectionUnchanged']=all(current.get(k)==p['source'].get(k) for k in fields)
  out['sftpPolicyActive']=current.get('enabled') is True and current.get('policyStatus')=='active'
 out['status']='api_preflight_complete'
except Exception:pass
print(json.dumps(out,sort_keys=True))
'''
cmd='sudo -n /usr/bin/python3 -I -S -B -c '+shlex.quote(remote)
try:
 payload={'principal':session['principal'],'cookie':session['cookie'],'source':saved['source']}
 r=subprocess.run(['ssh','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ConnectTimeout=8','-o','LogLevel=ERROR',CTRL['sshAlias'],cmd],
  input=json.dumps(payload).encode(),stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=35)
 result=json.loads(r.stdout);assert r.returncode==0 and result.get('status')=='api_preflight_complete'
 print(json.dumps(result,sort_keys=True))
except Exception:print(json.dumps({'status':'api_preflight_unverified'}));raise SystemExit(1)
