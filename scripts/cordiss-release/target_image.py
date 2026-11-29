"""Verify a complete-source image locally and on the unchanged NAS."""
from __future__ import annotations
import base64,hashlib,json,os,pathlib,re,shlex,shutil,stat,subprocess,sys
from pathlib import Path
from core import ReleaseError,digest,read_json,require,write_json
from nas import owned_file

VERIFY_NODE=r'''import assert from 'node:assert/strict';import {createHash} from 'node:crypto';import {readFile,lstat} from 'node:fs/promises';
import {verifySftpDependencySeal} from '/app/src/sftp-dependency-seal.js';import {verifyGoogleOnlyRelease} from '/app/scripts/verify-google-only-release.mjs';
import {createLocalPluginCatalog} from '@cordiss/plugin-sdk/host/local';import {readLocalPlugin} from '/app/packages/plugin-sdk/sdk/local-package.mjs';import * as backend from '/app/plugins/proxy-services/dist/backend.mjs';
let raw='';for await(const part of process.stdin)raw+=part;const p=JSON.parse(raw),hash=x=>createHash('sha256').update(x).digest('hex');let failed=[];
for(const [name,expected] of Object.entries(p.files)){try{const bytes=await readFile('/app/'+name);if(hash(bytes)!==expected)failed.push(name);if(p.markers.some(marker=>bytes.includes(marker)))failed.push('demo:'+name)}catch{failed.push(name)}}
for(const [name,expected] of Object.entries(p.assets)){try{if(hash(await readFile('/app/dist/'+name))!==expected)failed.push('dist/'+name)}catch{failed.push('dist/'+name)}}
let packageMatches={};for(const [plugin,files] of [['proxy-services',p.proxyFiles],['media-subscriptions',p.mediaFiles]]){let matches=Object.keys(files).length>0;for(const [name,expected] of Object.entries(files)){try{if(hash(await readFile('/app/plugins/'+plugin+'/'+name))!==expected)matches=false}catch{matches=false}}packageMatches[plugin]=matches;if(p.strict&&Object.keys(files).length&&!matches)failed.push(plugin)}
await verifySftpDependencySeal();const release=await verifyGoogleOnlyRelease({releaseRoot:'/app',preflightPath:'/run/cordiss-preflight.mjs'});assert.equal(release.gatewayPort,18444);assert.equal(release.gatewayCertificateSha256,p.certificate);
const managedPolicy=JSON.parse(await readFile('/app/scripts/release-managed-plugins.json','utf8'));assert.equal(managedPolicy.version,1);assert.deepEqual(managedPolicy.plugins,p.managed);
assert.equal(backend.internalProxyGatewayResolutionContractVersion,1);assert.equal(backend.internalProxyGoogleDnsTcpContractVersion,1);assert.equal(backend.internalProxyGatewayImageResolutionContractVersion,1);
const {manifest}=await readLocalPlugin('/app/plugins/proxy-services');const catalog=createLocalPluginCatalog({mountBackend:async()=>{}});const item=await catalog.prepare('/app/plugins/proxy-services',{trusted:true,permissions:manifest.permissions,scopes:manifest.routeScopes});const proxyRevisionMatches=p.revision===null||item.revision===p.revision&&hash(JSON.stringify(manifest))===p.proxyManifest;
const managedChanged=[],managedUnavailable=[],managedRevisions={};for(const [id,expected] of Object.entries(p.managed)){let found=false;for(const directory of ['/app/plugins/'+id,'/app/packages/plugin-sdk/example','/app/examples/dashboard-plugin']){try{const value=await readLocalPlugin(directory);if(value.manifest.id!==id)continue;const next=await catalog.prepare(directory,{trusted:true,permissions:value.manifest.permissions,scopes:value.manifest.routeScopes});managedRevisions[id]={revision:next.revision,hasBrowser:Boolean(next.client)};if(next.revision!==expected)managedChanged.push(id);found=true;break}catch{}}if(!found)managedUnavailable.push(id)}await catalog.dispose();
console.log(JSON.stringify({status:failed.length||p.strict&&!proxyRevisionMatches?'candidate_mismatch':'candidate_verified',sourceFiles:Object.keys(p.files).length,staticFiles:Object.keys(p.assets).length,mismatchCount:failed.length,sftpSeal:true,egressSeal:true,proxyRevisionMatches,installedPluginPackageMatches:packageMatches,managedChanged,managedUnavailable,managedRevisions}));if(failed.length||p.strict&&!proxyRevisionMatches)process.exitCode=1;'''

