import { existsSync } from "node:fs";
import path from "node:path";
import type { RuntimeFiles } from "./runtime-files.ts";

/** The most one caged process may use. */
export type Limits = {
  /** Life span from start to end, the time the caller takes to answer it included. */
  wallMs: number;
  cpuSeconds: number;
  memoryMb: number;
  openFiles: number;
  maxLineBytes: number;
  maxLines: number;
  maxTotalBytes: number;
};

export type Command = { argv: string[]; dataKb: number | "unlimited" };

const BASH = "/bin/bash";
const ENV = "/usr/bin/env";
const SANDBOX = "/usr/bin/sandbox-exec";
const POLICY = "/usr/sbin/taskpolicy";

/**
 * Runs as the child's direct parent. It hands the child nothing but its three streams, sets the limits the shell can set,
 * and kills the child when descriptor 3 closes (the API ended or died) or the time is up, whatever the child does.
 */
export const SUPERVISOR = `
wall=$1 cpu=$2 files=$3 data=$4
shift 4
for entry in /dev/fd/*; do
  fd=\${entry##*/}
  case $fd in 0|1|2|3) ;; *) eval "exec $fd>&-" 2>/dev/null ;; esac
done
ulimit -t "$cpu" && ulimit -n "$files" && ulimit -f 0 && ulimit -c 0 || exit 97
if [ "$data" != unlimited ]; then ulimit -d "$data" || exit 97; fi
exec 4<&0
"$@" <&4 3<&- 4<&- &
child=$!
exec 4<&- 0<&-
{ read -r -t "$wall" _ <&3; kill -9 "$child"; } >/dev/null 2>&1 &
watcher=$!
meter=
# The Mac does not enforce its processor limit on a program that stays in the system, so its true time is read too.
if [[ $OSTYPE == darwin* ]]; then
  {
    while /bin/sleep 1; do
      used=$(/bin/ps -o cputime= -p "$child") || break
      used=\${used// /} used=\${used%.*}
      if (( 10#\${used%:*} * 60 + 10#\${used#*:} >= cpu )); then kill -9 "$child"; break; fi
    done
  } >/dev/null 2>&1 3<&- &
  meter=$!
fi
exec 1>&-
wait "$child"
status=$?
kill -9 "$watcher" $meter 2>/dev/null
exit "$status"
`;

/** Builds the Linux root: an empty memory file system holding only what is listed, read-only, then leaves every right behind. */
const LINUX_ROOT = `
set -eu
root=/sys
mount -t tmpfs -o size=1m,nosuid,nodev tmpfs "$root"
while [ "$1" != -- ]; do
  case $1 in
    file) mkdir -p "$root\${2%/*}"; : > "$root$2"; mount --bind "$2" "$root$2"
      mount -o remount,bind,ro,nosuid,nodev "$root$2"; shift 2 ;;
    link) mkdir -p "$root\${2%/*}"; [ -e "$root$2" ] || [ -L "$root$2" ] || ln -s "$3" "$root$2"; shift 3 ;;
    *) exit 98 ;;
  esac
done
shift
mount -o remount,bind,ro,nosuid,nodev "$root"
exec env -i OPENSSL_CONF=/dev/null unshare --user --map-user=65534 --map-group=65534 --root="$root" --wd=/ -- "$@"
`;

/** `nodeWall` is off only in the self-check, to prove the system's wall holds by itself. No caller can reach it. */
function nodeArgv(node: string, bundle: string, limits: Limits, nodeWall: boolean): string[] {
  const wall = nodeWall ? ["--experimental-permission", `--allow-fs-read=${bundle}`, "--no-addons"] : [];
  const heap = Math.max(16, Math.floor(limits.memoryMb / 2));
  return [node, "--no-warnings", `--max-old-space-size=${heap}`, ...wall, bundle];
}

function ancestors(file: string): string[] {
  const parent = path.dirname(file);
  return parent === file ? [] : [parent, ...ancestors(parent)];
}

/** The Mac's sandbox profile: everything is refused except what is named. */
function profile(runtime: RuntimeFiles, bundle: string): string {
  const literal = (file: string) => `(literal ${JSON.stringify(file)})`;
  return [
    "(version 1)",
    "(deny default)",
    `(allow process-exec ${literal(POLICY)} ${literal(runtime.node)})`,
    `(allow file-read* ${[POLICY, "/dev/null", bundle].map(literal).join(" ")})`,
    `(allow file-read* file-map-executable ${runtime.files.map(literal).join(" ")})`,
    `(allow file-read* ${runtime.links.map(([link]) => literal(link)).join(" ")})`,
    `(allow file-read-metadata ${ancestors(bundle).map(literal).join(" ")})`,
    // The Mac's loader does not start a program without the top folder: its few standard names can be listed.
    '(allow file-read-data (literal "/"))',
    // What `node:os` needs at start. No other system fact is readable, so no list of running programs.
    `(allow sysctl-read ${["kern.ostype", "kern.hostname", "kern.osrelease", "kern.version", "hw.machine"].map((name) => `(sysctl-name "${name}")`).join(" ")})`,
  ].join("\n");
}

function mac(runtime: RuntimeFiles, bundle: string, limits: Limits, nodeWall: boolean): Command {
  // taskpolicy goes inside the sandbox: its memory limit does not last through a later exec.
  return {
    argv: [
      ENV, "-i", "OPENSSL_CONF=/dev/null", SANDBOX, "-p", profile(runtime, bundle),
      POLICY, "-m", String(limits.memoryMb), ...nodeArgv(runtime.node, bundle, limits, nodeWall),
    ],
    dataKb: "unlimited",
  };
}

function linux(runtime: RuntimeFiles, bundle: string, limits: Limits, nodeWall: boolean): Command {
  const contents = [
    ...[...runtime.files, bundle].flatMap((file) => ["file", file]),
    ...runtime.links.flatMap(([link, target]) => ["link", link, target]),
  ];
  return {
    argv: [
      ENV, "-i", "PATH=/usr/sbin:/usr/bin:/sbin:/bin", "OPENSSL_CONF=/dev/null",
      "unshare", "--user", "--map-root-user", "--mount", "--net", "--pid", "--ipc", "--uts", "--fork", "--kill-child", "--",
      BASH, "--norc", "--noprofile", "-c", LINUX_ROOT, "cage-root", ...contents, "--",
      ...nodeArgv(runtime.node, bundle, limits, nodeWall),
    ],
    dataKb: limits.memoryMb * 1024,
  };
}

export function command(runtime: RuntimeFiles, bundle: string, limits: Limits, nodeWall: boolean): Command {
  if (process.platform === "darwin") return mac(runtime, bundle, limits, nodeWall);
  if (process.platform === "linux") return linux(runtime, bundle, limits, nodeWall);
  throw new Error("NO_CAGE_FOR_THIS_SYSTEM");
}

export function missingTools(): string[] {
  const needed = process.platform === "darwin" ? [BASH, ENV, SANDBOX, POLICY] : [BASH, ENV];
  return needed.filter((file) => !existsSync(file));
}

export const SHELL = BASH;
