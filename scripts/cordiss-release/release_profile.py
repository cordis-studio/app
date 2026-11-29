"""Private local target defaults and an atomic last-successful-release pointer."""
from __future__ import annotations
import fcntl,json,os,re,stat,uuid
from pathlib import Path
from core import ReleaseError,read_json,require,write_json
from nas import owned_file

DEFAULT_PROFILE=Path.home()/'.config/cordiss-release/profile.json'
KEYS={'version','baseRelease','targetImage','context','runsRoot'}
OPTIONAL={'nodeModules','galleryContext','dockerContext','runtimeBase','runtimeBaseId','staticCache','npmCache','hostConfig'}

def acquire_operation_lock(profile_path):
 parent=Path(profile_path).parent;info=parent.lstat()
 require(stat.S_ISDIR(info.st_mode) and info.st_uid==os.getuid() and not info.st_mode&0o022,'profile_unverified')
 fd=os.open(parent/'nas-operation.lock',os.O_RDWR|os.O_CREAT|os.O_NOFOLLOW|os.O_CLOEXEC,0o600)
 try:
  info=os.fstat(fd);require(stat.S_ISREG(info.st_mode) and info.st_uid==os.getuid() and stat.S_IMODE(info.st_mode)==0o600,'profile_unverified')
  try:fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
  except BlockingIOError:raise ReleaseError('release_already_running') from None
  return fd
 except BaseException:
  os.close(fd);raise

def release_receipt(base):
 base=Path(base);receipt=read_json(base/'candidate-fixed/target-release-image.json');candidate=read_json(base/'candidates.json')
 require(candidate.get('status')=='candidates_created' and candidate.get('image')==receipt.get('targetConfigId') and
         isinstance(receipt.get('targetConfigId'),str) and re.fullmatch(r'sha256:[a-f0-9]{64}',receipt['targetConfigId']),'profile_baseline_changed')
 return receipt

def load_profile(path,*,require_base=True):
 path=owned_file(path);value=read_json(path)
 require(isinstance(value,dict) and KEYS<=set(value)<=KEYS|OPTIONAL and value['version']==1,'profile_unverified')
 base=Path(value['baseRelease']);require(base.is_absolute(),'profile_unverified')
 if require_base or base.is_dir():
  require(base.is_dir(),'profile_unverified');receipt=release_receipt(base)
  require(receipt['targetConfigId']==value['targetImage'],'profile_baseline_changed')
 if require_base or Path(value['context']).exists():owned_file(value['context'])
 else:value.pop('context',None)
 for optional in ('galleryContext','hostConfig'):
  if optional in value:
   if require_base or Path(value[optional]).exists():owned_file(value[optional])
   else:value.pop(optional,None)
 require(Path(value['runsRoot']).is_absolute(),'profile_unverified')
 return value

def record_success(path,old_base,new_base,context_path):
 path=Path(path);parent=path.parent;info=parent.lstat()
 require(stat.S_ISDIR(info.st_mode) and info.st_uid==os.getuid() and stat.S_IMODE(info.st_mode)==0o700,'profile_unverified')
 lock=os.open(parent/'profile.lock',os.O_RDWR|os.O_CREAT|os.O_NOFOLLOW|os.O_CLOEXEC,0o600)
 try:
  lockinfo=os.fstat(lock);require(stat.S_ISREG(lockinfo.st_mode) and lockinfo.st_uid==os.getuid() and stat.S_IMODE(lockinfo.st_mode)==0o600,'profile_unverified')
  fcntl.flock(lock,fcntl.LOCK_EX)
  profile=load_profile(path);old_receipt=release_receipt(old_base)
  require(profile['targetImage']==old_receipt['targetConfigId'] and Path(profile['baseRelease']).resolve()==Path(old_base).resolve(),'profile_changed')
  receipt=release_receipt(new_base)
  context=read_json(owned_file(context_path))
  context_paths={'context':profile['context']}
  if 'galleryContext' in profile:context_paths['galleryContext']=profile['galleryContext']
  target_plan=Path(new_base)/'delta-target-plan.json'
  if target_plan.exists():
   value=read_json(target_plan);archive=Path(value['destination']);receipt_file=archive.with_suffix('.receipt.json')
   if archive.parent.resolve()==Path(context['tlsPlan']).parent.resolve() and archive.exists() and receipt_file.exists():
    owned_file(archive);owned_file(receipt_file)
   else:archive=None
  else:archive=None
  for label,old_path in context_paths.items():
   current=read_json(owned_file(old_path))
   for key,name in {'sourcePublic':'source-public.json','subject':'file-subject.json','photoBinding':'photo-source-binding.json',
                    'provenance':'provenance.json','mediaCurrent':'media-current.json'}.items():
    current[key]=str(owned_file(Path(new_base)/name))
   if archive is not None and archive.parent.resolve()==Path(current['tlsPlan']).parent.resolve():current['seedArchive']=str(archive)
   context_out=Path(new_base)/('next-gallery-context.json' if label=='galleryContext' else 'next-context.json')
   if context_out.exists():require(read_json(owned_file(context_out))==current,'profile_unverified')
   else:write_json(context_out,current,exclusive=True)
   profile[label]=str(context_out)
  profile.update({'baseRelease':str(Path(new_base).resolve()),'targetImage':receipt['targetConfigId'],'staticCache':str(Path(new_base).resolve()/'static-cache')})
  temp=parent/('.profile-'+uuid.uuid4().hex+'.json');write_json(temp,profile,exclusive=True)
  try:
   os.replace(temp,path);fd=os.open(parent,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC)
   try:os.fsync(fd)
   finally:os.close(fd)
  finally:
   try:temp.unlink()
   except FileNotFoundError:pass
  return {'status':'latest_record_updated','baseRelease':profile['baseRelease']}
 finally:os.close(lock)