def payload(build,profile,base,strict_static=False):
 if not profile.get('context') or not base:
  return {'files':build['sourceFiles'],'assets':{},'proxyFiles':{},'mediaFiles':{},'revision':None,'proxyManifest':None,'strict':False,'managed':profile.get('managedBaseline',{}),
          'certificate':build['certificate'],'markers':['cordiss.demo.sftp-remap','demo-admin','demo-viewer','demoHostMetricsSensors']}
 context=read_json(owned_file(profile['context']));proxy=read_json(owned_file(context['provenance']))['entries']['candidate'];media=read_json(owned_file(context['mediaCurrent']))
 seal=Path(base)/'candidate-fixed/google-only-release.json'
 if not seal.exists():seal=Path(base)/'candidate-fixed/overlay/scripts/google-only-release.json'
 if not seal.exists():
  require(not strict_static,'static_cache_unverified');old={}
 else:
  receipt=read_json(Path(base)/'candidate-fixed/target-release-image.json');require(digest(seal)==receipt['manifestSha256'],'static_cache_unverified');old=read_json(seal)['files']
 if not build.get('staticCache',{}).get('assets'):
  require(not strict_static,'static_cache_unverified');assets={}
 else:
  assets={k[len('dist/'):]:v for k,v in old.items() if k.startswith('dist/assets/')}
  if strict_static:assets={k[len('dist/'):]:v for k,v in old.items() if k.startswith('dist/')}
 return {'files':build['sourceFiles'],'assets':assets,'proxyFiles':proxy['packageFilesSha256'],'mediaFiles':media['files'],
         'revision':proxy['sdkRevision'],'proxyManifest':proxy['normalizedManifestSha256'],'certificate':build['certificate'],'strict':strict_static,'managed':profile.get('managedBaseline',{}),
         'markers':['cordiss.demo.sftp-remap','demo-admin','demo-viewer','demoHostMetricsSensors']}

def local_verify(build,profile,base,root,strict_static=False):
 request=payload(build,profile,base,strict_static);d=['docker','--context',build['dockerContext']]
 shell='cp /app/scripts/nas-storage-preflight.mjs /run/cordiss-preflight.mjs && chmod 644 /run/cordiss-preflight.mjs && exec node --input-type=module -e "$1"'
 try:r=subprocess.run(d+['run','--rm','-i','--network','none','--read-only','--tmpfs','/run:rw,mode=755','--user','0:0',
  '--entrypoint','sh',build['tag'],'-c',shell,'sh',VERIFY_NODE],input=json.dumps(request).encode(),stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=120)
 except (OSError,subprocess.TimeoutExpired):raise ReleaseError('local_image_unverified') from None
 try:value=json.loads(r.stdout)
 except ValueError:raise ReleaseError('local_image_unverified') from None
 require(r.returncode==0 and value.get('status')=='candidate_verified','local_image_mismatch')
 build['managedRevisions']=value['managedRevisions'];build['managedUnavailable']=value['managedUnavailable']
 seal=subprocess.check_output(d+['run','--rm','--network','none','--read-only','--entrypoint','cat',build['tag'],'/app/scripts/google-only-release.json'],timeout=30)
 folder=root/'candidate-fixed';folder.mkdir(mode=0o700);(folder/'google-only-release.json').write_bytes(seal);os.chmod(folder/'google-only-release.json',0o600)
 source=root/'context/scripts/nas-storage-preflight.mjs';shutil.copyfile(source,folder/'preflight.mjs');os.chmod(folder/'preflight.mjs',0o600)
 cache=root/'static-cache';cache.mkdir(mode=0o700);cid=subprocess.check_output(d+['create','--network','none','--read-only','--entrypoint','/bin/true',build['tag']],timeout=30,text=True).strip()
 require(re.fullmatch(r'[a-f0-9]{64}',cid) is not None,'local_image_unverified')
 try:
  result=subprocess.run(d+['cp',cid+':/app/dist/assets',str(cache/'assets')],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=60);require(result.returncode==0,'local_image_unverified')
 finally:subprocess.run(d+['rm','-v',cid],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=20)
 image_seal=json.loads(seal);expected={k[len('dist/assets/'):]:v for k,v in image_seal['files'].items() if k.startswith('dist/assets/')}
 require(expected and all((cache/'assets'/n).is_file() and not (cache/'assets'/n).is_symlink() and digest(cache/'assets'/n)==h for n,h in expected.items()),'local_image_unverified')
 build['manifestSha256']=hashlib.sha256(seal).hexdigest();build['request']=request
 return value

