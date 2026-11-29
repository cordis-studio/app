"""Build a complete committed Git tree, with verified dependency/asset caches."""
from __future__ import annotations
import base64,hashlib,json,os,pathlib,re,shutil,stat,subprocess,tarfile,urllib.parse,uuid
from pathlib import Path
from core import ReleaseError,digest,read_json,require,write_json
from nas import owned_file

SKIP_DIRS={'.git','node_modules','dist','data','work','outputs','test','tests','__tests__','fixtures','__fixtures__','demo'}
SKIP_EXT=('.pem','.key','.p12','.pfx','.crt','.db','.sqlite','.sqlite-wal','.sqlite-shm','.log','.map')

def runtime_source(name):
 if name in ('package.json','package-lock.json'):return True
 parts=name.split('/');leaf=parts[-1]
 if len(parts)<2 or parts[0] not in ('src','web','packages','plugins','examples','scripts'):return False
 if parts[0]=='scripts' and (parts[1]=='cordiss-release' or leaf.startswith('test-') or leaf=='run-regression.mjs' or
                             leaf.startswith('verify-') and leaf!='verify-google-only-release.mjs'):return False
 if any(x in SKIP_DIRS or x.startswith('.') for x in parts[1:-1]):return False
 if leaf.startswith('.') or leaf=='demo-storage.js' or leaf.lower().endswith(SKIP_EXT):return False
 if re.search(r'\.(?:test|spec)\.[cm]?[jt]sx?$',leaf):return False
 return True

def run(args,*,cwd=None,input=None,timeout=120,env=None,log=None):
 try:
  p=subprocess.run(args,cwd=cwd,input=input,stdout=log if log is not None else subprocess.PIPE,
                   stderr=log if log is not None else subprocess.PIPE,timeout=timeout,env=env)
 except (OSError,subprocess.TimeoutExpired):raise ReleaseError('local_command_unverified') from None
 require(p.returncode==0,'local_command_failed')
 return p.stdout

def source_context(repo,ref,root):
 require(isinstance(ref,str) and ref and not ref.startswith('-') and '\n' not in ref,'git_revision_invalid')
 commit=run(['git','-C',str(repo),'rev-parse','--verify',ref+'^{commit}'],timeout=20).decode().strip()
 require(re.fullmatch(r'[a-f0-9]{40}|[a-f0-9]{64}',commit) is not None,'git_revision_invalid')
 raw=run(['git','-C',str(repo),'ls-tree','-rz','--full-tree',commit],timeout=30)
 names=[]
 for entry in raw.split(b'\0'):
  if not entry:continue
  meta,path=entry.split(b'\t',1);mode,kind,_=meta.decode().split();name=path.decode('utf-8')
  parts=name.split('/')
  require(kind=='blob' and mode in ('100644','100755') and not name.startswith('/') and '\\' not in name and
          all(x not in ('','.','..') for x in parts) and all(32<=ord(c)!=127 for c in name),'git_source_unsafe')
  if not any(x in ('test','tests','fixtures','__fixtures__') for x in parts):
   require(not any(x in ('data','node_modules') or x.startswith('.env') for x in parts) and not name.lower().endswith(SKIP_EXT),'git_source_sensitive')
  names.append(name)
 require(names and all(x in names for x in ('package.json','package-lock.json','Dockerfile.nas','.dockerignore')),'git_source_incomplete')
 archive=root/'git-source.tar';fd=os.open(archive,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o600)
 with os.fdopen(fd,'wb') as output:run(['git','-C',str(repo),'archive','--format=tar',commit],timeout=60,log=output)
 context=root/'context';context.mkdir(mode=0o700);expected=set(names);found=set()
 with tarfile.open(archive,'r') as tar:
  for member in tar:
   path=Path(member.name);require(not path.is_absolute() and '..' not in path.parts,'git_source_unsafe')
   if member.isdir():continue
   require(member.isfile() and member.name in expected and member.name not in found,'git_source_unsafe')
   source=tar.extractfile(member);require(source is not None,'git_source_unsafe');data=source.read();target=context/member.name
   target.parent.mkdir(parents=True,exist_ok=True);fd=os.open(target,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o755 if member.mode&0o111 else 0o644)
   with os.fdopen(fd,'wb') as out:out.write(data)
   found.add(member.name)
 require(found==expected,'git_source_incomplete')
 markers=(b'cordiss.demo.sftp-remap',b'demo-admin',b'demo-viewer',b'demoHostMetricsSensors')
 for name in (n for n in names if runtime_source(n)):
  data=(context/name).read_bytes();require(not any(marker in data for marker in markers),'demo_data_detected')
 source_manifest={n:digest(context/n) for n in names if runtime_source(n)}
 dirty=subprocess.run(['git','-C',str(repo),'status','--porcelain','--untracked-files=no'],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=20).stdout!=b''
 return commit,context,source_manifest,dirty

