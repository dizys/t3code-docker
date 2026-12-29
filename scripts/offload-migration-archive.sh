#!/usr/bin/env bash
set -euo pipefail
umask 077

usage() {
  echo "Usage: $0 [--apply [--remove-source SHA256]] /absolute/backup/directory"
  echo "Default: dry run. --apply copies and verifies. Removal requires an existing verified copy."
}

fail() {
  echo "ERROR: $*" >&2
  exit 1
}

apply=false
remove=false
while [[ $# -gt 0 ]]; do
  case $1 in
    --help|-h) usage; exit 0 ;;
    --apply) apply=true ;;
    --remove-source)
      [[ ${2:-} =~ ^[0-9a-f]{64}$ ]] || fail "Supply the SHA-256 from the verified copy."
      remove=true
      expected=$2
      shift ;;
    /*) break ;;
    *) usage >&2; exit 2 ;;
  esac
  shift
done
[[ $# == 1 ]] || { usage >&2; exit 2; }
if $remove && ! $apply; then fail "--remove-source requires --apply."; fi

source_dir=/var/lib/t3code-migration/source
name=source-tmp.tar.gz
archive=$source_dir/$name
directory=${1%/}
backup=$directory/$name

check_paths() {
  [[ -f $archive && -s $archive && $(realpath -e -- "$archive") == "$archive" ]] ||
    fail "Expected a nonempty regular archive without symlinks at $archive."
  [[ -d $directory && $(realpath -e -- "$directory") == "$directory" ]] ||
    fail "Use an existing canonical backup directory without symlinks."
  [[ $directory != "$source_dir"/* ]] || fail "Keep backups outside the migration source directory."
  local device filesystem kind
  device=$(stat -c %d -- "$archive")
  filesystem=$(stat -c %d -- "$directory")
  [[ $device != "$filesystem" ]] || fail "Backup must be on a separate filesystem."
  if [[ -e $backup || -L $backup ]]; then
    [[ -f $backup && ! -L $backup && $(stat -c %d -- "$backup") == "$filesystem" ]] ||
      fail "Unsafe destination file."
  fi
  kind=$(stat -f -c %T -- "$directory")
  case $kind in
    tmpfs|ramfs) fail "Backup storage must be persistent." ;;
  esac
}

fingerprint() {
  stat -c '%d:%i:%h:%s:%y:%z' -- "$1"
}

digest() {
  sha256sum < "$1" | cut -d ' ' -f 1
}

check_paths
original=$(fingerprint "$archive")
[[ $(stat -c %h -- "$archive") == 1 ]] || fail "Source has multiple hard links."
printf 'Source: %s (%s bytes)\nDestination: %s\n' "$archive" "$(stat -c %s -- "$archive")" "$backup"
if $remove && [[ ! -e $backup ]]; then
  fail "Run --apply to create a verified backup first."
fi
if ! $apply; then
  echo "Dry run. Would copy if missing and verify. Source retained."
  exit 0
fi

exec 9< "$archive"
flock -n 9 || fail "Archive is locked."
checksum=$(digest "$archive")
if $remove && [[ $checksum != "$expected" ]]; then fail "Source SHA-256 differs from confirmation."; fi
gzip -t -- "$archive"
tar -tzf "$archive" > /dev/null
if [[ ! -e $backup ]]; then
  $remove && fail "Backup disappeared."
  temporary=$(mktemp -- "$directory/.$name.XXXXXXXX")
  trap 'rm -f -- "$temporary"' EXIT
  cat -- "$archive" > "$temporary"
  [[ $(digest "$temporary") == "$checksum" ]] || fail "Copy SHA-256 mismatch."
  ln -T -- "$temporary" "$backup"
  rm -- "$temporary"
  trap - EXIT
fi

check_paths
saved=$(fingerprint "$backup")
sync -f -- "$directory"
[[ $(digest "$backup") == "$checksum" ]] || fail "Backup SHA-256 mismatch. Refusing to overwrite."
check_paths
[[ $(fingerprint "$backup") == "$saved" && $(fingerprint "$archive") == "$original" ]] ||
  fail "Archive or backup changed during verification."
echo "Verified SHA-256: $checksum"
if $remove; then
  rm -- "$archive"
  echo "Removed $archive. Restore it before running historical migration validation."
else
  echo "Source retained."
fi
