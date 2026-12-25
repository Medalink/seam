use std::collections::HashMap;
use std::sync::{Mutex, PoisonError};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

pub struct RuntimeMeter(Mutex<Meter>);

struct Meter {
    started: Instant,
    cores: f64,
    last: Option<Instant>,
    cpu: HashMap<(u32, u64), Duration>,
}

struct Usage {
    pid: u32,
    started: u64,
    cpu: Duration,
    resident: u64,
    virtual_bytes: u64,
    threads: u64,
    read: u64,
    write: u64,
}

impl RuntimeMeter {
    pub fn for_current_process() -> Self {
        Self(Mutex::new(Meter {
            started: Instant::now(),
            cores: thread::available_parallelism().map_or(1.0, |cores| cores.get() as f64),
            last: None,
            cpu: HashMap::new(),
        }))
    }
}

impl Meter {
    fn read(&mut self) -> Value {
        let now = Instant::now();
        let tree = platform::process_tree();
        let cpu: HashMap<_, _> = tree
            .iter()
            .map(|usage| ((usage.pid, usage.started), usage.cpu))
            .collect();
        let spent: Duration = cpu
            .iter()
            .filter_map(|(key, time)| self.cpu.get(key).map(|&prev| time.saturating_sub(prev)))
            .sum();
        let wall = self.last.map_or(0.0, |last| {
            now.saturating_duration_since(last).as_secs_f64()
        });
        let cpu_percent = if wall > 0.0 {
            (spent.as_secs_f64() / wall / self.cores * 100.0).clamp(0.0, 100.0)
        } else {
            0.0
        };
        self.last = Some(now);
        self.cpu = cpu;
        let total = |field: fn(&Usage) -> u64| tree.iter().map(field).sum::<u64>();
        json!({
            "cpuPercent": cpu_percent,
            "residentBytes": total(|usage| usage.resident),
            "virtualBytes": total(|usage| usage.virtual_bytes),
            "threads": (!tree.is_empty()).then(|| total(|usage| usage.threads)),
            "uptimeSecs": self.started.elapsed().as_secs(),
            "readBytes": total(|usage| usage.read),
            "writeBytes": total(|usage| usage.write),
        })
    }
}

#[tauri::command(async)]
pub fn runtime_stats(meter: tauri::State<'_, RuntimeMeter>) -> Value {
    meter
        .0
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .read()
}

#[cfg(windows)]
#[allow(
    unsafe_code,
    reason = "Windows reports process counters only through kernel32"
)]
mod platform {
    use std::ffi::c_void;
    use std::mem::{offset_of, size_of};
    use std::time::Duration;

    use super::Usage;

    type Handle = *mut c_void;

    const TH32CS_SNAPPROCESS: u32 = 2;
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;