def transfer(adapter,build,root):
 local=json.loads(subprocess.check_output(['docker','--context',build['dockerContext'],'image','inspect',build['image']],timeout=30))[0]
 keys=('User','WorkingDir','Entrypoint','Cmd','Env','Labels','Healthcheck','Volumes','ExposedPorts')
 metadata={'layers':local['RootFS']['Layers'],'architecture':local['Architecture'],'os':local['Os'],
           'config':{key:local.get('Config',{}).get(key) for key in keys}}
 existing=r'''
import json,os,subprocess,sys
p=json.load(sys.stdin);b=[p['cli'],'--config','/data/cordiss/ops/.empty-docker-config','--host','unix:///run/docker.sock'];old=json.loads(subprocess.check_output(b+['inspect',p['cid']],stderr=subprocess.DEVNULL,timeout=10))[0]
assert old['Image']==p['old'] and old['State']['Running'] and not os.path.lexists('/data/cordiss/ops/nas-maintenance.gate')
r=subprocess.run(b+['image','ls','-q','--no-trunc','--filter','label=io.cordiss.git-revision='+p['commit']],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=15)
assert r.returncode==0;found=None
for ident in set(r.stdout.decode().split()):
 x=json.loads(subprocess.check_output(b+['image','inspect',ident],stderr=subprocess.DEVNULL,timeout=10))[0];m=p['metadata'];c=x.get('Config',{})
 if x.get('Architecture')==m['architecture'] and x.get('Os')==m['os'] and x.get('RootFS',{}).get('Layers')==m['layers'] and all(c.get(k)==v for k,v in m['config'].items()):found=x['Id'];break
print(json.dumps({'status':'image_presence_checked','image':found}))
'''
 present=adapter.ssh_json(existing,{'cli':adapter.host['dockerCli'],'cid':adapter.live_cid,'old':adapter.live_image,'commit':build['commit'],'metadata':metadata},timeout=40)
 require(present.get('status')=='image_presence_checked','target_unverified')
 if isinstance(present.get('image'),str) and re.fullmatch(r'sha256:[a-f0-9]{64}',present['image']):
  build['targetImage']=present['image'];write_json(root/'image-load-receipt.json',{'version':1,'status':'candidate_already_present','image':build['targetImage']},exclusive=True)
  return {'status':'candidate_already_present','image':build['targetImage']}
 image_tar=root/'full-source-image.tar';d=['docker','--context',build['dockerContext']]
 try:r=subprocess.run(d+['image','save','-o',str(image_tar),build['tag']],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=180)
 except (OSError,subprocess.TimeoutExpired):raise ReleaseError('image_archive_unverified') from None
 require(r.returncode==0 and image_tar.is_file(),'image_archive_unverified');os.chmod(image_tar,0o600)
 size=image_tar.stat().st_size;sha=digest(image_tar);volume=adapter.host['volumeId']
 require(re.fullmatch(r'[a-f0-9]{32}',volume) is not None,'target_unverified')
 staging_root='/run/cordiss-volume-'+volume;stage=staging_root+'/cordiss-image-stage-'+adapter.runid
 capacity=r'''
import json,os,stat,subprocess,sys
p=json.load(sys.stdin);b=[p['cli'],'--config','/data/cordiss/ops/.empty-docker-config','--host','unix:///run/docker.sock'];x=json.loads(subprocess.check_output(b+['inspect',p['cid']],stderr=subprocess.DEVNULL,timeout=10))[0]
assert x['Image']==p['image'] and x['State']['Running'] and not os.path.lexists('/data/cordiss/ops/nas-maintenance.gate')
root=p['stagingRoot'];info=os.lstat(root);mapper=os.stat('/dev/mapper/cordiss-volume-'+p['volumeId'])
mounts=[line for line in open('/proc/self/mountinfo') if line.split(' - ')[0].split()[4]==root]
assert stat.S_ISDIR(info.st_mode) and info.st_uid==0 and not info.st_mode&0o022 and stat.S_ISBLK(mapper.st_mode) and info.st_dev==mapper.st_rdev and len(mounts)==1 and mounts[0].split(' - ')[1].split()[0]=='ext4'
a=os.statvfs('/data/docker_data');bfs=os.statvfs(root);free=lambda v:v.f_bavail*v.f_frsize
same=os.stat('/data/docker_data').st_dev==info.st_dev
ok=free(a)>2*p['bytes']+384*1024**2 if same else free(a)>p['bytes']+384*1024**2 and free(bfs)>p['bytes']+128*1024**2
print(json.dumps({'status':'capacity_checked','sufficient':bool(ok)}))
'''
 check=adapter.ssh_json(capacity,{'cli':adapter.host['dockerCli'],'cid':adapter.live_cid,'image':adapter.live_image,'bytes':size,
                                  'stagingRoot':staging_root,'volumeId':volume},timeout=30)
 require(check.get('status')=='capacity_checked' and check.get('sufficient') is True,'insufficient_target_space')
 write_json(root/'image-load-intent.json',{'version':1,'status':'load_outcome_unknown','image':build['image'],'tag':build['tag'],'sha256':sha,'bytes':size,'stage':stage},exclusive=True)
 remote=r'''
import base64,hashlib,json,os,re,stat,subprocess,sys
tag,image,cid,old,sha,size,stage,cli,encoded=sys.argv[1:];size=int(size);expected=json.loads(base64.urlsafe_b64decode(encoded).decode())
assert re.fullmatch(r'cordiss-full-source-[a-f0-9]{32}:candidate',tag) and re.fullmatch(r'sha256:[a-f0-9]{64}',image) and re.fullmatch(r'[a-f0-9]{64}',cid) and re.fullmatch(r'[a-f0-9]{64}',sha)
match=re.fullmatch(r'/run/cordiss-volume-([a-f0-9]{32})/cordiss-image-stage-[a-f0-9]{32}',stage);assert match and 0<size<2*1024**3
b=[cli,'--config','/data/cordiss/ops/.empty-docker-config','--host','unix:///run/docker.sock']
def inspect(kind,name):return json.loads(subprocess.check_output(b+[kind,'inspect',name],stderr=subprocess.DEVNULL,timeout=10))[0]
before=inspect('container',cid);assert before['Image']==old and before['State']['Running'] and before['State'].get('Health',{}).get('Status')=='healthy' and not os.path.lexists('/data/cordiss/ops/nas-maintenance.gate')
assert subprocess.run(b+['image','inspect',tag],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=10).returncode!=0
root=os.path.dirname(stage);opsinfo=os.lstat(root);mapper=os.stat('/dev/mapper/cordiss-volume-'+match.group(1))
mounts=[line for line in open('/proc/self/mountinfo') if line.split(' - ')[0].split()[4]==root]
assert stat.S_ISDIR(opsinfo.st_mode) and opsinfo.st_uid==0 and not opsinfo.st_mode&0o022 and stat.S_ISBLK(mapper.st_mode) and opsinfo.st_dev==mapper.st_rdev and len(mounts)==1 and mounts[0].split(' - ')[1].split()[0]=='ext4'
data=os.statvfs('/data/docker_data');ops=os.statvfs(root);free=lambda x:x.f_bavail*x.f_frsize
if os.stat('/data/docker_data').st_dev==opsinfo.st_dev:assert free(data)>2*size+384*1024**2
else:assert free(data)>size+384*1024**2 and free(ops)>size+128*1024**2
os.mkdir(stage,0o700);path=stage+'/image.tar'
try:
 fd=os.open(path,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o600);h=hashlib.sha256();total=0
 try:
  while True:
   chunk=sys.stdin.buffer.read(1024*1024)
   if not chunk:break
   total+=len(chunk);assert total<=size;h.update(chunk);view=memoryview(chunk)
   while view:n=os.write(fd,view);assert n>0;view=view[n:]
  os.fsync(fd)
 finally:os.close(fd)
 assert total==size and h.hexdigest()==sha
 result=subprocess.run(b+['image','load','-i',path],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=180);assert result.returncode==0
 loaded=inspect('image',tag);config=loaded.get('Config',{})
 assert loaded.get('Architecture')==expected['architecture'] and loaded.get('Os')==expected['os'] and loaded.get('RootFS',{}).get('Layers')==expected['layers'] and all(config.get(k)==v for k,v in expected['config'].items())
 after=inspect('container',cid);assert after['Image']==old and after['State']['Running'] and (before['State']['Pid'],before['State']['StartedAt'])==(after['State']['Pid'],after['State']['StartedAt'])
 print(json.dumps({'status':'candidate_loaded','image':loaded['Id'],'oldGenerationUnchanged':True}))
finally:
 try:os.unlink(path)
 except FileNotFoundError:pass
 try:os.rmdir(stage)
 except OSError:pass
'''
 encoded=base64.urlsafe_b64encode(json.dumps(metadata,separators=(',',':')).encode()).decode()
 command='sudo -n /usr/bin/python3 -I -S -B -c '+shlex.quote(remote)+' '+' '.join(shlex.quote(str(x)) for x in (build['tag'],build['image'],adapter.live_cid,adapter.live_image,sha,size,stage,adapter.host['dockerCli'],encoded))
 try:
  with image_tar.open('rb') as stream:r=subprocess.run(['ssh','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ConnectTimeout=8','-o','LogLevel=ERROR',adapter.context['sshAlias'],command],stdin=stream,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=300)
  value=json.loads(r.stdout);require(r.returncode==0 and value.get('status')=='candidate_loaded' and isinstance(value.get('image'),str) and re.fullmatch(r'sha256:[a-f0-9]{64}',value['image']),'target_load_unverified')
 except (OSError,ValueError,subprocess.TimeoutExpired):raise ReleaseError('target_load_unverified') from None
 build['targetImage']=value['image'];write_json(root/'image-load-receipt.json',{'version':1,'status':'candidate_loaded','image':build['targetImage'],'tag':build['tag']},exclusive=True)
 return value