def matches_platform(item,name):
 def allows(values,wanted):
  if not values:return True
  negatives={x[1:] for x in values if x.startswith('!')};positive={x for x in values if not x.startswith('!')}
  return wanted not in negatives and (not positive or wanted in positive)
 return allows(item.get('os'),'linux') and allows(item.get('cpu'),'arm64') and allows(item.get('libc'),'glibc') and 'linux-arm64-musl' not in name

def npm_cache(context,profile,root):
 lock=read_json(context/'package-lock.json');require(isinstance(lock.get('packages'),dict),'npm_lock_invalid')
 user_cache=Path.home()/'.npm/_cacache/content-v2';persistent=Path(profile.get('npmCache',str(Path.home()/'.cache/cordiss-release/npm'))).expanduser().absolute()
 persistent.mkdir(parents=True,exist_ok=True,mode=0o700);destination=context/'.cordiss-npm-cache/_cacache/content-v2';copied=set();fetched=0
 for name,item in lock['packages'].items():
  value=item.get('integrity');url=item.get('resolved','')
  if not value or not url.startswith(('https://','http://')):continue
  parsed=urllib.parse.urlsplit(url);require(parsed.scheme=='https' and parsed.hostname=='registry.npmjs.org' and not parsed.username and not parsed.password and not parsed.query and not parsed.fragment,'npm_source_unverified')
  if not matches_platform(item,name):continue
  try:algorithm,encoded=value.split('-',1);raw=base64.b64decode(encoded,validate=True)
  except (ValueError,TypeError):raise ReleaseError('npm_lock_invalid') from None
  require(algorithm=='sha512' and len(raw)==64,'npm_lock_invalid');h=raw.hex();relative=Path(algorithm)/h[:2]/h[2:4]/h[4:]
  if relative in copied:continue
  candidates=[persistent/'_cacache/content-v2'/relative,user_cache/relative];source=next((p for p in candidates if p.is_file() and not p.is_symlink()),None)
  if source is None:
   env={k:v for k,v in os.environ.items() if not re.search(r'(?:TOKEN|PASSWORD|SECRET|AUTH)',k,re.I) and not k.lower().startswith('npm_config_')}
   env.update({'NPM_CONFIG_USERCONFIG':'/dev/null','NPM_CONFIG_GLOBALCONFIG':'/dev/null'})
   log=root/'npm-fetch.log'
   with log.open('ab') as output:
    os.chmod(log,0o600);run(['npm','cache','add',url,'--cache',str(persistent),'--no-audit','--no-fund'],cwd=root,timeout=120,env=env,log=output)
   source=persistent/'_cacache/content-v2'/relative;require(source.is_file() and not source.is_symlink(),'npm_cache_missing',name);fetched+=1
  data=source.read_bytes();require(hashlib.sha512(data).digest()==raw,'npm_cache_corrupt',name)
  saved=persistent/'_cacache/content-v2'/relative
  if not saved.exists():
   saved.parent.mkdir(parents=True,exist_ok=True)
   try:
    fd=os.open(saved,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o600)
    with os.fdopen(fd,'wb') as out:out.write(data)
   except FileExistsError:require(saved.is_file() and not saved.is_symlink() and hashlib.sha512(saved.read_bytes()).digest()==raw,'npm_cache_corrupt',name)
  target=destination/relative;target.parent.mkdir(parents=True,exist_ok=True);target.write_bytes(data);copied.add(relative)
 return {'tarballs':len(copied),'fetched':fetched}

def static_cache(context,base,profile):
 if not base:return {'assets':0,'status':'not_configured'}
 base=Path(base)
 if not (base/'candidate-fixed/target-release-image.json').is_file():return {'assets':0,'status':'not_available'}
 receipt=read_json(base/'candidate-fixed/target-release-image.json')
 seal=base/'candidate-fixed/google-only-release.json'
 if not seal.exists():seal=base/'candidate-fixed/overlay/scripts/google-only-release.json'
 if not seal.is_file():return {'assets':0,'status':'not_available'}
 require(digest(seal)==receipt['manifestSha256'],'static_cache_unverified');release=read_json(seal)
 static=Path(profile.get('staticCache',str(base/'candidate-fixed/overlay/dist')))
 if not (static/'assets').is_dir():return {'assets':0,'status':'not_available'}
 dest=context/'.cordiss-static-cache/assets';dest.mkdir(parents=True)
 count=0
 for name,expected in release.get('files',{}).items():
  if not name.startswith('dist/assets/'):continue
  leaf=name.removeprefix('dist/assets/');require('/' not in leaf and re.fullmatch(r'[A-Za-z0-9_.-]+\.(?:js|css)',leaf),'static_cache_unverified')
  source=static/'assets'/leaf;require(source.is_file() and not source.is_symlink() and digest(source)==expected,'static_cache_unverified')
  data=source.read_bytes();require(not any(x in data for x in (b'cordiss.demo.sftp-remap',b'demo-admin',b'demo-viewer',b'demoHostMetricsSensors')),'demo_data_detected')
  (dest/leaf).write_bytes(data);count+=1
 return {'assets':count,'status':'verified'}