    #[repr(C)]
    #[allow(
        dead_code,
        reason = "mirrors PROCESSENTRY32W, which Windows fills whole"
    )]
    struct ProcessEntry {
        size: u32,
        usage: u32,
        pid: u32,
        heap: usize,
        module: u32,
        threads: u32,
        parent: u32,
        priority: i32,
        flags: u32,
        exe: [u16; 260],
    }

    #[repr(C)]
    #[derive(Default)]
    #[allow(
        dead_code,
        reason = "mirrors PROCESS_MEMORY_COUNTERS_EX2, which Windows fills whole"
    )]
    struct MemoryCounters {
        size: u32,
        page_faults: u32,
        peak_working_set: usize,
        working_set: usize,
        peak_paged_pool: usize,
        paged_pool: usize,
        peak_nonpaged_pool: usize,
        nonpaged_pool: usize,
        pagefile: usize,
        peak_pagefile: usize,
        private: usize,
        private_working_set: usize,
        shared_commit: u64,
    }

    #[repr(C)]
    #[derive(Default)]
    #[allow(dead_code, reason = "mirrors IO_COUNTERS, which Windows fills whole")]
    struct IoCounters {
        reads: u64,
        writes: u64,
        others: u64,
        read_bytes: u64,
        write_bytes: u64,
        other_bytes: u64,
    }

    #[repr(C)]
    #[derive(Default)]
    struct FileTime {
        low: u32,
        high: u32,
    }

    impl FileTime {
        fn intervals(&self) -> u64 {
            (u64::from(self.high) << 32) | u64::from(self.low)
        }
    }

    #[link(name = "kernel32", kind = "raw-dylib")]
    unsafe extern "system" {
        fn CreateToolhelp32Snapshot(flags: u32, pid: u32) -> Handle;
        fn Process32FirstW(snapshot: Handle, entry: *mut ProcessEntry) -> i32;
        fn Process32NextW(snapshot: Handle, entry: *mut ProcessEntry) -> i32;
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> Handle;
        fn CloseHandle(handle: Handle) -> i32;
        fn GetProcessTimes(
            process: Handle,
            created: *mut FileTime,
            exited: *mut FileTime,
            kernel: *mut FileTime,
            user: *mut FileTime,
        ) -> i32;
        fn K32GetProcessMemoryInfo(
            process: Handle,
            counters: *mut MemoryCounters,
            size: u32,
        ) -> i32;
        fn GetProcessIoCounters(process: Handle, counters: *mut IoCounters) -> i32;
    }

    struct Owned(Handle);

    impl Owned {
        fn new(raw: Handle) -> Option<Self> {
            if raw.is_null() || raw.addr() == usize::MAX {
                None
            } else {
                Some(Self(raw))
            }
        }

        fn open(pid: u32) -> Option<Self> {
            // SAFETY: OpenProcess takes plain values and returns null on failure, which `new` rejects.
            Self::new(unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) })
        }
    }

    impl Drop for Owned {
        fn drop(&mut self) {
            // SAFETY: `new` wraps only a handle a successful call returned, and only this drop closes it.
            unsafe { CloseHandle(self.0) };
        }
    }

    struct Member {
        pid: u32,
        process: Owned,
        created: u64,
        cpu: u64,
    }

    impl Member {
        fn open(pid: u32) -> Option<Self> {
            let process = Owned::open(pid)?;
            let (mut created, mut exited) = (FileTime::default(), FileTime::default());
            let (mut kernel, mut user) = (FileTime::default(), FileTime::default());
            // SAFETY: the handle is open and each pointer is to a live FILETIME the call fills in.
            let ok = unsafe {
                GetProcessTimes(process.0, &mut created, &mut exited, &mut kernel, &mut user)
            };
            (ok != 0).then(|| Self {
                pid,
                process,
                created: created.intervals(),
                cpu: kernel.intervals().saturating_add(user.intervals()),
            })
        }

        fn memory(&self) -> (u64, u64) {
            let mut counters = MemoryCounters::default();
            for size in [
                size_of::<MemoryCounters>(),
                offset_of!(MemoryCounters, private_working_set),
            ] {
                let size = size as u32;
                counters.size = size;
                // SAFETY: the handle is open and `size` never exceeds the live counters the call fills in.
                if unsafe { K32GetProcessMemoryInfo(self.process.0, &mut counters, size) } != 0 {
                    let resident = match counters.private_working_set {
                        0 => counters.working_set,
                        private => private,
                    };
                    return (resident as u64, counters.private as u64);
                }
            }
            (0, 0)
        }

        fn io(&self) -> (u64, u64) {
            let mut counters = IoCounters::default();
            // SAFETY: the handle is open and the pointer is to live counters the call fills in.
            if unsafe { GetProcessIoCounters(self.process.0, &mut counters) } == 0 {
                return (0, 0);
            }
            (counters.read_bytes, counters.write_bytes)
        }
    }

    fn processes() -> Vec<(u32, u32, u32)> {
        // SAFETY: the call takes plain values and returns INVALID_HANDLE_VALUE on failure, which `new` rejects.
        let Some(snapshot) = Owned::new(unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) })
        else {
            return Vec::new();
        };
        let mut entry = ProcessEntry {
            size: size_of::<ProcessEntry>() as u32,
            usage: 0,
            pid: 0,
            heap: 0,
            module: 0,
            threads: 0,
            parent: 0,
            priority: 0,
            flags: 0,
            exe: [0; 260],
        };
        let mut found = Vec::new();
        // SAFETY: the snapshot is open and `entry` is live, with `size` set to its size.
        let mut more = unsafe { Process32FirstW(snapshot.0, &mut entry) } != 0;
        while more {
            found.push((entry.pid, entry.parent, entry.threads));
            // SAFETY: the snapshot is open and `entry` is live, with `size` set to its size.
            more = unsafe { Process32NextW(snapshot.0, &mut entry) } != 0;
        }
        found
    }

    pub(super) fn process_tree() -> Vec<Usage> {
        let processes = processes();
        let Some(root) = Member::open(std::process::id()) else {
            return Vec::new();
        };
        let mut tree = vec![root];
        let mut index = 0;
        while let Some(parent) = tree.get(index) {
            let (parent_pid, parent_created) = (parent.pid, parent.created);
            for &(pid, ppid, _) in &processes {
                if ppid == parent_pid
                    && !tree.iter().any(|member| member.pid == pid)
                    && let Some(child) = Member::open(pid)
                    && child.created >= parent_created
                {
                    tree.push(child);
                }
            }
            index += 1;
        }
        tree.iter()
            .map(|member| {
                let (resident, virtual_bytes) = member.memory();
                let (read, write) = member.io();
                Usage {
                    pid: member.pid,
                    started: member.created,
                    cpu: Duration::from_nanos(member.cpu.saturating_mul(100)),
                    resident,
                    virtual_bytes,
                    threads: processes
                        .iter()
                        .find(|&&(pid, _, _)| pid == member.pid)
                        .map_or(0, |&(_, _, threads)| u64::from(threads)),
                    read,
                    write,
                }
            })
            .collect()
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use std::fs;
    use std::time::Duration;

    use super::Usage;

    const PPID: usize = 4;
    const UTIME: usize = 14;
    const STIME: usize = 15;
    const NUM_THREADS: usize = 20;
    const STARTTIME: usize = 22;
    const VSIZE: usize = 23;
    const USER_HZ: u64 = 100;

    struct Stat {
        pid: u32,
        parent: u32,
        started: u64,
        ticks: u64,
        threads: u64,
        virtual_bytes: u64,
    }

    fn stat(pid: u32) -> Option<Stat> {
        let text = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
        let fields: Vec<&str> = text
            .get(text.rfind(')')? + 1..)?
            .split_whitespace()
            .collect();
        let field = |number: usize| fields.get(number.checked_sub(3)?)?.parse::<u64>().ok();
        Some(Stat {
            pid,
            parent: u32::try_from(field(PPID)?).ok()?,
            started: field(STARTTIME)?,
            ticks: field(UTIME)?.saturating_add(field(STIME)?),
            threads: field(NUM_THREADS)?,
            virtual_bytes: field(VSIZE)?,
        })
    }

    fn kib(path: &str, key: &str) -> Option<u64> {
        let text = fs::read_to_string(path).ok()?;
        let value = text.lines().find_map(|line| line.strip_prefix(key))?;
        value
            .trim()
            .strip_suffix("kB")?
            .trim()
            .parse::<u64>()
            .ok()?
            .checked_mul(1024)
    }

    fn io(pid: u32) -> (u64, u64) {
        let Ok(text) = fs::read_to_string(format!("/proc/{pid}/io")) else {
            return (0, 0);
        };
        let value = |key: &str| {
            text.lines()
                .find_map(|line| line.strip_prefix(key))
                .and_then(|value| value.trim().parse().ok())
                .unwrap_or(0)
        };
        (value("read_bytes:"), value("write_bytes:"))
    }

    pub(super) fn process_tree() -> Vec<Usage> {
        let stats: Vec<Stat> = fs::read_dir("/proc")
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|entry| entry.file_name().to_str()?.parse().ok())
            .filter_map(stat)
            .collect();
        let root = std::process::id();
        let mut tree: Vec<&Stat> = stats.iter().filter(|stat| stat.pid == root).collect();
        let mut index = 0;
        while let Some(&parent) = tree.get(index) {
            for stat in &stats {
                if stat.parent == parent.pid
                    && stat.started >= parent.started
                    && !tree.iter().any(|member| member.pid == stat.pid)
                {
                    tree.push(stat);
                }
            }
            index += 1;
        }
        tree.into_iter()
            .map(|stat| {
                let (read, write) = io(stat.pid);
                Usage {
                    pid: stat.pid,
                    started: stat.started,
                    cpu: Duration::from_millis(stat.ticks.saturating_mul(1000 / USER_HZ)),
                    resident: kib(&format!("/proc/{}/smaps_rollup", stat.pid), "Pss:")
                        .or_else(|| kib(&format!("/proc/{}/status", stat.pid), "VmRSS:"))
                        .unwrap_or(0),
                    virtual_bytes: stat.virtual_bytes,
                    threads: stat.threads,
                    read,
                    write,
                }
            })
            .collect()
    }
}

