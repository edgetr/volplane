#!/bin/bash
# Drives a Windows test machine from the Mac over SSH (OpenSSH server, cmd.exe as its shell),
# for the Windows checks in docs/agents/platforms.md. Nothing secret goes over it.
#
#   export VOLPLANE_WINDOWS=user@host          # e.g. a Tailscale address
#   export VOLPLANE_WINDOWS_REPO='C:\Users\user\Glide'
#   export VOLPLANE_WINDOWS_SCRATCH='D:\volplane-port'   # logs, scripts and screenshots
#   export VOLPLANE_WINDOWS_KEY=~/.ssh/id_ed25519         # optional: the only key ssh offers
#   scripts/windows-remote.sh run 'dir'                   # a cmd.exe command
#   scripts/windows-remote.sh ps < script.ps1             # a PowerShell script
#   scripts/windows-remote.sh put local 'C:\path'         # copy a file there (small files)
#   scripts/windows-remote.sh get 'C:\path' local         # copy a file back
#   scripts/windows-remote.sh desktop name < script.cmd   # run in the signed-in desktop session
#   scripts/windows-remote.sh pull                        # git pull and npm install there (desktop)
#   scripts/windows-remote.sh test [vitest args]          # vitest there
#   scripts/windows-remote.sh shot name                   # screenshot the desktop to /tmp
#
# Over SSH there is no desktop, and on many machines no access to the user's credential store
# (gh's token), so GUI apps, Playwright and git pull run through a one-off scheduled task in the
# signed-in session (`desktop`). A slow link carries a few KB/s: build installers on Windows or
# fetch them from GitHub rather than copying them.
set -u -o pipefail
host=${VOLPLANE_WINDOWS:?set VOLPLANE_WINDOWS=user@host}
repo=${VOLPLANE_WINDOWS_REPO:?set VOLPLANE_WINDOWS_REPO}
scratch=${VOLPLANE_WINDOWS_SCRATCH:?set VOLPLANE_WINDOWS_SCRATCH}
# /tmp, not $TMPDIR: macOS's is too long for an ssh ControlPath (104 bytes).
control=/tmp/volplane-windows-%C
key=()
[ -n "${VOLPLANE_WINDOWS_KEY:-}" ] && key=(-i "$VOLPLANE_WINDOWS_KEY" -o IdentitiesOnly=yes)
node='"C:\Program Files\nodejs\node.exe"'
npm='"C:\Program Files\nodejs\npm.cmd"'
powershell='C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'

# A cmd.exe command; retried when the connection drops or stalls (WINDOWS_TIMEOUT seconds).
remote() {
  local input='' attempt status
  if [ "${WINDOWS_STDIN:-0}" = 1 ]; then input=$(mktemp); cat >"$input"; fi
  for attempt in 1 2 3 4 5; do
    timeout "${WINDOWS_TIMEOUT:-900}" ssh ${key[@]+"${key[@]}"} -o BatchMode=yes -o ConnectTimeout=20 -o ControlMaster=auto \
      -o ControlPath="$control" -o ControlPersist=900 -o ServerAliveInterval=15 -o ServerAliveCountMax=4 \
      "$host" "$@" <"${input:-/dev/null}"
    status=$?
    if [ $status -ne 255 ] && [ $status -ne 124 ]; then break; fi
    echo "[windows-remote: retry $attempt]" >&2
    sleep 5
  done
  [ -n "$input" ] && rm -f "$input"
  return $status
}
# A PowerShell script from stdin, passed encoded so cmd.exe never parses it (cmd.exe takes up to
# 8191 characters, so keep scripts short or put them in a file first).
powershell() {
  local script encoded
  script=$(printf '%s\n%s' "\$ProgressPreference='SilentlyContinue'" "$(cat)")
  encoded=$(printf '%s' "$script" | iconv -f UTF-8 -t UTF-16LE | base64 | tr -d '\n')
  remote "$powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand $encoded"
}
# Node reads stdin to its end (PowerShell never sees the end of an SSH stdin).
put() {
  local receiver='const fs=require("fs"),p=require("path"),o=process.argv[1],c=[];process.stdin.on("data",d=>c.push(d)).on("end",()=>{fs.mkdirSync(p.dirname(o),{recursive:true});fs.writeFileSync(o,Buffer.from(Buffer.concat(c).toString("latin1").replace(/\s+/g,""),"base64"))})'
  base64 <"$1" | WINDOWS_STDIN=1 remote "$node -e \"$(printf '%s' "$receiver" | sed 's/"/\\"/g')\" \"$2\""
}
get() {
  remote "$node -e \"process.stdout.write(require('fs').readFileSync(process.argv[1]).toString('base64'))\" \"$1\"" | base64 -d >"$2"
}
# Runs a cmd script in the signed-in desktop session through a one-off scheduled task (never
# triggered by time: its date is 2099), waits for it, prints its output and deletes the task.
desktop() {
  local name=$1 body wrapper
  body=$(mktemp)
  wrapper=$(mktemp)
  sed 's/$/\r/' >"$body"
  printf '@echo off\r\ncall %s\\%s-body.cmd > %s\\%s.log 2>&1\r\necho __EXIT__ %%ERRORLEVEL%% > %s\\%s.done\r\n' \
    "$scratch" "$name" "$scratch" "$name" "$scratch" "$name" >"$wrapper"
  put "$body" "$scratch\\$name-body.cmd" && put "$wrapper" "$scratch\\$name.cmd" || return 1
  rm -f "$body" "$wrapper"
  remote "del $scratch\\$name.done 2>nul & C:\\Windows\\System32\\schtasks.exe /create /tn Volplane_$name /tr $scratch\\$name.cmd /sc once /sd 01/01/2099 /st 00:00 /it /f >nul && C:\\Windows\\System32\\schtasks.exe /run /tn Volplane_$name >nul" || return 1
  local started=$SECONDS timedout=0 output
  until remote "type $scratch\\$name.done 2>nul" | grep __EXIT__ >/dev/null; do
    sleep 10
    if [ $((SECONDS - started)) -gt "${WINDOWS_WAIT:-3600}" ]; then echo "[windows-remote: $name still running]" >&2; timedout=1; break; fi
  done
  output=$(remote "C:\\Windows\\System32\\schtasks.exe /delete /tn Volplane_$name /f >nul & type $scratch\\$name.log & type $scratch\\$name.done" | LC_ALL=C tr -d '\r')
  printf '%s\n' "$output"
  # The script's own exit status, so a failed check fails here too.
  [ $timedout = 0 ] || return 124
  return "$(printf '%s' "$output" | sed -n 's/^__EXIT__ \([0-9]*\).*/\1/p' | tail -1 | grep . || echo 1)"
}