def build(repo,ref,root,profile,journal,run_step):
 commit,context,manifest,dirty=run_step(journal,'git-source',lambda:source_context(repo,ref,root))
 cache=run_step(journal,'npm-cache',lambda:npm_cache(context,profile,root));assets=run_step(journal,'static-cache',lambda:static_cache(context,profile.get('baseRelease'),profile))
 dc=profile.get('dockerContext','colima-cordiss-fullbuild');runtime=profile.get('runtimeBase','cordiss-nas-runtime-base:node22-bookworm-arm64')
 require(isinstance(dc,str) and re.fullmatch(r'[A-Za-z0-9_.-]+',dc) and isinstance(runtime,str) and re.fullmatch(r'[A-Za-z0-9_.:/-]+',runtime),'profile_unverified')
 inspected=subprocess.run(['docker','--context',dc,'image','inspect',runtime],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=30)
 if inspected.returncode:
  runtime='node:22-bookworm-slim@sha256:e9f565d32859f0cbfb52125eafe8be39390f24dac302dc3cdf566e8ba3ab21ee'
  fallback=True
 else:
  image=json.loads(inspected.stdout)[0];require(image.get('Architecture')=='arm64' and image.get('Id')==profile.get('runtimeBaseId',image.get('Id')),'runtime_base_unverified');fallback=False
  check="test ! -e /app && test -x /usr/bin/cc && test -x /usr/bin/openssl && test -x /usr/bin/setpriv"
  run(['docker','--context',dc,'run','--rm','--network','none','--read-only','--entrypoint','sh',runtime,'-c',check],timeout=30)
 for base_image in ('node:22-bookworm-slim@sha256:e9f565d32859f0cbfb52125eafe8be39390f24dac302dc3cdf566e8ba3ab21ee',
                    'metacubex/mihomo:v1.19.15@sha256:da91cd45f1c96fe964982d7bcf3e7252d122022c65694365f3cd36c76e2d2ebd'):
  available=subprocess.run(['docker','--context',dc,'image','inspect',base_image],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=30)
  if available.returncode:run(['docker','--context',dc,'pull',base_image],timeout=300)
 cert=profile.get('certificateSha')
 if cert is None and profile.get('context'):
  target=read_json(owned_file(profile['context']));tls=read_json(owned_file(target['tlsPlan']));cert=tls.get('certificateSha256')
 require(isinstance(cert,str) and re.fullmatch(r'[a-f0-9]{64}',cert),'certificate_unverified')
 managed=profile.get('managedBaseline',{})
 require(isinstance(managed,dict) and len(managed)<=128 and all(isinstance(k,str) and len(k)<=63 and re.fullmatch(r'[a-z0-9]+(?:-[a-z0-9]+)*',k) and isinstance(v,str) and re.fullmatch(r'[a-f0-9]{64}',v) for k,v in managed.items()),'plugin_baseline_unverified')
 encoded=base64.urlsafe_b64encode(json.dumps(managed,separators=(',',':')).encode()).decode().rstrip('=')
 tag='cordiss-full-source-'+uuid.uuid4().hex+':candidate';env={**os.environ,'DOCKER_BUILDKIT':'0'};log=root/'build.log'
 with log.open('xb') as output:
  os.chmod(log,0o600)
  args=['docker','--context',dc,'build','--network','host' if fallback else 'none','--pull=false',
   '--build-arg','CORDISS_RUNTIME_BASE='+runtime,'--build-arg','CORDISS_GATEWAY_CERT_SHA='+cert,
   '--build-arg','CORDISS_RELEASE_MANAGED='+encoded,'--build-arg','CORDISS_GIT_COMMIT='+commit,'--tag',tag,'-f','Dockerfile.nas','.']
  if fallback:
   proxy=urllib.parse.urlsplit(os.environ.get('https_proxy') or os.environ.get('HTTPS_PROXY') or '')
   if dc.startswith('colima-') and proxy.hostname in ('127.0.0.1','localhost') and proxy.port and not proxy.username and not proxy.password:
    url='http://192.168.5.2:'+str(proxy.port);args.extend(['--build-arg','http_proxy='+url,'--build-arg','https_proxy='+url])
  run_step(journal,'full-source-build',lambda:run(args,cwd=context,timeout=900,env=env,log=output))
 image=json.loads(run(['docker','--context',dc,'image','inspect',tag],timeout=30))[0]
 require(image.get('Architecture')=='arm64' and re.fullmatch(r'sha256:[a-f0-9]{64}',image.get('Id','')) and (image.get('Config',{}).get('Labels') or {}).get('io.cordiss.git-revision')==commit,'built_image_unverified')
 write_json(root/'source-build.json',{'version':1,'commit':commit,'image':image['Id'],'tag':tag,'dockerContext':dc,
  'sourceFiles':manifest,'dirtyTrackedWorktree':dirty,'npmCache':cache,'staticCache':assets},exclusive=True)
 return {'commit':commit,'image':image['Id'],'tag':tag,'dockerContext':dc,'sourceFiles':manifest,'dirtyTrackedWorktree':dirty,'certificate':cert,'size':image['Size'],'staticCache':assets}