#[cfg(target_os = "macos")]
#[allow(
    unsafe_code,
    reason = "macOS reports process counters only through libproc"
)]
mod platform {
    use std::ffi::{c_int, c_void};
    use std::mem::size_of;
    use std::time::Duration;

    use super::Usage;

    const PROC_PIDTASKINFO: c_int = 4;
    const RUSAGE_INFO_V2: c_int = 2;
    const MAX_CHILDREN: usize = 65_536;

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    #[allow(dead_code, reason = "mirrors rusage_info_v2, which macOS fills whole")]
    struct RusageInfo {
        uuid: [u8; 16],
        user_time: u64,
        system_time: u64,
        pkg_idle_wkups: u64,
        interrupt_wkups: u64,
        pageins: u64,
        wired_size: u64,
        resident_size: u64,
        phys_footprint: u64,
        proc_start_abstime: u64,
        proc_exit_abstime: u64,
        child_user_time: u64,
        child_system_time: u64,
        child_pkg_idle_wkups: u64,
        child_interrupt_wkups: u64,
        child_pageins: u64,
        child_elapsed_abstime: u64,
        diskio_bytesread: u64,
        diskio_byteswritten: u64,
    }

    #[repr(C)]
    #[derive(Default)]
    #[allow(dead_code, reason = "mirrors proc_taskinfo, which macOS fills whole")]
    struct TaskInfo {
        virtual_size: u64,
        resident_size: u64,
        total_user: u64,
        total_system: u64,
        threads_user: u64,
        threads_system: u64,
        policy: i32,
        faults: i32,
        pageins: i32,
        cow_faults: i32,
        messages_sent: i32,
        messages_received: i32,
        syscalls_mach: i32,
        syscalls_unix: i32,
        csw: i32,
        threadnum: i32,
        numrunning: i32,
        priority: i32,
    }

