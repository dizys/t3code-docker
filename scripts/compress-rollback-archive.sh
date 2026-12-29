#!/usr/bin/env bash
set -euo pipefail
umask 077

usage() {
  echo "Usage: $0 [--apply [--remove-source SHA256]] /absolute/pre*/state.tar"
  echo "Default: dry run. --apply creates or verifies state.tar.zst and retains the tar."
  echo "Removal requires a separate invocation with the verified original SHA-256."
}

fail() {
  echo "ERROR: $*" >&2
  exit 1
}

apply=false
expected=
case ${1:-} in
  --help|-h) usage; exit 0 ;;
  --apply)
    apply=true
    shift
    if [[ ${1:-} == --remove-source ]]; then
      [[ ${2:-} =~ ^[0-9a-f]{64}$ ]] || fail "Supply the verified original SHA-256."
      expected=$2
      shift 2
    fi ;;
esac
[[ $# == 1 && $1 == /* ]] || { usage >&2; exit 2; }
archive=$1
directory=${archive%/*}
backup=$archive.zst
[[ ${directory##*/} == pre* && ${archive##*/} == state.tar ]] || fail "Expected pre*/state.tar."

fingerprint() {
  [[ -f $1 && -s $1 && ! -L $1 && $(realpath -e -- "$1") == "$1" &&
     $(stat -c %h -- "$1") == 1 ]] || fail "Expected a canonical, nonempty regular file without links: $1"
  stat -c '%d:%i:%s:%y:%z' -- "$1"
}

verify() {
  # The zstd CLI also accepts other compression formats.
  [[ $(od -An -tx1 -N4 -- "$1" | tr -d ' ') == 28b52ffd ]] || fail "Expected a standard zstd frame."
  zstd -qt -- "$1"
  local restored
  restored=$(zstd -qdc -- "$1" | sha256sum)
  [[ ${restored%% *} == "$checksum" ]] || fail "Restored SHA-256 mismatch. Refusing to overwrite."
  zstd -qdc -- "$1" | tar -tf - > /dev/null
}

original=$(fingerprint "$archive")
size=$(stat -c %s -- "$archive")
printf 'Source: %s (%s bytes)\nDestination: %s\n' "$archive" "$size" "$backup"
if [[ -e $backup || -L $backup ]]; then
  saved=$(fingerprint "$backup")
  echo "Existing destination. Verify only, never overwrite."
else
  [[ -z $expected ]] || fail "Run --apply to create a verified compressed file first."
  available=$(df -B1 --output=avail -- "$directory" | tail -1)
  required=$((size + size / 100 + 1048576))
  echo "Available: $available bytes. Required for compression: $required bytes."
  (( available >= required )) || fail "Insufficient free space for a conservative compression estimate."
  saved=
fi
if ! $apply; then
  echo "Dry run. No files written or verified."
  exit 0
fi

command -v zstd >/dev/null || fail "Install the zstd CLI on the host."
exec 9< "$archive"
flock -n 9 || fail "Archive is locked."
checksum=$(sha256sum < "$archive")
checksum=${checksum%% *}
[[ -z $expected || $expected == "$checksum" ]] || fail "Source SHA-256 differs from confirmation."

if [[ -z $saved ]]; then
  temporary=$(mktemp -- "$directory/.state.tar.zst.XXXXXXXX")
  trap 'rm -f -- "$temporary"' EXIT
  zstd -q -T1 -c -- "$archive" > "$temporary"
  verify "$temporary"
  [[ $(fingerprint "$archive") == "$original" ]] || fail "Source changed during compression."
  ln -T -- "$temporary" "$backup"
  rm -- "$temporary"
  trap - EXIT
  saved=$(fingerprint "$backup")
else
  verify "$backup"
fi

sync -- "$backup" "$directory"
[[ $(fingerprint "$backup") == "$saved" && $(fingerprint "$archive") == "$original" ]] ||
  fail "Archive or compressed file changed during verification."
echo "Verified original SHA-256: $checksum"
if [[ -n $expected ]]; then
  rm -- "$archive"
  echo "Removed $archive. Restore it before rollback."
else
  echo "Source retained."
fi