def target_verify(adapter,build,root):
 request=build['request'];request.update({'image':build['targetImage'],'cid':adapter.live_cid,'old':adapter.live_image,'code':VERIFY_NODE,'dockerCli':adapter.host['dockerCli'],'preflightSource':adapter.host['preflightSource'],'commit':build['commit']})
 remote=r'''
import hashlib,json,os,re,stat,subprocess,sys
p=json.load(sys.stdin);b=[p['dockerCli'],'--config','/data/cordiss/ops/.empty-docker-config','--host','unix:///run/docker.sock']
def inspect(kind,name):return json.loads(subprocess.check_output(b+[kind,'inspect',name],stderr=subprocess.DEVNULL,timeout=10))[0]
before=inspect('container',p['cid']);image=inspect('image',p['image']);assert before['Image']==p['old'] and before['State']['Running'] and before['State'].get('Health',{}).get('Status')=='healthy' and image['Architecture']=='arm64' and image['Os']=='linux' and (image.get('Config',{}).get('Labels') or {}).get('io.cordiss.git-revision')==p['commit']
assert not os.path.lexists('/data/cordiss/ops/nas-maintenance.gate')
args=b+['run','--rm','-i','--network','none','--read-only','--user','1000:1000','--cap-drop','ALL','--security-opt','no-new-privileges','--no-healthcheck',
 '--label','io.cordiss.fixture=full-source-verify','--mount','type=bind,src='+p['preflightSource']+',dst=/run/cordiss-preflight.mjs,readonly',
 '--entrypoint','node',p['image'],'--input-type=module','-e',p['code']]
r=subprocess.run(args,input=json.dumps(p).encode(),stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=100);value=json.loads(r.stdout);assert r.returncode==0 and value.get('status')=='candidate_verified'
after=inspect('container',p['cid']);assert after['Image']==p['old'] and after['State']['Running'] and (before['State']['Pid'],before['State']['StartedAt'])==(after['State']['Pid'],after['State']['StartedAt'])
print(json.dumps({'status':'target_image_verified','sourceFiles':value['sourceFiles'],'staticFiles':value['staticFiles'],'sftpSeal':True,'egressSeal':True,'proxyRevisionMatches':value['proxyRevisionMatches'],'managedChanged':value['managedChanged'],'managedUnavailable':value['managedUnavailable'],'managedRevisions':value['managedRevisions'],'oldGenerationUnchanged':True}))
'''
 value=adapter.ssh_json(remote,request,timeout=120);require(value.get('status')=='target_image_verified' and value.get('managedRevisions')==build.get('managedRevisions'),'target_image_unverified')
 write_json(root/'candidate-fixed/target-release-image.json',{'version':1,'method':'full-source','targetConfigId':build['targetImage'],
  'localImageId':build['image'],'manifestSha256':build['manifestSha256'],'gitCommit':build['commit']},exclusive=True)
 return value