command=${1:-}
shift || true
case "$command" in
  run) remote "$@" ;;
  ps) powershell ;;
  put) put "$1" "$2" ;;
  get) get "$1" "$2" ;;
  desktop) desktop "$1" ;;
  pull)
    desktop pull <<EOF
cd /d $repo
git pull -q
git log --oneline -1
call $npm install > $scratch\\install.log 2>&1
echo npm install %ERRORLEVEL%
EOF
    ;;
  test)
    remote "cd /d $repo && set TEMP=$scratch\\tmp&& set TMP=$scratch\\tmp&& mkdir $scratch\\tmp 2>nul & $node node_modules\\vitest\\vitest.mjs run $* 2>&1" |
      LC_ALL=C sed 's/\x1b\[[0-9;]*m//g' | LC_ALL=C tr -d '\r'
    ;;
  shot)
    shot=$(mktemp)
    cat >"$shot" <<'EOF'
param([string]$Path)
Add-Type -AssemblyName System.Windows.Forms,System.Drawing
Add-Type 'using System.Runtime.InteropServices; public class Dpi { [DllImport("user32.dll")] public static extern bool SetProcessDPIAware(); }'
[Dpi]::SetProcessDPIAware() | Out-Null
$b = [System.Windows.Forms.SystemInformation]::VirtualScreen
$bmp = New-Object Drawing.Bitmap $b.Width, $b.Height
[Drawing.Graphics]::FromImage($bmp).CopyFromScreen($b.Left, $b.Top, 0, 0, $bmp.Size)
$w = 1600; $small = New-Object Drawing.Bitmap $w, ([int]($b.Height * $w / $b.Width))
$g = [Drawing.Graphics]::FromImage($small); $g.InterpolationMode = 'HighQualityBicubic'; $g.DrawImage($bmp, 0, 0, $small.Width, $small.Height)
$codec = [Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
$quality = New-Object Drawing.Imaging.EncoderParameters 1
$quality.Param[0] = New-Object Drawing.Imaging.EncoderParameter ([Drawing.Imaging.Encoder]::Quality), 82L
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $Path) | Out-Null
$small.Save($Path, $codec, $quality)
EOF
    put "$shot" "$scratch\\shot.ps1" >/dev/null && rm -f "$shot"
    desktop shot <<EOF >/dev/null
$powershell -NoProfile -ExecutionPolicy Bypass -File $scratch\\shot.ps1 -Path $scratch\\shots\\$1.jpg
EOF
    get "$scratch\\shots\\$1.jpg" "/tmp/$1.jpg" && echo "/tmp/$1.jpg"
    ;;
  *) sed -n '2,22p' "$0"; exit 2 ;;
esac
