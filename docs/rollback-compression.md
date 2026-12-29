# Compress one rollback archive

Run this optional script on the Linux host with Bash, GNU coreutils, GNU tar, flock and the zstd CLI. Choose one completed rollback snapshot in a trusted directory. Stop writers and rollback jobs first. The lock is advisory. Use the canonical absolute path to a nonempty, single-link regular file named `state.tar` directly inside a directory beginning with `pre`. Symlinks are rejected.

```bash
archive=/absolute/path/pre-update/state.tar
scripts/compress-rollback-archive.sh "$archive"
scripts/compress-rollback-archive.sh --apply "$archive"
```

The first command previews paths and space without writing or verifying data. Creating a sibling `state.tar.zst` requires free space for the tar's logical size plus 1% and 1 MiB. This conservative check can reject a file that would compress well. It cannot reserve space or predict quotas. Both files coexist until you explicitly remove the original.

The second command compresses to a private temporary file, tests the zstd stream, compares the decompressed SHA-256 with the original and lists the restored tar without extracting it. It publishes by hard link without overwriting. Repeating it verifies an existing sibling in place. A failure leaves the original intact. Investigate an invalid sibling separately.

Record the **verified original SHA-256** and original size outside the snapshot. Check that your rollback procedure allows restoring the tar first and that you have room to do so. Compression on the same disk provides no independent backup.

## Optional removal

Only after a successful verification, supply the recorded 64 lowercase hexadecimal digits in a separate invocation. This requires an existing compressed file, repeats verification and removes only the named tar.

```bash
digest='replace-with-recorded-original-sha256'
scripts/compress-rollback-archive.sh --apply --remove-source "$digest" "$archive"
```

## Restore before rollback

Set `archive` and `digest` as above. Ensure the directory has space for the original size alongside the compressed file. Run as the intended owner. The restored file is private and the outer tar's original permissions and timestamps are not reproduced. Contents and metadata inside the tar are preserved byte for byte.

```bash
(
  set -euo pipefail
  umask 077
  tmp=$(mktemp -- "${archive}.restore.XXXXXXXX")
  trap 'rm -f -- "$tmp"' EXIT
  zstd -dc -- "$archive.zst" > "$tmp"
  actual=$(sha256sum < "$tmp")
  [[ ${actual%% *} == "$digest" ]] || { echo "SHA-256 mismatch" >&2; exit 1; }
  tar -tf "$tmp" > /dev/null
  ln -T -- "$tmp" "$archive"
)
```

Continue with the usual rollback only if restoration succeeds. The link fails if the destination already exists. The compressed copy remains available. Verification checks archive readability and byte equality, without starting the application or testing an application rollback.
