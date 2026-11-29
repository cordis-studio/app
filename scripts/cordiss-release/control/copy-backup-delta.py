import sys as _control_sys
from pathlib import Path as _ControlPath
_control_sys.path.insert(0, str(_ControlPath(__file__).resolve().parent))
from control_runtime import CTRL, install_ssh_wrapper
install_ssh_wrapper()
#!/usr/bin/env python3
"""Verify a fresh cold backup after an exclusive delta transfer to FileVault."""
import hashlib,hmac,json,os,re,shlex,stat,subprocess,tarfile
from pathlib import Path

ROOT=Path(__file__).resolve().parent
SSH=['ssh','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ConnectTimeout=8','-o','LogLevel=ERROR',CTRL['sshAlias']]
STAMP=lambda s:(s.st_dev,s.st_ino,s.st_size,s.st_mtime_ns,s.st_ctime_ns)
SOURCE_PREFIX=('/run/cordiss-volume-'+CTRL['volumeId']+'/cordiss-snapshots/single-gallery-speed-')

REMOTE_MAC=r'''
import hashlib,hmac,json,os,stat,sys
p,stage,run=sys.argv[1:]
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
gate=private('/data/cordiss/ops/nas-maintenance.gate');status=private(stage+'/cutover-status.json')
assert gate.get('run')==run and gate.get('purpose')=='single-gallery-speed'
assert status.get('run')==run and status.get('phase')=='backup_ready' and status.get('archive')==p
key=sys.stdin.buffer.read(33);assert len(key)==32
fd=os.open(p,os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC)
try:
 s=os.fstat(fd);assert stat.S_ISREG(s.st_mode) and s.st_uid==0 and stat.S_IMODE(s.st_mode)==0o600 and s.st_nlink==1
 assert (str(s.st_dev),str(s.st_ino),s.st_size)==(status['archiveDevice'],status['archiveInode'],status['archiveBytes'])
 mac=hmac.new(key,digestmod=hashlib.sha256);digest=hashlib.sha256()
 while True:
  b=os.read(fd,1024*1024)
  if not b:break
  mac.update(b);digest.update(b)
 a=os.fstat(fd);named=os.lstat(p)
 stamp=lambda x:(x.st_dev,x.st_ino,x.st_size,x.st_mtime_ns,x.st_ctime_ns)
 assert digest.hexdigest()==status['archiveSha256'] and stamp(s)==stamp(a)==stamp(named)
 sys.stdout.buffer.write(mac.digest())
finally:os.close(fd)
'''

REMOTE_MARKER=r'''
import fcntl,json,os,re,stat,sys,time
root,run,source=sys.argv[1:];assert re.fullmatch(r'/data/cordiss/ops/single-gallery-speed-[0-9a-f]{32}',root) and re.fullmatch(r'[0-9a-f]{32}',run)
item=os.lstat(root);assert stat.S_ISDIR(item.st_mode) and item.st_uid==0 and stat.S_IMODE(item.st_mode)==0o700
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
x=json.load(sys.stdin);assert set(x)=={'version','run','archiveSha256','archiveBytes'} and x['version']==1 and x['run']==run and re.fullmatch(r'[0-9a-f]{64}',x['archiveSha256']) and type(x['archiveBytes']) is int and x['archiveBytes']>0
lock=os.open('/data/cordiss/ops/nas-supervisor.lock',os.O_RDWR|os.O_NOFOLLOW|os.O_CLOEXEC)
try:
 s=os.fstat(lock);assert stat.S_ISREG(s.st_mode) and s.st_uid==0 and stat.S_IMODE(s.st_mode)==0o600
 fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
 gate=private('/data/cordiss/ops/nas-maintenance.gate');status=private(root+'/cutover-status.json')
 assert gate.get('run')==run and gate.get('purpose')=='single-gallery-speed'
 assert status.get('run')==run and status.get('phase')=='backup_ready' and status.get('archive')==source
 assert status.get('archiveSha256')==x['archiveSha256'] and status.get('archiveBytes')==x['archiveBytes']
 s=os.lstat(source);assert stat.S_ISREG(s.st_mode) and s.st_uid==0 and stat.S_IMODE(s.st_mode)==0o600 and s.st_nlink==1
 assert (str(s.st_dev),str(s.st_ino),s.st_size)==(status['archiveDevice'],status['archiveInode'],status['archiveBytes'])
 fd=os.open(root+'/mac-backup-verified.json',os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o600)
 try:
  view=memoryview((json.dumps(x,sort_keys=True,separators=(',',':'))+'\n').encode())
  while view:
   n=os.write(fd,view);assert n>0;view=view[n:]
  os.fsync(fd)
 finally:os.close(fd)
 fd=os.open(root,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC)
 try:os.fsync(fd)
 finally:os.close(fd)
finally:os.close(lock)
print(json.dumps({'status':'mac_backup_marked'}))
'''

def command(code,*args):
    return 'sudo -n /usr/bin/python3 -I -S -B -c '+shlex.quote(code)+''.join(' '+shlex.quote(x) for x in args)

def checked_file(path):
    fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC);s=os.fstat(fd)
    assert stat.S_ISREG(s.st_mode) and s.st_uid==os.getuid() and stat.S_IMODE(s.st_mode)==0o600 and s.st_nlink==1
    assert STAMP(s)==STAMP(os.lstat(path))
    return fd,s

