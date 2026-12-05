#!/usr/bin/python3
"""Restore the already-provisioned CordisS volume and its Docker services.

The vendor starts its systemd transaction before the persistent /etc overlay
is visible. This program is called by cron after that overlay is mounted. It
never initializes a volume and only starts the migrated Docker root after the
existing volume manager and the exact ext4 mount have been checked.
"""
import fcntl
import os
from pathlib import Path
import stat
import subprocess
import sys
from nas_recovery_config import load_config

LOCK = "/run/lock/cordiss-docker-root-maintenance.lock"


def configure(config):
    global VOLUME_ID, VOLUME, DATA_ROOT, MIGRATED_ROOT, MAPPER, POOL, POOL_FS
    global STATE_UID, STATE_GID, VOLUME_SERVICE, VOLUME_TIMER, WATCHDOG_TIMER
    volume = config['volume']
    VOLUME_ID = volume['id']
    VOLUME = "/run/cordiss-volume-" + VOLUME_ID
    DATA_ROOT = volume['dockerDataRoot']
    MIGRATED_ROOT = VOLUME + "/" + volume['dockerRootName']
    MAPPER = "/dev/mapper/cordiss-volume-" + VOLUME_ID
    POOL, POOL_FS = volume['poolPath'], volume['poolFilesystem']
    STATE_UID, STATE_GID = volume['stateUid'], volume['stateGid']
    VOLUME_SERVICE, VOLUME_TIMER = volume['volumeService'], volume['volumeTimer']
    WATCHDOG_TIMER = volume['watchdogTimer']


def run(*args, timeout=90):
    try:
        return subprocess.run(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL, text=True, timeout=timeout,
                              check=False)
    except (OSError, subprocess.TimeoutExpired):
        return None


def systemd_value(unit, property_name):
    result = run("/usr/bin/systemctl", "show", unit, "--property=" + property_name,
                 "--value", timeout=8)
    return result.stdout.strip() if result and result.returncode == 0 else None


def mount_info(target, pid="self"):
    found = []
    for line in Path("/proc/" + pid + "/mountinfo").read_text().splitlines():
        left, separator, right = line.partition(" - ")
        a, b = left.split(), right.split()
        if separator and len(a) >= 6 and len(b) >= 3 and a[4] == target:
            found.append((a[2], a[3], b[0], set(a[5].split(","))))
    return found


def pool_ready():
    mounts = mount_info(POOL)
    return len(mounts) == 1 and mounts[0][1] == "/" and mounts[0][2] == POOL_FS


def volume_ready():
    try:
        block = os.stat(MAPPER)
        mounts = mount_info(VOLUME)
        device = "%d:%d" % (os.major(block.st_rdev), os.minor(block.st_rdev))
        state = os.stat(VOLUME + "/state", follow_symlinks=False)
        marker = Path(VOLUME + "/.cordiss-volume-id")
        marker_stat = marker.lstat()
        return (stat.S_ISBLK(block.st_mode) and len(mounts) == 1 and
                mounts[0][0] == device and mounts[0][1] == "/" and
                mounts[0][2] == "ext4" and {"rw", "nosuid", "nodev"} <= mounts[0][3] and
                stat.S_ISREG(marker_stat.st_mode) and marker_stat.st_uid == 0 and
                stat.S_IMODE(marker_stat.st_mode) == 0o444 and
                marker.read_bytes() == (VOLUME_ID + "\n").encode() and
                stat.S_ISDIR(state.st_mode) and (state.st_uid, state.st_gid) == (STATE_UID, STATE_GID) and
                stat.S_IMODE(state.st_mode) == 0o700 and state.st_dev == os.stat(VOLUME).st_dev)
    except (FileNotFoundError, OSError):
        return False


def volume_service_succeeded():
    result = systemd_value(VOLUME_SERVICE, "Result")
    status = systemd_value(VOLUME_SERVICE, "ExecMainStatus")
    timestamp = systemd_value(VOLUME_SERVICE, "ExecMainExitTimestampMonotonic")
    return result == "success" and status == "0" and bool(timestamp and timestamp.isdigit() and int(timestamp) > 0)


def daemon_sees_root():
    pid = systemd_value("docker.service", "MainPID")
    if not pid or not pid.isdigit() or int(pid) <= 0:
        return False
    try:
        root = os.stat(MIGRATED_ROOT)
        inside = os.stat("/proc/" + pid + "/root" + DATA_ROOT)
        return (stat.S_ISDIR(root.st_mode) and
                (root.st_dev, root.st_ino) == (inside.st_dev, inside.st_ino) and
                mount_info(VOLUME, pid) == mount_info(VOLUME) and len(mount_info(VOLUME)) == 1)
    except OSError:
        return False


def start_timer(unit):
    if systemd_value(unit, "ActiveState") != "active":
        result = run("/usr/bin/systemctl", "start", unit, timeout=30)
        return bool(result and result.returncode == 0)
    return True


def recover():
    if not pool_ready():
        return "waiting_pool"
    if not volume_ready() or not volume_service_succeeded():
        result = run("/usr/bin/systemctl", "start", VOLUME_SERVICE, timeout=100)
        if not result or result.returncode != 0 or not volume_ready() or not volume_service_succeeded():
            return "waiting_volume"
    if not start_timer(VOLUME_TIMER):
        return "waiting_volume_timer"

    root_stat = os.lstat(DATA_ROOT)
    if stat.S_ISLNK(root_stat.st_mode):
        if os.readlink(DATA_ROOT) != MIGRATED_ROOT:
            return "unexpected_docker_root_link"
        try:
            dest = os.stat(MIGRATED_ROOT, follow_symlinks=False)
            if not stat.S_ISDIR(dest.st_mode) or dest.st_dev != os.stat(VOLUME).st_dev:
                return "invalid_docker_root"
        except OSError:
            return "waiting_docker_root"
        state = systemd_value("docker.service", "ActiveState")
        if state in ("failed", "inactive"):
            run("/usr/bin/systemctl", "reset-failed", "docker.service", timeout=8)
            result = run("/usr/bin/systemctl", "start", "docker.service", timeout=100)
            if not result or result.returncode != 0:
                return "waiting_docker"
        elif state != "active":
            return "waiting_docker_transition"
        if not daemon_sees_root():
            return "docker_mount_unverified"
    elif not stat.S_ISDIR(root_stat.st_mode):
        return "unexpected_docker_root"
    elif systemd_value("docker.service", "ActiveState") != "active":
        return "waiting_vendor_docker"

    if not start_timer(WATCHDOG_TIMER):
        return "waiting_watchdog_timer"
    return "ready"


def main(config_path):
    if os.geteuid() != 0:
        return "not_root"
    configure(load_config(config_path))
    fd = os.open(LOCK, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or stat.S_IMODE(info.st_mode) != 0o600:
            return "invalid_lock"
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return "maintenance_in_progress"
        return recover()
    finally:
        os.close(fd)


if __name__ == "__main__":
    try:
        if len(sys.argv) != 2:
            raise ValueError('config_required')
        print(main(sys.argv[1]))
    except (OSError, ValueError, KeyError, RuntimeError):
        print("recovery_unverified")
        sys.exit(1)