    #[repr(C)]
    struct Timebase {
        numer: u32,
        denom: u32,
    }

    unsafe extern "C" {
        fn proc_listchildpids(ppid: c_int, buffer: *mut c_void, size: c_int) -> c_int;
        fn proc_pid_rusage(pid: c_int, flavor: c_int, buffer: *mut c_void) -> c_int;
        fn proc_pidinfo(
            pid: c_int,
            flavor: c_int,
            arg: u64,
            buffer: *mut c_void,
            size: c_int,
        ) -> c_int;
        fn mach_timebase_info(info: *mut Timebase) -> c_int;
    }

    fn children(pid: c_int) -> Vec<c_int> {
        let mut pids: Vec<c_int> = vec![0; 64];
        loop {
            let size = c_int::try_from(pids.len() * size_of::<c_int>()).unwrap_or(0);
            // SAFETY: the buffer is the live vector above, `size` bytes long.
            let count =
                unsafe { proc_listchildpids(pid, pids.as_mut_ptr().cast::<c_void>(), size) };
            let count = usize::try_from(count).unwrap_or(0);
            if count < pids.len() || pids.len() >= MAX_CHILDREN {
                pids.truncate(count);
                pids.retain(|&pid| pid > 0);
                return pids;
            }
            pids.resize(pids.len() * 2, 0);
        }
    }

    fn rusage(pid: c_int) -> Option<RusageInfo> {
        let mut info = RusageInfo::default();
        // SAFETY: the flavor names the v2 layout, and the pointer is to a live struct of that layout.
        let status =
            unsafe { proc_pid_rusage(pid, RUSAGE_INFO_V2, (&raw mut info).cast::<c_void>()) };
        (status == 0).then_some(info)
    }

    fn task_info(pid: c_int) -> TaskInfo {
        let mut info = TaskInfo::default();
        let size = c_int::try_from(size_of::<TaskInfo>()).unwrap_or(0);
        // SAFETY: the flavor names the task info layout, and the buffer is a live struct of `size` bytes.
        let filled = unsafe {
            proc_pidinfo(
                pid,
                PROC_PIDTASKINFO,
                0,
                (&raw mut info).cast::<c_void>(),
                size,
            )
        };
        if filled == size {
            info
        } else {
            TaskInfo::default()
        }
    }

    pub(super) fn process_tree() -> Vec<Usage> {
        let mut timebase = Timebase { numer: 1, denom: 1 };
        // SAFETY: the pointer is to the live struct above, which the call fills in.
        unsafe { mach_timebase_info(&raw mut timebase) };
        let nanos = |ticks: u64| {
            let nanos =
                u128::from(ticks) * u128::from(timebase.numer) / u128::from(timebase.denom.max(1));
            Duration::from_nanos(u64::try_from(nanos).unwrap_or(u64::MAX))
        };
        let Some(root) = c_int::try_from(std::process::id())
            .ok()
            .and_then(|pid| Some((pid, rusage(pid)?)))
        else {
            return Vec::new();
        };
        let mut tree = vec![root];
        let mut index = 0;
        while let Some(&(parent, parent_info)) = tree.get(index) {
            for pid in children(parent) {
                if !tree.iter().any(|&(member, _)| member == pid)
                    && let Some(info) = rusage(pid)
                    && info.proc_start_abstime >= parent_info.proc_start_abstime
                {
                    tree.push((pid, info));
                }
            }
            index += 1;
        }
        tree.into_iter()
            .map(|(pid, info)| {
                let task = task_info(pid);
                Usage {
                    pid: u32::try_from(pid).unwrap_or(0),
                    started: info.proc_start_abstime,
                    cpu: nanos(info.user_time.saturating_add(info.system_time)),
                    resident: match info.phys_footprint {
                        0 => info.resident_size,
                        footprint => footprint,
                    },
                    virtual_bytes: task.virtual_size,
                    threads: u64::try_from(task.threadnum).unwrap_or(0),
                    read: info.diskio_bytesread,
                    write: info.diskio_byteswritten,
                }
            })
            .collect()
    }
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
mod platform {
    pub(super) fn process_tree() -> Vec<super::Usage> {
        Vec::new()
    }
}
