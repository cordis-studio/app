import sys as _control_sys
from pathlib import Path as _ControlPath
_control_sys.path.insert(0, str(_ControlPath(__file__).resolve().parent))
from control_runtime import CTRL, install_ssh_wrapper
install_ssh_wrapper()
#!/usr/bin/env python3
"""Create an exclusive, independent copy of a verified *untrusted* delta seed."""
import ctypes,errno,hashlib,json,os,re,shutil,stat,subprocess
from pathlib import Path

ROOT=Path(__file__).resolve().parent
STAMP=lambda s:(s.st_dev,s.st_ino,s.st_size,s.st_mtime_ns,s.st_ctime_ns)

def digest_file(path):
    fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC)
    try:
        before=os.fstat(fd)
        assert stat.S_ISREG(before.st_mode) and before.st_uid==os.getuid() and stat.S_IMODE(before.st_mode)==0o600 and before.st_nlink==1
        digest=hashlib.sha256()
        while True:
            block=os.read(fd,1024*1024)
            if not block:break
            digest.update(block)
        after=os.fstat(fd);named=os.lstat(path)
        assert STAMP(before)==STAMP(after)==STAMP(named)
        return digest.hexdigest(),before
    finally:os.close(fd)

def clone_exclusive(source,destination):
    """APFS clonefile is exclusive; a safe full copy is the portable fallback."""
    clone=None
    try:
        library=ctypes.CDLL('/usr/lib/libSystem.B.dylib',use_errno=True)
        clone=library.clonefile;clone.argtypes=[ctypes.c_char_p,ctypes.c_char_p,ctypes.c_int];clone.restype=ctypes.c_int
    except (OSError,AttributeError):pass
    if clone is not None:
        if clone(os.fsencode(source),os.fsencode(destination),1)==0:return
        error=ctypes.get_errno()
        if error not in (errno.ENOTSUP,errno.EXDEV,errno.ENOSYS,errno.EINVAL):raise OSError(error,'clonefile')
    src=os.open(source,os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC)
    try:
        dst=os.open(destination,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o600)
        try:
            with os.fdopen(os.dup(src),'rb') as left,os.fdopen(os.dup(dst),'wb') as right:
                shutil.copyfileobj(left,right,1024*1024);right.flush()
            os.fsync(dst)
        finally:os.close(dst)
    finally:os.close(src)

def prepare(seed,run,clone=clone_exclusive):
    assert seed.get('version')==1 and seed.get('role')=='untrusted_delta_seed_only' and re.fullmatch(r'[0-9a-f]{32}',run)
    source=Path(seed['archive']);directory=source.parent;info=os.lstat(directory)
    assert stat.S_ISDIR(info.st_mode) and info.st_uid==os.getuid() and stat.S_IMODE(info.st_mode)==0o700
    original,source_before=digest_file(source)
    assert original==seed['sha256'] and source_before.st_size==seed['bytes']
    assert STAMP(source_before)==tuple(seed[k] for k in ('device','inode','bytes','mtimeNs','ctimeNs'))
    destination=directory/('backup-'+run+'.tar')
    clone(source,destination)
    copied,dest_info=digest_file(destination);original_after,source_after=digest_file(source)
    assert copied==original==original_after and STAMP(source_before)==STAMP(source_after)
    assert (dest_info.st_dev,dest_info.st_ino)!=(source_before.st_dev,source_before.st_ino)
    parent=os.open(directory,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC)
    try:os.fsync(parent)
    finally:os.close(parent)
    return {'version':1,'run':run,'destination':str(destination),'seedSha256':copied,'bytes':dest_info.st_size,
            'device':dest_info.st_dev,'inode':dest_info.st_ino,'mtimeNs':dest_info.st_mtime_ns,'ctimeNs':dest_info.st_ctime_ns,
            'role':'exclusive_untrusted_delta_target'}

def main():
    seed=json.loads((ROOT/'delta-seed-plan.json').read_text());candidate=json.loads((ROOT/'candidates.json').read_text())
    check=subprocess.run(['/usr/bin/fdesetup','status'],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=10)
    assert check.returncode==0 and b'FileVault is On' in check.stdout
    value=prepare(seed,candidate['run'])
    fd=os.open(ROOT/'delta-target-plan.json',os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o600)
    with os.fdopen(fd,'w') as stream:json.dump(value,stream,sort_keys=True);stream.write('\n');stream.flush();os.fsync(stream.fileno())
    folder=os.open(ROOT,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC)
    try:os.fsync(folder)
    finally:os.close(folder)
    print(json.dumps({'status':'untrusted_delta_target_prepared','fileVaultEnabled':True}))

if __name__=='__main__':
    try:main()
    except (OSError,ValueError,AssertionError,subprocess.TimeoutExpired,KeyError):
        print(json.dumps({'status':'delta_target_unverified'}));raise SystemExit(1)
