"""Report the actual layer blobs in a local Docker export, in base-to-top order."""

import hashlib
import json
import subprocess
import sys
import tarfile
import zlib


def layers(stream, compressed=None):
    # The manifest can come last. Keep only sizes and digests, even for legacy
    # exports where the layer names are not content hashes.
    blobs = {}
    manifest = None
    with tarfile.open(fileobj=stream, mode="r|", bufsize=1024 * 1024) as archive:
        for member in archive:
            if not member.isfile():
                continue
            with archive.extractfile(member) as source:
                if member.name == "manifest.json":
                    manifest = json.load(source)
                    continue
                digest = hashlib.sha256()
                chunk = source.read(1024 * 1024)
                # Classic Docker exports raw tar. Containerd can keep the registry blobs.
                raw = not chunk.startswith((b"\x1f\x8b", b"\x28\xb5\x2f\xfd"))
                gzip = zlib.compressobj(wbits=31) if compressed is not None and raw else None
                size = 0
                while chunk:
                    digest.update(chunk)
                    if gzip:
                        size += len(gzip.compress(chunk))
                    chunk = source.read(1024 * 1024)
                if compressed is not None:
                    compressed[digest.hexdigest()] = size + len(gzip.flush()) if gzip else member.size
                blobs[member.name] = (member.size, digest.hexdigest())
    if not manifest:
        raise ValueError("Docker export has no image manifest")
    return [blobs[path] for image in manifest for path in image["Layers"]]


if __name__ == "__main__":
    tag = sys.argv[1]
    with subprocess.Popen(["docker", "image", "save", tag], stdout=subprocess.PIPE) as save:
        compressed = {} if tag.endswith("-text") else None
        report = layers(save.stdout, compressed)
        # Drain any tar padding before waiting for Docker to finish.
        while save.stdout.read(1024 * 1024):
            pass
    if save.returncode:
        sys.exit(save.returncode)
    for index, (size, digest) in enumerate(report, 1):
        print(f"{tag} layer {index} {size} bytes sha256:{digest}")
    if compressed is not None:
        total = sum(compressed[digest] for _, digest in report)
        print(f"{tag} compressed layers: {total} bytes")
        if total > 900_000_000:
            sys.exit("Text image exceeds 900 MB")