def digest(path,key=None):
    fd,before=checked_file(path)
    try:
        sha=hashlib.sha256();mac=hmac.new(key,digestmod=hashlib.sha256) if key is not None else None
        while True:
            block=os.read(fd,1024*1024)
            if not block:break
            sha.update(block)
            if mac is not None:mac.update(block)
        assert STAMP(before)==STAMP(os.fstat(fd))==STAMP(os.lstat(path))
        return sha.hexdigest(),mac.digest() if mac is not None else None,before
    finally:os.close(fd)

def validate_archive(path):
    fd,before=checked_file(path)
    try:
        names=set();count=0
        with os.fdopen(os.dup(fd),'rb') as stream,tarfile.open(fileobj=stream,mode='r:') as archive:
            for member in archive:
                name=member.name.rstrip('/');parts=Path(name).parts
                assert name and name not in names and not name.startswith('/') and '..' not in parts
                assert member.isdir() or member.isfile() or member.islnk()
                if member.islnk():assert member.linkname and not member.linkname.startswith('/') and '..' not in Path(member.linkname).parts
                if member.isfile() or member.islnk():
                    with archive.extractfile(member) as content:
                        while content.read(1024*1024):pass
                names.add(name);count+=1
        assert {'data','storage','metadata.json'}.issubset(names) and count>2
        assert STAMP(before)==STAMP(os.fstat(fd))==STAMP(os.lstat(path))
        return count
    finally:os.close(fd)

def write_private_exclusive(path,value):
    fd=os.open(path,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o600)
    with os.fdopen(fd,'w') as out:json.dump(value,out,sort_keys=True);out.write('\n');out.flush();os.fsync(out.fileno())
    dfd=os.open(path.parent,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC)
    try:os.fsync(dfd)
    finally:os.close(dfd)

def main():
    candidate=json.loads((ROOT/'candidates.json').read_text());stage=json.loads((ROOT/'files-config-plan.json').read_text())['directory']
    seed=json.loads((ROOT/'delta-seed-plan.json').read_text());target=json.loads((ROOT/'delta-target-plan.json').read_text());run=candidate['run']
    assert re.fullmatch(r'[0-9a-f]{32}',run) and re.fullmatch(r'/data/cordiss/ops/single-gallery-speed-[0-9a-f]{32}',stage)
    assert target.get('version')==1 and target.get('run')==run and target.get('role')=='exclusive_untrusted_delta_target'
    source=SOURCE_PREFIX+run+'/backup.tar';destination=Path(target['destination']);seed_path=Path(seed['archive'])
    assert destination.parent==seed_path.parent and destination.name=='backup-'+run+'.tar'
    info=os.lstat(destination.parent);assert stat.S_ISDIR(info.st_mode) and info.st_uid==os.getuid() and stat.S_IMODE(info.st_mode)==0o700
    filevault=subprocess.run(['/usr/bin/fdesetup','status'],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=10)
    assert filevault.returncode==0 and b'FileVault is On' in filevault.stdout
    seed_hash,_,seed_before=digest(seed_path);current,_,target_before=digest(destination)
    assert seed_hash==seed['sha256']==target['seedSha256']==current
    assert STAMP(seed_before)==tuple(seed[k] for k in ('device','inode','bytes','mtimeNs','ctimeNs'))
    assert STAMP(target_before)==tuple(target[k] for k in ('device','inode','bytes','mtimeNs','ctimeNs'))
    assert (seed_before.st_dev,seed_before.st_ino)!=(target_before.st_dev,target_before.st_ino)
    write_private_exclusive(ROOT/'delta-copy-intent.json',{'version':1,'run':run,'status':'transfer_outcome_unknown'})
    shell='ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=8 -o LogLevel=ERROR'
    args=['/usr/bin/rsync','--no-whole-file','--inplace','--checksum','--timeout=50',
          '--rsync-path=sudo -n /usr/bin/rsync','-e',shell,(CTRL['sshAlias']+':')+source,str(destination)]
    result=subprocess.run(args,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=120,
                          env={**os.environ,'LC_ALL':'C','TMPDIR':str(destination.parent)})
    assert result.returncode==0
    fd,after_transfer=checked_file(destination)
    try:
        assert (after_transfer.st_dev,after_transfer.st_ino)==(target_before.st_dev,target_before.st_ino)
        os.fsync(fd)
    finally:os.close(fd)
    key=os.urandom(32)
    remote=subprocess.run(SSH+[command(REMOTE_MAC,source,stage,run)],input=key,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=120)
    archive_hash,local,after_hash=digest(destination,key)
    assert remote.returncode==0 and len(remote.stdout)==32 and hmac.compare_digest(local,remote.stdout)
    count=validate_archive(destination)
    seed_after,_,seed_info=digest(seed_path)
    assert seed_after==seed_hash and STAMP(seed_info)==STAMP(seed_before)
    assert STAMP(os.lstat(destination))==STAMP(after_hash)
    marker={'version':1,'run':run,'archiveSha256':archive_hash,'archiveBytes':after_hash.st_size}
    write_private_exclusive(destination.with_suffix('.receipt.json'),marker)
    marked=subprocess.run(SSH+[command(REMOTE_MARKER,stage,run,source)],input=json.dumps(marker).encode(),stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=20)
    assert marked.returncode==0 and json.loads(marked.stdout)=={'status':'mac_backup_marked'}
    print(json.dumps({'status':'independent_backup_verified','archiveEntries':count,'seedUnchanged':True}))

if __name__=='__main__':
    try:main()
    except (OSError,ValueError,AssertionError,KeyError,tarfile.TarError,subprocess.TimeoutExpired):
        print(json.dumps({'status':'independent_backup_unknown'}));raise SystemExit(1)
