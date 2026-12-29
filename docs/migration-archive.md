# Offload the legacy migration archive

Run this optional procedure on the Linux host that owns
`/var/lib/t3code-migration/source/source-tmp.tar.gz`. Skip it if the archive is
absent. The running service can still use the adjacent catalogues. Leave the
directory, catalogues and mounts in place. **Restore the archive before running
the historical migration validation script**, which checks the original path.

Use a maintenance window with no migration jobs or other writers. The script
uses Bash, GNU coreutils, flock, gzip and GNU tar. Run it from the checkout as
an operator with access to both locations. Prepare a private directory on
persistent maintenance storage with space for one copy and hard link support.
Treat the contents as sensitive. Check the mount identity and retention policy
yourself. Different filesystem device IDs cannot establish physical independence
or guarantee that the intended remote storage is mounted.

## Preview and copy

Replace the example with the existing absolute directory on your backup mount.
Use canonical paths without symlinks.

```sh
backup=/mnt/maintenance/t3-migration
findmnt --target "$backup"
scripts/offload-migration-archive.sh "$backup"
scripts/offload-migration-archive.sh --apply "$backup"
```

The first script invocation reports paths and source bytes without writing.
The second checks gzip integrity and lists the tar without extracting it,
publishes a private copy without overwriting an existing file, flushes the
destination filesystem and compares SHA-256 digests. An existing matching copy
can be verified again. If a copy conflicts, investigate or choose another
directory. Record the printed digest and backup location in your recovery notes.

## Optional removal

Only proceed once the backup is available for recovery. Substitute the recorded
64-character digest below. This separate invocation requires an existing copy
and checks the source and destination again. It removes only the original
archive. Copying alone frees no source space.

```sh
digest='<recorded SHA-256>'
scripts/offload-migration-archive.sh --apply --remove-source "$digest" "$backup"
```

## Restore for validation

Set `backup` and `digest` from your recovery notes. With sufficient free space,
run the following as the appropriate archive owner. It checks both copies and
refuses to replace an existing path. Keep the backup after restoration.

```sh
(
  set -eu
  umask 077
  dir=/var/lib/t3code-migration/source
  name=source-tmp.tar.gz
  cd "$backup"
  printf '%s  %s\n' "$digest" "$name" | sha256sum -c -
  temporary=$(mktemp "$dir/.restore.XXXXXXXX")
  trap 'rm -f -- "$temporary"' EXIT
  cat "$name" > "$temporary"
  printf '%s  %s\n' "$digest" "$temporary" | sha256sum -c -
  ln -T -- "$temporary" "$dir/$name"
)
```
