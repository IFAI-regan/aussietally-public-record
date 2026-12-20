"""Timestamp public aggregate checkpoints only. No voter data or credentials required."""
import hashlib
import json
from pathlib import Path
import re
import subprocess
from urllib.request import urlopen

from bitcoin.core import CBlockHeader, b2lx
from opentimestamps.core.notary import BitcoinBlockHeaderAttestation
from opentimestamps.core.op import OpSHA256
from opentimestamps.core.serialize import StreamDeserializationContext
from opentimestamps.core.timestamp import DetachedTimestampFile


def fetch(url):
    with urlopen(url, timeout=12) as response:
        return response.read(512).decode("ascii").strip()


def block_header(height):
    # Check two public services. A verifier can instead use their own Bitcoin node.
    bases = ["https://blockstream.info/api", "https://mempool.space/api"]
    ids = [fetch(f"{base}/block-height/{height}") for base in bases]
    if ids[0] != ids[1] or not re.fullmatch("[a-f0-9]{64}", ids[0]):
        raise ValueError("Block services disagree")
    raw = fetch(f"{bases[0]}/block/{ids[0]}/header")
    header = CBlockHeader.deserialize(bytes.fromhex(raw))
    if b2lx(header.GetHash()) != ids[0]:
        raise ValueError("Wrong block header")
    return header


def confirmed(checkpoint, proof, get_header=block_header):
    with proof.open("rb") as stream:
        detached = DetachedTimestampFile.deserialize(StreamDeserializationContext(stream))
    digest = hashlib.sha256(checkpoint.read_bytes()).digest()
    if not isinstance(detached.file_hash_op, OpSHA256) or detached.file_digest != digest:
        raise ValueError("Timestamp belongs to a different file")
    for message, attestation in detached.timestamp.all_attestations():
        if isinstance(attestation, BitcoinBlockHeaderAttestation):
            header = get_header(attestation.height)
            attestation.verify_against_blockheader(message, header)
            return attestation.height
    return None


def update():
    manifest_path = Path("manifest.json")
    manifest = json.loads(manifest_path.read_text())
    current = manifest["checkpoint"]
    # Walk the linked chain in publication order, never by filename. A late
    # timestamp on an older release can become the best available evidence.
    if not re.fullmatch("[a-f0-9]{64}", current["sha256"]):
        raise ValueError("Invalid current checkpoint")
    previous = json.loads((Path("checkpoints") / (current["sha256"] + ".json")).read_text())["previous"]
    history = []
    while previous is not None:
        if not re.fullmatch("[a-f0-9]{64}", previous) or previous in history or previous == current["sha256"]:
            raise ValueError("Invalid previous checkpoint")
        history.append(previous)
        previous = json.loads((Path("checkpoints") / (previous + ".json")).read_text())["previous"]
    prior = manifest.get("previous_confirmed")
    if prior and (prior["sha256"] not in history or prior["status"] != "anchored"):
        raise ValueError("Previous confirmation is outside release history")
    upgraded = {}
    for checkpoint in sorted(Path("checkpoints").glob("*.json")):
        digest = checkpoint.stem
        if hashlib.sha256(checkpoint.read_bytes()).hexdigest() != digest:
            raise ValueError("Changed checkpoint")
        proof = checkpoint.with_suffix(".json.ots")
        marker = checkpoint.with_suffix(".confirmed")
        if marker.exists():
            if not proof.exists() or marker.read_text() != hashlib.sha256(proof.read_bytes()).hexdigest():
                raise ValueError("A previously confirmed proof changed")
            if digest == current["sha256"] and (
                current["status"] != "anchored" or current["proof_sha256"] != marker.read_text()
            ):
                raise ValueError("Manifest disagrees with confirmed proof")
            if prior and digest == prior["sha256"] and prior["proof_sha256"] != marker.read_text():
                raise ValueError("Previous proof changed")
            continue
        if (digest == current["sha256"] and current["status"] == "anchored") or (
            prior and digest == prior["sha256"]
        ):
            raise ValueError("Missing confirmation marker")
        if not proof.exists():
            subprocess.run(["ots", "stamp", str(checkpoint)], check=True, timeout=90)
        else:
            # An incomplete proof may legitimately produce exit status 1.
            subprocess.run(["ots", "upgrade", str(proof)], check=False, timeout=90)
            proof.with_suffix(".ots.bak").unlink(missing_ok=True)
        height = confirmed(checkpoint, proof)
        if height is None:
            if digest == current["sha256"] and current["status"] != "pending":
                raise ValueError("Confirmed proof is missing")
            print("Pending confirmation:", digest)
            continue
        proof_hash = hashlib.sha256(proof.read_bytes()).hexdigest()
        with marker.open("x") as f:
            f.write(proof_hash)
        upgraded[digest] = dict(sha256=digest, status="anchored", block_height=height, proof_sha256=proof_hash)
        if digest == current["sha256"]:
            current.update(upgraded[digest])
    for digest in history:
        if prior and digest == prior["sha256"]:
            break
        if digest in upgraded:
            manifest["previous_confirmed"] = upgraded[digest]
            break
        # Reconstruct the reference once for archives created before this field existed.
        marker = Path("checkpoints") / (digest + ".confirmed")
        if marker.exists():
            release = marker.with_suffix(".json")
            height = confirmed(release, release.with_suffix(".json.ots"))
            if height is None:
                raise ValueError("Previous timestamp is incomplete")
            manifest["previous_confirmed"] = dict(
                sha256=digest, status="anchored", block_height=height, proof_sha256=marker.read_text()
            )
            break
    manifest_path.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n")


if __name__ == "__main__":
    update()
