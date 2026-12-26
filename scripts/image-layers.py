"""Report the actual layer blobs in a local Docker export, in base-to-top order."""

import hashlib
import json
import subprocess
import sys
import tarfile


def layers(stream):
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
                while chunk := source.read(1024 * 1024):
                    digest.update(chunk)
                blobs[member.name] = (member.size, digest.hexdigest())
    if not manifest:
        raise ValueError("Docker export has no image manifest")
    return [blobs[path] for image in manifest for path in image["Layers"]]


if __name__ == "__main__":
    tag = sys.argv[1]
    with subprocess.Popen(["docker", "image", "save", tag], stdout=subprocess.PIPE) as save:
        report = layers(save.stdout)
        # Drain any tar padding before waiting for Docker to finish.
        while save.stdout.read(1024 * 1024):
            pass
    if save.returncode:
        sys.exit(save.returncode)
    for index, (size, digest) in enumerate(report, 1):
        print(f"{tag} layer {index} {size} bytes sha256:{digest}")
